import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { stringify as toYaml } from 'yaml';
import type { AppConfig } from './config.js';
import type { JourneyModel } from './model.js';
import { validateSpecObject, type Spec } from './validate.js';
import { clampText } from './document.js';
import { log } from './logger.js';

/**
 * Extract a structured expectation Spec from a BRD/TSD document using a local
 * Ollama model. The journey's normalized model is provided as grounding so the
 * LLM uses real activity ids/types/paths instead of inventing them.
 */

/** A compact, LLM-friendly view of the journey to ground the extraction. */
function journeyFacts(model: JourneyModel) {
  return {
    id: model.id,
    name: model.name,
    state: model.state,
    orgId: model.orgId,
    sandboxName: model.sandboxName,
    keyNamespace: model.keyNamespace,
    reentrancePolicy: model.reentrancePolicy,
    timezone: model.timezone,
    defaultActionTimeoutSeconds: model.defaultActionTimeoutSeconds,
    reviewState: model.reviewState,
    entryTrigger: model.entryTrigger,
    activities: model.activities.map((a) => ({
      id: a.id,
      type: a.type,
      name: a.name,
      ...(a.conditionMeta ? { conditionMeta: a.conditionMeta } : {}),
      ...(a.send ? { send: a.send } : {}),
      ...(a.segmentTrigger ? { segmentTrigger: a.segmentTrigger } : {}),
      ...(a.branches
        ? {
            branches: a.branches.map((b) => ({
              uid: b.uid,
              label: b.label,
              targetStep: b.targetStep,
              functionName: b.functionName,
              expression: b.expression,
              conditionConstants: b.conditionConstants,
              conditionFieldRefs: b.conditionFieldRefs,
              isOpposite: b.isOpposite,
              evaluationType: b.evaluationType,
            })),
          }
        : {}),
      ...(a.wait ? { wait: a.wait } : {}),
      next: a.next,
    })),
    paths: model.paths.map((p) => ({
      steps: p.steps,
      typeSequence: p.typeSequence,
      endNodeId: p.endNodeId,
      branchesTaken: p.branchesTaken,
    })),
  };
}

function buildPrompt(docText: string, model: JourneyModel, schema: object): string {
  return `You are a QA engineer for Adobe Journey Optimizer. Convert the requirements document below into a STRICT JSON expectation spec that validates the journey.

OUTPUT INSTRUCTIONS: Your entire response must be a single raw JSON object. No explanation, no markdown, no code fences, no prose before or after. Start your response with { and end with }.

The JSON object must conform to this schema:
${JSON.stringify(schema)}

RULES:
- Use ONLY ids, types, channels, constants, and expressions that appear in the JOURNEY FACTS below. Do NOT invent ids or paths.
- Rule "path" values index into the normalized model. Valid forms:
  - "entryTrigger.kind"
  - "keyNamespace"
  - "reentrancePolicy"
  - "activities[?(type=message)].send.channel"
  - "byId.<activityId>.branches[0].functionName"
  - "byId.<activityId>.branches[?(label=True)]"   (returns the branch object)
- Each rule needs exactly one assertion: equals | in | matches | exists | containsConstant | containsFieldRef.
  - containsConstant: check a specific segment UUID or literal appears in a branch's conditionConstants array.
  - containsFieldRef: check a profile/event field path appears in a branch's conditionFieldRefs array.
- Use "paths" assertions to verify branching logic end-to-end:
  - quantifier: "any" (default) | "all" | "none"
  - includesStep / excludesStep: activity id
  - endsAt: end node id
  - branchLabel: { conditionId, label }
  - branchIsOpposite: { conditionId, isOpposite }
  - typeSequenceContains: ordered subsequence of type strings
- Set "journeyId" to "${model.id}".
- Only assert what the document actually requires. Prefer fewer, correct rules over many guessed ones.
- For counts/sequence, use the activity "type" values: start, event, segmentTrigger, condition, wait, message, customAction, end.

JOURNEY FACTS (the live journey being validated):
${JSON.stringify(journeyFacts(model))}

REQUIREMENTS DOCUMENT:
"""
${clampText(docText)}
"""

Return the JSON spec now.`;
}

/** Strip ```json fences / leading prose and isolate the first JSON object. */
function extractJsonObject(raw: string): string {
  let s = raw.trim();
  // Remove code fences.
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  // If there is still surrounding prose, grab the outermost {...}.
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start >= 0 && end > start) s = s.slice(start, end + 1);
  return s;
}

interface OllamaGenerateResponse {
  response: string;
  done: boolean;
  error?: string;
}

export async function ollamaGenerate(cfg: AppConfig, prompt: string): Promise<string> {
  const url = `${cfg.llm.baseUrl.replace(/\/+$/, '')}/api/generate`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.llm.timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model: cfg.llm.model,
        prompt,
        stream: false,
        format: 'json',
        options: { temperature: cfg.llm.temperature },
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Ollama HTTP ${res.status} at ${url}: ${body.slice(0, 300)}`);
    }
    const data = (await res.json()) as OllamaGenerateResponse;
    if (data.error) throw new Error(`Ollama error: ${data.error}`);
    return data.response ?? '';
  } catch (e: any) {
    if (e?.name === 'AbortError') {
      throw new Error(`Ollama timed out after ${cfg.llm.timeoutMs}ms (model ${cfg.llm.model}).`);
    }
    if (/ECONNREFUSED|fetch failed/i.test(String(e?.message))) {
      throw new Error(
        `Could not reach Ollama at ${cfg.llm.baseUrl}. Is it running? (\`ollama serve\`)`,
      );
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export interface ExtractResult {
  spec: Spec;
  /** Raw model output, for debugging. */
  rawResponse: string;
}

export async function extractSpecFromDocument(
  cfg: AppConfig,
  docText: string,
  model: JourneyModel,
  schema: object,
): Promise<ExtractResult> {
  log.info(`Extracting spec from document via Ollama (${cfg.llm.model})…`);
  const prompt = buildPrompt(docText, model, schema);
  const raw = await ollamaGenerate(cfg, prompt);
  const jsonText = extractJsonObject(raw);

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (e) {
    throw new Error(
      `LLM did not return valid JSON.\n--- raw output ---\n${raw.slice(0, 1500)}\n------------------`,
    );
  }
  // Force the correct journeyId regardless of what the model emitted.
  if (parsed && typeof parsed === 'object') {
    (parsed as any).journeyId = model.id;
  }
  const spec = validateSpecObject(parsed, 'LLM-extracted spec');
  return { spec, rawResponse: raw };
}

/**
 * Build a prompt for doc-only extraction — no live journey grounding.
 * The LLM is asked to produce a partial spec (no activity ids, no byId rules)
 * containing only what can be derived purely from the requirements document.
 */
function buildDocOnlyPrompt(docText: string, schema: object): string {
  return `You are a QA engineer for Adobe Journey Optimizer. Extract journey expectations from the requirements document below and format them as a JSON spec for validation.

OUTPUT INSTRUCTIONS: Your entire response must be a single raw JSON object. No explanation, no markdown, no code fences, no prose before or after. Start your response with { and end with }.

The JSON object must conform to this schema:
${JSON.stringify(schema)}

RULES:
- Set "journeyId" to "unknown" — it will be filled in later.
- Only include fields you can confidently derive from the document.
- For "sequence", use these type values only: start, event, segmentTrigger, condition, wait, message, customAction, end.
- For "rules", only use path forms that do NOT require activity ids (no "byId.*"):
  - "entryTrigger.kind"  — equals "event" or "segment"
  - "entryTrigger.batchType"
  - "entryTrigger.isRecurring"
  - "keyNamespace"
  - "reentrancePolicy"
  - "activities[?(type=message)].send.channel"  — equals "email" | "sms" | "push" | "inApp"
  - "activities[?(type=message)].send.category"  — equals "marketing" | "transactional"
  - "activities[?(type=message)].send.clickTracking"  — equals true/false
  - "activities[?(type=message)].send.openTracking"  — equals true/false
- Each rule needs exactly one assertion: equals | in | matches | exists.
- Prefer fewer, high-confidence rules over many guessed ones.
- If you cannot determine a value with confidence, omit that rule entirely.

REQUIREMENTS DOCUMENT:
"""
${clampText(docText)}
"""

Return the JSON spec now.`;
}

export interface ParseResult {
  /** Partial spec extracted from the document alone (journeyId = "unknown"). */
  partialSpec: unknown;
  rawResponse: string;
}

/**
 * Extract a partial spec from a document without a live journey.
 * Returns the raw response and the parsed object — does NOT schema-validate
 * since activity-id-based rules are absent and journeyId is "unknown".
 */
export async function extractSpecFromDocumentOnly(
  cfg: AppConfig,
  docText: string,
  schema: object,
): Promise<ParseResult> {
  log.info(`Extracting spec from document via Ollama (${cfg.llm.model})…`);
  const prompt = buildDocOnlyPrompt(docText, schema);
  const raw = await ollamaGenerate(cfg, prompt);
  const jsonText = extractJsonObject(raw);
  let partialSpec: unknown;
  try {
    partialSpec = JSON.parse(jsonText);
  } catch {
    throw new Error(
      `LLM did not return valid JSON.\n--- raw output ---\n${raw.slice(0, 1500)}\n------------------`,
    );
  }
  return { partialSpec, rawResponse: raw };
}

/** Persist a generated spec to specsDir as YAML for review/reuse. */
export function saveGeneratedSpec(cfg: AppConfig, spec: Spec, rawResponse?: string): string {
  const dir = resolve(process.cwd(), cfg.specsDir);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const path = resolve(dir, `journey-${spec.journeyId}.generated.yaml`);
  const header =
    `# AUTO-GENERATED from a requirements document via Ollama (${cfg.llm.model}).\n` +
    `# REVIEW before trusting — LLM extraction can miss or over-assert.\n` +
    `# Schema: specs/spec.schema.json\n\n`;
  writeFileSync(path, header + toYaml(spec), 'utf8');
  if (rawResponse !== undefined) {
    const rawPath = resolve(dir, `journey-${spec.journeyId}.generated.raw.txt`);
    writeFileSync(rawPath, rawResponse, 'utf8');
  }
  return path;
}
