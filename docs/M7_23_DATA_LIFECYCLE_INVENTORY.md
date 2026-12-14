# Research Data Lifecycle Inventory — Source Audit Only

**Audit date:** 2026-12-14  
**Repository:** `Marwanmorsy999/smart-bioinformatics-toolkit`  
**Reviewed base:** `8cfa42d975ab5b7cc1c41474b9c79b1c5bc2f4a3`  
**Work branch:** `audit/data-lifecycle-inventory`  
**Related issue:** [#25 — Define researcher data retention, deletion, and account lifecycle controls](https://github.com/Marwanmorsy999/smart-bioinformatics-toolkit/issues/25)

> **Scope boundary:** this is a source-code and migration inventory. No D1 rows were queried or modified, no production resource was accessed, no secret was read, no migration was applied, no provider copy was deleted, no R2 binding was activated, and no retention period or destructive behaviour was implemented. It records the state found in the reviewed source tree, not a live database census.

## 1. Executive findings

1. The platform stores researcher FASTA text and derived records in D1. In particular, `POST /api/ai/requests` stores FASTA in `datasets.fasta_text`; plan approval copies the same FASTA into `jobs.inputs_json`. This happens before any NCBI egress. The distinct external NCBI transmission remains guarded by approval, explicit submission, and a single-use consent token.
2. Completed runs can store input and output artifact content in `artifacts.content`, serialized results in `jobs.result_json`, protein result JSON in `protein_runs.result_json`, and rendered HTML in `report_runs.report_html`. A deletion design must account for all copies rather than only `datasets.fasta_text`.
3. Workspace dataset registration is metadata-only: it leaves the FASTA byte field unset. Its SHA-256, byte count, file name and provider-history reference do not prove the platform possesses the original file bytes.
4. Research ownership is distributed. Several root/index tables now have owner columns, while child records are reached through parent IDs or separate ownership indexes. Most application relations use text IDs and do not declare foreign-key cascades.
5. Better Auth's schema declares cascading user relationships for its own `session`, `account`, and `external_identities` rows. Those cascades do not cover application research data. The Better Auth configuration does not enable its self-service `deleteUser` feature or an application cleanup hook.
6. The workspace UI supports **archive**, not delete. The R2 artifact deletion handler is not a general research-data deletion path and the R2 store fails closed when its binding/key is absent. Galaxy artifact soft-delete updates the platform metadata; it is not proof that the remote Galaxy dataset bytes were purged.
7. No approved retention period, automated D1 expiry policy, general dataset/project deletion flow, or coordinated account-deletion workflow is present in the reviewed source.

## 2. Data-flow map

### 2.1 FASTA-based AI request and 16S

| Step | Route / location | Data persisted or transmitted | Ownership / deletion implications |
|---|---|---|---|
| Create request | `POST /api/ai/requests` — `functions/api/ai/requests/index.js` | FASTA is stored inline in `datasets.fasta_text`; SHA-256, byte count, file name and storage marker are stored on the dataset row. User objective is stored (bounded to 4,000 characters) in `ai_requests.raw_text`. A plan is stored in `plans.plan_json`. | The route requires a verified human principal and assigns owner from the server-verified session. The source code explicitly retains FASTA because the later 16S approval/submission flow needs it. |
| Approve plan | `POST /api/ai/plans/:id/approve` — `functions/api/ai/plans/[id]/approve.js` | Creates `jobs`, `approvals` and audit rows. Job `inputs_json` includes `fasta_text`, file name and dataset ID. For consented external BLAST steps, a consent token is issued and stored in `blast_consents`. | The route authorizes plan access and requires explicit per-step approval/consent. The job row has no direct owner column; authorization is resolved through the owner-bearing dataset/request/plan chain. |
| Submit to NCBI | `POST /api/blast/submit` — `functions/api/blast/submit.js` | On real submission, approved FASTA is sent to NCBI as the BLAST query. `blast_requests` stores RID, status, dates, input hash, cached TSV and owner; it does not store the query FASTA itself. `audit_events` records transfer metadata, not the sequence. | The token is owner/hash/database/program bound and single-use. The NCBI copy is outside the platform's D1 deletion surface; provider-side deletion/retention has not been established by this source audit. |
| Read history/results | `GET /api/blast/history`, status and results routes | History returns RID/status/date; complete result TSV is cached in D1 in `blast_requests.result_tsv`. | Migration `0016_blast_ownership.sql` added owner to requests and consents. The HTTP gate resolves owner before reading the full result row. |

### 2.2 Jobs, results, reports and provenance

| Record | Migration / source | Stored content | Ownership / lifecycle notes |
|---|---|---|---|
| `approvals` | `0002_ai_platform.sql` | Approved step, actor label, `consents_json`, approval/expiry times. | No owner column or declared FK. Linked to `plans` by public ID. |
| `jobs` | `0002_ai_platform.sql` | Parameters, `inputs_json` (which may contain FASTA), consent JSON, status/timestamps, result, validation, explanation, provenance and report metadata JSON. | No owner column. Linked to plan/request/dataset by text IDs and resolved through the existing owner-authorization chain. |
| `tool_runs` | `0002_ai_platform.sql` | Tool/version, parameters, input/output references and provenance. | No owner column or declared FK; linked by job ID. |
| `artifacts` | `0002_ai_platform.sql` | Artifact name/kind, hash, byte count, MIME, storage marker and **content text**. Protein artifacts include the original input FASTA as `input.fasta`. | No owner column or declared FK; read through the authorized run/job path. D1 content is not removed by the R2 artifact-delete route. |
| `report_runs` | `0002_ai_platform.sql` | Rendered HTML report and report/explanation/validation references. | No owner column. Workspace report reads authorize through the parent `workspace_runs` row; legacy AI report access uses the run/job ownership path. |
| `provenance_records` | `0011_workspace.sql` | Provenance DAG JSON. | Has owner and run ID, but no declared FK cascade. |
| `workspace_runs` | `0011_workspace.sql` | Project/workflow/objective, dataset IDs, parameters, state, artifacts, validation, provenance and error JSON. | Has owner; linked to project by text ID. Project archive changes status; it does not delete the row or children. |
| `audit_events` | `0002_ai_platform.sql` | Actor, action, target, detail JSON and timestamp. | No dedicated owner column or research-data cascade. Audit events are treated as a separate audit record; exact redaction/retention rules still need an owner decision. |

### 2.3 Specialized workflow records

| Table / data class | Migration / source | Stored data | Current deletion boundary |
|---|---|---|---|
| `protein_runs` | `0012_protein.sql`; `functions/api/protein/runs.js` | Sequence MD5, route, provider job ID, state and full result JSON. The persisted AI run also writes D1 artifacts including `input.fasta`, annotation/provider JSON, TSV/GFF3 and report content. | `protein_runs` has no owner column or declared FK. The source describes the AI job/dataset chain as the authoritative owner-scoped path; the index row and serialized result still need to be included in any deletion operation. |
| `microbiome_runs` | `0013_microbiome.sql` | Input/metadata hashes, state JSON, result JSON, plan/run IDs and timestamps. | No owner column. The separate `microbiome_run_ownership` table maps run ID to owner/project/demo flag. |
| `microbiome_run_ownership` | `0014_microbiome_result_ownership.sql` | Run ID, owner, project ID, demo flag. | Separate index; no FK cascade. The one public demo row is explicitly allowlisted and must not be treated as a user-owned row. |
| `galaxy_artifacts` | `0009_galaxy_artifacts.sql` | Platform dataset ID, Galaxy dataset/job/history IDs, file name/extension, direction, hash, byte count and soft-delete timestamp. | File bytes live in the Galaxy history, not this D1 table. Setting `deleted_at` hides the local reference; no provider-side purge is established here. |
| `galaxy_artifact_downloads` | `0009_galaxy_artifacts.sql` | Download actor label, time, dataset/artifact IDs, bytes, hash, status and detail. | Audit-like record, no owner FK/cascade. Retention/redaction policy is unresolved. |
| `provider_jobs` | `0007_provider_governor.sql`, `0010_provider_jobs_detail.sql`, `0015_provider_ownership_consent.sql` | Provider/tool/operation, provider job ID, reservation, dataset ID, input hash, byte count, consent/transfer IDs, parameters, status and detail JSON. | Owner column added in 0015. Remote job cancellation/deletion is provider-specific; a local row deletion alone is not remote deletion. |
| `provider_transfers` | `0007_provider_governor.sql`, `0015_provider_ownership_consent.sql` | Source/destination, dataset ID, input hash, bytes, consent, operation, status, created/expiry/deleted times. | Owner column added in 0015. A transfer ledger is not the transferred data. |
| `provider_consents` | `0007_provider_governor.sql`, later additive migrations | Provider, destination, scope, granted/expiry/used times and dataset ID; owner and data-scope columns added later. | Consent is a short-lived authorization record, not a data-retention policy. |
| `provider_artifacts` and `artifact_upload_ledger` | `0007_provider_governor.sql`, `0015_provider_ownership_consent.sql` | Object key, file metadata/hash/bytes/status and per-owner upload accounting. | The object-store implementation requires R2 binding/signing configuration. The current deployment is R2-free; endpoint code fails closed without that store. |

### 2.4 Identity and browser-local data

| Store | Data | Current behaviour / implications |
|---|---|---|
| Better Auth `user` | User ID, name, email and verification state. | Auth configuration uses email/password and no email sender. Self-service account deletion is not enabled in the reviewed config. |
| Better Auth `session` | Session token, expiry, IP/user-agent metadata, user ID. | FK to `user` with `ON DELETE CASCADE`. |
| Better Auth `account` | Provider/account ID, password and token fields. | FK to `user` with `ON DELETE CASCADE`; OAuth plugins/providers are not enabled in the reviewed config. |
| Better Auth `verification` | Verification identifier/value and expiry. | No user FK is declared in this migration. |
| `external_identities` | Issuer/subject and internal user ID. | FK to `user` with `ON DELETE CASCADE`; table exists for identity mapping, but no OAuth provider is enabled here. |
| Research Assistant local storage | Conversations/messages in an owner-scoped browser-local bucket. | Not D1/server persisted. Same-document sign-out clears the current bucket; documented cross-tab limitation means another open tab can leave a stale bucket in local storage, though identity refresh hides it from the view. Browser data clearing also removes it. |
| Research history local storage | Run IDs, workflow type, short title, sequence-ID tokens and timestamps. | Metadata index only; actual results are fetched from the server-side run record. No raw sequence/alignment/tree content is intended to be copied into this index. |
| Workspace local storage | `m74_workspace_local_v1` project/dataset/run metadata in local mode. | Metadata-only scratchpad; no file bytes or operator token. It can be cleared from the browser. |
| 16S session state | Current flow/RID resume hints. | Browser session state; the persisted NCBI result/history itself is in D1. |

## 3. Ownership and referential-integrity observations

### Owner columns / separate ownership indexes

Owner is directly represented on these reviewed application tables: `projects`, `datasets`, `ai_requests`, `plans`, `workspace_runs`, `provenance_records`, `blast_requests`, `blast_consents`, and provider consent/job/transfer/artifact tables after migration 0015.

Other records rely on parent resolution or separate ownership indexes:
- `approvals` → plan;
- `jobs` → plan/request/dataset chain;
- `tool_runs`, `artifacts`, `report_runs` → job/run;
- `protein_runs` → the associated AI job/dataset owner chain;
- `microbiome_runs` → `microbiome_run_ownership`;
- `galaxy_artifacts` → platform dataset and project owner;
- `audit_events` → actor/target convention rather than a dedicated owner field.

### Foreign-key reality

The reviewed application migrations mostly create tables with text public IDs and indexes, not FK relationships between application records. The explicit cascades in `0014_identity.sql` cover Better Auth's session/account and external-identity tables pointing to `user`; they do not cascade from a deleted user into projects, datasets, requests, plans, jobs, results, reports or provider rows.

**Consequence:** account deletion cannot be implemented safely by enabling Better Auth's auth-user deletion alone. An application-owned, owner-scoped deletion/anonymization workflow must first find every dependent row and provider-side copy.

## 4. Existing delete/archive behaviour

- Workspace project routes expose create/list/get/patch and archive/status transitions. Archive sets project status; it is not deletion.
- There is no general `DELETE /api/workspace/projects/:id`, `DELETE /api/workspace/datasets/:id`, `DELETE /api/ai/requests/:id`, or owner-scoped D1 research-run deletion route in the reviewed Worker route/code paths.
- `POST /api/artifacts/delete` is for the R2 object-store artifact path. It requires an authenticated principal and a functioning artifact store. It is not a general deletion handler for inline D1 `datasets.fasta_text`, `jobs.inputs_json`, `artifacts.content`, `protein_runs.result_json`, or `report_runs.report_html`.
- Galaxy artifact `deleted_at` is a local soft-delete of the metadata reference. It does not prove the file was removed from Galaxy history.
- Research Assistant and workspace browser-local stores can be cleared locally, but browser-local removal does not delete server-side D1 records. Conversely, deleting server-side records would not automatically clear all browser tabs/devices.

## 5. Retention status — no policy selected

The source tree does not define an approved retention period or automated purge schedule for FASTA, results, reports, provenance, consent/transfer ledgers, browser-local history, or provider-side data. A TTL on a single-use consent token is not a retention rule for the dataset and result records.

Before implementing destructive or scheduled deletion, the owner needs to decide at least:

| Decision | Options to evaluate | Consequence |
|---|---|---|
| Raw sequence inputs (FASTA/FASTQ/barcodes/metadata) | Keep until user deletion; or delete after an owner-approved period after all dependent jobs finish. | Shorter retention reduces exposure but may prevent rerun/reproducibility and may invalidate stored reports that embed the original input. |
| Derived results/reports/provenance | Delete with input/project; or allow explicit “keep derived results” choice. | Keeping them may preserve research value, but they may contain sequence identifiers, annotations or embedded data and need their own access/retention rule. |
| Failed/cancelled/incomplete jobs | Delete promptly after an owner-approved diagnostic window; or keep minimal failure metadata. | Full job JSON may contain input bytes. Minimal diagnostics should omit sequence content and secrets. |
| Audit/consent/transfer metadata | Retain a minimal non-content record for an owner-approved period; redact content-bearing fields where policy permits. | Deleting audit evidence can impair investigations; keeping stable identifiers/actor values forever can undermine deletion expectations. |
| Provider-side copies (NCBI, Galaxy, EBI/InterPro) | Delete where a documented provider API supports it; otherwise disclose external retention/deletion limitations. | The platform cannot promise provider purge unless it verifies a provider-specific operation and its outcome. |
| Browser-local history/conversations | Clear on explicit user action, sign-out/account deletion and offer a one-click local-data reset. | This only affects the current browser storage and cannot reach another browser/device. |
| Account deletion | Delete auth rows only after research-data disposition is complete; or block/confirm until user selects a research-data outcome. | Better Auth user deletion alone leaves app-owned D1 research rows orphaned. |

No numeric duration in this table is a selected policy. This audit deliberately does not select one.

## 6. Proposed safe deletion model — recommendation for owner review

This is a design recommendation only; it is not implemented.

1. **Make delete a two-phase state transition.** First mark the selected dataset/project/run `deletion_pending` and make all read, export, assistant, resume, and provider actions fail closed. Then delete platform-controlled content and verify its absence before setting `deleted`.
2. **Use owner-scoped, explicit dependency resolution.** Resolve the verified human owner from session, then enumerate associated dataset/request/plan/approval/job/tool-run/artifact/report/provenance/provider rows. Never accept an owner ID from the client.
3. **Treat raw and derived content separately.** Explicitly disclose whether the operation will remove raw inputs, result/artifact content, report HTML, provenance and indexes. Do not silently preserve report/input duplicates.
4. **Treat audit separately.** Preserve only the minimum audit event required by the owner-approved policy, and avoid retaining sequence text, tokens, raw provider bodies or secrets. Anonymization/redaction semantics must be defined before coding because audit rows are used as the platform's evidence trail.
5. **Treat external bytes separately.** Attempt only a documented provider-native delete/cancel operation after verifying the exact provider job/dataset belongs to the same user and history. Record a truthful `provider_copy_deleted`, `provider_copy_unavailable`, or `provider_copy_not_supported` result; never claim local deletion proves remote deletion.
6. **Make retries idempotent.** A repeated delete request must continue/reconcile the same deletion operation and not recreate data. Partial failure must remain `deletion_pending`, be visible to the owner, and be retryable.
7. **Sequence account deletion last.** First complete or explicitly disposition research-data deletion; then revoke sessions and delete Better Auth account/user records. Do not remove the only identity needed to authorize cleanup before the cleanup ledger is complete.

## 7. Owner decisions required before implementation

No code or migration should implement any of these until the owner confirms:

- What should project deletion do to its datasets, runs, reports and provenance?
- Should a user be able to delete one dataset/run independently of its project?
- Should derived reports/results be kept when the raw input is deleted, or should everything be deleted together by default?
- What retention period (if any) applies to active projects, completed runs, failed runs and audit metadata?
- What audit metadata must remain after account deletion, and for how long? Is pseudonymization acceptable?
- Should account deletion be offered in-product now, or remain disabled until all data-disposition paths are available?
- For Galaxy/NCBI/EBI records that cannot be deleted by an available API, what disclosure and local tombstone behaviour should be shown?

## 8. Source references inspected

The inventory is grounded in the reviewed branch files below. Historical design documents are not treated as proof where source code or migrations show a different state.

- `web-platform/migrations/0001_create_blast_requests.sql`
- `web-platform/migrations/0002_ai_platform.sql`
- `web-platform/migrations/0003_blast_consent.sql`
- `web-platform/migrations/0007_provider_governor.sql`
- `web-platform/migrations/0009_galaxy_artifacts.sql`
- `web-platform/migrations/0011_workspace.sql`
- `web-platform/migrations/0012_protein.sql`
- `web-platform/migrations/0013_microbiome.sql`
- `web-platform/migrations/0014_identity.sql`
- `web-platform/migrations/0014_microbiome_result_ownership.sql`
- `web-platform/migrations/0015_provider_ownership_consent.sql`
- `web-platform/migrations/0016_blast_ownership.sql`
- `web-platform/migrations/0017_ai_requests_plans_owner.sql`
- `web-platform/functions/api/ai/requests/index.js`
- `web-platform/functions/api/ai/plans/[id]/approve.js`
- `web-platform/functions/api/ai/jobs/[id]/result.js`
- `web-platform/functions/api/ai/_lib.js`
- `web-platform/functions/api/blast/_lib.js`
- `web-platform/functions/api/blast/ownership.js`
- `web-platform/functions/api/protein/runs.js`
- `web-platform/functions/api/ai/workflows/microbiome/ownership.js`
- `web-platform/functions/api/workspace/projects/[id]/archive.js`
- `web-platform/functions/api/workspace/projects/[id]/index.js`
- `web-platform/functions/api/artifacts/delete.js`
- `web-platform/functions/api/auth/config.js`
- `web-platform/functions/api/auth/_lib.js`
- `web-platform/public/js/workspace.js`
- `web-platform/public/js/research-history.js`
- `docs/PRIVACY_DATA_FLOW_M78.md`
- `docs/M7_18_RESEARCH_ASSISTANT.md`

---

**Status:** Inventory complete; policy decision pending. No retention or deletion behaviour has been changed.
