/**
 * Logger with mandatory secret redaction.
 *
 * The bearer token (and anything that looks like one) must NEVER reach stdout,
 * a file, or a captured artifact. All logging and all artifact serialization
 * should go through redact()/here.
 */

const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key', // partially redacted — see redactHeaders
]);

/** Mask a token-like string, keeping a short prefix so you can correlate it. */
export function maskSecret(value: string | undefined | null): string {
  if (!value) return '';
  const v = String(value);
  if (v.length <= 12) return '***redacted***';
  return `${v.slice(0, 8)}…***redacted***(${v.length} chars)`;
}

/** Replace bearer tokens anywhere inside a free-text string. */
export function redact(text: string): string {
  return text
    // Authorization: Bearer xxx
    .replace(/(Bearer\s+)[A-Za-z0-9._\-]+/gi, (_m, p1) => `${p1}***redacted***`)
    // JWT-shaped triple-dotted blobs
    .replace(/\beyJ[A-Za-z0-9._\-]{20,}/g, '***redacted-jwt***');
}

/** Produce a log-safe copy of a headers object. */
export function redactHeaders(headers: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    const lk = k.toLowerCase();
    if (lk === 'authorization') out[k] = 'Bearer ***redacted***';
    else if (lk === 'cookie' || lk === 'set-cookie') out[k] = '***redacted***';
    else if (lk === 'x-api-key') out[k] = maskSecret(v);
    else out[k] = v;
  }
  return out;
}

export function isSensitiveHeader(name: string): boolean {
  return SENSITIVE_HEADER_NAMES.has(name.toLowerCase());
}

type Level = 'info' | 'warn' | 'error' | 'debug';

function emit(level: Level, msg: string, extra?: unknown) {
  const safe = redact(msg);
  const prefix = { info: '·', warn: '⚠', error: '✗', debug: '…' }[level];
  if (extra !== undefined) {
    const safeExtra = redact(typeof extra === 'string' ? extra : JSON.stringify(extra));
    // eslint-disable-next-line no-console
    console[level === 'debug' ? 'log' : level](`${prefix} ${safe}`, safeExtra);
  } else {
    // eslint-disable-next-line no-console
    console[level === 'debug' ? 'log' : level](`${prefix} ${safe}`);
  }
}

export const log = {
  info: (m: string, e?: unknown) => emit('info', m, e),
  warn: (m: string, e?: unknown) => emit('warn', m, e),
  error: (m: string, e?: unknown) => emit('error', m, e),
  debug: (m: string, e?: unknown) => {
    if (process.env.AJO_DEBUG) emit('debug', m, e);
  },
};
