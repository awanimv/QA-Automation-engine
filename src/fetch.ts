import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Page } from 'playwright';
import type { AppConfig } from './config.js';
import { resolveEndpoint } from './config.js';
import { openSession } from './auth.js';
import { liftCredentials, buildReplayHeaders, type LiftedCredentials } from './capture.js';
import { isAuthFailure } from './auth.js';
import { log, redact } from './logger.js';

/**
 * Fetch full journey definitions.
 *
 * Two paths, selected by cfg.mode:
 *   "replay" — lift headers from a live session, then plain HTTP GET to the
 *              discovered internal endpoint. No canvas render per journey.
 *   "ui"     — drive the canvas UI per journey and intercept the definition
 *              response via page.on('response').
 */

export interface FetchResult {
  journeyId: string;
  ok: boolean;
  status?: number;
  /** Raw parsed JSON body of the definition response (full, unredacted). */
  body?: unknown;
  error?: string;
  /** Absolute URL actually requested (token-free). */
  url?: string;
}

export class AuthExpiredError extends Error {
  constructor(public status: number) {
    super(`Auth failed with ${status}. Token likely expired — re-run \`auth\`.`);
    this.name = 'AuthExpiredError';
  }
}

/**
 * Open a session, prime it by navigating to the journeys app so the UI issues
 * an authenticated request, lift the credentials, and return them + the page.
 */
async function primeAndLift(cfg: AppConfig): Promise<{
  creds: LiftedCredentials;
  page: Page;
  close: () => Promise<void>;
}> {
  const session = await openSession(cfg, { headless: cfg.auth.headless });
  const { context } = session;
  const page = context.pages()[0] ?? (await context.newPage());

  const lift = liftCredentials(context, cfg, { timeoutMs: 60_000 });

  const startUrl = cfg.journeysAppPath
    ? `${cfg.uiBaseUrl}${cfg.journeysAppPath}`
    : cfg.uiBaseUrl;
  log.info(`Priming session at ${startUrl} to lift credentials…`);
  await page.goto(startUrl, { waitUntil: 'domcontentloaded' }).catch((e) => {
    log.warn(`Navigation issue (continuing): ${e.message}`);
  });

  let creds: LiftedCredentials;
  try {
    creds = await lift.promise;
  } catch (e) {
    lift.stop();
    await session.close();
    throw e;
  }

  return { creds, page, close: () => session.close() };
}

/** REPLAY path: HTTP GET the definition endpoint with lifted headers. */
async function fetchViaReplay(
  cfg: AppConfig,
  journeyIds: string[],
): Promise<FetchResult[]> {
  const { creds, close } = await primeAndLift(cfg);
  const headers = buildReplayHeaders(creds, cfg);
  const results: FetchResult[] = [];

  try {
    for (const journeyId of journeyIds) {
      const url = resolveEndpoint(cfg, cfg.definitionEndpointPattern, journeyId);
      log.info(`GET ${url}`);
      try {
        const res = await fetch(url, { headers });
        if (isAuthFailure(res.status)) {
          throw new AuthExpiredError(res.status);
        }
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          results.push({
            journeyId,
            ok: false,
            status: res.status,
            url,
            error: redact(`HTTP ${res.status}: ${text.slice(0, 500)}`),
          });
          log.error(`  ✗ ${journeyId}: HTTP ${res.status}`);
          continue;
        }
        const body = await res.json();
        results.push({ journeyId, ok: true, status: res.status, url, body });
        log.info(`  ✓ ${journeyId}: ${res.status}`);
      } catch (e) {
        if (e instanceof AuthExpiredError) throw e;
        results.push({
          journeyId,
          ok: false,
          url,
          error: redact(String((e as Error)?.message ?? e)),
        });
        log.error(`  ✗ ${journeyId}: ${(e as Error)?.message}`);
      }
    }
  } finally {
    await close();
  }
  return results;
}

/** UI fallback: navigate the canvas per journey, intercept the definition. */
async function fetchViaUi(cfg: AppConfig, journeyIds: string[]): Promise<FetchResult[]> {
  const session = await openSession(cfg, { headless: cfg.auth.headless });
  const { context } = session;
  const page = context.pages()[0] ?? (await context.newPage());
  const results: FetchResult[] = [];

  // Match the definition response by its discovered path shape.
  const defPathFragment = cfg.definitionEndpointPattern
    .replace(/\{journeyId\}/g, '')
    .split('?')[0];

  try {
    for (const journeyId of journeyIds) {
      const journeyUrl = `${cfg.uiBaseUrl}${cfg.journeysAppPath}/journey/${journeyId}`;
      log.info(`UI fetch: opening ${journeyUrl}`);

      const waitForDef = page
        .waitForResponse(
          (r) =>
            r.url().includes(defPathFragment) &&
            r.url().includes(journeyId) &&
            r.request().method() === 'GET',
          { timeout: 45_000 },
        )
        .catch(() => null);

      await page.goto(journeyUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
      const resp = await waitForDef;

      if (!resp) {
        results.push({ journeyId, ok: false, error: 'definition response not observed' });
        log.error(`  ✗ ${journeyId}: definition response not observed`);
        continue;
      }
      const status = resp.status();
      if (isAuthFailure(status)) throw new AuthExpiredError(status);
      try {
        const body = await resp.json();
        results.push({ journeyId, ok: true, status, url: resp.url(), body });
        log.info(`  ✓ ${journeyId}: ${status}`);
      } catch (e) {
        results.push({ journeyId, ok: false, status, error: redact(String(e)) });
      }
    }
  } finally {
    await session.close();
  }
  return results;
}

export async function fetchJourneys(
  cfg: AppConfig,
  journeyIds: string[],
): Promise<FetchResult[]> {
  if (cfg.mode === 'ui') return fetchViaUi(cfg, journeyIds);
  return fetchViaReplay(cfg, journeyIds);
}

/** Persist a fetched definition body to captures/ (full, for use as fixture). */
export function saveDefinition(cfg: AppConfig, journeyId: string, body: unknown): string {
  const dir = resolve(process.cwd(), cfg.output.capturesDir);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const path = resolve(dir, `journey-${journeyId}.json`);
  writeFileSync(path, JSON.stringify(body, null, 2), 'utf8');
  return path;
}
