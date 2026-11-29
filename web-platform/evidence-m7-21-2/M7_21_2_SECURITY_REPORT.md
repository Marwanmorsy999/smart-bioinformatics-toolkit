# M7.21.2 — Complete Scientific API Authorization Audit

Local development only. **No deployment, push, merge, remote D1 mutation, provider
flag activation or credential change was performed.** No provider was contacted:
all tests use labelled offline fakes and every recording `FETCH_IMPL` either
throws `OUTBOUND_FETCH_FORBIDDEN` or returns a clearly labelled OFFLINE stub.
No secret value is reproduced in this report.

- **Base commit:** `2e25a06b78737e1bc94bcbb6ab0a783560c8b910`
- **Branch:** `implementation/m7-21-2-scientific-api-security`
- **Final implementation commit:** see delivery message (a commit cannot contain its own hash).
- The M7.21.1 report (`evidence-m7-21-1/M7_21_1_SECURITY_REPORT.md`) §10 residual
  risks 1–3 were the starting point; the mission required auditing the *complete*
  `/api/**` scientific surface, not only those three items. Other worktrees were
  not touched.

## 1. Complete route → resource → access map

Every route registered in `worker.js::ROUTES` is classified below. "Unchanged"
means the existing gate was audited and found adequate; it does not mean the
route is unauthenticated.

### A. Routes that read private scientific data, trigger external execution or expose job/artifact data

| Route | Handler | Data source | Gate before this work | Decision in M7.21.2 |
|---|---|---|---|---|
| `GET /api/ai/workflows/protein/result` | `protein/workflow.js::handleResult` | `protein_runs.result_json` by `run_id`/`job_id` | **none** | **CHANGED.** HTTP boundary wraps the pure handler with `authorizeRunAccess(kind:"protein")`; metadata-only `getProteinRunPublicIdByJobId` resolves a provider `job_id` first. `demo` always denied. Neutral 401/403. |
| `GET /api/ai/workflows/protein/status` | `handleStatus` | `protein_runs` + live InterProScan status | **none** | **CHANGED.** Same gate before any row/read or provider poll. |
| `GET /api/ai/workflows/protein/domains` | `handleDomains` | stored protein annotation | **none** | **CHANGED.** Same gate before the stored result is read. |
| `POST /api/ai/workflows/protein/annotate` | `handleAnnotate` | EBI/UniProt + MD5 dedupe of stored runs + D1 persistence | **none** | **CHANGED.** HTTP boundary requires `requireHumanPrincipal` before body parse/provider egress; passes server-derived `owner` into the pure handler; dedupe is owner-authorized and cross-owner MD5 hits are skipped. |
| `POST /api/ai/workflows/protein/plan` | `handlePlan` | submitted input + public metadata discovery | none | **UNCHANGED (documented).** No stored private read, no job submission; only input validation and public capability metadata. Gating it would change an existing unauthenticated workflow for no security benefit. Test 10 proves zero stored reads/writes. |
| `POST /api/ai/workflows/phylo/run` | `phylo/run.js::onRequest` → `handlePhyloRun` | Galaxy discovery/upload/MAFFT/IQ-TREE + D1 | no explicit auth/flag gate; fail-closed only because the flag was off | **CHANGED.** Full ordered gate (method → verified human → `isEnabled` → D1/rate limit → strict approval → dataset ownership/consent → governor reserve → engine). A policy denial never reserves budget. `handlePhyloRun` remains pure for existing tests. |
| `GET /api/ai/workflows/phylo/tool` | `phylo/tool.js::onRequest` | arbitrary Galaxy tool/job schema probe | none | **CHANGED.** Human + `isEnabled("galaxy")` + `rateLimit` before URL construction or fetch. Disabled provider → 403, zero fetch. |
| `GET /api/ai/workflows/phylo/status` | `phylo/status.js` | plan/job metadata | `authorizePlanAccess` | Unchanged; already owner-scoped and neutral for anonymous probes. |
| `GET /api/providers/jobs/:id` | `providers/jobs/[id]/index.js` | `provider_jobs` + live provider status | `requirePrincipal` + raw string owner compare; some routes lacked `requireEnabled` | **CHANGED.** Shared `authorizeProviderJob` enforces strict owner-kind separation, neutral 404, and `requireEnabled` before any provider call. |
| `GET /api/providers/jobs/:id/artifacts` | `jobs/[id]/artifacts.js` | `provider_jobs` + live provider artifacts | same as above | **CHANGED.** Same shared gate. |
| `POST /api/providers/jobs/:id/cancel` | `jobs/[id]/cancel.js` | `provider_jobs` + provider cancel + governor | same as above | **CHANGED.** Same shared gate; body parse moved after authorization. |
| `POST /api/providers/jobs` | `providers/jobs/index.js` | D1 consent + governor + provider submit | human + consent + governor | **UNCHANGED (verified).** Consent IS the approval gate: a valid, owner/provider/dataset/hash-bound, unspent, unexpired single-use consent is mandatory; there is no separate `approved` flag to weaken. Test 31. |
| `GET /api/providers/galaxy/artifacts` | `galaxy-artifacts/artifacts.js` | `galaxy_artifacts` registry | operator token only; all rows returned | **CHANGED.** Rows filtered by authoritative dataset owner; bounded ≤100. |
| `GET /api/providers/galaxy/datasets/:id/metadata` | `.../datasets/[id]/metadata.js` | artifact row + live Galaxy metadata | operator token only; any artifact id accepted | **CHANGED.** `authorizeGalaxyArtifact` before `inspectDataset`. |
| `GET /api/providers/galaxy/datasets/:id/download` | `.../datasets/[id]/download.js` | artifact row + Galaxy bytes | operator token only; any artifact id accepted | **CHANGED.** `authorizeGalaxyArtifact` before `downloadDataset`, audit or response headers. |
| `POST /api/providers/galaxy/upload` | `galaxy-artifacts/upload.js` | D1 consent + Galaxy upload | human + `verifyConsent` + hash/size checks | Unchanged; already correct. |
| `POST /api/providers/chat`, `/plan`, `/consent` | `providers/*` | provider APIs + D1 consent | `requireHumanPrincipal` + governor | Unchanged; already correct. |
| `GET /api/providers/transfers`, `/budget`, `/emergency-stop` | `providers/*` | provider transfers, governor state | operator token (`requireOwner`) | Unchanged; operator-only by design. |
| `GET /api/providers`, `/:id`, `/:id/capabilities`, `/:id/limits`, `/usage` | `providers/*` | static catalog + (for humans) live discovery | static neutral anonymous view | Unchanged from M7.21.1; anonymous view performs zero live discovery and discloses no enabled state. |
| `POST /api/artifacts/upload-url`, `PUT /api/artifacts/upload`, `POST /api/artifacts/delete`, `GET /api/artifacts/:id/download-url` | `artifacts/*` | private R2 object store | `requirePrincipal` + owner/consent check at URL issuance | Unchanged; the owner/consent decision happens before the signed ticket exists. |
| `GET /api/artifacts/content` | `artifacts/content.js` | private R2 via signed ticket | signed short-lived download ticket only | Unchanged; ticket is issued only after the owner/consent gate above. No ticket → 403 with no object metadata. |
| `GET/POST /api/ai/workflows/microbiome/*` (plan, run, retry, resume-stages, continue-stages, status, advance, artifact, dataset-detail, result, submission-failures) | `ai/workflows/microbiome/*` | `microbiome_runs` + ownership index | `guardRunRequest` / `authorizeRunAccess`, demo read-only | Unchanged from M7.16B/C; already owner-scoped and approval-gated. |
| `/api/ai/workflows/microbiome/tool-schema`, `tool-search`, `import-schema`, `import-job`, `refresh-discovery` | `ai/workflows/microbiome/*` | public/local metadata + operator discovery | per-handler gates | Unchanged; no private stored-result read. |
| `GET /api/ai/runs/:id`, `/recovery`, `/report`, `/provenance`, `/api/ai/plans/:id`, `/approve`, `/api/ai/jobs/:id/report` | `ai/run_ownership.js` gates | jobs/plans/datasets/ownership | `authorizeRunAccess` / `authorizePlanAccess` | Unchanged; uniform anonymous 401, neutral cross-owner denial. |
| `POST /api/ai/jobs/:id/result` | `ai/jobs/[id]/result.js` | AI jobs result columns | operator token + claimed-job gate | Unchanged; write-only, not a private read surface. |
| `GET /api/ai/jobs`, `POST /api/ai/backend`, `GET /api/ai/requests` | `ai/jobs`, `ai/backend`, `ai/requests` | job queue/agent polling | operator token / per-handler gate | Unchanged. |
| `POST /api/blast/submit`, `GET /api/blast/status/:rid`, `GET /api/blast/results/:rid`, `GET /api/blast/history` | `blast/*` | NCBI BLAST + `blast_consents`/`blast_requests` | consent-token capability; RID bound by hash on resume | **UNCHANGED — documented residual (§6).** `blast_requests` has no owner column; a capability token/RID is the only proof, so a cross-user owner comparison is impossible without a migration. |
| Workspace routes (`/api/workspace/**`) | `workspace/*` | projects/datasets/workspace_runs | `deriveOwner` from operator token; owner-filtered SQL | Unchanged; already owner-scoped. |
| Assistant routes (`/api/assistant/**`) | `assistant/*`, `research.js`, `orchestration.js` | workspace context + stored results via owner gates | M7.21 verified-human context, frozen tool context, `authorizeStoredResultAccess` | Unchanged from M7.21.1; required regression tests still pass (tests 39, full suite). |
| Auth (`/api/auth/*`), tools catalog (`/api/tools`, `/catalog`), unknown `/api/**` | `worker.js` | static/config | config check / fail-closed 404 | Unchanged. |

### Reused primitives (no parallel auth framework)

- `auth/_lib.js`: `requireHumanPrincipal`, `requirePrincipal`, `isAuthUnconfigured`
  (via `authErrorResponse`), `operatorOwner`.
- `ai/run_ownership.js`: `authorizeRunAccess`, `hasApprovalFlag`, `approvalRequired`,
  `readBodyProbe`, `auditDecision`, `guardRunRequest`, `demoReadOnly`.
- `providers/_lib.js`: `requireEnabled`, `isEnabled`, `getRegistry`, `getGovernor`,
  `verifyOwnedDataset`, `rateLimit`, `requireOwner`.
- `galaxy-artifacts/_lib.js`: `verifyConsent`, `typedError`, `requireGalaxy`.
- `ai/_lib.js`: `SQL`, `SQL_META`, `getDb`, `getRow`, `jsonResponse`, `errorResponse`.

## 2. Confirmed gaps and root causes

| # | Gap (pre-fix) | Root cause | Fix |
|---|---|---|---|
| G1 | Direct anonymous HTTP reads of protein results/status/domains by a known `job_` id | Authorization existed only in the assistant tool layer; the Worker used unwrapped pure handlers | Wrap the handlers returned by `proteinHandlers()`; pure `handle*` functions untouched |
| G2 | `job_id` (provider id) protein lookups had no metadata-only id resolution for a gate | `findProteinRun` read result rows directly | New `SQL.getProteinRunPublicIdByJobId` + `SQL_META` entry; gate resolves the public id before any result read |
| G3 | Protein MD5 dedupe could replay another researcher's stored result | `handleAnnotate` deduped on `(MD5, route)` with no owner check on the HTTP path | Owner-aware dedupe in the pure handler (only when `options.owner` is set) and human gate at the HTTP boundary; assistant's `skipStoredDedupe` behavior unchanged |
| G4 | Phylo run/tool probe had no explicit auth, approval, consent, flag or governor gate | It relied on empty capability discovery while the flag was off | Ordered `onRequest` gate; pure engine untouched |
| G5 | Provider job status/artifacts/cancel accepted any `requirePrincipal` and compared owners as plain strings; some lacked `requireEnabled` | No kind separation; token-vs-session priority was never reconciled with stored owner kind | Shared `authorizeProviderJob`: `usr_`→human only, `owner_`→operator only, neutral 404, `requireEnabled` before provider calls |
| G6 | Galaxy artifact metadata/download/list accepted any artifact id with a valid operator token | Only the token was checked; the artifact→dataset→project ownership chain was never resolved | `authorizeGalaxyArtifact` + authoritative owner resolution; list filtered and bounded |
| G7 | Phylo UI never sent the approval checkbox state | Frontend omitted `approved`/`consent_granted` from the run body | Minimal `public/js/phylo.js` change sending the checkbox state verbatim |

Two existing fixtures encoded the *old* cross-kind behavior and were corrected to
the new secure contract (no production behavior was disabled):

- `tests/m7_2_failures_offline.test.mjs` — status monitoring of an `owner_` job was
  dispatched with a human cookie attached by the test helper; it now uses the
  operator token only (`callOperator`).
- `tests/galaxy_artifacts_failures.test.mjs` — cancel and three download cases on
  `owner_` jobs/datasets were dispatched with a human cookie that rebound the
  dataset owner; they now use operator-only dispatch (`callOperator`).

### Review follow-ups (non-blocking, applied in a separate commit)
- **F1:** phylo reservation moved after approval/dataset-ownership/consent so a
  policy denial never reserves budget (no leak / availability DoS). Tests 13,
  15–18 and 21 capture the governor and prove the invariant.
- **F2:** the Galaxy list now uses `GALAXY_ARTIFACT_SQL.listArtifactsForOwner`,
  applying the dataset/project owner predicate in D1 before `ORDER BY`/`LIMIT`;
  registered in `GALAXY_ARTIFACT_SQL_META` and modelled by both list-test fakes.
  Test 40 proves no cross-owned row is listed and the caller's own row survives a
  page preceded by 150 cross-owned rows.
- **F3:** §4 evidence wording tightened; reviewer N3 and the mixed-cookie/token
  observation documented in §6.
- **F4:** direct adapter/store call counters judged not cheap (static-imported
  constructors); §6 item 10 records the structural + zero-fetch-proxy proof.
- No security behavior was weakened and no new access was granted by these fixes.

## 3. Per-route authorization design

### Protein HTTP boundary
`proteinHandlers()` is the only boundary the Worker uses. Result/status/domains:
extract `run_id` or `job_id`; for a provider `job_id`, execute the new
metadata-only SQL `SELECT public_id FROM protein_runs WHERE provider_job_id = ?`
(registered in `SQL_META` so the fake D1 understands it); call
`authorizeRunAccess(request, env, publicId, {kind:"protein"})`; require
`access.allowed && !access.demo`; return `access.response` verbatim on denial.
The gate itself never reads `result_json`. Annotate: `requireHumanPrincipal`
before body parse or provider egress; `(owner, principalKind:"human")` passed to
the pure handler. Dedupe calls `authorizeRunAccess` with a human-only
`principalResolver` and requires `decision.owner === options.owner`; otherwise it
skips dedupe and computes fresh. Without `options.owner`, the pure handler's
behavior is byte-for-byte unchanged.

### Phylogenetics execution
`onRequest` order is security-critical and asserted by tests:
1. `requireMethod`;
2. `requireHumanPrincipal` (503 when auth is unconfigured, 401 anonymous/operator/expired) — zero adapter, fetch and private D1 reads;
3. `isEnabled(env,"galaxy")` → neutral 403 `provider_disabled` before `createAdapter`/`getCapabilities`;
4. D1 availability and `rateLimit` (the governor is deliberately NOT initialized yet);
5. cloned body probe: strict `hasApprovalFlag(payload)` → 400 `approval_required`; consent: stored `consent_id` re-verified with `verifyConsent` (owner, galaxy provider, dataset id + hash), otherwise strict `payload.consent_granted === true`; `verifyOwnedDataset` when `dataset_id` is supplied; both decisions audited with `auditDecision`; 400 `consent_required` on failure;
6. governor `initialize` + `reserve` only after every policy check passes (fail-closed; reservation consumed on success, released on engine failure). Review F1: policy denials at step 5 therefore never enter the reservation path — no leaked slot / availability DoS;
7. only then `handlePhyloRun`.

The operator workspace-indexing path inside `handlePhyloRun` is untouched; an
operator token alone can never pass step 2. `phylo/tool.js` applies human → flag →
rate limit before constructing any Galaxy URL.

### Provider jobs
`authorizeProviderJob` resolves `requirePrincipal`, reads `provider_jobs`, denies
unknown ids with a neutral 404 to authenticated callers, enforces kind separation
(`usr_`↔human, `owner_`↔operator derived from `operatorOwner(env.AI_AGENT_TOKEN)`),
then calls `requireEnabled` before any provider status/artifact/cancel call.
Ownership is checked *before* the flag check so a cross-owner probe cannot learn
the provider identity carried in `X-Provider`. Operator tokens are never promoted
to humans; a human session never authorizes an `owner_` job.

### Galaxy artifacts
`authorizeGalaxyArtifact` requires the operator token (`requireOwner`), derives
`operatorOwner(env.AI_AGENT_TOKEN)`, then resolves the authoritative owner from
`SQL.getDataset(row.dataset_id)` and, if a project is set, `SQL.getProjectOwnerById`.
Zero, ambiguous or conflicting owners fail closed. Metadata/download apply it
before `inspectDataset`/`downloadDataset`. Review F2: the list uses the new
metadata-only `GALAXY_ARTIFACT_SQL.listArtifactsForOwner` JOIN, which applies
`d.owner = ?` (and `p.owner = ?` when a project is referenced) in D1 BEFORE
`ORDER BY`/`LIMIT`; a caller's own rows can no longer be hidden by cross-owned
rows on an earlier page, and no per-row lookup is needed. The result stays
bounded at ≤100. Denials are neutral 404s with no artifact metadata, download
URL, audit row or provider call. The statement is registered in
`GALAXY_ARTIFACT_SQL_META`; the two fake D1s used by list tests model the JOIN.

### Provider submission approval
`/api/providers/jobs` has no separate `approved` flag by design: the single-use,
owner/provider/dataset/hash-bound consent record is the approval gate. Every
check (identity, flag, dataset ownership, consent owner/provider/dataset/
destination/grant/expiry/usage/scope/hash, atomic claim, governor reserve) runs
before provider egress. Unchanged.

## 4. Authorization evidence (exact test names)

File: `tests/m7_21_2_scientific_api_security.test.mjs` — 40 tests.

**Human owner / legitimate workflow**
- `2 verified human owner reads protein result/status/domains with the synthetic sentinel`
- `6 job_id resolves the public id by metadata-only SQL before the result read`
- `8 annotate: verified owner annotation persists an owner-bearing run`
- `13 phylo run human + approval + strict consent: allowed through the gated onRequest`
- `14 phylo run stored consent bound to an owned dataset and hash: allowed`
- `25 provider job routes: verified human owner -> 200 on all three`
- `28 provider job routes: correctly scoped operator owner -> 200`
- `33 galaxy artifacts: valid operator + owned dataset -> 200 on list/metadata/download`

**Operator owner (correctly scoped) and operator-only denials**
- `4 operator-token-only protein reads are denied on every route`
- `7 annotate: anonymous and operator-only denied before any provider fetch`
- `12 phylo run operator token only: 401 with zero adapter discovery, fetch and private D1 reads`
- `22 phylo tool probe: anonymous/operator/disabled denied with zero fetch; human enabled allowed`
- `26 provider job routes: operator token on a usr_ job -> neutral 404`
- `27 provider job routes: human session on an owner_ job -> neutral 404`
- `28 provider job routes: correctly scoped operator owner -> 200`
- `34 galaxy artifacts: dataset owned by another operator or by a human -> neutral 404`

**Cross-owner**
- `3 cross-researcher protein reads are denied without the sentinel`
- `9 annotate: cross-owner MD5 dedupe cannot replay another researcher's result`
- `21 phylo run cross-owner dataset_id: denied with zero fetch and zero reservation`
- `29 provider job routes: different owner and disabled provider are denied before any provider call`
- `35 arbitrary artifact id with mismatched owner -> 404 with zero provider fetch/download`
- `36 galaxy artifact list is bounded <=100 and filters cross-owned rows`
- `40 galaxy list applies the owner predicate in SQL before LIMIT (own rows are not truncated away)`

**Before-auth / zero-egress**
- `1 anonymous protein result/status/domains: denied, zero protein_runs reads, zero fetch`
- `5 invalid operator token plus expired/invalid session is denied`
- `11 phylo run anonymous: 401 with zero adapter discovery, fetch and private D1 reads`
- `15 phylo run missing approval: 400 approval_required with zero fetch and zero reservation`
- `16 phylo run truthy-string approval is rejected with zero reservation`
- `17 phylo run missing consent: 400 consent_required with zero fetch and zero reservation`
- `18 phylo run truthy-string consent is rejected with zero reservation`
- `23 provider job status/artifacts/cancel: anonymous -> 401`
- `24 provider job routes: invalid token / expired session -> 401`
- `32 galaxy artifacts list/metadata/download: anonymous and invalid token -> 401`

**Provider-before-auth / flag-before-adapter**
- `19 phylo run provider disabled: 403 before adapter creation, zero fetch` — `GALAXY_ENABLED=false` returns 403 with **zero** recorded fetch calls and zero `SQL.insertDataset`.
- `29 provider job routes: different owner and disabled provider are denied before any provider call` — the disabled-provider 403 has zero recorded provider calls.
- `22 phylo tool probe: anonymous/operator/disabled denied with zero fetch` — disabled provider returns 403 with zero fetch.

**Fail-closed / unchanged boundaries**
- `20 phylo run DB unavailable: 503 fail-closed with zero fetch`
- `30 provider job DB-unavailable fail-closed on every route`
- `37 galaxy artifact DB-unavailable fail-closed before any provider call`
- `38 public demo read-only boundary is unchanged`
- `39 M7.21 assistant orchestration gate still works (no regression)`

**Call-ordering assertions** (test 6): `getProteinRunPublicIdByJobId` index <
`SQL.getJob` (authorization) index < `SQL.getProteinRunByJobId` (result read) index.
Tests **1, 3 and 4** assert both zero `protein_runs` result reads and zero outbound
records on denial; test **5** asserts zero outbound records but not a result-read
count; test **2** is the authenticated happy path, not a denial. The synthetic
sentinels `M7212_PRIVATE_SENTINEL`, `M7212_PRIVATE_FASTA_SENTINEL` and
`M7212_PHYLO_PRIVATE_SENTINEL` are asserted absent from the denial bodies in tests
**1, 3, 4, 5, 9, 11, 12 and 21**.

**Reservation-leak assertions (review F1):** tests 15–18 and 21 capture the
injected governor and assert its factory was never called (zero reserved units;
`reserve()` was never entered); test 13 asserts an authorized run consumed its
reservation with no leak. Test 40 asserts the owner-scoped SQL string contains
both `d.owner = ?` and `p.owner = ?` and that the caller-owned row survives a
`limit=10` page preceded by 150 cross-owned rows.

## 5. Exact test counts

| Suite | Command | Result |
|---|---|---|
| Focused security suite | `node --test tests/m7_21_2_scientific_api_security.test.mjs` | **40 pass / 0 fail / 0 skip / 0 cancelled** (15.0 s) |
| Full unit suite | `npm test` (`node --test tests/*.test.mjs`) | **1294 pass / 0 fail / 0 skip / 0 cancelled** (29.9 s) |

Baseline before the initial implementation was 1254 pass / 0 fail. Two existing test files were
updated only to dispatch `owner_` fixtures with operator-only credentials (§2); the
review follow-up additionally taught the `galaxy_artifacts_handlers.test.mjs` fake
D1 to model the new owner-scoped JOIN (§F2). No assertion was weakened and no test
was deleted or skipped.

## 6. Remaining limitations

1. **BLAST surface (audited, unchanged).** `/api/blast/submit`, `/status/:rid`,
   `/results/:rid` and `/history` use a single-use consent-token capability model;
   resume is bound to the input hash, and retrieval requires canonical CMD=Get
   completion. `blast_requests` has **no owner column**, so no owner/consent
   comparison can be added without a schema migration. It is documented as a
   residual rather than silently claimed as owner-scoped. Behavior unchanged.
2. **Protein `/plan` remains ungated** (test 10): it validates submitted input and
   performs public metadata discovery only; no stored private result is read and
   no job is submitted. Gating it would break a legitimate pre-submission preview
   with no security benefit.
3. **Cross-owner authenticated responses remain distinguishable** (403 for a
   known private protein/plan run vs 404 for a provider job or Galaxy artifact),
   by design and consistent with M7.21.1 audit finding L-1.
4. **`SELECT * FROM datasets` is used at BOTH authoritative-owner call sites
   (reviewer N3).** `providers/_lib.js::verifyOwnedDataset` reads the dataset via
   `PROVIDER_SQL.getDatasetByPublicId`, and
   `galaxy-artifacts/_lib.js::authorizeGalaxyArtifact` reads it via `SQL.getDataset`
   — both statements are the same `SELECT * FROM datasets WHERE public_id = ?`, so
   the metadata row technically includes `fasta_text`. Neither code path reads or
   returns that column, and identity is verified *before* either query. A narrower
   column projection would require a new SQL statement plus fake-D1 metadata at
   both call sites and was intentionally avoided in this fix.
5. **`rateLimit` is in-memory and per-isolate**, inherited from the provider
   library. It is abuse friction, not a durable per-user quota.
6. **The phylo governance reservation is consumed/released by the HTTP gate**; the
   pure `handlePhyloRun` has no accounting of its own. Direct internal calls (tests
   only) bypass both the gate and accounting.
7. **`operatorOwner` requires WebCrypto**; if unavailable, the provider-job and
   Galaxy gates fail closed (503/neutral 404 as appropriate).
8. Unit tests exercise real handlers through `createFetch()` and gated `onRequest`
   handlers with labelled fakes; no live Wrangler/D1/provider e2e was run in this
   milestone, so deployment-time binding configuration is unverified by this work.
9. **Mixed-cookie-and-token requests are treated as human (observation).**
   `requirePrincipal` prefers a server-verified human session, so a request that
   presents both a session cookie and `X-Agent-Token` resolves to the human
   principal. Such a request cannot read an `owner_` provider job: kind separation
   requires the operator identity, so the gate returns a neutral 404. This is
   fail-closed by design and is exercised by test 27. Genuine operator workflows
   must send the token only (as the corrected fixtures in §2 now do).
10. **Before-provider proof is structural + zero-fetch-proxy (review F4).** The
    focused tests do not monkeypatch `adapter.getCapabilities`,
    `getIprscanResult` or `store.downloadDataset` directly (those objects are
    created inside static-imported modules, so a direct counter would require
    experimental module mocking and would destabilize the suite). Instead they
    assert the gate's control flow structurally — zero `SQL.insertDataset` /
    `SQL.getProteinRunByPublicId` calls on denial, zero recorded outbound URLs,
    and no adapter/store creation reachable before the policy checks. Direct
    call counters were intentionally not added.
