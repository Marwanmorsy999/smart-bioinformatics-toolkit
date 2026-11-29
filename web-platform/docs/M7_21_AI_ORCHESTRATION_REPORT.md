# M7.21 — Project-Aware AI Research Orchestration Core (Implementation Report)

Branch: `implementation/m7-21-ai-orchestration-core` (worktree only; no merge, no deploy).
Date: 2026-11-29.

## 1. Scope and honesty statement

**No real LLM provider was contacted, enabled, configured or tested.** No provider
is enabled in the default/local configuration used for this milestone (a pre-existing
`NINEROUTER_ENABLED = "true"` line exists in `wrangler.toml` staging config, but no
flag, secret or remote configuration was changed by this work). No secret, base URL,
paid request or private dataset was touched. Every model-shaped response in the test
suite came from an explicitly labelled **OFFLINE TEST DOUBLE** (`TEST DOUBLE — not a
real AI model; offline fixture only`, `test_double: true`) injected through
`deps.adapterFactory`. Production code contains no canned response and no fallback
"AI answer".

The implementation adds a genuine orchestration *path* on top of the existing
architecture; it does not create a second auth system, planner, provider registry,
tool catalog or approval mechanism.

## 2. Architecture actually implemented

| Concern | Reused existing component | New additive seam |
| --- | --- | --- |
| Human identity | `requireHumanPrincipal`, `authErrorResponse` via `functions/api/auth/_lib.js` | `requireHuman()` in `orchestration.js` (401 anonymous, 503 auth-unconfigured, never operator) |
| Project context | `loadResearchContext(request, env, {projectId, owner})`, `isValidProjectId` | `buildModelContext()` projects an allowlisted, ≤6000-char view |
| Stored result | `loadInterpretationResult` | `boundedResultObservations()` keeps only bounded scalars |
| Planning | `buildPlan`, `DETERMINISTIC_PROVIDER` | cross-check of model intents against deterministic tool mapping |
| Tool catalog | `listCatalog`, `getCatalogEntry`, `TOOL_CATALOG_VERSION` | `assembleValidatedPlan()` checks ids, params, enum values, availability |
| Provider | `getRegistry`, `requireEnabled`, `getGovernor`, `rateLimit`, `writeAudit`, ninerouter `submitJob(OPERATIONS.PLAN, …)` | `createOrchestrationModelClient(env, deps)` wraps them without a second HTTP implementation |
| Error/telemetry | `classifyError` semantics, `redactDiagnosticText` | `classifyOrchestrationError`, best-effort redacted audit event |
| Approval | existing `/api/ai/plans/:id/approve` and `ai.html#plan-panel` | handoff metadata only; no call, no consent, no submission |

### 2.1 Structured response contract

`functions/api/assistant/_orchestration-contract.js` defines a closed JSON schema and
a pure `validateOrchestrationResponse(raw)` returning
`{valid, value, errors}`. All ten distilled fields are required
(`explanation`, `clarifying_questions`, `dataset_observations`, `proposed_steps`,
`required_inputs`, `tool_recommendations`, `limitations`, `expected_outputs`,
`sources_evidence`, `status`). Unknown top-level or nested keys, over-cap arrays,
over-length strings, non-scalar params and non-object roots are rejected. A model
`"ready"` status is normalized to `"incomplete"`; no model can declare executable
readiness, approval or execution.

### 2.2 Provider-disabled behaviour (verified)

- `GET /api/assistant/orchestration/status` → `200` with
  `available:false`, `reason:"no_enabled_llm_provider"`, `enabled:false`,
  `configured:false`, `provider:"ninerouter"`, `generated:false`,
  `type:"assistant_provider_unavailable"`, and the notice about no authorized
  model provider. **Zero outbound calls** (fetch stub records zero attempts).
- `POST /api/assistant/orchestration/reason` while disabled → `503`, typed
  `assistant_provider_unavailable`, `generated:false`, `generated_section:null`.
  `app_state` still carries deterministic, owner-scoped context, validation and a
  conservative catalog-backed plan (`executable:false`, `submitted:false`). No
  generated explanation is present.
- The UI hides the "model-generated" card entirely while disabled.

### 2.3 Science guardrails

- Association/comparative-abundance wording (`hasAssociationIntent` or
  `classifyQuestion === "taxa_association"`) blocks every BLAST/taxonomy proposal and
  returns `status:"blocked"` with an honest explanation that a per-feature abundance
  table, sample metadata and a defined outcome are required and no registered
  association tool exists.
- Genuine explicit identification wording may keep `ncbi.blastn` as a proposal only,
  flagged `external_egress:true`, `consent_required:true`,
  `requires_separate_consent:true`, `executable:false`.
- Unknown tools are dropped (`rejected_tools[].reason === "not_in_catalog"`);
  unknown/out-of-enum params are stripped (`rejected_params`); missing required
  params/inputs mark the step `incomplete`. No value is invented.
- `sources_evidence` refs must match ids/APIs actually supplied in the context;
  ungrounded observations are withheld from the generated section.

### 2.4 Product experience

The existing `public/research-assistant.html` gained an **AI Research Orchestration**
panel (same design tokens/classes, responsive at 980px and 390px). It shows the
disabled banner, the structured plan, context sources, bounded project fields,
catalog-checked steps with missing prerequisites, and a link to the existing
approval UI (`ai.html#plan-panel`). No auto-submit, fake progress, fake success or
new auth UI. The M7.18 localStorage conversation key and persistence logic are
unchanged; orchestration results are not appended to conversations.

### 2.5 Provenance boundary (post-review fix)

`app_state.plan` now contains ONLY server/catalog/deterministic facts: status,
question kind, catalog-validated tool ids, enum/planner-authorised parameter values
(all other model-supplied values are withheld), catalog-declared expected outputs,
dependencies and limitations, schema-computed missing prerequisites, fixed server
notices and deterministic clarifications derived from `classifyQuestion` /
`hasAssociationIntent`. Rejections are recorded with deterministic reason codes
(`not_in_catalog`, `invalid_param`, `association_intent_blocks_identification`, …).
Every model-authored string — explanation, rationale, data required, model expected
outputs, assumptions, model missing prerequisites, model limitations, model
clarifications, model required inputs, recommendation rationale and evidence notes —
is confined to `generated` with `evidence_status:"unverified"`. The UI renders those
fields only in the unverified card; the deterministic card shows only catalog/server
facts. Tests use unique `MODEL_ONLY_SENTINEL_*` markers from the labelled offline
double and assert none appear anywhere in `JSON.stringify(app_state)` for successful
and blocked plans, plus a real-DOM assertion in `tests/m7_21_evidence.mjs`.

The 6000-character model-context bound is now enforced unconditionally: every
mutation is followed by a fresh `JSON.stringify`, optional sections are dropped in
order, and a final hard slice with an explicit `…[truncated]` marker guarantees
`chars === text.length <= 6000`. An oversized-catalog regression test locks this in.

## 3. Tests — exact counts

Command: `cd web-platform && npm test` (`node --test tests/*.test.mjs`).

| Run | Total | Pass | Fail |
| --- | ---: | ---: | ---: |
| Baseline before changes | 1159 | 1159 | 0 |
| First M7.21 implementation commit | 1217 | 1217 | 0 |
| Focused M7.21 suite after review fixes (`m7_21_contract`, `m7_21_orchestration`, `m7_21_ui`) | 70 | 70 | 0 |
| **Full suite after review fixes** | **1229** | **1229** | **0** |

Focused coverage includes: model adapter contract and injection; structured validation
(valid, malformed, unknown keys, over-cap, non-object, `"ready"`); status and reason
while disabled with zero fetch; provider auth/timeout/connection classification;
cross-owner 404 and two distinct human sessions; operator non-promotion; client
identity-field rejection; data minimization (no `size_bytes`, `storage_ref`,
`sha256`, digests, email, owner, bytes or raw rows in the serialized model context;
≤6000 chars); catalog/enum/required-parameter checks; association vs identification
intent; no fabricated tools; approval boundaries (`submitted:false`,
`requires_approval:true`, no `granted:true`, no submit/approve call in source);
provider-reported usage only; telemetry redaction; generated/app_state separation;
Worker route registration; UI honesty and unchanged localStorage persistence.

These tests do **not** validate real provider behaviour. All provider calls are
labelled offline doubles.

## 4. Screenshot evidence

Generated with real Chromium via `node tests/m7_21_evidence.mjs`, using `file://`
plus precomputed, honest payloads from the real handlers/helpers. The screenshots
show the disabled banner, hidden generated card, deterministic plan with a real
catalog tool, missing prerequisites, context sources and the approval-UI link.

- `evidence-m7-21/research-assistant-orchestration-1440x900.png`
- `evidence-m7-21/research-assistant-orchestration-390x844.png`

The generator asserts the exact disabled banner text, that the generated card is
hidden, that a `sequence-stats.profile` step is present, and that nothing was
submitted or approved.

## 5. Remaining requirements for a real authorized provider test

A real provider test is intentionally **not** performed here. Before one can be run,
the owner must:

1. Explicitly enable 9Router in a controlled environment and configure a real
   `NINEROUTER_BASE_URL`, `NINEROUTER_API_KEY`, `NINEROUTER_MODEL` and
   `NINEROUTER_TIMEOUT` through secrets (never in source or evidence).
2. Configure an operator-owned governor total for `ninerouter.requests` so
   `reserve` does not fail closed with `budget_unknown`.
3. Authorize the spend and supply a verified human session (no operator token) with
   an owned project containing genuine datasets.
4. Record the real provider's reported `usage` (no synthesized tokens), confirm
   `evidence_status:"unverified"` and confirm that no scientific measurement,
   citation or egress appears in the generated section.
5. Repeat the association-vs-identification cases against the real model and verify
   the guardrails still block BLAST/taxonomy for association questions.
6. Keep the same zero-execution assertions: no approve/submit/consent call may
   originate from these endpoints.

Until those steps are taken, the honest status remains "no authorized model
provider configured".
