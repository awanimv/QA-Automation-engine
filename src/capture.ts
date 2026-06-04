import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { BrowserContext, Request } from 'playwright';
import type { AppConfig } from './config.js';
import { log, maskSecret, redactHeaders } from './logger.js';

/**
 * Credential lift.
 *
 * Attaches a request listener to a live authenticated context and captures the
 * tenant/auth headers from the first request to a journey-related host:
 *   - authorization        (Bearer IMS token)  — held in memory only, NEVER logged
 *   - x-api-key
 *   - x-gw-ims-org-id
 *   - x-sandbox-name
 * Also records the host + base path so the real endpoint can be confirmed.
 */

export interface LiftedCredentials {
  /** Live bearer token. In-memory only. Do not serialize. */
  authorization?: string;
  apiKey?: string;
  imsOrgId?: string;
  sandboxName?: string;
  /** Host of the request the creds were lifted from, e.g. https://journey.adobe.io */
  observedHost?: string;
  /** Full URL the creds were lifted from (for endpoint confirmation). */
  observedUrl?: string;
}

const CRED_HEADER_KEYS = {
  authorization: 'authorization',
  apiKey: 'x-api-key',
  imsOrgId: 'x-gw-ims-org-id',
  sandboxName: 'x-sandbox-name',
} as const;

function urlMatches(url: string, substrings: string[]): boolean {
  const u = url.toLowerCase();
  return substrings.some((s) => u.includes(s.toLowerCase()));
}

/**
 * Start listening for credential-bearing requests. Resolves the lifted creds
 * once a request carrying an Authorization header to a matching host is seen,
 * or rejects on timeout.
 */
export function liftCredentials(
  context: BrowserContext,
  cfg: AppConfig,
  opts: { timeoutMs?: number } = {},
): { promise: Promise<LiftedCredentials>; stop: () => void } {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  let settled = false;
  let timer: NodeJS.Timeout;
  let listener: ((req: Request) => void) | null = null;

  const promise = new Promise<LiftedCredentials>((res, rej) => {
    listener = (req: Request) => {
      if (settled) return;
      const url = req.url();
      if (!urlMatches(url, cfg.discover.urlMatchSubstrings)) return;
      const headers = req.headers();
      const auth = headers[CRED_HEADER_KEYS.authorization];
      if (!auth || !/^bearer\s+/i.test(auth)) return;

      const creds: LiftedCredentials = {
        authorization: auth,
        apiKey: headers[CRED_HEADER_KEYS.apiKey],
        imsOrgId: headers[CRED_HEADER_KEYS.imsOrgId],
        sandboxName: headers[CRED_HEADER_KEYS.sandboxName],
        observedUrl: url,
        observedHost: safeOrigin(url),
      };

      settled = true;
      clearTimeout(timer);
      if (listener) context.off('request', listener);

      log.info(`Lifted credentials from ${creds.observedHost}`);
      log.info(`  Authorization: Bearer ${maskSecret(auth.replace(/^bearer\s+/i, ''))}`);
      log.info(`  x-api-key:      ${maskSecret(creds.apiKey)}`);
      log.info(`  x-gw-ims-org-id:${creds.imsOrgId ?? '(absent)'}`);
      log.info(`  x-sandbox-name: ${creds.sandboxName ?? '(absent)'}`);
      res(creds);
    };

    context.on('request', listener);

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (listener) context.off('request', listener);
      rej(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for an authenticated journey request. ` +
            `Open a journey in the browser so the UI issues a request, or widen ` +
            `discover.urlMatchSubstrings in config.`,
        ),
      );
    }, timeoutMs);
  });

  return {
    promise,
    stop: () => {
      settled = true;
      clearTimeout(timer);
      if (listener) context.off('request', listener);
    },
  };
}

/** Build the header set for HTTP replay from lifted creds + config fallbacks. */
export function buildReplayHeaders(
  creds: LiftedCredentials,
  cfg: AppConfig,
): Record<string, string> {
  const h: Record<string, string> = { accept: 'application/json' };
  if (creds.authorization) h['authorization'] = creds.authorization;
  const apiKey = creds.apiKey || cfg.headers.apiKey;
  const imsOrgId = creds.imsOrgId || cfg.headers.imsOrgId;
  const sandboxName = creds.sandboxName || cfg.headers.sandboxName;
  if (apiKey) h['x-api-key'] = apiKey;
  if (imsOrgId) h['x-gw-ims-org-id'] = imsOrgId;
  if (sandboxName) h['x-sandbox-name'] = sandboxName;
  return h;
}

/** Persist a REDACTED record of what was lifted (for debugging only). */
export function saveLiftedCredsRedacted(creds: LiftedCredentials, cfg: AppConfig): string {
  const dir = resolve(process.cwd(), cfg.output.capturesDir);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const path = resolve(dir, 'lifted-credentials.redacted.json');
  const redacted = {
    observedHost: creds.observedHost,
    observedUrl: creds.observedUrl,
    headers: redactHeaders({
      authorization: creds.authorization,
      'x-api-key': creds.apiKey,
      'x-gw-ims-org-id': creds.imsOrgId,
      'x-sandbox-name': creds.sandboxName,
    }),
    note: 'Bearer token and api-key are redacted. This file is safe to inspect, not to replay.',
  };
  writeFileSync(path, JSON.stringify(redacted, null, 2), 'utf8');
  return path;
}

function safeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '(unparseable)';
  }
}
