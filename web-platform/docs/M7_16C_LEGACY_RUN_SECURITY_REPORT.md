# M7.16C — Legacy AI run ownership/authorization hardening

## Commits

- Starting commit (verified): `551767f4473bc89d7f7d7c06277d78f105e37256`
- Branch: `implementation/m7-16c-legacy-run-security`
- Final implementation commit: `6a7b821ce62af5d9aba95380ec13b3273057a6ff`
  (the following documentation-only commit records this hash).
- Follow-up hardening (public-demo read-only fix, expired-session and mutation
  regression tests): this commit; see `git log` for its hash.
- No push, deploy, merge, remote D1 mutation, credential change or provider call
  was made. Work was confined to the existing M7.16C worktree at
  `D:\DevCache\Temp\m716c-legacy-run-security`.

## What changed

A single shared server-side gate,
`functions/api/ai/run_ownership.js`, resolves a stored owner from authoritative
rows and authorizes the HTTP request before any legacy run data is read or
returned. The existing `authorizeMicrobiomeAccess` gate is reused verbatim for
the allowlisted public demo and for runs with an explicit ownership row.
Every route in scope now calls the gate in its `onRequest` (the authoritative
Worker entry point); internal `handle*` exports remain workflow primitives used
by offline unit tests and are never reachable from the Worker without the
boundary guard. Mutations require BOTH a verified owner AND an explicit
per-request `approved === true`; the seeded public demo has `owner = NULL` and
is therefore **public READ-ONLY** — no anonymous, cross-user, operator-token or
self-supplied-approval caller can mutate it.

Error shape and codes are consistent with M7.16B:

| Code | Status | Meaning |
| --- | --- | --- |
| `invalid_run_id` / `invalid_plan_id` | 400 | malformed id (strict `job_[0-9a-f]{16}` / `plan_[0-9a-f]{16}`) |
| `sign_in_required` | 401 | anonymous, expired session, or operator-only on a human-private row |
| `no_access` | 403 | cross-user, unowned, ambiguous owner, wrong owner |
| `demo_read_only` | 403 | any mutation attempt against the public demo (owner is NULL) |
| `not_found` | 404 | genuinely missing row, disclosed only after a principal is verified |
| `db_unavailable` / `auth_unconfigured` | 503 | no DB binding or a cookie on an unconfigured deployment |

Denials contain only the fixed error string and code — no run id from another
row, artifact content, plan step, report HTML, result JSON, provenance,
validation or execution metadata.

## Complete audited endpoint list

### Newly gated at the HTTP boundary

| Endpoint | Before | After |
| --- | --- | --- |
| `GET /api/ai/runs/:id` | anonymous; returned plan, jobs, **artifact content**, validation, explanation, report/provenance URLs | owner-scoped; 401/403/404/503 before any row is read |
| `GET /api/ai/runs/:id/recovery` | M7.16B gated only microbiome/microbiome-owned runs; phylo/protein/unknown rows anonymous with artifact content | all run types gated before job/artifact/result reads |
| `GET /api/ai/runs/:id/report` | anonymous stored HTML | owner-scoped before `report_runs` read |
| `GET /api/ai/runs/:id/provenance` | anonymous `provenance_json` | owner-scoped before job read |
| `GET /api/ai/jobs/:id/report` | anonymous job, artifact metadata, validation, provenance, audit | owner-scoped before any D1 read |
| `GET /api/ai/plans/:id` | anonymous `plan_json` | owner-scoped before plan read |
| `POST /api/ai/plans/:id/approve` | anonymous; created jobs and BLAST consent tokens from client payload | owner-scoped; per-step `approved`/`consent_granted` still required; no jobs/tokens on denial |
| `GET /api/ai/workflows/microbiome/status` | anonymous; test-only `MICROBIOME_TEST_ADVANCE` could **mutate state from GET** | owner-scoped before engine call; denied reads cannot trigger `legacyStatusAdvance`; production status stays read-only |
| `POST /api/ai/workflows/microbiome/advance` | anonymous mutation, including anonymous demo advance with `approved:true` | verified owner **and** explicit per-request `approved === true`; the public demo is always denied `demo_read_only`; non-secret audit row records the decision |
| `POST /api/ai/workflows/microbiome/retry` | anonymous mutation | same owner + `approved === true` rule; demo read-only |
| `POST /api/ai/workflows/microbiome/continue-stages` | anonymous state reset | owner + `approved === true`; demo read-only |
| `POST /api/ai/workflows/microbiome/resume-stages` | anonymous state reset | owner + `approved === true`; demo read-only |
| `POST /api/ai/workflows/microbiome/refresh-discovery` | anonymous state write | owner + `approved === true`; demo read-only |
| `GET /api/ai/workflows/microbiome/import-job` | anonymous provider/execution metadata | owner-scoped before provider lookup |
| `GET /api/ai/workflows/microbiome/dataset-detail` | anonymous provider dataset checksums/metadata | owner-scoped before provider lookup |
| `GET /api/ai/workflows/microbiome/submission-failures` | anonymous stored failure excerpts | owner-scoped before state read |
| `GET /api/ai/workflows/microbiome/artifact` | M7.16B engine gate only | boundary gate added; denied callers make zero provider calls |
| `GET /api/ai/workflows/microbiome/result` | M7.16B engine gate only | boundary gate mirrors it, including the demo allowlist |
| `GET /api/ai/workflows/phylo/status` | anonymous job/execution metadata by `plan_id` | plan-owner scoped |
| `POST /api/ai/jobs/:id/result` | any valid operator token could submit for any job | operator-owned dataset jobs now require a matching independently derived operator owner; human-approved jobs remain executable by the claiming agent (see justification) |

### Audited, intentionally unchanged

| Endpoint | Justification |
| --- | --- |
| `GET /api/ai/workflows/microbiome/plan` | Generates a fresh plan from submitted/public inputs; stores no run and returns no stored result, artifact or owner data. It cannot approve jobs (`/approve` is the only job-creation route and is now gated). |
| `GET /api/ai/workflows/microbiome/tool-schema`, `tool-search`, `import-schema` | Designed public/diagnostic contracts. They return bounded structural metadata from the live provider panel only (no dataset id, credential, run, artifact or stored output). Requiring a run owner is impossible because they are run-independent; adding a human/operator gate would break the documented diagnostic contract without protecting any stored data. |
| `POST /api/ai/requests` | Creates a new request/plan from the caller's own text/FASTA; it does not read or return another run's stored data. |
| `POST /api/ai/workflows/microbiome/run` | Creates a new run; ownership is recorded from a server-verified human session only. Its dedupe result read is already gated by `authorizeMicrobiomeAccess` (M7.16B). |
| `GET /api/ai/jobs`, `GET /api/ai/backend` | Operator-token-authenticated agent surfaces (M6/M7). |
| `/api/workspace/**` | Already owner-scoped through `deriveOwner` and `getWorkspaceRun`/`getWorkspaceProject` SQL predicates; reports/provenance authorize through the parent run. |
| `/api/providers/**`, `/api/artifacts/**`, `/api/blast/**` | Outside the legacy run surface; owner/consent/ticket gates from M7.15/M7.2 remain in force and were not modified. |

`POST /api/ai/jobs/:id/result` is deliberately **not** owner-equality-gated for
human-owned jobs. The designed flow is: a verified human approves a plan, the
resulting job is queued, the shared agent claims it (conditional `queued ->
running` update with `agent_id`), and only then submits a result. Requiring the
agent's operator owner to equal the human owner would break every legitimate
execution. The endpoint is a write, not a read: it returns only the job id,
status and report URL and never discloses stored results. The remaining guard —
valid token, claimed job, conditional update, plus the new operator-owner
mismatch denial — is documented as an intentional designed contract.

## Ownership resolution (no guessing)

For a `job_` id:

1. If the id is the allowlisted public demo and its stored
   `microbiome_run_ownership` row has `is_demo = 1`, **public READ access** is
   granted via the reused M7.16B gate. The literal id alone grants nothing,
   and every state-changing request against the demo is denied with
   `403 demo_read_only` before any engine code runs (its stored owner is NULL,
   so there is no principal whose ownership could authorize a mutation).
2. Otherwise all authoritative owner relations are collected:
   - `microbiome_run_ownership.owner` for the run id;
   - `jobs.inputs_json.dataset_id -> datasets.owner` and
     `datasets.project_id -> projects.owner`;
   - `jobs.plan_id -> plans.request_id -> ai_requests.project_id -> projects.owner`,
     and `ai_requests.dataset_id -> datasets.owner` / its project owner.
3. A single, non-empty, identical owner is required. Zero owners, several
   disagreeing owners, or a malformed/foreign owner value all fail closed with
   `no_access`. No caller-supplied `owner` or `project_id` is ever trusted.
4. `usr_<id>` owners require `requireHumanPrincipal` (Better Auth signed
   cookie) with an exact match; operator tokens and expired sessions are
   denied. `owner_<hash>` owners require an independently verified
   `X-Agent-Token` whose derived owner matches. No general public-by-id path
   exists.

For a `plan_` id the same rules apply using the plan's request/dataset/job
relations. `workspace_runs` uses `run_` ids and is not used to infer ownership
of a `job_` id. Legacy phylo/protein runs with no authoritative owner row stay
private (`403 no_access`) until an operator backfills a real ownership row; no
owner is invented.

## Migration ordering

Files: `0001..0013`, then **two** `0014` files
(`0014_identity.sql`, `0014_microbiome_result_ownership.sql`), then `0015`.
Wrangler's default migrations directory discovers `*.sql`, sorts filenames
lexicographically, and records each applied migration by full filename in
`d1_migrations`. Therefore both `0014` files are applied exactly once, in the
order `0014_identity.sql` then `0014_microbiome_result_ownership.sql`; the
numeric prefix is not a uniqueness key.

**Decision: no renumbering.** Renaming `0014_microbiome_result_ownership.sql`
to `0016_...` would make already-migrated local databases re-apply the same DDL
under a new filename, adding a spurious migration record without changing the
schema. The smallest compatible change is zero. Both migrations are additive
and idempotent (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`,
`INSERT OR IGNORE`), so re-application is harmless. No remote migration was
applied. The test suite applies the sorted filename list to a clean in-memory
SQLite database, asserts the resulting tables and demo row, then simulates an
existing local `d1_migrations` table and re-applies both `0014` files to prove
idempotence.

## Evidence of no disclosure on denial

`web-platform/tests/m7_16c_legacy_run_security.test.mjs` seeds unique fixture
markers for artifact scientific content, stored report HTML, provenance output,
result explanation, plan steps, validation flags and execution metadata. For
every denied case (anonymous, cross-user, operator-only, unowned, demo without
`is_demo`, **demo mutation attempts**, missing run, malformed id, genuinely
expired session, sign-out cookie, unconfigured auth, no DB, missing approval
flag) the test reads the full response body and asserts that **none** of those
markers — nor the JSON keys `artifacts`, `plan_json`, `report_html`,
`result_json` or `steps` — appear in it. Authorized owner and public-demo READ
responses are asserted to contain their real stored content, so the guard is
proven to deny only the wrong callers.

State transitions are asserted from the real SQLite rows: denied advance/retry
leave `state_json` byte-identical, denied public-demo mutations (anonymous,
cross-user and operator-token callers, with `approved:true`, across all five
mutation wrappers) leave the raw `state_json` column byte-identical and make no
provider call, owner advance persists `advance_op: finalize_result`, owner retry
persists `status: running` with `retry_count: 1` and makes no POST provider
call, denied plan approval creates no jobs, and a REAL expired Better Auth
session row (`expiresAt` moved into the past) yields 401 with no stored artifact
change. The public demo remains anonymously readable (HTTP 200) after all those
denials.

## Test results

- `cd web-platform && npm test` → **1098 tests, 1098 pass, 0 fail**.
- Focused: `node --test tests/m7_16c_legacy_run_security.test.mjs` → 21 pass.
- Regression fixtures in `m7_13_protein_workflow.test.mjs` and
  `m7_13_protein_ui.test.mjs` were updated to bind their offline protein runs to
  a real signed-in test user before calling the router; no assertion was
  weakened.

## Remaining limitations

- Run ids are high-entropy public ids; a missing run returns 404 only after a
  principal is verified, but an authenticated cross-user caller can still
  distinguish 404 from 403. This avoids an anonymous existence oracle without
  a costly per-id policy layer.
- Legacy runs with no authoritative owner row fail closed; recovering access to
  them requires an operator-created ownership row, which is intentionally out
  of scope for this task.
- Internal `handle*` exports remain callable in-process (used by legacy unit
  tests). Authorization is enforced at the Worker `onRequest` boundary, which
  is the only production entry point; no production route bypasses it.
