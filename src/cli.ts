#!/usr/bin/env node
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Command } from 'commander';
import { loadConfig, type AppConfig } from './config.js';
import { interactiveAuth, hasSavedSession } from './auth.js';
import { runDiscover } from './discover.js';
import { fetchJourneys, saveDefinition, AuthExpiredError } from './fetch.js';
import { normalizeJourney } from './normalize.js';
import { loadSpec, validateJourney, loadSchema } from './validate.js';
import { printReport, writeReport } from './report.js';
import { extractDocumentText } from './document.js';
import { extractSpecFromDocument, saveGeneratedSpec, ollamaGenerate, extractSpecFromDocumentOnly } from './extract.js';
import { parseJourneyUrl } from './journeyUrl.js';
import { log } from './logger.js';

/** Read a cached definition from captures/, or fetch it live if absent. */
async function getDefinition(
  cfg: AppConfig,
  journeyId: string,
  opts: { noCache?: boolean } = {},
): Promise<unknown> {
  const cached = resolve(process.cwd(), cfg.output.capturesDir, `journey-${journeyId}.json`);
  if (!opts.noCache && existsSync(cached)) {
    log.info(`Using cached definition ${cached}`);
    return JSON.parse(readFileSync(cached, 'utf8'));
  }
  const [result] = await fetchJourneys(cfg, [journeyId]);
  if (!result.ok) {
    throw new Error(`Fetch failed: ${result.error ?? `HTTP ${result.status}`}`);
  }
  saveDefinition(cfg, journeyId, result.body);
  return result.body;
}

const program = new Command();

program
  .name('ajo-qa')
  .description('QA automation for Adobe Journey Optimizer journey definitions')
  .option('-c, --config <path>', 'path to config file', 'config.yaml');

program
  .command('discover')
  .description('Launch browser, open one journey, and log journey-related network requests')
  .action(async () => {
    const cfg = loadConfig(program.opts().config);
    if (!hasSavedSession(cfg)) {
      log.warn('No saved session found. You may need to log in during discovery,');
      log.warn('or run `ajo-qa auth` first to log in once.');
    }
    await runDiscover(cfg);
  });

program
  .command('auth')
  .description('Interactive one-time login through SSO/MFA; saves the session for reuse')
  .action(async () => {
    const cfg = loadConfig(program.opts().config);
    await interactiveAuth(cfg);
  });

program
  .command('fetch')
  .description('Fetch full journey definition(s) via header replay (or UI fallback)')
  .option('--journey-id <id>', 'fetch a single journey by id')
  .option('--all', 'fetch all journeys from the list endpoint')
  .action(async (opts) => {
    const cfg = loadConfig(program.opts().config);
    if (opts.all) {
      log.error('`--all` needs the list endpoint wired (next step). Use --journey-id for now.');
      process.exitCode = 2;
      return;
    }
    if (!opts.journeyId) {
      log.error('Provide --journey-id <id> (or --all once supported).');
      process.exitCode = 2;
      return;
    }
    try {
      const [result] = await fetchJourneys(cfg, [opts.journeyId]);
      if (result.ok) {
        const path = saveDefinition(cfg, result.journeyId, result.body);
        log.info(`Saved definition to ${path}`);
        const keys =
          result.body && typeof result.body === 'object'
            ? Object.keys(result.body as object)
            : [];
        log.info(`Top-level keys: ${keys.join(', ')}`);
      } else {
        log.error(`Fetch failed: ${result.error ?? `HTTP ${result.status}`}`);
        process.exitCode = 1;
      }
    } catch (e) {
      if (e instanceof AuthExpiredError) {
        log.error(e.message);
        log.error('Run `npm run auth` to re-login, then retry.');
        process.exitCode = 3;
      } else {
        throw e;
      }
    }
  });

program
  .command('validate')
  .description('Validate a journey definition against a QA-authored spec')
  .option('--journey-id <id>', 'journey to validate (defaults to the spec\'s journeyId)')
  .option('--spec <path>', 'path to the expectation spec (yaml/json)')
  .option('--no-cache', 'force a live fetch instead of using a cached definition')
  .action(async (opts) => {
    const cfg = loadConfig(program.opts().config);
    if (!opts.spec) {
      log.error('Provide --spec <path> to an expectation spec.');
      process.exitCode = 2;
      return;
    }
    let spec;
    try {
      spec = loadSpec(opts.spec);
    } catch (e) {
      log.error((e as Error).message);
      process.exitCode = 2;
      return;
    }
    const journeyId = opts.journeyId ?? spec.journeyId;
    try {
      const raw = await getDefinition(cfg, journeyId, { noCache: opts.cache === false });
      const model = normalizeJourney(raw);
      const report = validateJourney(model, spec);
      printReport(report);
      const { jsonPath, txtPath } = writeReport(cfg, report);
      log.info(`Report written to ${jsonPath}`);
      log.info(`Summary written to ${txtPath}`);
      process.exitCode = report.passed ? 0 : 1;
    } catch (e) {
      if (e instanceof AuthExpiredError) {
        log.error(e.message);
        log.error('Run `npm run auth` to re-login, then retry.');
        process.exitCode = 3;
      } else {
        log.error((e as Error).message);
        process.exitCode = 1;
      }
    }
  });

program
  .command('check')
  .description('One-shot: from a journey URL + a BRD/TSD document, fetch → extract spec → validate')
  .requiredOption('--url <journeyUrl>', 'AJO canvas URL (or a bare journey id)')
  .requiredOption('--doc <path>', 'requirements document (.pdf/.docx/.md/.txt)')
  .option('--save-spec', 'save the generated spec to specsDir for reuse/editing', false)
  .option('--no-cache', 'force a live fetch instead of using a cached definition')
  .action(async (opts) => {
    const cfg = loadConfig(program.opts().config);
    try {
      const { journeyId } = parseJourneyUrl(opts.url);
      log.info(`Journey id: ${journeyId}`);

      // 1. Fetch (or use cache) + normalize.
      const raw = await getDefinition(cfg, journeyId, { noCache: opts.cache === false });
      const model = normalizeJourney(raw);
      log.info(`Normalized "${model.name}" — ${model.activities.length} activities.`);

      // 2. Read the document and extract a spec via Ollama.
      const doc = await extractDocumentText(opts.doc);
      log.info(`Read ${doc.format} document (${doc.text.length} chars).`);
      const { spec, rawResponse } = await extractSpecFromDocument(cfg, doc.text, model, loadSchema());
      const ruleCount = spec.expect.rules?.length ?? 0;
      log.info(`Extracted spec with ${ruleCount} rule(s).`);
      if (opts.saveSpec) {
        const p = saveGeneratedSpec(cfg, spec, rawResponse);
        log.info(`Generated spec saved to ${p} (review it!).`);
      }

      // 3. Validate + report.
      const report = validateJourney(model, spec);
      printReport(report);
      const { jsonPath, txtPath } = writeReport(cfg, report);
      log.info(`Report written to ${jsonPath}`);
      log.info(`Summary written to ${txtPath}`);
      process.exitCode = report.passed ? 0 : 1;
    } catch (e) {
      if (e instanceof AuthExpiredError) {
        log.error(e.message);
        log.error('Run `npm run auth` to re-login, then retry.');
        process.exitCode = 3;
      } else {
        log.error((e as Error).message);
        process.exitCode = 1;
      }
    }
  });

program
  .command('extract-spec')
  .description('Generate (and save) a spec from a document WITHOUT validating — for review/editing')
  .requiredOption('--url <journeyUrl>', 'AJO canvas URL (or a bare journey id)')
  .requiredOption('--doc <path>', 'requirements document (.pdf/.docx/.md/.txt)')
  .option('--no-cache', 'force a live fetch instead of using a cached definition')
  .action(async (opts) => {
    const cfg = loadConfig(program.opts().config);
    try {
      const { journeyId } = parseJourneyUrl(opts.url);
      const raw = await getDefinition(cfg, journeyId, { noCache: opts.cache === false });
      const model = normalizeJourney(raw);
      const doc = await extractDocumentText(opts.doc);
      const { spec, rawResponse } = await extractSpecFromDocument(cfg, doc.text, model, loadSchema());
      const p = saveGeneratedSpec(cfg, spec, rawResponse);
      log.info(`Generated spec saved to ${p}`);
      log.info('Review/edit it, then run: validate --spec <that file>');
    } catch (e) {
      log.error((e as Error).message);
      process.exitCode = 1;
    }
  });

program
  .command('parse <doc>')
  .description('Extract a spec from a document via Ollama and save the parsed JSON — no journey fetch, no validation')
  .action(async (docArg) => {
    const cfg = loadConfig(program.opts().config);
    try {
      const doc = await extractDocumentText(docArg);
      log.info(`Read ${doc.format} document (${doc.text.length} chars). Sending to Ollama…`);
      let schema: object = {};
      try { schema = loadSchema(); } catch { /* schema missing — LLM runs without it */ }
      const { partialSpec, rawResponse } = await extractSpecFromDocumentOnly(cfg, doc.text, schema);

      const { writeFileSync, mkdirSync, existsSync } = await import('node:fs');
      const specsDir = resolve(process.cwd(), cfg.specsDir);
      if (!existsSync(specsDir)) mkdirSync(specsDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const jsonPath = resolve(specsDir, `parse-${stamp}.json`);
      const rawPath = resolve(specsDir, `parse-${stamp}.raw.txt`);
      writeFileSync(jsonPath, JSON.stringify(partialSpec, null, 2), 'utf8');
      writeFileSync(rawPath, rawResponse, 'utf8');
      log.info(`Parsed JSON saved to ${jsonPath}`);
      log.info(`Raw output saved to  ${rawPath}`);
    } catch (e) {
      log.error((e as Error).message);
      process.exitCode = 1;
    }
  });

program
  .command('report')
  .description('Re-render a saved validation report JSON to the console')
  .option('--file <path>', 'path to a report-*.json produced by validate')
  .action(async (opts) => {
    if (!opts.file) {
      log.error('Provide --file <path> to a report JSON (see the out/ dir).');
      process.exitCode = 2;
      return;
    }
    const report = JSON.parse(readFileSync(resolve(process.cwd(), opts.file), 'utf8'));
    printReport(report);
  });

program.parseAsync(process.argv).catch((e) => {
  log.error(`Fatal: ${e?.message ?? e}`);
  process.exit(1);
});
