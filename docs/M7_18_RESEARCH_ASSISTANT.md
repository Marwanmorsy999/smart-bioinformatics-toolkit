# M7.18 — Project-aware research assistant

Local implementation only. No deploy, no push, no provider activation, no migration application, no Galaxy/9Router/smarts.bio call and no secret change was made. This branch adds a deterministic research workspace alongside (not in place of) the legacy S Bio Assistant.

## What was built

- `web-platform/functions/api/assistant/_research-context.js` — one owner-scoped, read-only context loader. It calls `deriveOwner` (server-verified human session first, operator token fallback), validates `proj_[0-9a-f]{16}`, reads only through `getProject` + `SQL.listDatasetsForProject` + `SQL.listRunsForProject`, and projects only `toProjectDto` / `toDatasetDto` / `toRunSummary`. No FASTA bytes, no storage-reference resolution, no secret, no owner digest and no raw row escapes. Cross-owner reads return 404.
- `web-platform/functions/api/assistant/research.js` — four deterministic handlers: question classification, plan proposal, stored-result interpretation and context access. It reuses `jsonResponse`, `errorResponse`, `readJsonBody`, `safeString`, `nowIso`, `requireMethod`, `classifyIntent`, `buildPlan`, `listCatalog()` and `handleResult` from the existing modules. It contains no second planner, no second catalog and no second chat backend.
- `web-platform/worker.js` — **the only shared-integration change**. Four imports, four `handlers` keys and four `ROUTES` entries were added immediately after `assistantStatus` / `assistantChat`. Existing keys, route order and semantics are unchanged; no `/api/**` path can fall through to assets.
- `web-platform/public/research-assistant.html`, `public/js/research-assistant.js`, `public/css/research-assistant.css` — an isolated research workspace page using `css/tokens.css`, `css/main.css` and `css/components.css`, with an added navigation item (the shared `js/nav.js` needed no change; it is generic).
- Tests under `web-platform/tests/` (`m7_18_*.test.mjs` plus a real-browser `m7_18_research_browser.e2e.mjs`).

The legacy assistant files (`public/assistant.html`, `public/js/assistant.js`, `public/js/assistant-context.js`, `functions/api/assistant/index.js`) were not modified.

## API contracts

All endpoints set `Cache-Control: no-store`, the standard security headers and same-origin CORS handling from `functions/api/ai/_lib.js`. Invalid method → `405` with `Allow`. Malformed/oversized body → `400`.

### `GET /api/assistant/context?project=proj_<16hex>`

200:
```json
{
  "access": "human_session | operator_token",
  "project": { "...toProjectDto fields..." },
  "datasets": ["...toDatasetDto..."],
  "runs": ["...toRunSummary..."],
  "provider": { "available": false, "reason": "no_enabled_llm_provider" },
  "generated_at": "...",
  "notice": "..."
}
```
400 invalid id; 404 when the project is not owned by the caller; 503 when authentication is unconfigured / D1 is unbound; 401 for anonymous requests with a configured operator token. No dataset bytes are returned.

### `POST /api/assistant/questions`

Body `{ question, project? }`, question ≤ 2000 chars. 200:
```json
{
  "deterministic": true,
  "question_kind": "group_comparison | taxa_association | sequence_comparison | protein_region | dataset_suitability | result_interpretation | general_method",
  "evidence": { "from_project": [], "from_dataset": [] },
  "wants": [],
  "missing_information": [],
  "clarifying_questions": [],
  "epistemic_note": "...",
  "generated_at": "..."
}
```
`evidence` contains **only** DTO fields actually present in the owner-scoped context. `wants` is researcher intent (“what you want to investigate”) and is never phrased as a dataset fact. If `project` is supplied it is loaded through `_research-context.js` and fails closed (400/401/503/404).

### `POST /api/assistant/plans`

Body `{ question, project, dataset?, result_run? }`. 200:
```json
{
  "deterministic": true,
  "execution": {
    "submitted": false,
    "requires_approval": true,
    "consent_required": false,
    "approval_through": "existing plan approval UI",
    "note": "..."
  },
  "objective": "...",
  "required_inputs": [],
  "preconditions": [],
  "steps": [{
    "id": "step_1", "tool_id": "...", "why": "...", "params": {}, "inputs": [],
    "expected_outputs": [], "dependencies": [], "availability": "...",
    "available": true, "external_egress": false, "consent_required": false
  }],
  "method_alternatives": [{ "method": "...", "difference": "...", "when_to_use": "..." }],
  "scientific_assumptions": [], "limitations": [], "clarifying_questions": [],
  "evidence_basis": { "project_id": "...", "dataset_id": null, "catalog_version": "..." },
  "generated_at": "..."
}
```
`classifyIntent` and `buildPlan` supply the intent/step skeleton; `listCatalog()` supplies tool ids, `scientific_purpose`/`description`, output names, dependencies, availability and egress destinations. No step is submitted. A missing dataset, an unowned dataset, or an unregistered `result_run` produces a clarifying question and leaves inputs unbound rather than inventing a binding. Where a capability is not executable here (local-only adapters, consent-gated BLAST, partial Galaxy phylogenetics), the real reason is stated in `method_alternatives` / `clarifying_questions` / `limitations`.

### `POST /api/assistant/interpret`

Body `{ run_id, question? }`. It fetches the genuine stored result by calling `handleResult(request, env)` from `functions/api/ai/workflows/microbiome/engine.js` with a synthetic `GET .../api/ai/workflows/microbiome/result?run_id=...` request. No fixture is read as if it were live and the result contract is not reimplemented. 200:
```json
{
  "deterministic": true, "run_id": "...", "status": "succeeded",
  "evidence": [{ "field": "...", "value": "...", "source": "..." }],
  "observations": [], "statistical_findings": [], "interpretations": [],
  "hypotheses": [], "limitations": [], "unavailable": [],
  "answer_scope": "...", "generated_at": "..."
}
```
A missing/unreadable run returns `status: "not_available"` with an honest `unavailable` entry (not a fabricated result). Where the stored result contains no p-value/test result, `statistical_findings` is empty, `unavailable[]` states that no test was run, and `answer_scope` limits the text to a stored artifact. Every evidence value is copied from fields actually present (for the genuine Moving Pictures run `job_a8817e35d7534d98`: `asv.sample_count` 34, `asv.feature_count` 702, `asv.total_assignable_reads` 134820, `alpha.samples[].shannon`, `pcoa.variance_explained`, `beta.metric`, `integrity.valid`, real taxonomy strings).

## Honesty model

- No LLM provider is enabled. `provider` is `{ available: false, reason: "no_enabled_llm_provider" }` everywhere, and the AI chat composer is disabled with the message “no authorized model provider”.
- The page only enables chat if a real `GET /api/assistant/status` reports `available: true`; it then uses the existing `/api/assistant/chat` SSE endpoint. An empty or failed stream produces an explicit “nothing was generated” message. No mock is ever presented as AI output.
- Suggested prompts call `/api/assistant/questions` or `/api/assistant/interpret` directly; they do not merely fill a disabled composer.
- Observations, interpretations and hypotheses are kept separate. No p-value, significance claim, citation, taxon or measurement is invented. Results are labelled stored artifacts, never fresh executions.
- Every plan has `submitted: false`, `requires_approval: true` and an `approval_through` pointer to the existing plan approval UI; external egress flags come from the real tool manifest and never grant consent.

## Browser-local conversation persistence (known limitation)

Conversations are stored in `localStorage` under `m718.researchAssistant.conversations.v1`. The sidebar states: **“Browser-local only — not server-stored; cleared by browser data. No cross-device recovery.”** There is no server conversation store, no cross-device sync and no claim of recovery after clearing site data. New / rename / delete / two-step delete confirmation / search / continue all operate on this local store only.

### Exact changes required for server-side persistence (report only — NOT implemented)

1. Migration `web-platform/migrations/0018_assistant_conversations.sql`:
   - `CREATE TABLE assistant_conversations (public_id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`
   - `CREATE TABLE assistant_messages (public_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL, created_at TEXT NOT NULL);`
   - `CREATE INDEX assistant_conversations_owner_idx ON assistant_conversations(owner, updated_at);`
   - `CREATE INDEX assistant_messages_conversation_idx ON assistant_messages(conversation_id, created_at);`
   - Add `SQL` + `SQL_META` entries in `functions/api/ai/_lib.js` so the metadata-driven fake D1 enforces the same `owner` predicates as real D1.
2. Endpoints under `functions/api/assistant/` (new files, reusing `deriveOwner` and `requireDb` from `functions/api/workspace/_lib.js`):
   - `GET /api/assistant/conversations` → list by `owner`, 401/503 fail-closed.
   - `POST /api/assistant/conversations` → create with server-generated id and server-derived owner.
   - `PATCH /api/assistant/conversations/:id` → rename, `WHERE public_id = ? AND owner = ?`.
   - `DELETE /api/assistant/conversations/:id` → delete messages then conversation in one owner-scoped transaction.
   - `POST /api/assistant/conversations/:id/messages` and `GET /api/assistant/conversations/:id/messages?after=<timestamp>` → bounded payload (≤2000 chars of user text), DTO projection only, owner checked through the parent conversation.
   - Add the corresponding `handlers` keys and `ROUTES` entries in `worker.js` before the catch-alls.
3. Frontend: replace `localStorage` reads/writes with these endpoints, keep an explicit “server-stored, owner-scoped” label only after a confirmed successful write, and retain an offline local-only fallback with its existing label. No cross-device claim before a server round-trip succeeds.

## Results Studio integration contract (later M7.17 change, not implemented here)

`microbiome-studio.html` lives on the M7.17 branch, so the link on this branch is deliberately labelled “M7.17 branch page — this link may be unavailable on this branch”. The later M7.17 change should add, from the studio result view, a plainly labelled link:

```
research-assistant.html?run_id=<run_id>&studio=microbiome#ask
```

The research page already accepts `?run_id=<id>` and calls `/api/assistant/interpret`, labelling the answer as a stored artifact. The `studio=microbiome` value is preserved for the return link `microbiome-studio.html?run_id=<id>`; this branch does not consume it beyond leaving it in the URL. **Caveat:** `/api/ai/workflows/microbiome/result` is currently a public read endpoint, so a known `run_id` can be read without owner scoping. Private runs would need owner-scoped reads in the existing result module (a shared change outside this milestone) before any private-run navigation should be advertised.

## Tests

From `web-platform/`:

```
node --test tests/m7_18_research_context.test.mjs
node --test tests/m7_18_research_questions.test.mjs
node --test tests/m7_18_research_plan.test.mjs
node --test tests/m7_18_research_interpret.test.mjs
node --test tests/*.test.mjs
node tests/m7_18_research_browser.e2e.mjs        # real Chromium, local static server only
```

Baseline before this change: `1063` tests, `1063` pass, `0` fail. After this change: `1083` tests, `1083` pass, `0` fail (`20` new M7.18 unit tests). The real-browser E2E passed at 1440/980/390 px with no console errors, no external requests and no horizontal overflow. It serves only local static files and intercepts every API call with responses explicitly labelled `TEST DOUBLE`; those responses prove UI wiring only, never real AI output or a real server result.

Two real defects were found and fixed while testing the new page: the suggested-action container lacked its `id` (which broke controller initialisation), and a researcher-renamed conversation title was overwritten by the first later message. Both are covered by the browser E2E regression assertions.
