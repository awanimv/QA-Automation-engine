import { readFileSync, existsSync } from 'node:fs';
import { resolve, isAbsolute } from 'node:path';
import { parse as parseYaml } from 'yaml';
import * as dotenv from 'dotenv';

dotenv.config();

export interface AppConfig {
  uiBaseUrl: string;
  journeysAppPath: string;
  apiBaseUrl: string;
  definitionEndpointPattern: string;
  listEndpointPattern: string;
  headers: {
    imsOrgId: string;
    apiKey: string;
    sandboxName: string;
  };
  discover: {
    urlMatchSubstrings: string[];
    maxBodySnoopBytes: number;
  };
  mode: 'replay' | 'ui';
  auth: {
    userDataDir: string;
    storageStatePath: string;
    headless: boolean;
  };
  output: {
    capturesDir: string;
    reportsDir: string;
  };
  llm: {
    /** Ollama HTTP endpoint. */
    baseUrl: string;
    /** Model name, e.g. gemma4:31b-cloud or qwen2.5:7b. */
    model: string;
    /** Generation timeout (ms) for spec extraction. */
    timeoutMs: number;
    /** Sampling temperature; low for deterministic structured output. */
    temperature: number;
  };
  specsDir: string;
}

const DEFAULTS: AppConfig = {
  uiBaseUrl: 'https://experience.adobe.com',
  journeysAppPath: '',
  apiBaseUrl: '',
  definitionEndpointPattern: '',
  listEndpointPattern: '',
  headers: { imsOrgId: '', apiKey: '', sandboxName: '' },
  discover: {
    urlMatchSubstrings: ['journey', 'authoring', '/je/', 'orchestration'],
    maxBodySnoopBytes: 2_000_000,
  },
  mode: 'replay',
  auth: {
    userDataDir: '.auth/userdata',
    storageStatePath: '.auth/storageState.json',
    headless: false,
  },
  output: { capturesDir: 'captures', reportsDir: 'out' },
  llm: {
    baseUrl: 'http://localhost:11434',
    model: 'gemma4:31b-cloud',
    timeoutMs: 180_000,
    temperature: 0,
  },
  specsDir: 'specs',
};

/** Deep-merge plain objects; arrays and scalars from `override` win. */
function deepMerge<T>(base: T, override: unknown): T {
  if (override === undefined || override === null) return base;
  if (typeof base !== 'object' || base === null || Array.isArray(base)) {
    return override as T;
  }
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(override as Record<string, unknown>)) {
    out[k] = deepMerge((base as Record<string, unknown>)[k], v);
  }
  return out as T;
}

/** Env overrides for CI / headless secret-free runs. Token is never read here. */
function envOverrides(): Partial<AppConfig> {
  const o: any = { headers: {}, auth: {} };
  if (process.env.AJO_API_BASE_URL) o.apiBaseUrl = process.env.AJO_API_BASE_URL;
  if (process.env.AJO_DEFINITION_ENDPOINT) o.definitionEndpointPattern = process.env.AJO_DEFINITION_ENDPOINT;
  if (process.env.AJO_LIST_ENDPOINT) o.listEndpointPattern = process.env.AJO_LIST_ENDPOINT;
  if (process.env.AJO_IMS_ORG_ID) o.headers.imsOrgId = process.env.AJO_IMS_ORG_ID;
  if (process.env.AJO_API_KEY) o.headers.apiKey = process.env.AJO_API_KEY;
  if (process.env.AJO_SANDBOX_NAME) o.headers.sandboxName = process.env.AJO_SANDBOX_NAME;
  if (process.env.AJO_MODE) o.mode = process.env.AJO_MODE;
  o.llm = {};
  if (process.env.OLLAMA_BASE_URL) o.llm.baseUrl = process.env.OLLAMA_BASE_URL;
  if (process.env.OLLAMA_MODEL) o.llm.model = process.env.OLLAMA_MODEL;
  return o;
}

export function loadConfig(configPath = 'config.yaml'): AppConfig {
  const abs = isAbsolute(configPath) ? configPath : resolve(process.cwd(), configPath);
  let fileCfg: unknown = {};
  if (existsSync(abs)) {
    const raw = readFileSync(abs, 'utf8');
    fileCfg = abs.endsWith('.json') ? JSON.parse(raw) : parseYaml(raw);
  } else {
    console.warn(
      `[config] ${configPath} not found — using defaults + env. ` +
        `Copy config.example.yaml to config.yaml and fill in the <<< FILL IN >>> values.`,
    );
  }
  let cfg = deepMerge(DEFAULTS, fileCfg);
  cfg = deepMerge(cfg, envOverrides());
  return cfg;
}

/** Resolve a {journeyId} pattern against apiBaseUrl into an absolute URL. */
export function resolveEndpoint(cfg: AppConfig, pattern: string, journeyId?: string): string {
  let p = pattern;
  if (journeyId !== undefined) p = p.replace(/\{journeyId\}/g, encodeURIComponent(journeyId));
  if (/^https?:\/\//i.test(p)) return p;
  const base = cfg.apiBaseUrl.replace(/\/+$/, '');
  const path = p.startsWith('/') ? p : `/${p}`;
  return `${base}${path}`;
}
