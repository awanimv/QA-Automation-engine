import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import type { JourneyModel, JourneyPath } from './model.js';

/**
 * Validation layer.
 *
 *  1. Load + schema-validate the QA spec (specs/spec.schema.json).
 *  2. Evaluate structural expectations (entryTrigger, sequence, counts).
 *  3. Evaluate path-trace expectations (every path through the graph).
 *  4. Evaluate business rules via dotted paths into the normalized model.
 *
 * Each check produces a pass/fail with expected-vs-actual for the report.
 */

export interface Spec {
  journeyId: string;
  name?: string;
  description?: string;
  expect: {
    name?: string;
    state?: string;
    entryTrigger?: {
      kind?: string;
      refId?: string;
      refName?: string;
      batchType?: string;
      qualificationVerb?: string;
      isRecurring?: boolean;
    };
    sequence?: string[];
    sequenceMode?: 'exact' | 'contains';
    counts?: Record<string, number>;
    /**
     * Path-level assertions. Each entry describes what must be true of
     * at least one (default) or ALL paths through the journey graph.
     */
    paths?: SpecPathAssertion[];
    rules?: SpecRule[];
  };
}

/** Assert properties of computed journey paths. */
export interface SpecPathAssertion {
  id?: string;
  description?: string;
  /**
   * When 'any' (default): at least one path must satisfy all sub-assertions.
   * When 'all': every path must satisfy all sub-assertions.
   * When 'none': no path must satisfy all sub-assertions (negative check).
   */
  quantifier?: 'any' | 'all' | 'none';
  /** Path must include this activity id. */
  includesStep?: string;
  /** Path must NOT include this activity id. */
  excludesStep?: string;
  /** Path's typeSequence must contain this ordered subsequence. */
  typeSequenceContains?: string[];
  /** Branch taken at a specific condition must have this label. */
  branchLabel?: { conditionId: string; label: string };
  /** Branch taken must be (or must not be) the opposite/catch-all path. */
  branchIsOpposite?: { conditionId: string; isOpposite: boolean };
  /** Path must terminate at this end node id. */
  endsAt?: string;
}

export interface SpecRule {
  id?: string;
  description?: string;
  path: string;
  equals?: unknown;
  in?: unknown[];
  matches?: string;
  exists?: boolean;
  /**
   * Assert that a constant value appears anywhere in a BranchCondition's
   * conditionConstants array.  Useful for checking specific segment IDs or
   * literal values without regex on the expression string.
   */
  containsConstant?: unknown;
  /**
   * Assert that a field reference appears anywhere in a BranchCondition's
   * conditionFieldRefs array.
   */
  containsFieldRef?: string;
}

export interface CheckResult {
  check: string;
  id?: string;
  description?: string;
  passed: boolean;
  expected?: unknown;
  actual?: unknown;
  message?: string;
}

export interface ValidationReport {
  journeyId: string;
  journeyName: string;
  specName?: string;
  passed: boolean;
  total: number;
  failed: number;
  results: CheckResult[];
}

const __dirname = dirname(fileURLToPath(import.meta.url));

export function loadSchema(): object {
  const candidates = [
    resolve(__dirname, '../specs/spec.schema.json'),
    resolve(process.cwd(), 'specs/spec.schema.json'),
  ];
  for (const c of candidates) {
    try {
      return JSON.parse(readFileSync(c, 'utf8'));
    } catch {
      /* try next */
    }
  }
  throw new Error('Could not locate specs/spec.schema.json');
}

export function validateSpecObject(parsed: unknown, source = 'spec'): Spec {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(loadSchema());
  if (!validate(parsed)) {
    const errs = (validate.errors ?? [])
      .map((e) => `  ${e.instancePath || '(root)'} ${e.message}`)
      .join('\n');
    throw new Error(`Spec failed schema validation (${source}):\n${errs}`);
  }
  return parsed as Spec;
}

export function loadSpec(specPath: string): Spec {
  const abs = resolve(process.cwd(), specPath);
  const raw = readFileSync(abs, 'utf8');
  const parsed = abs.endsWith('.json') ? JSON.parse(raw) : parseYaml(raw);
  return validateSpecObject(parsed, specPath);
}

// ---------------------------------------------------------------------------
// Path resolver
// Supports: dotKeys, [n] index, [?(key=value)] filter on array elements.
// ---------------------------------------------------------------------------

export function resolvePath(root: unknown, path: string): unknown[] {
  const tokens = tokenizePath(path);
  let current: unknown[] = [root];

  for (const tok of tokens) {
    const nextVals: unknown[] = [];
    for (const node of current) {
      if (node == null) continue;
      if (tok.type === 'key') {
        nextVals.push((node as any)[tok.key]);
      } else if (tok.type === 'index') {
        if (Array.isArray(node)) nextVals.push(node[tok.index]);
      } else if (tok.type === 'filter') {
        if (Array.isArray(node)) {
          for (const el of node) {
            if (el != null && String((el as any)[tok.key]) === tok.value) nextVals.push(el);
          }
        }
      }
    }
    current = nextVals;
  }
  return current.filter((v) => v !== undefined);
}

type PathToken =
  | { type: 'key'; key: string }
  | { type: 'index'; index: number }
  | { type: 'filter'; key: string; value: string };

function tokenizePath(path: string): PathToken[] {
  const tokens: PathToken[] = [];
  const parts = path.match(/[^.[\]]+(\[[^\]]*\])*/g) ?? [];
  for (const part of parts) {
    const m = part.match(/^([^[]+)((?:\[[^\]]*\])*)$/);
    if (!m) continue;
    const key = m[1];
    if (key) tokens.push({ type: 'key', key });
    const brackets = m[2].match(/\[[^\]]*\]/g) ?? [];
    for (const b of brackets) {
      const inner = b.slice(1, -1);
      const filter = inner.match(/^\?\(\s*([^=]+?)\s*=\s*(.+?)\s*\)$/);
      if (filter) {
        tokens.push({ type: 'filter', key: filter[1], value: filter[2] });
      } else if (/^\d+$/.test(inner)) {
        tokens.push({ type: 'index', index: parseInt(inner, 10) });
      }
    }
  }
  return tokens;
}

// ---------------------------------------------------------------------------
// Rule evaluation
// ---------------------------------------------------------------------------

function evalRule(model: JourneyModel, rule: SpecRule): CheckResult {
  const matches = resolvePath(model, rule.path);
  const actual = matches.length === 1 ? matches[0] : matches;
  const base = { check: 'rule', id: rule.id, description: rule.description };

  if (rule.exists !== undefined) {
    const present = matches.length > 0 && matches.every((m) => m != null);
    return { ...base, passed: present === rule.exists, expected: { exists: rule.exists }, actual };
  }
  if (rule.equals !== undefined) {
    const ok = matches.length > 0 && matches.every((m) => m === rule.equals);
    return { ...base, passed: ok, expected: rule.equals, actual };
  }
  if (rule.in !== undefined) {
    const ok = matches.length > 0 && matches.every((m) => rule.in!.includes(m as never));
    return { ...base, passed: ok, expected: { in: rule.in }, actual };
  }
  if (rule.matches !== undefined) {
    const re = new RegExp(rule.matches);
    const ok = matches.length > 0 && matches.every((m) => re.test(String(m)));
    return { ...base, passed: ok, expected: { matches: rule.matches }, actual };
  }
  if (rule.containsConstant !== undefined) {
    // Each match should be a BranchCondition; check its conditionConstants array.
    const ok = matches.length > 0 && matches.every((m: any) => {
      const constants: unknown[] = Array.isArray(m?.conditionConstants) ? m.conditionConstants : [];
      return constants.some((c) => c === rule.containsConstant);
    });
    return { ...base, passed: ok, expected: { containsConstant: rule.containsConstant }, actual: matches.map((m: any) => m?.conditionConstants) };
  }
  if (rule.containsFieldRef !== undefined) {
    const ok = matches.length > 0 && matches.every((m: any) => {
      const refs: string[] = Array.isArray(m?.conditionFieldRefs) ? m.conditionFieldRefs : [];
      return refs.some((r) => r.includes(rule.containsFieldRef!));
    });
    return { ...base, passed: ok, expected: { containsFieldRef: rule.containsFieldRef }, actual: matches.map((m: any) => m?.conditionFieldRefs) };
  }
  return { ...base, passed: false, message: 'rule has no assertion (equals/in/matches/exists/containsConstant/containsFieldRef)', actual };
}

// ---------------------------------------------------------------------------
// Structural checks
// ---------------------------------------------------------------------------

function checkSequence(model: JourneyModel, spec: Spec): CheckResult | null {
  const seq = spec.expect.sequence;
  if (!seq) return null;
  const mode = spec.expect.sequenceMode ?? 'contains';
  const actualTypes = model.activities.map((a) => a.type).filter((t) => t !== 'start');

  let passed: boolean;
  if (mode === 'exact') {
    passed = actualTypes.length === seq.length && actualTypes.every((t, i) => t === seq[i]);
  } else {
    let i = 0;
    for (const t of actualTypes) { if (i < seq.length && t === seq[i]) i++; }
    passed = i === seq.length;
  }
  return { check: 'sequence', description: `activity sequence (${mode})`, passed, expected: seq, actual: actualTypes };
}

function checkCounts(model: JourneyModel, spec: Spec): CheckResult[] {
  const counts = spec.expect.counts;
  if (!counts) return [];
  const actualCounts: Record<string, number> = {};
  for (const a of model.activities) actualCounts[a.type] = (actualCounts[a.type] ?? 0) + 1;
  return Object.entries(counts).map(([type, expected]) => ({
    check: 'count',
    description: `count of '${type}' activities`,
    passed: (actualCounts[type] ?? 0) === expected,
    expected,
    actual: actualCounts[type] ?? 0,
  }));
}

function simpleEquals(check: string, description: string, expected: unknown, actual: unknown): CheckResult {
  return { check, description, passed: expected === actual, expected, actual };
}

// ---------------------------------------------------------------------------
// Path-trace checks
// ---------------------------------------------------------------------------

function pathSatisfies(path: JourneyPath, assertion: SpecPathAssertion): boolean {
  if (assertion.includesStep !== undefined && !path.steps.includes(assertion.includesStep)) return false;
  if (assertion.excludesStep !== undefined && path.steps.includes(assertion.excludesStep)) return false;
  if (assertion.endsAt !== undefined && path.endNodeId !== assertion.endsAt) return false;

  if (assertion.typeSequenceContains !== undefined) {
    const seq = assertion.typeSequenceContains;
    let i = 0;
    for (const t of path.typeSequence) { if (i < seq.length && t === seq[i]) i++; }
    if (i !== seq.length) return false;
  }

  if (assertion.branchLabel !== undefined) {
    const taken = path.branchesTaken.find((b) => b.conditionId === assertion.branchLabel!.conditionId);
    if (!taken || taken.branchLabel !== assertion.branchLabel.label) return false;
  }

  if (assertion.branchIsOpposite !== undefined) {
    const taken = path.branchesTaken.find((b) => b.conditionId === assertion.branchIsOpposite!.conditionId);
    if (!taken || taken.isOpposite !== assertion.branchIsOpposite.isOpposite) return false;
  }

  return true;
}

function checkPaths(model: JourneyModel, spec: Spec): CheckResult[] {
  const assertions = spec.expect.paths;
  if (!assertions || assertions.length === 0) return [];

  return assertions.map((assertion): CheckResult => {
    const quantifier = assertion.quantifier ?? 'any';
    const satisfying = model.paths.filter((p) => pathSatisfies(p, assertion));
    const total = model.paths.length;

    let passed: boolean;
    let description: string;

    if (quantifier === 'any') {
      passed = satisfying.length > 0;
      description = `at least one path satisfies: ${assertion.description ?? JSON.stringify(assertion)}`;
    } else if (quantifier === 'all') {
      passed = satisfying.length === total;
      description = `all ${total} paths satisfy: ${assertion.description ?? JSON.stringify(assertion)}`;
    } else {
      passed = satisfying.length === 0;
      description = `no path satisfies: ${assertion.description ?? JSON.stringify(assertion)}`;
    }

    return {
      check: 'path',
      id: assertion.id,
      description,
      passed,
      expected: quantifier === 'any' ? '≥1 matching path' : quantifier === 'all' ? `all ${total} paths match` : '0 matching paths',
      actual: `${satisfying.length}/${total} paths match`,
    };
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export function validateJourney(model: JourneyModel, spec: Spec): ValidationReport {
  const results: CheckResult[] = [];
  const e = spec.expect;

  if (e.name !== undefined) results.push(simpleEquals('name', 'journey name', e.name, model.name));
  if (e.state !== undefined) results.push(simpleEquals('state', 'journey state', e.state, model.state));

  const et = e.entryTrigger;
  if (et?.kind !== undefined) results.push(simpleEquals('entryTrigger', 'entry trigger kind', et.kind, model.entryTrigger.kind));
  if (et?.refId !== undefined) results.push(simpleEquals('entryTrigger', 'entry trigger refId', et.refId, model.entryTrigger.refId));
  if (et?.batchType !== undefined) results.push(simpleEquals('entryTrigger', 'entry trigger batchType', et.batchType, model.entryTrigger.batchType));
  if (et?.qualificationVerb !== undefined) results.push(simpleEquals('entryTrigger', 'entry trigger qualificationVerb', et.qualificationVerb, model.entryTrigger.qualificationVerb));
  if (et?.isRecurring !== undefined) results.push(simpleEquals('entryTrigger', 'entry trigger isRecurring', et.isRecurring, model.entryTrigger.isRecurring));

  const seqResult = checkSequence(model, spec);
  if (seqResult) results.push(seqResult);
  results.push(...checkCounts(model, spec));
  results.push(...checkPaths(model, spec));
  for (const rule of e.rules ?? []) results.push(evalRule(model, rule));

  const failed = results.filter((r) => !r.passed).length;
  return {
    journeyId: spec.journeyId,
    journeyName: model.name,
    specName: spec.name,
    passed: failed === 0,
    total: results.length,
    failed,
    results,
  };
}
