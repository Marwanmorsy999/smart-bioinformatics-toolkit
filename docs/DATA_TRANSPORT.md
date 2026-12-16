# Dataset transport and data-flow controls

**Status:** Current implementation, verified against source on 2026-11-24. **M7.8 update (2026-11-26):** see `docs/PRIVACY_DATA_FLOW_M78.md`. Two axes are distinct: browser validation is local, but `POST /api/ai/requests` sends FASTA to this platform and stores it inline in D1 `datasets.fasta_text`; **nothing is sent to NCBI until approval + explicit submit + single-use consent.** No retention period or user-facing deletion is documented; no durable R2 byte storage. History preserved; prior "not transmitted"/"no sequence persistence" wording refers only to the browser-local (no-network) pages, not the 16S AI-request + NCBI flow.
**Companion:** `SYSTEM_ARCHITECTURE.md` §10, `AI_AGENT_ARCHITECTURE.md`, `COMPUTE_INFRASTRUCTURE.md`, `THREAT_MODEL.md`, `PRIVACY_NOTE.md`.
**Scope:** every path by which sequence/dataset bytes can move between the browser, the Worker control plane, the local execution agent, storage and external scientific APIs.

> **Reading guide:** §§1–5 are the verified M6 implementation record and are preserved unchanged. **§6 is the new M7.2 section**: it describes the first cloud workflow mode, in which **Galaxy histories hold dataset bytes and R2 is optional/disabled**. No live execution occurred for §6 (see the explicit notice there).

> **No silent upload of local datasets to Cloudflare R2.** This is true by construction today: no R2 binding exists in `web-platform/wrangler.toml` (only `BLAST_DB`, a D1 binding), and no `functions/**` module references an R2 bucket. Uploaded FASTA text is stored inline in D1 under a `d1://datasets/...` reference; generated artifacts and reports are stored inline in D1 as well. R2 is a **future storage tier**, not an implemented path.

## 1. The four distinct transport domains

### 1.1 Browser-local data — never uploaded by default

The existing analysis pages read FASTA/TSV files with the browser File API into in-memory strings (`web-platform/public/js/blast-app.js`, `taxonomy-app.js`, `fasta.js`). Validation, statistics, BLAST-TSV parsing, taxonomy and verdicts run **in the browser** with plain ES modules; there is no `fetch`, WebSocket or beacon call in those modules. Nothing leaves the device unless the user explicitly starts a workflow that calls a Worker endpoint (AI request submission, or the legacy consent-gated BLAST submit described in §4).

- Trigger: user selects a file or pastes text; a tool button starts local analysis.
- Default: **no network transmission of the dataset**.

### 1.2 Cloud-stored artifacts — D1 today, R2 only on the roadmap

There is no object-storage upload in the current code path:

- An AI request stores the FASTA text directly in the D1 `datasets` row with `storage_ref = d1://datasets/<id>` (`web-platform/functions/api/ai/requests/index.js:74`, `SQL.insertDataset` in `functions/api/ai/_lib.js`).
- Agent result submission verifies each artifact's SHA-256, then stores `artifact.content` inline in the D1 `artifacts` row with `storage_ref = d1://artifacts/<job>/<name>` (`web-platform/functions/api/ai/jobs/[id]/result.js:68-78` for validation and `:119-132` for persistence).
- The generated HTML report is stored inline in D1 via `SQL.insertReportRun` (`report_html` column) at `result.js:161-170`; provenance, validation and explanation are likewise D1 rows (`result.js:134-181`).
- Artifacts are written **after** hash validation and schema validation (`validateResultShape`), never from a raw local file upload.

R2 appears only as a planned storage tier (`SYSTEM_ARCHITECTURE.md` storage box; no binding or code). If R2 is introduced later, moving an artifact there must remain an explicit, consented, recorded action — never a silent side effect of reading a local file.

### 1.3 Local execution — inline inputs, 64 KiB cap, isolated workspace

The agent does not receive an inbound connection. It polls `GET /api/ai/jobs` with `X-Agent-Token`; the Worker returns queued jobs whose `inputs_json` contains the dataset id, filename and `fasta_text` (see `toJobDto` in `functions/api/ai/_lib.js` and `handlePollJobs` in `functions/api/ai/jobs/index.js`). The bytes travel **inline** through the Worker: browser → Worker (`POST /api/ai/requests`) → D1 job row → authenticated agent poll.

- Cap: `MAX_FASTA_BYTES = 64 * 1024` (`functions/api/ai/_lib.js:11`), enforced with `TextEncoder` byte measurement in `validateRequestPayload`. The legacy BLAST submit endpoint has a separate 64 KiB request-body cap (`functions/api/blast/submit.js:21`).
- Workspace: the Python agent stages each job in `tempfile.TemporaryDirectory(prefix="smartbio-aiagent-")` (`python-engine/src/smartbio/aiagent/agent.py:138`) and cleans it up after the job.
- Results return inline: agent → `POST /api/ai/jobs/:id/result` → Worker validation → D1 rows (§1.2). Result body is capped at 2 MiB (`MAX_RESULT_BODY_CHARS`).

**Why heavy compute stays out of Workers:** Workers are an orchestration/control plane with tight CPU and memory limits and per-request wall-clock budgets; BLAST, aligners and taxonomy analyses need local binaries/DBs and long runtimes. The 64 KiB inline cap keeps job payloads cheap and bounded; large data stays on the user's machine or in a local workspace. The Worker validates, plans, stores, serves and audits — it never runs a scientific algorithm over large data.

### 1.4 External scientific API transmission — consented steps only

The only implemented external sequence transmission is the legacy NCBI BLAST URL API `CMD=Put` (`functions/api/blast/submit.js`, `buildPutParams` in `functions/api/blast/_lib.js`). It is now gated by a single-use consent token (§4). The Worker adds `tool`/`email` identification from env when configured (`withIdentification` in `blast/_lib.js`); exact bytes are identified by the SHA-256 `input_hash` bound to the token and stored in `blast_requests`/`blast_consents` and in an `ai_blast_consent_issued` audit event. On `CMD=Put` the approved FASTA **is** placed in the NCBI `QUERY` parameter of the GET request URL (plus approved `DATABASE=rRNA_typestrains/16S_ribosomal_RNA`, `PROGRAM=blastn`); **the outgoing NCBI URL is never logged**; no secrets or consent token are sent; no consent token is placed in any NCBI URL. Status/results `CMD=Get` calls carry no sequence. (M7.8 corrected database `rRNA_typestrains/16S_ribosomal_RNA`; bare `16S_ribosomal_RNA` invalid; no live PUT in M7.8.)

`GET /api/blast/status/:rid` and `GET /api/blast/results/:rid` call NCBI with `CMD=Get&RID=...` only (`buildStatusParams`, `buildResultsParams`); they carry **no sequence**, use the RID as the sole identifier, and are not consent-gated (no user bytes are transmitted). This is confirmed in `functions/api/blast/status/[rid].js` and `results/[rid].js` and asserted by `tests/blast_lib.test.mjs`.

Other services in `docs/API_CATALOG.md` are CATALOG-ONLY; no browser or Worker code transmits datasets to them. The current NCBI contact floor is enforced by the shared atomic D1 throttle for every real `CMD=Put` and `CMD=Get` request; status polling also has a one-minute per-RID gate. Remaining NCBI gaps are daily-volume/peak-hour guidance, RID TTL, and configured `tool`/`email` identification; see `API_INTEGRATION_ROADMAP.md`.

## 2. Transport matrix

| Path | What moves | Trigger | Consent requirement | Validation | Provenance | Storage |
|---|---|---|---|---|---|---|
| Browser-local file → in-memory text | Local FASTA/TSV bytes | File input or paste; local "Analyze" button | None — stays on device (these no-network pages; the 16S AI-request flow separately transmits FASTA to this platform) | Client-side format/alphabet/size checks | None needed (not transmitted by these local pages) | Memory only |
| Browser → Worker `POST /api/ai/requests` | FASTA text (≤64 KiB), question text | User submits an AI request | No external egress at this step | `validateRequestPayload`, `validateFasta`, byte cap | `ai_requests` row + dataset SHA-256 | D1 `datasets.fasta_text`, `d1://datasets/<id>` |
| Worker → D1 job row → agent poll | Dataset id, filename, `fasta_text` (≤64 KiB) inline | Agent authenticated poll of `GET /api/ai/jobs` | Plan approval required to create the job; consent for egress steps | Job/plan schema checks, agent token | `jobs.inputs_json`, audit `ai_job_created` | D1 `jobs` row; agent temp workspace copy |
| Agent → Worker `POST /api/ai/jobs/:id/result` | Artifacts, provenance, validation, explanation, logs (≤2 MiB) | Agent completes a job | No external data at this hop | `validateResultShape` + SHA-256 hash check per artifact | `tool_runs`, `artifacts`, provenance JSON | D1 rows; no R2 |
| Worker → NCBI `CMD=Put` | Validated FASTA bytes identified by `input_hash` | Explicit consented submit with a valid token | **Required**: single-use `consent_token` (§4) | FASTA/database/program validation + token hash/db/program match | `blast_consents` row + `ai_blast_consent_issued` audit + `blast_requests.input_hash` | D1 RID row; RID/results cached in D1 |
| Worker → NCBI `CMD=Get` (status/results) | RID only; **no sequence** | Polling an existing RID | Not applicable (no user bytes leave) | RID syntax check; one poll/minute/RID | `last_checked_at`, cached `result_tsv` | D1 `blast_requests` row |
| Worker → R2 | Nothing today | **None — not implemented** | Would require explicit consent when introduced | N/A | N/A | Roadmap only |

## 3. Consent and provenance invariants

1. No external sequence transmission without a recorded approval and a token whose `input_hash`, `database` and `program` match the submitted bytes and target.
2. Tokens are short-lived (15 minutes by default) and single-use. They are claimed atomically **before** any egress; a failed NCBI submission leaves the token burned, so one consent can never authorize two transmissions (including under concurrent requests).
3. The consent gate is enforced inside the endpoint; calling `/api/blast/submit` directly cannot bypass it, including in mock mode.
4. The exact bytes are identified by SHA-256 in the consent row and BLAST request row; the full sequence is never written to audit or logs.
5. D1 artifacts are hash-verified before storage; report HTML is assembled only from validated fields.

## 4. Legacy BLAST consent gate (M4 remediation)

- Migration `web-platform/migrations/0003_blast_consent.sql` adds a `blast_consents` table (`token`, `input_hash`, `database`, `program`, `granted`, `expires_at`, `created_at`, `used_at`). It is additive; no existing table is changed.
- `issueBlastConsent(db, { inputHash, database, program, granted, ttlSeconds, now })` (`functions/api/blast/_lib.js`) issues a random `consent_<32 hex>` token.
- `resolveBlastConsent(...)` rejects with typed 403 codes `consent_missing`, `consent_invalid`, `consent_not_granted`, `consent_used`, `consent_expired`, `consent_mismatch`, `consent_unavailable`.
- `consumeBlastConsent(...)` performs one conditional `UPDATE ... WHERE used_at IS NULL AND granted = 1 AND expires_at > now AND input_hash/database/program = ?` and succeeds only when exactly one row changes. It runs **before** the NCBI call; a failed submit burns the token rather than restoring it.
- `POST /api/ai/plans/:id/approve` mints a token when an approved step has `external_egress === true` and `consent_granted === true`, and returns it in `blast_consent` so the browser/legacy flow can call `/api/blast/submit` without re-uploading or re-consenting. Denied egress never issues a token.
- Mock mode (`MOCK_NCBI=1`) applies the same gate; it never contacts NCBI, but token validation is identical for testability.
- Deployment note: migration 0003 must be applied before approving any external-egress step; otherwise approval fails closed with 500.

---

## 5. Storage boundaries, limits and retention (M6.3)

### 5.1 The five domains, explicitly separated

| Domain | Owner | Lifetime | May contain sequence bytes? | Notes |
|---|---|---|---|---|
| **Browser-local data** | Browser memory / File API | Until the tab closes | Yes, in memory only | Never uploaded by default; lightweight validation/statistics run here. |
| **Local agent workspace data** | Local machine, `tempfile.TemporaryDirectory` | Single job; deleted when the job ends | Yes | Staged inputs and intermediate files; never sent to R2. |
| **Cloudflare D1 metadata** | Worker control plane | Retained per policy (§5.4) | **Limited**: FASTA text ≤64 KiB and inline artifacts ≤2 MiB only | D1 is a metadata/control store, **not** a general-purpose biological file store. |
| **Artifact storage** | Content-addressed by SHA-256 | Same as the parent run | Yes, for small validated artifacts | Today: inline D1 rows with hash verification. Large artifacts stay local; R2 is a future tier requiring a binding and explicit configuration. |
| **External scientific services** | Third party | Governed by their terms | Only with consent | Only NCBI `CMD=Put` is implemented; destination, byte count and consent are recorded in the locality receipt (FR-8.5). |

### 5.2 Integrity and size controls

- Every uploaded dataset is hashed with SHA-256 (`datasets.sha256`); the same hash is carried into the job, provenance and result.
- Every artifact hash is recomputed by the Worker before storage (`jobs/[id]/result.js`) and again by `validate()` (`sha256_consistency`). A mismatch is a 400, never a stored result.
- Input text cap: **64 KiB** (`MAX_TEXT_BYTES` / `MAX_FASTA_BYTES`). Result body cap: **2 MiB** (`MAX_RESULT_BODY_CHARS`). Oversize input is rejected before planning; oversize results are rejected before storage.
- The agent stages inputs in a temporary directory with a sanitized basename and removes the whole directory after the job (`tempfile.TemporaryDirectory`). No path traversal is possible via artifact names (`safe_filename`).
- Upload validation: FASTA header-first, IUPAC alphabet, non-empty records, byte-cap. Download validation: artifact `sha256` must match content before a report link is rendered.

### 5.3 D1 is not a file store

D1 rows hold control metadata and **small** validated payloads only. The 64 KiB input cap and 2 MiB result cap bound the total. Large FASTA/FASTQ/BAM files are expected to stay in the browser or the local agent workspace; a future R2 tier must be introduced explicitly (new binding, consent record, tested migration) and must never be a side effect of reading a local file. No code path currently writes an R2 object.

### 5.4 Retention and deletion rules (current policy)

| Data | Retention | Deletion rule |
|---|---|---|
| D1 datasets, jobs, artifacts, reports | Until the project/run is deleted by an operator | `DELETE` cascades by `job_id`/`plan_id`; no automatic expiry yet — documented as a gap for M7 |
| Local agent workspace | Job duration | Removed by `TemporaryDirectory` on success, failure or exception |
| External NCBI RID/results | Provider-side, short-lived | Cached RID/TSV in D1; RID TTL is not handled yet (documented gap) |
| Audit events / consent records | Append-only | Never deleted by application code |

Adding automatic retention/expiry and a user-facing deletion flow is an M7 item; until then, operators must delete D1 rows explicitly and the UI must not imply automatic deletion.

### 5.5 External transmission remains consent-gated

Nothing in this section changes the consent invariant of §3/§4: a sequence leaves the machine only through a consented `CMD=Put` step with a single-use token. Browser-local and local-agent steps produce `external_transmissions: []` in the locality receipt.

---

## 6. M7.2 — Galaxy-history storage mode (NEW; first cloud workflow mode, R2 optional/disabled)

> **OFFLINE DESIGN / VERIFICATION ONLY — NO LIVE EXECUTION.** This section records an owner
> decision (R2 deferred) and the contracts verified offline with labelled MOCK fixtures and
> injected D1/fetch. Operator prerequisites are still absent: no `GALAXY_API_KEY` secret, no
> confirmed account activation, and `GALAXY_ENABLED=false`. Live activation is **STOPPED**.
> No Galaxy job, history, dataset id, output hash or execution time from a live run exists.
> Evidence notes: `docs/discovery/M7_2_GALAXY_ONLY_STORAGE.md`.

### 6.1 Decision and precedence

The owner deferred R2. **This is the FIRST mode in which a cloud workflow can carry biological
dataset bytes**, and it deliberately uses **Galaxy histories** as the byte store instead of R2.

- **R2 remains optional and disabled** for this mode: no bucket binding, no signing key and no
  upload/download ticket are required. The existing R2 code path is left intact for a later,
  separately consented tier; it is not part of the first Galaxy workflow.
- Nothing in §§1–5 is retracted. The M6 facts (browser-local default, 64 KiB inline input cap,
  2 MiB inline result cap, lineage of D1 rows, legacy BLAST consent gate) remain the verified
  record for the browser-local and local-agent modes. §6 adds a *new* cloud mode alongside them.

### 6.2 Byte locations — authoritative matrix

| Domain / store | Owner | Holds sequence bytes? | Role in M7.2 |
|---|---|---|---|
| **Browser-local memory** | Browser (File API / in-memory strings) | Yes, transient, on device | Default for local analysis. Nothing leaves the device until an explicit, consented workflow starts. |
| **Galaxy history (input)** | Authenticated Galaxy account | **Yes** | A consented upload creates an input dataset in a job-scoped Galaxy history via the adapter's `upload1` primitive. |
| **Galaxy history (output)** | Authenticated Galaxy account | **Yes** | Tool/workflow outputs are datasets in that same history. Only completed, non-deleted datasets are treated as artifacts. |
| **Cloudflare D1 (metadata only)** | Worker control plane | **No large files. Hashes and metadata only.** | `galaxy_artifacts` rows hold dataset references (`galaxy_dataset_id`, `history_id`, `job_id`), filename/ext, direction, SHA-256, byte count, ownership and lifecycle markers. `galaxy_artifact_downloads` is the retrieval audit trail. |
| **Optional R2 (DISABLED)** | Cloudflare R2 bucket | Would, if enabled | Not used by this mode. No binding/key is provisioned; no public URL is created. |
| **Other external databases** | Third parties (NCBI, future providers) | Only with explicit consent | Unchanged from §1.4/§5: consented egress only, recorded in the locality receipt and transfer ledger. |

**Hard rule:** no large biological file is written to D1. The Worker proxies bounded text bytes
from Galaxy for the MVP (1 MiB cap, enforced before any provider call and again on the response
body) and hashes them while streaming; D1 receives only hashes, sizes and references.

### 6.3 Consent and transfer ledger

- A per-provider, per-dataset `pcon_` consent is still mandatory before any external transfer.
  It is checked **before the upload streams any bytes to Galaxy**, is single-use (spent even when
  the later provider call fails), and is scoped to one dataset and one destination.
- Every egress produces a transfer/ledger row (`provider_transfers`) with source, destination,
  input hash, byte count, consent id and status; the locality receipt keeps `external_egress`
  honest. Downloads add a `galaxy_artifact_downloads` row (actor, timestamp, dataset, bytes,
  SHA-256, status and error code) — a failed retrieval is audited as well as a successful one.
- The consent token and the Galaxy API key never appear in a D1 row, a response body, a URL or a
  log. Provider error bodies are replaced by whitelisted status/code messages.

### 6.4 Retrieval contract — authenticated endpoints only, no public URLs

| Endpoint | Method | Gate | Returns |
|---|---|---|---|
| `/api/providers/galaxy/upload` | POST | valid `X-Consent-Id` + `X-Dataset-Id`, allowed extension, SHA-256, ≤1 MiB | metadata-only artifact DTO (id, dataset ids, history id, hash, bytes) |
| `/api/providers/galaxy/artifacts?limit=` | GET | `X-Agent-Token` owner | metadata-only registry (max 100 rows) |
| `/api/providers/galaxy/datasets/:id/metadata` | GET | owner token | live Galaxy metadata confirmed through the adapter, never the key |
| `/api/providers/galaxy/datasets/:id/download` | GET | owner token | bounded streamed bytes from Galaxy with hash verification and audit row |

- `:id` may be the artifact id, the platform dataset id or the Galaxy dataset id; all resolve to
  the same registered metadata row. **An unregistered id is a typed 404** — there is no path from
  a bare id to an arbitrary Galaxy dataset.
- Before serving bytes the Worker re-checks that the live dataset exists, is not deleted/expired,
  and belongs to **both the recorded history and the recorded job**; mismatches are typed 409/410.
- Responses carry `Content-Security-Policy: default-src 'none'`, `nosniff`, `no-referrer` and
  `no-store`. There is **no public/static artifact URL**; every byte read is authenticated.

### 6.5 Retention and deletion

- Dataset bytes live for as long as the **Galaxy history** keeps them. Galaxy may purge or expire
  a dataset (404/410); the Worker must treat that as authoritative and stop serving it, not
  resurrect bytes from D1 or a cache.
- D1 holds only the metadata side of the lifecycle: `galaxy_artifacts.deleted_at` marks a
  deregistration, and `galaxy_artifact_downloads` is append-only. Deleting the D1 row does not
  purge Galaxy bytes, and purging Galaxy bytes does not by itself erase D1 metadata — operators
  must reconcile both sides. No automatic expiry is claimed.
- The local agent workspace and browser memory keep their §5 lifetimes; neither becomes a cloud
  byte store under this mode.

### 6.6 Failure contract (offline-verified)

Typed errors (whitelisted code in `X-Error-Detail`, no provider body/secret) cover: 401 invalid
credentials, 403 activation restriction / disabled provider / consent denial, 404 missing history
or unregistered dataset, 410 deleted/expired dataset, 413 oversize upload, 409 duplicate
registration or wrong job/history binding, invalid input hash, provider timeout, failed remote
job and cancelled job. Retries are bounded by the adapter's attempt caps; 401/403/404/410 are
never retried. Failure paths release reservations and never persist a submitted job.

Verification is MOCK-only: `web-platform/tests/galaxy_artifacts_failures.test.mjs` and
`web-platform/tests/galaxy_artifacts_boundaries.test.mjs` use injected fake D1/fetch and cannot
substantiate any live claim.
