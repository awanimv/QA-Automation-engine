import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AppConfig } from './config.js';
import type { ValidationReport, CheckResult } from './validate.js';

/**
 * Reporting: machine-readable JSON to disk + a readable console/file summary.
 */

function fmtValue(v: unknown): string {
  if (v === undefined) return '(missing)';
  if (typeof v === 'string') return v;
  return JSON.stringify(v);
}

function lineFor(r: CheckResult): string {
  const tag = r.passed ? 'PASS' : 'FAIL';
  const label = r.id ? `${r.check}:${r.id}` : r.check;
  const desc = r.description ? ` — ${r.description}` : '';
  if (r.passed) return `  [${tag}] ${label}${desc}`;
  const exp = fmtValue(r.expected);
  const act = fmtValue(r.actual);
  const extra = r.message ? `\n         note: ${r.message}` : '';
  return `  [${tag}] ${label}${desc}\n         expected: ${exp}\n         actual:   ${act}${extra}`;
}

/** Render a single report to a string (used for console + file). */
export function renderReport(report: ValidationReport): string {
  const header =
    `Journey: ${report.journeyName} (${report.journeyId})` +
    (report.specName ? `\nSpec:    ${report.specName}` : '');
  const status = report.passed
    ? `PASSED — ${report.total} checks`
    : `FAILED — ${report.failed}/${report.total} checks failed`;
  const body = report.results.map(lineFor).join('\n');
  return `${header}\n${'─'.repeat(60)}\n${body}\n${'─'.repeat(60)}\n${status}\n`;
}

export function printReport(report: ValidationReport): void {
  // eslint-disable-next-line no-console
  console.log('\n' + renderReport(report));
}

/** Write JSON + text summary to the reports dir. Returns the JSON path. */
export function writeReport(cfg: AppConfig, report: ValidationReport): { jsonPath: string; txtPath: string } {
  const dir = resolve(process.cwd(), cfg.output.reportsDir);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const base = `report-${report.journeyId}-${stamp}`;
  const jsonPath = resolve(dir, `${base}.json`);
  const txtPath = resolve(dir, `${base}.txt`);
  writeFileSync(jsonPath, JSON.stringify(report, null, 2), 'utf8');
  writeFileSync(txtPath, renderReport(report), 'utf8');
  return { jsonPath, txtPath };
}
