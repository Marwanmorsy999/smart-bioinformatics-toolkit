# M7.21.1 — Secure Assistant Chat and Scientific Tool Execution

Local development only. No deployment, push, merge, remote D1 mutation, secret change or
provider activation was performed. All Wrangler work used `--local` with a disposable
`--persist-to D:\DevCache\Temp\m7211-sec-state`. No secret value is reproduced here.

## 1. Exact base commit and final commit hashes

- **Base commit (verified before work):** `a2306cad2a1c207ce50d6fb747b0acc043b4a89c`
- **Branch:** `implementation/m7-21-1-assistant-tool-security`
- **Final implementation commit:** `ce4007f539f7c18aea6f3f73d973eac7616ba2c2`
  (`fix(m7-21-1): gate assistant chat and authorize stored-result tools`) — contains all code,
  tests and this report. A follow-up docs-only commit records this hash verbatim; because a
  commit cannot contain its own hash, verify the delivery HEAD with `git rev-parse HEAD`.
- **Reference worktrees** (`m721-ai-orchestration`, `m720-integration`, `m720-audit-review`,
  `m716b-ownership`, `m7181-security`) were read-only and untouched.

## 2. Complete route → tool → data access map

| Route (Worker `ROUTES`) | Handler | Tool / capability reached | Data source | Auth gate before this change | Gap / fix in M7.21.1 |
|---|---|---|---|---|---|
| `POST /api/assistant/chat` | `assistant/index.js::onChat` | `runToolLoop` → `executeTool`: `sequence-stats.*`, `protein.validate/annotate/get_result/get_domain_details`, `microbiome.validate/annotate/run/get_result` | AI D1 (`protein_runs`, `microbiome_runs`), provider APIs | **none** (model/config check only) | **P1 closed.** Verify human principal first (`createVerifiedToolContext`); pass frozen server context into every tool; no provider call before auth; tool-level owner gate added. |
| `GET /api/assistant/status` | `assistant/index.js::onStatus` | `adapter.models()` live 9Router discovery | provider `/v1/models` | none | Anonymous callers now receive a deterministic 200 `no_enabled_llm_provider` payload; zero outbound discovery. Verified humans keep live status. |
| `POST /api/assistant/interpret` | `assistant/research.js::onInterpret` | `loadInterpretationResult` → `authorizeMicrobiomeAccess` → `handleResult` | `microbiome_run_ownership`, `microbiome_runs.result_json` | M7.16B owner gate, but anonymous 403-vs-401 existence oracle (M-1) | Oracle normalized: anonymous/operator-only private-run probes get uniform 401; literal demo id and authenticated 403 unchanged. |
| `POST /api/assistant/questions` | `research.js::onQuestion` | deterministic answer + optional owner-scoped context | `projects`, `datasets`, `workspace_runs` | `requireHumanForQuestion` | Unchanged; already correct. |
| `GET /api/assistant/context` | `research.js::onContext` | `loadResearchContext` | workspace tables | session/owner scoped | Unchanged. |
| `POST /api/assistant/plans` | `research.js::onPlan` | deterministic plan | same | human + owner scoped | Unchanged. |
| `GET /api/assistant/identity` | `research.js::onIdentity` | opaque localStorage namespace | verified session only | optional (anonymous gets opaque anonymous payload) | Unchanged; no private data. |
| `GET /api/assistant/orchestration/status` | `orchestration.js::onOrchestrationStatus` | labelled model client status only | none | none | Unchanged; safe and deterministic with provider disabled. |
| `POST /api/assistant/orchestration/reason` | `orchestration.js::onOrchestrationReason` | `boundedResultObservations` → `loadInterpretationResult`; tool catalog validation | owner-scoped workspace context + M7.16B result gate | `requireHuman` + owner scoping | Unchanged; benefits from the interpret oracle fix. |
| `GET /api/providers`, `/api/providers/:id`, `.../capabilities`, `.../limits` | `providers/index.js`, `providers/[id]/*` | `healthCheck`, `getCapabilities`, `getLimits` live discovery | provider HTTP APIs | none (public by design) | Anonymous view now static: no live fetch, no health errors, `discovered_at`, `source`, limits; verified humans keep full discovery. |
| `GET /api/providers/usage` | `providers/usage.js` | governor status + `governor_alerts` | D1 governor tables | none | Anonymous view now omits status/alerts entirely; no D1/governor access. |
| `POST /api/providers/chat`, `/plan`, `/consent`, `/jobs` | `providers/chat.js`, `plan.js`, `consent.js`, `jobs/index.js` | 9Router/Galaxy egress | provider APIs + D1 consent | `requireHumanPrincipal` + governor + consent + owner | Unchanged; already correct. |
| `GET/POST /api/providers/jobs/:id`, `/artifacts`, `/cancel`; `/api/providers/galaxy/*` | `providers/jobs/*`, `galaxy-artifacts/*` | provider status/artifacts | provider APIs | `requirePrincipal` (human **or** operator) + ownership; some lack `requireEnabled` | Unchanged. **Residual risk** documented in §10 (credentialed operator when a flag is enabled). |
| `GET/POST /api/ai/workflows/microbiome/result`, `/status`, `/advance`, `/artifact`, `/dataset-detail` | `ai/workflows/microbiome/*` → `guardRunRequest`/`authorizeRunAccess` | stored microbiome result | `microbiome_runs`, ownership rows | M7.16B / M7.16C owner gate | Unchanged; already correct. |
| `GET /api/ai/workflows/protein/result`, `/status`, `/domains`, `POST /annotate`, `/plan` | `protein/workflow.js::handleResult/handleStatus/handleDomains/handleAnnotate` | stored protein results by `run_id` or MD5 dedupe | `protein_runs.result_json` | **none on the HTTP surface** | Assistant tools now authorize BEFORE calling these readers and disable MD5 dedupe from chat (`skipStoredDedupe`). Direct HTTP endpoints remain a **residual risk** outside the assistant scope (§10). |
| `GET /api/ai/runs/:id`, `/recovery`, `/report`, `/provenance`, `/api/ai/plans/:id`, `/approve`, `/api/ai/jobs/:id/report` | `ai/run_ownership.js` gates | legacy stored runs/plans | jobs/plans/datasets/ownership | owner-scoped, uniform anonymous 401 | Unchanged. |
| `POST /api/ai/jobs/:id/result` | `ai/jobs/[id]/result.js` | agent result write | jobs | operator token only | Unchanged. |
| `POST /api/ai/workflows/phylo/run` | `ai/workflows/phylo/run.js` | Galaxy capability discovery + job submit | Galaxy | no explicit flag/auth gate; fails closed while flag off | Unchanged. **Residual risk** (§10). |
| `GET /api/tools`, `/api/tools/catalog`, `/api/auth/*`, `/api/workspace/*` | respective handlers | catalog / Better Auth / workspace | static/D1 | existing per-handler gates | Unchanged. |

Tools reachable from the chat allowlist, individually verified:

| Tool | Reader | Authorization added |
|---|---|---|
| `microbiome.get_result` | `SQL.getMicrobiomeRunByPublicId` (`microbiome_runs.result_json`) | `authorizeStoredResultAccess(kind="microbiome")` reuses `authorizeMicrobiomeAccess` (M7.16B); public demo only with stored `is_demo=1` row; result table read **after** grant. |
| `protein.get_result` | `SQL.getProteinRunByPublicId` (`protein_runs.result_json`) | `authorizeStoredResultAccess(kind="protein")` uses `authorizeRunAccess` (job→plan→request→project/dataset owner); demo/operator rows denied; result read after grant. |
| `protein.get_domain_details` | `handleDomains` → same protein run row | Same protein gate before `handleDomains`; no result read on denial. |
| `protein.annotate` | `handleAnnotate` MD5 dedupe of stored runs | Chat passes `skipStoredDedupe: true`, so a stored result can never be replayed into chat by MD5. |
| `microbiome.validate/annotate/run`, `protein.validate`, `sequence-stats.*` | live/public input validation or plan review; **no private stored-result read** | No stored-result gate needed; unchanged behavior. |

## 3. Authentication and ownership changes

| File | Change |
|---|---|
| `functions/api/assistant/_tool-security.js` **(new)** | Server-created `Object.freeze` context registered in a `WeakSet`; `createVerifiedToolContext` (human session only, 503 on unconfigured auth, 401 otherwise); independent `authorizeStoredResultAccess` that re-verifies the session via authoritative owner gates, ignores all caller-supplied identity, and returns neutral denials. |
| `functions/api/assistant/index.js` | `onChat` gates auth **before** body parse/model call, passes the frozen context through `runToolLoop` into `executeTool`, and accepts an offline `deps.adapterFactory` (labelled test double only). `onStatus` no longer performs anonymous live discovery. |
| `functions/api/assistant/microbiome-tools.js` | `microbiome.get_result` authorizes before the result-table read and uses the authorized context env for the read. |
| `functions/api/assistant/protein-tools.js` | `protein.get_result`/`get_domain_details` authorize before reading; `protein.annotate` sets `skipStoredDedupe`; reads use the authorized context env. |
| `functions/api/protein/workflow.js` | `handleAnnotate` honours `options.skipStoredDedupe`; HTTP page behavior unchanged. |
| `functions/api/assistant/_result-access.js` | Narrow 403→401 normalization for anonymous private-run probes; literal demo id and authenticated callers unchanged. |
| `functions/api/providers/_lib.js`, `index.js`, `[id]/index.js`, `[id]/capabilities.js`, `[id]/limits.js`, `usage.js` | `isPublicProviderViewer`, `publicProviderEntry`, `PUBLIC_PROVIDER_NOTICE`; anonymous callers get static capability metadata and zero live discovery / no governor data. |
| Tests (8 existing files updated) | Real human sessions attached to chat/tool tests; existence-oracle expectation corrected; binding-swap assertions added. |

No configuration file was changed: every provider flag remains as committed, including
`NINEROUTER_ENABLED=false` locally and no provider secret activation.

## 4. Private-result denial evidence (verbatim)

Anonymous `POST /api/assistant/chat` (`message: "read job_a111111111111111"`, no cookie/token):

```json
{"error":"A verified human session is required for AI chat; an operator token cannot access private results.","code":"sign_in_required","type":"assistant_provider_unavailable","reason":"sign_in_required","available":false,"generated":false,"execution_mode":"real"}
```

HTTP status `401`; no `reply` field; labelled model double recorded **0** `chat`/`models`
calls; recording `fetch` recorded **0** outbound requests (unit tests 1, 4, 5, 12).

Denied tool results (all callers without an authorized human context) are uniform and contain
no scientific content:

```json
{"ok":false,"tool_id":"protein.get_result","execution_state":"refused","error":{"code":"result_access_denied","message":"Access to this stored result was denied."}}
```

- Cross-owner `microbiome.get_result` / `protein.get_result` / `protein.get_domain_details`:
  `result_access_denied`; `assertNoSentinels` proves none of the four fixture sentinels
  (including `M7211_SYNTHETIC_PRIVATE_...`) appears in the result, the model context
  (`JSON.stringify(double.calls)`) or the final reply (tests 8–10).
- Direct tool execution without a verified context: all three readers denied (test 6).
- Cross-owner `/api/assistant/interpret` over real HTTP: `403 {"error":"You do not have access to this result.","code":"no_access"}` with no synthetic value.

## 5. Owner-access evidence

- Unit test 7: verified owner session + trusted context reads the genuine seeded rows:
  `microbiome.get_result.output.result.synthetic_marker === "M7211_SYNTHETIC_PRIVATE_MICROBIOME_SENTINEL_4c1d"`,
  `protein.get_result.output.result.synthetic_marker === "M7211_SYNTHETIC_PRIVATE_PROTEIN_SENTINEL_8b2e"`,
  and `protein.get_domain_details` returns the stored domain accession.
- E2E (real HTTP, real cookie, real local D1): `POST /api/assistant/interpret` → `200` with
  `"asv.sample_count"` and the synthetic value `71337`; the same request from the other
  researcher → `403 no_access` with neither field nor value.
- Public demo: with the stored `is_demo=1` ownership row, `microbiome.get_result` for
  `job_a8817e35d7534d98` returns only the labelled public demo fixture; with `is_demo=0`
  the same literal id is denied and no result read occurs (test 15).

## 6. Tool-level authorization tests (names and counts)

New file `tests/m7_21_1_assistant_tool_security.test.mjs` — **20 tests, 20 pass / 0 fail**:

1. anonymous chat (401, 0 model calls, 0 outbound)
2. authenticated owner chat (labelled double reply)
3. cross-owner model-requested result tool (denial, no sentinel in context/reply)
4. operator-token-only chat (401)
5. expired session (401)
6. anonymous direct tool execution (3 tools denied)
7. owner direct tool execution (3 tools authorized)
8. cross-owner microbiome retrieval + zero result-table reads
9. cross-owner protein retrieval + zero result-table reads
10. model-requested denial containment in context and reply
11. authorization precedes every result-table read (DB instrumentation)
12. zero model calls before authorization
13. provider-disabled 503 truthful response
14. zero outbound requests with provider disabled
15. public demo boundaries (is_demo row required; demo ≠ protein)
16. anonymous run-existence oracle parity
17. provider-discovery disclosure limits
18. client-supplied identity fields ignored / context frozen
19. forged context objects rejected
20. chat annotate cannot replay a stored result by MD5

E2E file `tests/m7_21_1_assistant_tool_security.e2e.mjs` — **12 PASS / 0 FAIL** over real
HTTP sessions and a freshly migrated disposable local D1.

## 7. Existence-oracle correction evidence

Before: anonymous `/api/assistant/interpret` gave `401` for an existing private run and `403`
for an unknown id. After, with two real anonymous HTTP probes against the local Worker:

```
private  job_a111111111111111 → 401 {"error":"A verified human session is required; an operator token cannot access a private result.","code":"sign_in_required","access":"private"}
unknown  job_ffffffffffffffff → 401 (byte-identical body)
```

Unit test 16 asserts byte equality; e2e asserts equality plus absence of the synthetic
sample-count value. The literal public demo id keeps the gate's original response, and
authenticated cross-user probes keep `403 no_access` (documented L-1 residual).

## 8. Provider-discovery changes

An anonymous caller to `/api/providers`, `/api/providers/:id`, `/:id/capabilities`, `/:id/limits`
and `/usage` now receives only: static provider ids, static flag values, empty tool/operation
lists, `discovery_mode: "unavailable"`, `discovery_performed: false` and a public notice.
Removed from the anonymous view: live health status/error strings, `discovered_at`, `source`
URLs, executable tool lists, provider limits, governor status and `governor_alerts`.
No `fetch` call occurs (unit test 17 and e2e both assert a zero-length outbound record).
The registry, all adapters and the verified-human live discovery path are intact; no provider
flag or secret was changed, and 9Router stays disabled locally.

## 9. Exact test counts

| Suite | Command | Result |
|---|---|---|
| Full unit suite (includes the 20 new tests) | `npm test` (`node --test tests/*.test.mjs`) | **1249 pass / 0 fail / 0 skip / 0 cancelled** (1249 total, 21.8 s) |
| New security unit file | `node --test tests/m7_21_1_assistant_tool_security.test.mjs` | **20 pass / 0 fail / 0 skip** |
| New e2e with real sessions + real local D1 | `node tests/m7_21_1_assistant_tool_security.e2e.mjs` | **12 PASS / 0 FAIL** |
| Pre-change baseline after code edits, before updating legacy tests | `npm test` | 1200 pass / 29 fail (all 29 were expected contract updates, since fixed) |

## 10. Confirmation of zero external requests and no provider activation

- Every new unit test uses a labelled test double or an env-level `FETCH_IMPL` that records
  and then throws `OUTBOUND_FETCH_FORBIDDEN`; assertions confirm `records.length === 0` for
  anonymous chat, operator-only chat, expired sessions, disabled providers, denied tools and
  anonymous provider discovery.
- The e2e Worker ran with `wrangler dev --local --config wrangler.local.toml --persist-to
  D:\DevCache\Temp\m7211-sec-state --port 8899 --ip 127.0.0.1`. All migrations were applied
  with `wrangler d1 execute ... --local` against that disposable directory. Requests went only
  to `127.0.0.1:8899`.
- No provider was enabled or contacted: `NINEROUTER_ENABLED=false` in the e2e config,
  `no_enabled_llm_provider` returned for every authenticated chat, and no secret value was
  installed or printed. No scientific job was submitted.

**Honest residual risks (out of the assistant-scope fix, not silently claimed as fixed):**

1. The HTTP protein workflow endpoints (`/api/ai/workflows/protein/result`, `/status`,
   `/domains`, `/annotate`) still have no HTTP-level owner gate. The assistant path no longer
   uses them to disclose stored results (authorization first, dedupe disabled), but a direct
   anonymous HTTP call with a known `job_` id can still read `protein_runs` when that flag is
   enabled. Fixing that surface would require updating the large existing protein-workflow
   HTTP test suite and is recommended as a separate milestone.
2. `POST /api/ai/workflows/phylo/run` still relies on empty capability discovery (flag off)
   rather than an explicit auth/flag guard.
3. Operator-token provider job/artifact/cancel endpoints still accept `requirePrincipal`
   (human or operator) and some lack `requireEnabled`; this needs a credential and is unchanged.
4. Authenticated cross-user `403` vs `404` remains distinguishable (audit L-1), by design.
5. Chat `protein.annotate` now always computes fresh precomputed evidence instead of reusing
   a deduped stored run; it still writes an unowned run record (existing write side-effect),
   which therefore cannot be read back by any principal — fail closed.
