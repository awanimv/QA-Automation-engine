import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Response } from 'playwright';
import type { AppConfig } from './config.js';
import { openSession } from './auth.js';
import { log, redactHeaders } from './logger.js';

/**
 * DISCOVERY MODE — build/run this FIRST.
 *
 * Launches a headed browser on the saved session, lets the QA user open ONE
 * journey, and logs every journey-related network request:
 *   method, URL, status, response content-type, response size (bytes),
 *   and the TOP-LEVEL JSON keys of the response body.
 *
 * Purpose: identify which request carries the FULL journey definition (vs the
 * metadata-only public list API), then copy its URL pattern into config as
 * definitionEndpointPattern. We do not assume the endpoint — we observe it.
 */

interface CapturedRequest {
  ts: string;
  method: string;
  url: string;
  status: number;
  contentType: string;
  bodyBytes: number;
  topLevelKeys: string[] | null;
  /** Heuristic flag: looks like a full definition (has nodes/transitions/etc). */
  looksLikeDefinition: boolean;
  requestHeaders: Record<string, string>; // redacted
  note?: string;
}

const DEFINITION_SIGNAL_KEYS = [
  'nodes',
  'transitions',
  'activities',
  'steps',
  'flow',
  'orchestration',
  'journeyVersions',
  'events',
  'conditions',
  'canvas',
];

function urlMatches(url: string, substrings: string[]): boolean {
  const u = url.toLowerCase();
  return substrings.some((s) => u.includes(s.toLowerCase()));
}

function looksLikeDefinition(keys: string[] | null, bodyBytes: number): boolean {
  if (!keys) return false;
  const hit = keys.some((k) => DEFINITION_SIGNAL_KEYS.includes(k.toLowerCase()));
  // Definitions are typically substantial; metadata responses are small.
  return hit || bodyBytes > 8_000;
}

export async function runDiscover(cfg: AppConfig): Promise<void> {
  const session = await openSession(cfg, { headless: false });
  const { context } = session;
  const page = context.pages()[0] ?? (await context.newPage());

  const captured: CapturedRequest[] = [];
  const seen = new Set<string>();

  const onResponse = async (response: Response) => {
    const request = response.request();
    const url = request.url();
    if (!urlMatches(url, cfg.discover.urlMatchSubstrings)) return;
    if (request.resourceType() === 'image' || request.resourceType() === 'font') return;

    const method = request.method();
    const status = response.status();
    const headers = response.headers();
    const contentType = headers['content-type'] ?? '';

    let bodyBytes = 0;
    let topLevelKeys: string[] | null = null;
    let note: string | undefined;

    try {
      // Only read JSON-ish bodies, and only up to the snoop cap.
      if (/json/i.test(contentType)) {
        const buf = await response.body();
        bodyBytes = buf.byteLength;
        if (bodyBytes <= cfg.discover.maxBodySnoopBytes) {
          const text = buf.toString('utf8');
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            topLevelKeys = Object.keys(parsed);
          } else if (Array.isArray(parsed)) {
            topLevelKeys = [`<array length=${parsed.length}>`];
          }
        } else {
          note = `body too large to snoop (${bodyBytes} > ${cfg.discover.maxBodySnoopBytes})`;
        }
      } else {
        const buf = await response.body().catch(() => Buffer.alloc(0));
        bodyBytes = buf.byteLength;
        note = `non-JSON content-type`;
      }
    } catch (e: any) {
      note = `body read/parse failed: ${e?.message ?? e}`;
    }

    const rec: CapturedRequest = {
      ts: new Date().toISOString(),
      method,
      url,
      status,
      contentType,
      bodyBytes,
      topLevelKeys,
      looksLikeDefinition: looksLikeDefinition(topLevelKeys, bodyBytes),
      requestHeaders: redactHeaders(request.headers()),
      note,
    };

    // De-dupe identical method+url+status to keep the log readable.
    const dedupeKey = `${method} ${url} ${status}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);

    captured.push(rec);
    printRow(rec);
  };

  context.on('response', onResponse);

  const startUrl = cfg.journeysAppPath
    ? `${cfg.uiBaseUrl}${cfg.journeysAppPath}`
    : cfg.uiBaseUrl;

  log.info('=== AJO Journey QA — DISCOVERY MODE ===');
  log.info(`Opening ${startUrl}`);
  log.info('1) Complete SSO/MFA if prompted (session is reused if already logged in).');
  log.info('2) Open ONE journey so the canvas fetches its full definition.');
  log.info('3) Watch the rows below. Rows flagged [DEF?] are candidate definition endpoints.');
  log.info('4) Press ENTER here when done to write the discovery log.');
  log.info('');
  printHeader();

  await page.goto(startUrl, { waitUntil: 'domcontentloaded' }).catch((e) => {
    log.warn(`Navigation issue (continuing): ${e.message}`);
  });

  await waitForEnter();

  context.off('response', onResponse);

  const out = writeDiscoveryLog(captured, cfg);
  log.info('');
  log.info(`Captured ${captured.length} journey-related responses.`);
  log.info(`Discovery log written to ${out}`);

  const candidates = captured.filter((c) => c.looksLikeDefinition && c.method === 'GET');
  if (candidates.length) {
    log.info('');
    log.info('Likely full-definition endpoint(s) — copy the URL pattern into config:');
    for (const c of candidates) {
      log.info(`  ${c.url}`);
      log.info(`    keys: ${c.topLevelKeys?.join(', ') ?? '(none)'} | ${c.bodyBytes} bytes`);
    }
    log.info('');
    log.info('Replace the {journeyId} segment with the literal {journeyId} placeholder');
    log.info('in config.definitionEndpointPattern, and set apiBaseUrl to the host.');
  } else {
    log.warn('No obvious full-definition response detected.');
    log.warn('Inspect the discovery log; widen discover.urlMatchSubstrings if needed.');
  }

  await session.close();
}

function printHeader() {
  // eslint-disable-next-line no-console
  console.log(
    ['', 'METHOD', 'STATUS', 'BYTES', 'FLAG', 'URL'].join('  ').padEnd(8) +
      '\n' +
      '─'.repeat(80),
  );
}

function printRow(r: CapturedRequest) {
  const flag = r.looksLikeDefinition ? '[DEF?]' : '      ';
  const keys = r.topLevelKeys ? ` keys=[${r.topLevelKeys.slice(0, 8).join(',')}]` : '';
  // eslint-disable-next-line no-console
  console.log(
    `${flag} ${r.method.padEnd(6)} ${String(r.status).padEnd(4)} ${String(r.bodyBytes).padStart(8)}  ${r.url}${keys}`,
  );
}

function writeDiscoveryLog(captured: CapturedRequest[], cfg: AppConfig): string {
  const dir = resolve(process.cwd(), cfg.output.capturesDir);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const path = resolve(dir, `discovery-${stamp}.json`);
  writeFileSync(
    path,
    JSON.stringify(
      {
        capturedAt: new Date().toISOString(),
        matchSubstrings: cfg.discover.urlMatchSubstrings,
        count: captured.length,
        responses: captured,
        hint: 'Headers are redacted. Look for GET rows flagged looksLikeDefinition:true.',
      },
      null,
      2,
    ),
    'utf8',
  );
  return path;
}

function waitForEnter(): Promise<void> {
  return new Promise((res) => {
    process.stdin.resume();
    process.stdin.once('data', () => {
      process.stdin.pause();
      res();
    });
  });
}
