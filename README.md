# AJO Journey QA

QA automation for **Adobe Journey Optimizer (AJO)**: fetch journey definitions
from your authenticated browser session, normalize them, and validate them
against expectation specs your QA team authors from BRD/TSD documents.

> ⚠️ **This tool targets an _undocumented internal_ AJO authoring endpoint.**
> The documented public journeys API returns only metadata (name, id, status),
> not the full definition (nodes, transitions, conditions, waits, channel
> configs). The full definition is fetched by the UI canvas from an internal
> endpoint. That endpoint is **not published, can change without notice, and
> must be discovered from your live session** — this tool never hardcodes or
> invents it. If a release breaks fetching, re-run discovery and update config.

This is for **internal QA against accounts you are authorized to use**, via a QA
user's normal browser login (IMS SSO + MFA). No Adobe Developer Console / service
API credentials are required or used.

---

## How it works

1. **Auth** — A Playwright *persistent browser context* lets the QA user log in
   by hand once through SSO/MFA. The session is saved to disk and reused.
2. **Credential lift** — A request listener captures, from a live authenticated
   request, the headers the internal endpoint needs: `Authorization` (Bearer IMS
   token), `x-api-key`, `x-gw-ims-org-id`, `x-sandbox-name`, plus the host.
3. **Fetch** — For each journey id, a plain HTTP GET to the configured internal
   definition endpoint using the lifted headers (no canvas render per journey).
   - **Fallback** — If header replay fails (cookie-bound / CSRF), drive the UI
     and intercept the definition response. Selected by `mode` in config.
4. **Normalize + Validate** — Raw JSON → stable internal model → checked against
   a structured spec (JSON Schema + business rules). *(Built after discovery.)*

The token is held **in memory only** and is **never logged or written to disk**.
All logging passes through a redactor.

---

## Quick start — one command from URL + document

Once you've logged in once (`npm run auth`), validate a journey straight from its
canvas URL and a requirements doc:

```bash
npm run dev -- check \
  --url "https://experience.adobe.com/#/@tenant/sname:sandbox/journey-optimizer/journeys/journey/<uuid>" \
  --doc path/to/BRD.pdf \
  --save-spec
```

This: parses the journey id from the URL → fetches the full definition →
normalizes it → uses a **local Ollama model** to extract a structured spec from
the BRD/TSD (`.pdf`/`.docx`/`.md`/`.txt`) → validates → writes a report. Exit `0`
if all checks pass, `1` if any fail.

`--save-spec` writes the generated spec to `specs/journey-<id>.generated.yaml` so
you can review/edit it. **Review LLM-extracted specs** — they can miss or
over-assert. For a review-first flow, run `extract-spec` (generate only), edit
the file, then `validate --spec <file>`.

> The LLM runs against Ollama (`config.yaml` → `llm.model`, default
> `gemma4:31b-cloud`). For fully-offline extraction set it to a local model like
> `qwen2.5:7b`. The journey's structure is sent to the model as grounding so it
> uses real activity ids/paths; with a cloud model that data leaves your machine.

---

## Setup

Requires Node ≥ 20, and [Ollama](https://ollama.com) running for `check` /
`extract-spec` (`ollama serve`; pull a model, e.g. `ollama pull qwen2.5:7b`).

```bash
npm install
npx playwright install chromium
cp config.example.yaml config.yaml   # then edit (see below)
```

### Configure

Open `config.yaml`. Values marked `<<< FILL IN AFTER DISCOVERY >>>` are
placeholders — the real ones come from running discovery (next section). Before
discovery you only need:

- `uiBaseUrl` — usually `https://experience.adobe.com`.
- `journeysAppPath` — the route to your journeys list. Set the org tenant and
  sandbox segments. If unsure, leave it and just navigate manually after the
  browser opens.
- `headers.sandboxName` — your sandbox (e.g. `prod`). Optional; it's also lifted
  live during capture.

No secrets go in config. The bearer token is always lifted live.

---

## 1. One-time login

```bash
npm run auth
# or: npx ajo-qa auth
```

A browser opens at the AJO journeys app. Complete SSO + MFA. When AJO has fully
loaded, return to the terminal and press **ENTER** to save the session. Later
commands reuse it until it expires (you'll be prompted to re-auth on 401/403).

---

## 2. Run discovery (do this before fetch/validate)

```bash
npm run discover
# or: npx ajo-qa discover
```

A browser opens on your saved session. **Open exactly one journey** so the canvas
fetches its full definition. The terminal logs every journey-related response:

```
[DEF?] GET    200       48213  https://<host>/<path>/<journeyId>  keys=[id,name,nodes,transitions,...]
       GET    200         812  https://<host>/<path>/journeys     keys=[results,_page,...]
```

- Rows flagged **`[DEF?]`** are candidate full-definition endpoints (large body
  and/or definition-shaped keys like `nodes` / `transitions` / `activities`).
- The small metadata response is the public list API — *not* what you want.

A full JSON log (headers redacted) is written to `captures/discovery-<timestamp>.json`.

### Then update config from what you found

1. Set `apiBaseUrl` to the **host** of the `[DEF?]` row (e.g. `https://journey.adobe.io`).
2. Set `definitionEndpointPattern` to its **path**, replacing the journey id with
   the literal `{journeyId}` placeholder, e.g. `/journey-authoring/v1/journeys/{journeyId}`.
3. Set `listEndpointPattern` to the metadata-list row's path.
4. Save a copy of one real definition response — it becomes the fixture the
   normalize/validate layer is built against.

> The exact endpoint, host, and JSON shape are intentionally **not** assumed by
> this tool. Discovery is how you pin them down for your tenant/region.

---

## Authoring a validation spec

Specs are structured YAML/JSON authored by QA from the BRD/TSD — the tool does
**not** parse prose docs. The schema is [`specs/spec.schema.json`](specs/spec.schema.json)
and a worked example against the captured journey is
[`specs/journey-e5d79786.example.yaml`](specs/journey-e5d79786.example.yaml).

A spec targets one journey and declares `expect`:

```yaml
journeyId: "e5d79786-22af-4678-af17-77c7d5f5b14f"
name: "Product Launch — opted-in, city-matched email"
expect:
  name: "Product Launch Journey_InternAutomation"   # optional exact-match
  state: "updated"
  entryTrigger: { kind: event }                     # event | segment
  sequence: [ segmentTrigger, condition, condition, condition, message, end ]
  sequenceMode: contains                            # contains (subsequence) | exact
  counts: { message: 1, condition: 3 }              # per activity-type counts
  rules:
    - id: single-email-send
      path: "activities[?(type=message)].send.channel"
      equals: "email"
    - id: open-tracking-on
      path: "activities[?(type=message)].send.openTracking"
      equals: true
    - id: opted-in-branch
      path: "byId.<conditionId>.branches[0].functionName"
      equals: "inSegment"
    - id: city-check
      path: "byId.<conditionId>.branches[0].expression"
      matches: "launchRegion\\.city"                # regex
```

### Rule paths

Rules use dotted paths into the **normalized model** (not raw AJO JSON), with:

- `key.subkey` — object navigation
- `[n]` — array index, e.g. `activities[0].type`
- `[?(key=value)]` — filter array elements, e.g. `activities[?(type=message)]`
- `byId.<stepUid>...` — direct activity lookup by step uid

Assertions per rule (pick one): `equals`, `in: [...]`, `matches: "<regex>"`,
`exists: true|false`.

The normalized model fields: `id`, `name`, `state`, `version`, `sandboxName`,
`entryTrigger.{kind,refId,refName,batchType}`, `initialStep`, `activities[]` and
`byId.<id>` where each activity has `{id, type, name, rawNodeType, next[],
branches[], send{channel,messageId,surfaceId,category,clickTracking,openTracking},
wait{durationSeconds,rawDuration}}`. Activity `type` is one of `start, event,
segmentTrigger, condition, wait, message, customAction, end, unknown`.

> **Field mappings are configurable.** Raw AJO `nodeType` → internal type is the
> `nodeTypeMap` in [src/normalize.ts](src/normalize.ts). Wait-node fields are
> defensive guesses (no wait node was in the sample) — adjust once you capture a
> journey containing one.

---

## CLI

| Command | Status | Description |
|---|---|---|
| `ajo-qa auth` | ✅ | Interactive one-time SSO/MFA login; saves session. |
| `ajo-qa discover` | ✅ | Open one journey; log journey-related requests to find the definition endpoint. |
| `ajo-qa fetch --journey-id <id>` | ✅ | Fetch full definition via replay (UI fallback via `mode: ui`); saves to `captures/`. |
| `ajo-qa validate --spec <path> [--journey-id <id>] [--no-cache]` | ✅ | Normalize + validate against a spec; writes report. |
| `ajo-qa report --file <report.json>` | ✅ | Re-render a saved report JSON. |
| `ajo-qa check --url <url> --doc <file> [--save-spec]` | ✅ | One-shot: URL + doc → fetch → LLM-extract spec → validate. |
| `ajo-qa extract-spec --url <url> --doc <file>` | ✅ | Generate + save a spec from a doc WITHOUT validating (review-first). |

Run via `npm run <cmd> -- <args>` or `npx tsx src/cli.ts <cmd> <args>` (no build
needed). After `npm run build`, `npx ajo-qa <cmd>` works too.

`validate` reads a cached definition from `captures/` if present (use
`--no-cache` to force a live fetch). `--journey-id` defaults to the spec's
`journeyId`. Exit code is `0` when all checks pass, `1` on failure, `3` if the
session token expired (re-run `auth`).

Global: `-c, --config <path>` (default `config.yaml`). Set `AJO_DEBUG=1` for
verbose logs.

`fetch --all` is not yet wired (needs the list endpoint paginated); use
`--journey-id` per journey for now.

---

## Security notes

- **The bearer token is never logged or persisted.** Logging is redacted; the
  captured-credentials debug file masks the token and api-key.
- `.auth/` (the browser profile + storageState) holds your live session — it is
  **gitignored** and must be treated as sensitive. Don't commit or share it.
- `captures/` may contain real journey data — gitignored.
- No secrets belong in `config.yaml`.

---

## Project layout

```
src/
  cli.ts          # commander CLI entry (discover/auth/fetch/validate/report)
  config.ts       # config loader (yaml/json/env), endpoint resolution
  logger.ts       # logging + mandatory token redaction
  auth.ts         # persistent-context session + interactive login
  capture.ts      # credential lift (Authorization, x-api-key, org, sandbox)
  discover.ts     # DISCOVERY MODE — log journey requests, find the endpoint
  fetch.ts        # header-replay fetch + UI-intercept fallback
  journeyUrl.ts   # parse journey id (+ tenant/sandbox) from a canvas URL
  document.ts     # extract text from pdf/docx/md/txt BRD/TSD docs
  extract.ts      # Ollama spec extraction (grounded on the live journey)
  model.ts        # stable internal journey model (the validation contract)
  normalize.ts    # raw AJO journeyVersions -> internal model
  validate.ts     # spec schema-check + path resolver + rule/sequence/count eval
  report.ts       # JSON report + readable console/file summary
  *.test.ts       # vitest unit tests (run: npm test)
  __fixtures__/   # real captured journey used as the test fixture
specs/
  spec.schema.json                 # JSON Schema for QA expectation specs
  journey-e5d79786.example.yaml     # worked example against the captured journey
config.example.yaml
```

## Tests

```bash
npm test          # vitest run (normalize + validate against the real fixture)
```
