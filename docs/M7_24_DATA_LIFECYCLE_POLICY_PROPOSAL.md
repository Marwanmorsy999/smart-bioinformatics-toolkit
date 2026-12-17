# Research Data Lifecycle — Owner Decision Proposal

**Status:** PROPOSAL ONLY — not adopted and not implemented  
**Prepared:** 2026-12-18  
**Repository HEAD revalidated:** `710e8891b3e0e28d4bdb37f5cc71b21925c58470` (`phase-1-robustness-safety`)  
**Related issue:** [#25 — Define researcher data retention, deletion, and account lifecycle controls](https://github.com/Marwanmorsy999/smart-bioinformatics-toolkit/issues/25)  
**Source inventory:** [M7.23 data lifecycle inventory](M7_23_DATA_LIFECYCLE_INVENTORY.md)

> **Safety boundary:** this document proposes decisions for the owner. It does not set a retention period, add a purge schedule, change code or migrations, query or delete D1 rows, contact providers, activate R2, or touch production. No destructive work should begin until the owner records the relevant decisions.

## 1. Revalidation since the inventory merge

The source inventory was merged in PR #26. I compared its merge base `c5011dd76f42f198d0b244fdcc70504fe362ab68` with the current branch HEAD above (nine commits ahead).

The changed paths include BLAST submission/result handling, protein workflow handling, assistant orchestration, workspace/workbench flows, privacy wording, and two additive pacing migrations. The current protein migration `0019_protein_status_poll_throttle.sql` adds per-run poll timestamps and counters; it does not add a retention or deletion mechanism. The current request path still stores FASTA in `datasets.fasta_text`; approval still creates a job input copy; protein execution still persists input/result artifacts and result JSON. The existing project archive and R2 artifact deletion handlers remain distinct from general D1 research-data deletion.

**Revalidated conclusion:** the inventory's central lifecycle findings remain valid at this HEAD. There is still no implemented general owner-scoped deletion route for D1 datasets, AI requests, projects, runs, reports, or account-owned research data. No automatic expiry policy is present. This is a source review, not a live D1 census.

## 2. Recommended baseline for owner approval

The following is my recommended starting policy. It deliberately sets **no numeric retention period**. Choosing a duration without an agreed research, institutional, or legal requirement would be arbitrary.

| Data class / action | Recommended default to approve | Consequence and trade-off |
|---|---|---|
| Active projects, datasets, runs, reports and provenance | Retain while the account is active until the owner explicitly deletes the relevant data. Do not expire by age or inactivity by default. | Preserves research reproducibility and avoids silently deleting ongoing work. Abandoned data remains stored until a deletion request or a separately approved inactivity policy. |
| Dataset deletion | Offer an explicit owner-only delete action. By default remove the raw input and every platform-controlled copy or derivative that can contain or depend on it: queued job inputs, stored provider payloads, result JSON, D1 artifact content, report HTML, provenance payloads, and dataset/run indexes. | Strong privacy outcome and simpler user expectation. A researcher may lose rerun capability and prior reports. Show the dependency impact before confirmation. |
| Project deletion | Keep **archive** as a reversible organization action. Add a separately labelled delete-project action that removes all project-owned datasets and dependent runs/results/reports/provenance under the same deletion rules. | Avoids treating archive as erasure. Project deletion can remove substantial work, so require a dependency preview and fresh confirmation. |
| Derived results when raw input is deleted | Delete dependent derived content by default; do not silently retain result/report files that may embed identifiers, sequence-derived information, or input fragments. A future export-before-delete flow may let the researcher keep a local copy. | Reduces the risk of retaining derivatives after claiming the source was deleted. Preserving selected derived records needs a separately designed and disclosed rule. |
| Failed, cancelled and incomplete jobs | Keep under the same user-controlled policy while active; delete input-bearing payloads with the owning dataset/project. Retain only minimal diagnostics if separately approved. | Full job JSON may contain input data. No time-based purge is recommended until a duration is approved. |
| Audit, consent and transfer records | Retain only the minimum operational proof needed for accountability; never retain raw sequence, consent token, secret, raw provider body, or unbounded user text in a deletion record. Treat sequence hashes and stable IDs as potentially linkable, not automatically anonymous. | Minimal audit improves accountability but can still identify a person or dataset. Duration, pseudonymization method and legal-hold exceptions remain owner decisions. |
| Browser-local conversations/history/workspace metadata | Provide a clear local-data reset and clear this app's browser storage on sign-out or account deletion where possible; notify other open tabs. Explain that another browser/device cannot be remotely cleared by this local operation. | Improves local privacy without implying server-side D1 deletion. The current Research Assistant conversation store is browser-local, not a D1 conversation archive. |
| NCBI, Galaxy, EBI/InterPro and other provider copies | Request cancellation/deletion only where the provider documents a supported operation and the exact remote record is verified as belonging to the same researcher. Otherwise disclose the remote copy as **not deleted or not verifiable**. | Local deletion cannot prove provider-side erasure. Do not claim a remote copy was purged because the platform hid or removed its D1 reference. |
| Account deletion | Keep self-service account deletion disabled until the application can complete and verify research-data disposition. When implemented, process research-data deletion first, revoke sessions as the final access step, and delete the Better Auth user record last. | Better Auth auth-table cascades do not remove application-owned research rows. Enabling auth-user deletion first risks orphaning research data. |
| Backups and restores | Make no promise of immediate backup erasure until actual D1 backup/restore retention and provider terms are verified. Ensure any future restore process reapplies deletion tombstones before serving restored data. | Live-row deletion and backup expiry are separate operations. A restore must not resurrect previously deleted data. |

## 3. Required product behaviour once policy is approved

1. **Preview before delete.** Show the owner the affected projects, datasets, runs, report/artifact counts, and known external provider references. Do not expose another owner's data during preview.
2. **Two-phase, idempotent deletion.** Create a deletion operation, mark its scope pending, and block new reads, exports, recovery, assistant reuse, and provider submissions for affected records. Retrying the same operation must continue reconciliation rather than duplicate or reverse it.
3. **Resolve ownership from the authenticated session.** Never accept an owner ID from the client. Walk the existing dataset → request/plan → job/run → tool/artifact/report relationships and separate protein, microbiome, Galaxy and provider ownership mappings. Fail closed on ambiguous or missing ownership.
4. **Delete platform copies in a transaction where possible.** Enumerate every content-bearing column and duplicate. Do not rely on `ON DELETE CASCADE` for application tables that have no declared foreign keys.
5. **Reconcile provider copies separately.** Record whether each remote operation is supported, attempted, confirmed, unavailable, or failed. Keep the result truthful and retryable; local metadata deletion is not remote byte deletion.
6. **Preserve only approved audit metadata.** The deletion operation must not copy raw input, full provider responses, tokens, secrets, or unrestricted request text into its own log.
7. **Keep deletion tombstones through restore.** A platform restore must replay completed/pending deletions before affected data becomes readable again.
8. **Account deletion last.** Do not delete the only identity needed to authorize and reconcile data cleanup. Do not enable Better Auth user deletion until this orchestration exists and is tested.

## 4. Owner decisions still required

These recommendations are not authorization to implement. Please record the following decisions in issue #25 before destructive work:

- **Retention:** approve user-controlled retention with no age/inactivity purge as the initial default, or specify separate durations for active projects, completed runs, failed jobs, and audit metadata.
- **Deletion scope:** approve deleting all dependent derived results/reports with a dataset by default, or specify which derived records may be preserved and how they are separated from source inputs.
- **Project deletion:** confirm that deleting a project deletes all project-owned datasets and dependent results, rather than only archiving it.
- **Audit:** choose required audit fields, pseudonymization/re-identification rules, retention duration, and any legal/institutional hold exception.
- **Provider copies:** approve best-effort provider-native deletion where supported, with explicit “not deleted / not verifiable” disclosure otherwise.
- **Account deletion:** keep it unavailable until the complete application cleanup workflow is shipped and verified, or explicitly choose another supported process.
- **Backups:** approve user-facing wording only after D1 backup/restore behaviour and retention are verified against the actual account configuration.

## 5. Implementation acceptance gates

No implementation should start until the relevant owner decisions are recorded. After approval, implementation should be staging-only and additive:

- Build a complete deletion dependency map from current schema and handlers before writing SQL.
- Use synthetic owners and synthetic FASTA sentinels only; no real research data in deletion tests.
- Prove cross-owner deletion is denied, missing/ambiguous ownership fails closed, repeated deletion is idempotent, partial provider failure is visible/retryable, and deleted content cannot be read through result, report, artifact, recovery, history, assistant, or workspace routes.
- Test transaction rollback and multi-table cleanup with the real SQLite/D1-compatible schema.
- Test restore/tombstone reconciliation before promising backup erasure.
- Verify exact GitHub SHA, CI, staging Worker version and deployment ID. Production, provider credentials, paid calls, external submissions and R2 activation remain out of scope unless separately authorized.

**Current disposition:** proposal ready for owner decision. No retention period selected; no records deleted; no migrations or runtime behaviour changed.
