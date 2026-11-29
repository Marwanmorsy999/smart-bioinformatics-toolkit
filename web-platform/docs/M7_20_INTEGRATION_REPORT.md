# M7.20 Controlled Platform Integration and End-to-End Acceptance

**Branch:** `integration/m7-20` · **Base HEAD before this task:** `2abe74eb9adfebe87c4f9ff1d829f4659eba53da`

All work below is local only. Every Wrangler invocation used `--local --config wrangler.local.toml --persist-to D:\DevCache\Temp\m720-local-state` (or the explicitly named isolated upgrade state directory). No `--remote`, deploy, hosted database, shared/staging/production resource, provider request, Galaxy/9Router/smarts.bio call, R2 provisioning, credential rotation or scientific job was used. `GALAXY_ENABLED=false`, `NINEROUTER_ENABLED=false`, `SMARTSBIO_ENABLED=false` and `AUTH_ENABLED="true"` were confirmed in the gitignored generated `wrangler.local.toml`.

## 1. Ordered merges (prepared before this task; not redone)

| Order | Commit | Subject |
| --- | --- | --- |
| 1 | `236f35ccc90837aa9e55d18a9cb6b45f25a23703` | `merge(m7-20): integrate M7.16C legacy run security` (source `814f241`, `--no-ff`) |
| 2 | `03d84f3f2e0dbd4411df7e9041476cc9e95092b7` | `merge(m7-20): integrate M7.18.2 association-intent` (source `a11a48c`, `--no-ff`) |
| 3 | `2abe74eb9adfebe87c4f9ff1d829f4659eba53da` | `merge(m7-20): integrate M7.17.1 studio hardening` (source `12dc134`, `--no-ff`) |

`git log --oneline -3` at task start produced exactly those three commits in reverse order.

## 2. Migration verification (local D1)

### 2.1 Migration directory and sorted order

`Get-ChildItem migrations/*.sql | Sort-Object Name` produced 15 files:

```
0001_create_blast_requests.sql, 0002_ai_platform.sql, 0003_blast_consent.sql,
0004_blast_consent_unique.sql, 0006_agent_heartbeat.sql, 0007_provider_governor.sql,
0008_consent_used_at.sql, 0009_galaxy_artifacts.sql, 0010_provider_jobs_detail.sql,
0011_workspace.sql, 0012_protein.sql, 0013_microbiome.sql, 0014_identity.sql,
0014_microbiome_result_ownership.sql, 0015_provider_ownership_consent.sql
```

Sorted order applies `0014_identity.sql` **before** `0014_microbiome_result_ownership.sql` (lexicographic `identity` < `microbiome...`), then `0015_provider_ownership_consent.sql`. This is the order the setup harness uses and the order used for all checks below.

### 2.2 Clean migration from an empty database — PASS

Attempted harness first:

```
node scripts/m716-local-setup.mjs D:\DevCache\Temp\m720-local-state
→ Error: Migration 0001_create_blast_requests.sql failed (exit null)
   (spawnSync npx.cmd EINVAL on Windows without shell:true)
```

The harness did successfully generate the gitignored `wrangler.local.toml` and `.dev.vars` before failing. Because of the Windows spawn defect (recorded as D1 below), migrations were applied with the harness's exact command shape via a local PowerShell loop:

```
npx wrangler d1 execute smart-bioinformatics-m716-local --local --config wrangler.local.toml --persist-to "D:\DevCache\Temp\m720-local-state" --file "migrations/<name>"
```

All 15 files returned exit 0. Representative output: `🚣 22 commands executed successfully.` (0002), `🚣 19 commands executed successfully.` (0011), `🚣 9 commands executed successfully.` (both 0014 files and 0015). Full transcript: `D:\DevCache\Temp\m720-migrations-clean.log`.

### 2.3 Upgrade path (pre-ownership schema → current) — PASS

Fresh isolated state `D:\DevCache\Temp\m720-upgrade-state2`:

1. Applied sorted migrations through `0014_identity.sql` (13 files, all exit 0).
2. Pre-upgrade query (`D:\DevCache\Temp\m720-verify-upgrade.sql`) returned `user`, `session`, `account`, `verification` present; **no** `microbiome_run_ownership` / `artifact_upload_ledger`; `consent_owner_columns: 0`.
3. Applied `0014_microbiome_result_ownership.sql` and `0015_provider_ownership_consent.sql` (both exit 0).
4. Post-upgrade query (`D:\DevCache\Temp\m720-verify-schema.sql`) returned `microbiome_run_ownership` and `artifact_upload_ledger` present, all four Better Auth tables present, and the exact seed row below.

Exact public-demo seed row (`migrations/0014_microbiome_result_ownership.sql:21-22`; confirmed by query):

```
run_id = 'job_a8817e35d7534d98', owner = NULL, project_id = NULL, is_demo = 1
```

`microbiome_run_ownership` columns: `run_id TEXT PRIMARY KEY`, `owner TEXT`, `project_id TEXT`, `is_demo INTEGER NOT NULL DEFAULT 0`. 0015 columns confirmed on `provider_consents` (`owner`, `dataset_sha256`, `operation`, `transfer_scope`), `provider_jobs`, `provider_transfers`, `provider_artifacts` (`owner`) and `artifact_upload_ledger` (`id`, `owner`, `dataset_id`, `artifact_id`, `bytes`, `status`, `created_at`).

### 2.4 Re-application / idempotency — DEFECT RECORDED (D2)

Re-running every migration against the already-migrated `m720-local-state` produced:

| Migration | Result |
| --- | --- |
| `0008_consent_used_at.sql` | FAIL — `duplicate column name: used_at: SQLITE_ERROR` |
| `0010_provider_jobs_detail.sql` | FAIL — `duplicate column name: detail_json: SQLITE_ERROR` |
| `0011_workspace.sql` | FAIL — `duplicate column name: description: SQLITE_ERROR` |
| `0015_provider_ownership_consent.sql` | FAIL — `duplicate column name: owner: SQLITE_ERROR` |
| all other 11 files | exit 0 (CREATE TABLE/INDEX IF NOT EXISTS forms are idempotent) |

Transcript: `D:\DevCache\Temp\m720-migrations-reapply.log`. All four failures are pre-existing `ALTER TABLE ... ADD COLUMN` migrations (three predate M7.20; 0015 came from M7.15). SQLite has no portable `ADD COLUMN IF NOT EXISTS`, so a correct fix belongs in a migration runner or historical migration rewrite, not in a new migration. **Decision:** recorded as a defect but classified as a pre-existing local-setup limitation, not an integration defect introduced by these merges; no new migration was added (per task constraint), and no runtime/security impact was observed because clean application and the upgrade path both succeed. The setup harness must be run against a fresh isolated state directory.

## 3. Security consistency inspection (combined tree)

All checks below were additionally exercised live against the real Worker with real sessions; Appendix A is the full PASS/FAIL matrix.

### 3.1 Microbiome result access

| Check | Code evidence | Live result |
| --- | --- | --- |
| Exact ID grammar and exact demo allowlist | `functions/api/ai/workflows/microbiome/ownership.js:12-19,28-31` | PASS — malformed id → 400 |
| Demo allowed only by stored `is_demo=1` row | `ownership.js:37-45`; seed `0014_microbiome_result_ownership.sql:21-22` | PASS — anonymous demo 200 / `access=public_demo` |
| Private run requires stored owner row + verified human session | `ownership.js:47-70` | PASS |
| Anonymous / operator-token-only denied | `ownership.js:55-65` (`operator token cannot access a private result`) | PASS — both 401 `sign_in_required` |
| Cross-owner denied | `ownership.js:67-69` | PASS — 403 `no_access` |
| No export/recovery disclosure before authorization | `workflows/microbiome/result.js:7-10`, `artifact.js:7-10`, `engine.js:4882,4936`; `runs/[id]/recovery.js:461-464,588-595` | PASS — denial bodies contained only error/code, no science fields |
| Demo read-only | `functions/api/ai/run_ownership.js:303-313,354-365` | PASS — anonymous and signed-in `POST ...advance` → 403 `demo_read_only` |

### 3.2 Legacy run security (M7.16C)

Owner resolution is authoritative-row-only with fail-closed ambiguity (`run_ownership.js:70-142`), human/operator separation (`:146-182`), authenticated-only 404 disclosure (`:184-192`), run/plan gates (`:194-251`), and one HTTP boundary guard requiring explicit `approved === true` for mutations (`:276-301,337-375`). Handlers gated before reading content:

- run detail `functions/api/ai/runs/[id]/index.js:17-24`
- recovery `functions/api/ai/runs/[id]/recovery.js:588-595`
- report `functions/api/ai/runs/[id]/report.js:6-12`; job report `functions/api/ai/jobs/[id]/report.js:12-23`
- provenance `functions/api/ai/runs/[id]/provenance.js:4-10`
- plan retrieve `functions/api/ai/plans/[id]/index.js:6-12`; plan approval `functions/api/ai/plans/[id]/approve.js:47-56` (per-step consent still enforced at `:114-136,206-235`)
- status/advance/retry/resume/continue/refresh/dataset-detail/import-job/submission-failures via `guardRunRequest` (e.g. `workflows/microbiome/advance.js:7-10`, `status.js:8-11`)

Live: owner 200 for detail/recovery/plan/report/provenance, cross-owner 403, anonymous 401, mutation without `approved:true` 400 `approval_required`, no denial body leaked artifacts, stored plans or execution output.

### 3.3 Assistant security

- `/api/assistant/interpret` uses the M7.16B decision via `functions/api/assistant/_result-access.js:39-99`: strict `job_` grammar, owner gate bound to the **original** authenticated request, header-free synthetic result request, 409 only after authorization. `research.js:795-818` returns denials verbatim.
- Owner interpretation PASS (`access=private_owner`); cross-owner 403; anonymous 401; demo `access=public_demo` visibly distinguished.
- Owner-scoped context: `functions/api/assistant/_research-context.js:44-90`; `research.js:250-261` binds the server-derived owner for question briefs. Live: A can read project A, B/A cannot read each other's projects (404).
- Account-scoped browser conversations: `public/js/research-assistant.js:13,154-206,648-688`; opaque `scope_` from `research.js:820-857`. Live: distinct opaque scopes and B's browser saw none of A's conversations.
- No LLM provider: `_research-context.js:17-28`, `functions/api/assistant/index.js:228-242`; live `/context.provider = {available:false, reason:"no_enabled_llm_provider"}` and UI banner disabled the composer. No mock text was represented as model output.

### 3.4 Scientific planning (M7.18.2)

`research.js:101-123` (`hasAssociationIntent`), `:297-389` (`catalogAlternatives`), `:455-548` (`onPlan`):

- Association intent is a hard override; association questions get `status=blocked`, `plan_status=incomplete`, zero steps, no BLASTN/taxonomy alternative, and an explicit `catalog_check` stating no association/stats tool is registered.
- Legitimate identification wording still yields consent-gated `ncbi.blastn` in `method_alternatives`; `execution.submitted=false`, `requires_approval=true`, `consent_required=true`.
- No plan from this endpoint is auto-approved or executed (`NO_EXECUTION_NOTE`, `execution.submitted=false`).
- Live: association, group-comparison and BLASTN questions all behaved as above.

## 4. Real Better Auth owner-session evidence

Real sign-up through `/workspace.html` on `http://127.0.0.1:8787` (not the QA shim) with fresh `@example.test` identities; sessions are HttpOnly cookies verified server-side:

- Owner A: `m720a-mx2a1eiw1ef2b4@example.test`, Better Auth user id `BKf9SE0dHbVFlkok2Ka9Idm4LbPE9Gi5`, owner `usr_BKf9SE0dHbVFlkok2Ka9Idm4LbPE9Gi5`, project `proj_a60ec8c6a8ac1b21` (dataset `ds_492be76a58907fed`).
- Researcher B: `m720b-mx2a1eiw1ef2b4@example.test`, user id `051Tg7SLPLGG5vDgyRBXmpWHRbgKyWd6`, independent project `proj_e53bcbf89dad971b`.
- A local private run `job_5f8a3c2b9d1e4a70` was seeded with a real `microbiome_run_ownership` row mapping it to A's `usr_` owner and a legacy `jobs` row bound to A's dataset, so both the M7.16B and M7.16C gates resolve the same single authoritative owner. **The result JSON was copied from the committed genuine M7.14.3 snapshot and relabelled to this private run; it is a local access-control fixture, not a new provider job or newly generated scientific result.**
- `/api/assistant/identity` returned `human_session` with distinct opaque scopes `scope_098e9021155622e3` (A) and `scope_f87ebab935928cf4` (B). Both values were re-verified independently by hashing the two Better Auth user ids through `opaqueAccountScope()` (`functions/api/assistant/research.js:822-825`) and against the raw harness JSON `D:\DevCache\Temp\m720-integration-results.json` / Appendix A.
- Studio opened the private run in A's real browser session and showed `Loaded genuine result job_5f8a3c2b9d1e4a70`; B got `Access denied (HTTP 403)` and anonymous got `Sign-in required (HTTP 401)`; neither fell back to the demo.

## 5. Studio export evidence (eight exports, real secured endpoint + real browser)

Downloads were triggered through `public/js/microbiome-studio.js` in A's authenticated browser against the real Worker on 8787. Blob MIME was captured from the constructed `Blob`, bytes from the saved download, SHA-256 computed locally in Node:

| Export | Bytes | Blob MIME | SHA-256 (download) vs recorded |
| --- | ---: | --- | --- |
| feature-table.tsv | 72865 | `text/tab-separated-values;charset=utf-8` | `ba92b702…0f697` MATCH |
| rep-seqs.fasta | 111617 | `text/x-fasta;charset=utf-8` | `9531728c…e86f6c` MATCH |
| taxonomy.tsv | 104207 | `text/tab-separated-values;charset=utf-8` | `db26f6da…4b85f` MATCH |
| alpha-diversity.tsv | 716 | `text/tab-separated-values;charset=utf-8` | `46a0cfb5…ad4d9b` MATCH |
| distance-matrix.tsv | 10044 | `text/tab-separated-values;charset=utf-8` | `b3a2bd94…071142` MATCH |
| pcoa-coordinates.tsv | 1310 | `text/tab-separated-values;charset=utf-8` | `a66e7927…8cf7cf12eb55` MATCH |
| report.txt | 1356 | `text/plain;charset=utf-8` | `0e25b060…6920c` MATCH |
| manifest.json | 7459 | `application/json` | `42df92b5…ef9311b` MATCH |

Full digests are in the raw JSON at `D:\DevCache\Temp\m720-integration-results.json`. Downloaded bytes equal the UTF-8 encoding of the payload content exactly (no re-encoding or newline conversion). The UI status explicitly says the SHA-256 is a **local calculation compared with a checksum in the same response**, and is **NOT independent upstream source-artifact verification**. The UI note also says a server-rebuilt derived file may differ from the untouched upstream artifact; for `report.txt` and `manifest.json` the stored `bytes` metadata (1356/7459) differs from the payload content length (1354/7455), consistent with the disclosed server-rebuild/source distinction — the downloads preserve the payload bytes, not the upstream source bytes.

Fresh integrated screenshots at 1440×900 and 390×844 are committed under `web-platform/evidence-m7-20/` (8 PNGs).

## 6. Aggregate test results

| Suite | Command | Result |
| --- | --- | --- |
| Full unit suite | `npm test` (baseline, after F1, and after F2/F3) | 1159 tests, 1159 pass, 0 fail, 0 skip |
| Targeted security/assistant unit suites | `node --test tests/m7_16b_result_ownership.test.mjs tests/m7_16c_legacy_run_security.test.mjs tests/m7_18_1_security_integration.test.mjs tests/m7_18_research_questions.test.mjs tests/m7_18_research_plan.test.mjs tests/m7_18_research_interpret.test.mjs tests/m7_18_research_context.test.mjs tests/m7_16_auth_session.test.mjs tests/workspace.test.mjs` | 127 pass, 0 fail |
| Studio hardening | `node tests/m7_17_1_studio_hardening.e2e.mjs` | 209 PASS, 0 FAIL (committed snapshot + labeled route doubles) |
| Studio acceptance | `STUDIO_BASE=http://127.0.0.1:8740 node tests/m7_17_microbiome_studio.e2e.mjs` | 33 PASS, 0 FAIL (QA shim snapshot-derived; first attempt without a server exited 2) |
| Research browser | `node tests/m7_18_research_browser.e2e.mjs` | PASS — explicitly labeled TEST DOUBLE API responses |
| M7.16 runtime | `node tests/m7_16_local_runtime.e2e.mjs` | PASS — 8 page observation sets; real auth through the QA shim, snapshot-derived result |
| Phylo browser | `npm run test:e2e` | PASS |
| UI/UX browser | `node tests/uiux_browser.e2e.mjs` | 10 pass, 0 fail |
| 16S browser | `node tests/sixteen_s.e2e.mjs` | after fix: 3 pass, 0 fail, 1 skip (live NCBI opt-in); before fix: 2 pass, 1 fail, 1 skip |
| M7.4.2 browser | `node tests/m7_4_2_browser.e2e.mjs` | after fix: 9 pass, 0 fail; before fix: 8 pass, 1 fail |
| New M7.20 regression | `node tests/m7_20_assistant_context.e2e.mjs` | 4 pass (genuine snapshot / 403 denial test doubles; no live provider) |
| Integrated real-session harness | `node _m720-integration-check.mjs` (temporary, not committed) | **95 checks, 95 PASS, 0 FAIL** |
| `npm run test:workspace-e2e` | `node tests/workspace.e2e.mjs` | **PASS — full suite** after F2 (previously 1 FAIL from the stale banner assertion) |

`git diff --check` on the clean working tree returned exit 0. For the committed delta, `git diff --check 551767f HEAD` returned exit 2 with one finding: `web-platform/functions/api/ai/run_ownership.js:377: new blank line at EOF.` That trailing blank line is inherited byte-for-byte from the M7.16C source branch; the security helper was deliberately left byte-identical to its source. It is recorded as a harmless hygiene note (M2), not a runtime or security defect.

## 7. Fixes made in this task

### F1 — assistant page loaded a demo result without an explicit action

- **Reproduction:** `node tests/m7_4_2_browser.e2e.mjs` and `node tests/sixteen_s.e2e.mjs` both failed with an unexpected `GET /api/ai/workflows/microbiome/result?run_id=job_a8817e35d7534d98` from the `assistant.html` page and a 404 console error, even when the page was opened without a `run_id`.
- **Root cause:** `public/js/assistant-context.js:11` defaulted to the public demo run id on every load. This also conflicted with the M7.18 explicit-selection rule.
- **Narrow fix:** require an explicit, grammatically valid `run_id` query parameter; otherwise hide the context panel and make no fetch. No result data, authorization or provider behavior was changed.
- **Regression coverage:** new `tests/m7_20_assistant_context.e2e.mjs` (no id → 0 fetches/hidden; valid id → 1 fetch/shown with genuine stored values; malformed id → 0 fetches/hidden; denied 403 → 1 fetch/shown honest denial). The two previously failing suites now pass.
- **Verification:** 4/4 new regression checks, 9/9 M7.4.2, 3/3+1 skip 16S.

### F2 — stale workspace E2E banner assertion

- **Reproduction:** `npm run test:workspace-e2e` failed at `tests/workspace.e2e.mjs:38` with `AssertionError [ERR_ASSERTION]: The input did not match the regular expression /Local browser session — not persisted to the server; no server-side ownership applies/. Input: 'Three access modes: a server-verified researcher session (HttpOnly cookie), an operator API token (not a visitor login), or a local browser session kept only in this browser. A verified researcher session takes precedence over the operator token.'`
- **Authoritative-source reasoning:** tester-verified commit `9199a65` (ancestor of base `551767f`, hence of this branch) rewrote the copy at `public/workspace.html:43` without updating the test; before this fix neither file had changed in `236f35c..d1c879c` (the copy has been unchanged since `9199a65`, and `f7b37f3` updated only the stale test assertion, leaving `public/workspace.html` untouched). The current HTML copy is authoritative and truthful, so the product was **not** altered.
- **Narrow fix (test-only):** the test now extracts the expected `#ws-mode-banner` text directly from `public/workspace.html` and asserts exact equality, plus explicit invariant checks that the banner discloses three access modes, the server-verified session (HttpOnly cookie), the operator API token (not a visitor login), the browser-only local session, and session-over-token precedence. Nothing was deleted, skipped or reduced to a trivial match; `assert.match` on `#ws-mode-label` was kept unchanged.
- **Verification:** `npm run test:workspace-e2e` → `M7.4 workspace E2E: PASS (local project -> dataset -> planned run -> distinct statuses -> labelled sample; screenshot: …test-results\m7_4_workspace.png)`, full suite, no secondary failures.

### F3 — denied assistant context rendered an empty visible panel

- **Reproduction:** with the new explicit-selection behavior, opening `assistant.html?run_id=<known but denied>` made the 401/403 branch of `public/js/assistant-context.js` add the honest error to a detached `list` without appending the heading/note/list to the panel, leaving an empty visible panel.
- **Narrow fix:** append `title, note, list` in the non-OK branch (mirroring the catch branch), so the denial message is actually displayed. No authorization or result logic changed.
- **Regression coverage:** `tests/m7_20_assistant_context.e2e.mjs` gained a clearly labeled 403 test-double case asserting the panel is shown, contains `Active research context`, `no stored result available (HTTP 403)` and `No value was fabricated`, and shows no stored scientific values.
- **Verification:** 4/4 checks in the new regression suite pass.

No other product code was changed. No migration was added. No source branch was modified.

## 8. Remaining limitations and unfinished edges

1. **D1 — setup harness on Windows:** `scripts/m716-local-setup.mjs` uses `spawnSync("npx.cmd", …)` without `shell:true`; Node 24 returns `EINVAL` and the script aborts before applying migrations (confirmed with a minimal reproduction: `spawnSync ... EINVAL`; with `shell:true`, exit 0 / wrangler 4.169.1). Workaround used here: keep the generated config/secrets and apply each migration with the explicit Wrangler commands in §2.2. Not changed in this task (harness-only, outside the runtime fix scope).
2. **D2 — non-idempotent historical migrations:** see §2.4. A second run against the same D1 state fails on 0008/0010/0011/0015. No new migration added; use a fresh isolated state dir.
3. **M2 — committed-delta whitespace hygiene:** `git diff --check 551767f HEAD` reports one trailing blank line at `web-platform/functions/api/ai/run_ownership.js:377`, inherited from M7.16C. The helper was kept byte-identical to its source branch; the plain working-tree `git diff --check` is clean. No behavior impact.
4. **Pre-existing anonymous existence-oracle on assistant interpretation:** `functions/api/assistant/_result-access.js:53` delegates to `authorizeMicrobiomeAccess`; `functions/api/ai/workflows/microbiome/ownership.js:50-53` returns 403 for a well-formed unknown run id, while an existing private id reaches the human-session gate and returns 401. An anonymous caller can therefore distinguish "unknown" from "exists but private" by status code. This is inherited from M7.16B, discloses no result content, and was not introduced by M7.20; changing the uniform denial shape would alter established security behavior and was left untouched.
5. **Pre-existing staging provider flags:** `web-platform/wrangler.toml` `[env.staging.vars]` (lines 43-53) still declares `GALAXY_ENABLED = "true"` and `NINEROUTER_ENABLED = "true"`. Git blame dates these to `8cc2d93a` / `f0467431` (before this integration); `git diff 551767f HEAD -- web-platform/wrangler.toml` is empty. Top-level flags (lines 16-18) and the generated local config used for all verification are `false`; no staging environment was contacted or modified.
6. **Snapshot/provider honesty:** the integrated private-run result and the QA shim/snapshot suites use the committed genuine M7.14.3 snapshot as local fixtures. They prove authorization, UI rendering and byte handling; they are **not** evidence of a new LLM/provider output or a new scientific execution. No provider was enabled.
7. **Export `bytes` metadata:** for two server-rebuilt derived exports the recorded upstream byte count differs from the payload content length; downloads preserve payload bytes exactly. This is disclosed by the UI note and not "byte-identical to untouched upstream source".
8. **Forced-500 Studio case** used a labeled Playwright route double; it proves only that the UI fabricates no data on failure.
9. No live NCBI, Galaxy, 9Router or smarts.bio path was exercised; the assistant chat composer is disabled because no LLM provider is configured.

## 9. Remote/shared-resource statement

No remote, shared, staging or production resource was modified. No `wrangler deploy`, no `--remote`, no push, no merge into a default branch and no hosted D1/R2/KV operation was performed. All D1 state lives under `D:\DevCache\Temp\m720-*`; `.dev.vars`, `wrangler.local.toml`, cookies and DB state are gitignored and were never staged. No original implementation worktree or source branch was modified.

## Appendix A — integrated real-session matrix (95 checks)

The following matrix was produced from `D:\DevCache\Temp\m720-integration-results.json` by the temporary local harness in §6. Evidence strings are truncated to 220 characters here; raw values remain in that JSON file.

| # | Check | Result | Evidence |
| --- | --- | --- | --- |
| 1 | A: real Better Auth signup at 8787 | PASS | m720a-mx2a1eiw1ef2b4@example.test |
| 2 | A: owner project/dataset created via real UI | PASS | project=proj_a60ec8c6a8ac1b21 dataset=ds_492be76a58907fed |
| 3 | B: independent Better Auth session and project | PASS | project=proj_e53bcbf89dad971b |
| 4 | owner ids resolved from local D1 Better Auth user rows | PASS | [{"id":"BKf9SE0dHbVFlkok2Ka9Idm4LbPE9Gi5","email":"m720a-mx2a1eiw1ef2b4@example.test"},{"id":"051Tg7SLPLGG5vDgyRBXmpWHRbgKyWd6","email":"m720b-mx2a1eiw1ef2b4@example.test"}] |
| 5 | local private run seeded with real owner mapping | PASS | job_5f8a3c2b9d1e4a70 -> usr_BKf9SE0dHbVFlkok2Ka9Idm4LbPE9Gi5 |
| 6 | seeded result content provenance | PASS | result_json copied from committed docs/preview/m715-result-snapshot.json (genuine M7.14.3 snapshot), relabelled to a private local fixture; no new provider job |
| 7 | public demo result readable anonymously from real Worker | PASS | status=200 access=public_demo |
| 8 | public demo ownership row has no human owner | PASS | exports=8 |
| 9 | private result: verified owner allowed | PASS | status=200 |
| 10 | private result: no public_demo label | PASS | access=undefined |
| 11 | private result: different authenticated researcher denied | PASS | status=403 body={"error":"You do not have access to this result.","code":"no_access"} |
| 12 | private result: different authenticated researcher denied:no_science_leak | PASS | {"error":"You do not have access to this result.","code":"no_access"} |
| 13 | private result: anonymous denied | PASS | status=401 body={"error":"A verified human session is required; an operator token cannot access a private result.","code":"sign_in_required","access":"private"} |
| 14 | private result: anonymous denied:no_science_leak | PASS | {"error":"A verified human session is required; an operator token cannot access a private result.","code":"sign_in_required","access":"private"} |
| 15 | private result: operator token alone denied | PASS | status=401 body={"error":"A verified human session is required; an operator token cannot access a private result.","code":"sign_in_required","access":"private"} |
| 16 | private result: operator token alone denied:no_science_leak | PASS | {"error":"A verified human session is required; an operator token cannot access a private result.","code":"sign_in_required","access":"private"} |
| 17 | unowned private run id denied for human | PASS | status=404 body={"error":"Not found.","code":"not_found"} |
| 18 | unowned private run id denied for human:no_science_leak | PASS | {"error":"Not found.","code":"not_found"} |
| 19 | malformed run id denied | PASS | status=400 body={"error":"Invalid id.","code":"invalid_run_id"} |
| 20 | malformed run id denied:no_science_leak | PASS | {"error":"Invalid id.","code":"invalid_run_id"} |
| 21 | legacy run detail: verified owner allowed | PASS | status=200 |
| 22 | legacy run detail: cross-owner denied | PASS | status=403 body={"error":"You do not have access to this result.","code":"no_access"} |
| 23 | legacy run detail: cross-owner denied:no_science_leak | PASS | {"error":"You do not have access to this result.","code":"no_access"} |
| 24 | legacy run detail: anonymous denied | PASS | status=401 body={"error":"A verified human session is required; an operator token cannot access a private result.","code":"sign_in_required","access":"private"} |
| 25 | legacy run detail: anonymous denied:no_science_leak | PASS | {"error":"A verified human session is required; an operator token cannot access a private result.","code":"sign_in_required","access":"private"} |
| 26 | legacy recovery: verified owner allowed | PASS | status=200 |
| 27 | legacy recovery: cross-owner denied | PASS | status=403 body={"error":"You do not have access to this result.","code":"no_access"} |
| 28 | legacy recovery: cross-owner denied:no_science_leak | PASS | {"error":"You do not have access to this result.","code":"no_access"} |
| 29 | legacy recovery: anonymous denied | PASS | status=401 body={"error":"A verified human session is required; an operator token cannot access a private result.","code":"sign_in_required","access":"private"} |
| 30 | legacy recovery: anonymous denied:no_science_leak | PASS | {"error":"A verified human session is required; an operator token cannot access a private result.","code":"sign_in_required","access":"private"} |
| 31 | stored plan readable only by owner | PASS | status=200 workflow_type=microbiome |
| 32 | stored plan: cross-owner denied | PASS | status=403 body={"error":"You do not have access to this result.","code":"no_access"} |
| 33 | stored plan: cross-owner denied:no_science_leak | PASS | {"error":"You do not have access to this result.","code":"no_access"} |
| 34 | legacy report: cross-owner denied | PASS | status=403 body={"error":"You do not have access to this result.","code":"no_access"} |
| 35 | legacy report: cross-owner denied:no_science_leak | PASS | {"error":"You do not have access to this result.","code":"no_access"} |
| 36 | legacy provenance: cross-owner denied | PASS | status=403 body={"error":"You do not have access to this result.","code":"no_access"} |
| 37 | legacy provenance: cross-owner denied:no_science_leak | PASS | {"error":"You do not have access to this result.","code":"no_access"} |
| 38 | public demo is read-only: anonymous mutation rejected | PASS | status=403 code=demo_read_only |
| 39 | public demo is read-only: signed-in mutation rejected | PASS | status=403 code=demo_read_only |
| 40 | private mutation requires explicit approved:true | PASS | status=400 code=approval_required |
| 41 | assistant identity from real A session | PASS | {"authenticated":true,"account_scope":"scope_098e9021155622e3","mode":"human_session","notice":"account_scope is an opaque, server-derived local-storage namespace only. It is not a |
| 42 | assistant identity from real B session | PASS | {"authenticated":true,"account_scope":"scope_f87ebab935928cf4","mode":"human_session","notice":"account_scope is an opaque, server-derived local-storage namespace only. It is not a |
| 43 | assistant identity anonymous | PASS | {"authenticated":false,"account_scope":null,"mode":"anonymous","notice":"account_scope is an opaque, server-derived local-storage namespace only. It is not an authorization token,  |
| 44 | account scopes are distinct and opaque | PASS | scope_098e9021155622e3 vs scope_f87ebab935928cf4 |
| 45 | assistant context loads A's active project | PASS | status=200 |
| 46 | assistant context reports no LLM provider | PASS | {"available":false,"reason":"no_enabled_llm_provider"} |
| 47 | assistant context: B cannot load A's project | PASS | status=404 body={"error":"Project not found.","execution_mode":"real"} |
| 48 | assistant context: B cannot load A's project:no_science_leak | PASS | {"error":"Project not found.","execution_mode":"real"} |
| 49 | assistant context: A cannot load B's project | PASS | status=404 body={"error":"Project not found.","execution_mode":"real"} |
| 50 | assistant context: A cannot load B's project:no_science_leak | PASS | {"error":"Project not found.","execution_mode":"real"} |
| 51 | association question brief classified truthfully | PASS | status=200 kind=taxa_association |
| 52 | association plan is blocked/incomplete | PASS | status=200 plan_status=incomplete |
| 53 | association plan has no executable steps | PASS | steps=0 |
| 54 | association plan never proposes BLASTN | PASS | {"deterministic":true,"status":"blocked","plan_status":"incomplete","execution":{"submitted":false,"requires_approval":true,"consent_required":false,"approval_through":"existing plan approval UI","not |
| 55 | association plan honestly reports missing stats tool | PASS | {"deterministic":true,"status":"blocked","plan_status":"incomplete","execution":{"submitted":false,"requires_approval":true,"consent_required":false,"approval_through":"existing plan approval UI","not |
| 56 | association plan is never auto-approved or executed | PASS | {"submitted":false,"requires_approval":true,"consent_required":false,"approval_through":"existing plan approval UI","note":"This planner produced a proposal only. Nothing was submitted, approved or executed; approval hap |
| 57 | group-comparison question does not generate BLASTN plan | PASS | status=200 steps=0 |
| 58 | legitimate identification plan still proposes consent-gated BLASTN | PASS | {"deterministic":true,"status":"proposed","plan_status":"proposed","execution":{"submitted":false,"requires_approval":true,"consent_required":true,"approval_through":"existing plan approval UI","note":"This planner produ |
| 59 | legitimate identification plan is consent-gated, not auto-approved | PASS | {"submitted":false,"requires_approval":true,"consent_required":true,"approval_through":"existing plan approval UI","note":"This planner produced a proposal only. Nothing was submitted, approved or executed; approval happ |
| 60 | owner interpretation of secured private result | PASS | status=200 access=private_owner |
| 61 | cross-owner interpretation denied | PASS | status=403 body={"error":"You do not have access to this result.","code":"no_access"} |
| 62 | cross-owner interpretation denied:no_science_leak | PASS | {"error":"You do not have access to this result.","code":"no_access"} |
| 63 | anonymous interpretation denied | PASS | status=401 body={"error":"A verified human session is required; an operator token cannot access a private result.","code":"sign_in_required","access":"private"} |
| 64 | anonymous interpretation denied:no_science_leak | PASS | {"error":"A verified human session is required; an operator token cannot access a private result.","code":"sign_in_required","access":"private"} |
| 65 | public demo interpretation visibly distinguished | PASS | status=200 access=public_demo |
| 66 | Studio demo opens without auth | PASS | Loaded genuine result job_a8817e35d7534d98. All values below are read from the stored artifact. |
| 67 | Studio demo badge truthful/read-only | PASS | Demonstration dataset — job_a8817e35d7534d98 · explicitly allowlisted public run · read-only · nothing was loaded in place of a requested private run. |
| 68 | Studio private run loads for real owner session | PASS | Loaded genuine result job_5f8a3c2b9d1e4a70. All values below are read from the stored artifact. |
| 69 | Studio private run has no demo badge | PASS |  |
| 70 | Studio shows all eight exports | PASS | count=8 |
| 71 | export feature-table.tsv: filename/MIME/bytes/SHA | PASS | {"name":"feature-table.tsv","bytes":72865,"blobType":"text/tab-separated-values;charset=utf-8","sha":"ba92b7020d63f5679c43c79832f9c6a2c244faed2b4ef824fdec746b06c0f697","expectedSha":"ba92b7020d63f5679c43c79832f9c6a2c244f |
| 72 | export rep-seqs.fasta: filename/MIME/bytes/SHA | PASS | {"name":"rep-seqs.fasta","bytes":111617,"blobType":"text/x-fasta;charset=utf-8","sha":"9531728c0b00278c47980de8e511bfd09b61c8aefabfa304190afe30e86f6c6c","expectedSha":"9531728c0b00278c47980de8e511bfd09b61c8aefabfa304190a |
| 73 | export taxonomy.tsv: filename/MIME/bytes/SHA | PASS | {"name":"taxonomy.tsv","bytes":104207,"blobType":"text/tab-separated-values;charset=utf-8","sha":"db26f6dab6d5347e1ff454baa76d164f9849a12221d4b976c24ba0cbcd54b85f","expectedSha":"db26f6dab6d5347e1ff454baa76d164f9849a1222 |
| 74 | export alpha-diversity.tsv: filename/MIME/bytes/SHA | PASS | {"name":"alpha-diversity.tsv","bytes":716,"blobType":"text/tab-separated-values;charset=utf-8","sha":"46a0cfb5392b44b56b4e3a48b638eb23958ba5edc072415c541fc8369fad4d9b","expectedSha":"46a0cfb5392b44b56b4e3a48b638eb23958ba |
| 75 | export distance-matrix.tsv: filename/MIME/bytes/SHA | PASS | {"name":"distance-matrix.tsv","bytes":10044,"blobType":"text/tab-separated-values;charset=utf-8","sha":"b3a2bd944d0f6a44eb70e227d9cc15c02a0fb29a004f9397a7c97d08db107142","expectedSha":"b3a2bd944d0f6a44eb70e227d9cc15c02a0 |
| 76 | export pcoa-coordinates.tsv: filename/MIME/bytes/SHA | PASS | {"name":"pcoa-coordinates.tsv","bytes":1310,"blobType":"text/tab-separated-values;charset=utf-8","sha":"a66e7927b83bd580f6bb7f2f89d4b78eae3a068cb505a494a1568cf7cf12eb55","expectedSha":"a66e7927b83bd580f6bb7f2f89d4b78eae3 |
| 77 | export report.txt: filename/MIME/bytes/SHA | PASS | {"name":"report.txt","bytes":1356,"blobType":"text/plain;charset=utf-8","sha":"0e25b060701b88d32bc77560697500eb33e33dce9b96b7f45d1e275bdeb6920c","expectedSha":"0e25b060701b88d32bc77560697500eb33e33dce9b96b7f45d1e275bdeb6 |
| 78 | export manifest.json: filename/MIME/bytes/SHA | PASS | {"name":"manifest.json","bytes":7459,"blobType":"application/json","sha":"42df92b5edfa560ba1b71e5b04e9c1e80fba9c9f86bf3bed2c200efdeef9311b","expectedSha":"42df92b5edfa560ba1b71e5b04e9c1e80fba9c9f86bf3bed2c200efdeef9311b" |
| 79 | Studio labels local SHA-256 vs independent verification | PASS | manifest.json: downloaded. Local SHA-256 42df92b5edfa560ba1b71e5b04e9c1e80fba9c9f86bf3bed2c200efdeef9311b. MATCHES the checksum recorded in the same result payload. This is a LOCAL checksum calculation compared with a ch |
| 80 | eight integrated exports verified | PASS | feature-table.tsv:72865:text/tab-separated-values;charset=utf-8 \\| rep-seqs.fasta:111617:text/x-fasta;charset=utf-8 \\| taxonomy.tsv:104207:text/tab-separated-values;charset=utf-8 \\| alpha-diversity.tsv:716:text/tab-se |
| 81 | Studio cross-owner denied truthfully | PASS | Result unavailable. Access denied (HTTP 403). You do not have access to this result. You do not have access to this result; ownership is verified server-side. The stored result could not be retrieved. No scientific value |
| 82 | Studio cross-owner shows no scientific values | PASS |  |
| 83 | Studio anonymous private run gets sign-in required | PASS | Result unavailable. Sign-in required (HTTP 401). A verified human session is required; an operator token cannot access a private result. A verified human session is needed; private results require their verified human ow |
| 84 | Studio anonymous private run does not fall back to demo | PASS |  |
| 85 | Studio missing/unowned run does not fall back to demo | PASS | Result unavailable. Result not found (HTTP 404). Not found. No stored result matches this reference, or its existence is deliberately not disclosed. The stored result could not be retrieved. No scientific values are show |
| 86 | Studio malformed run id does not fall back to demo | PASS | Result unavailable. Invalid run identifier. The supplied run_id is not a valid result reference (expected form: job_ followed by 16 lowercase hexadecimal characters, e.g. job_a8817e35d7534d98). No result was loaded; noth |
| 87 | Studio failed request (labeled test double) fabricates no data | PASS | Result unavailable. The stored result could not be retrieved (HTTP 500: forced failure (test double)). No scientific values are shown because none were verified. Nothing was substituted.  Retry loading |
| 88 | forced-500 Studio case | PASS | test double via Playwright route interception; proves UI honesty only, not backend behavior |
| 89 | Assistant UI reports no LLM provider | PASS | AI chat is unavailable: no authorized model provider is configured. |
| 90 | Assistant model composer disabled | PASS |  |
| 91 | URL run_id requires explicit interpretation action | PASS | Prepared from the URL only. No request has been made. |
| 92 | Assistant UI project switching updates context | PASS | M720 project mx2a1eiw1ef2b4 |
| 93 | Assistant UI submits association question and shows blocked plan | PASS | RESEARCHER  Draft a plan for: Which taxa are associated with the recorded treatment groups in this project?  PLAN PROPOSAL · DETERMINISTIC  Analysis plan proposal not submitted · approval required  Proposed approach for: |
| 94 | Assistant UI stores conversation under opaque account scope | PASS | id=conv_mx2a2ler_4d88a68ee8cd4d0c |
| 95 | B's browser cannot see A's conversations | PASS |  |

## Appendix B — exact verification commands (all local)

```
node scripts/m716-local-setup.mjs D:\DevCache\Temp\m720-local-state   # attempted; D1 Windows EINVAL
npx wrangler d1 execute smart-bioinformatics-m716-local --local --config wrangler.local.toml --persist-to "D:\DevCache\Temp\m720-local-state" --file "migrations/<each sorted file>"
npx wrangler d1 execute smart-bioinformatics-m716-local --local --config wrangler.local.toml --persist-to "D:\DevCache\Temp\m720-local-state" --file "D:\DevCache\Temp\m720-verify-schema.sql"
npx wrangler d1 execute smart-bioinformatics-m716-local --local --config wrangler.local.toml --persist-to "D:\DevCache\Temp\m720-upgrade-state2" --file "D:\DevCache\Temp\m720-verify-upgrade.sql"
npx wrangler dev --local --config wrangler.local.toml --persist-to "D:\DevCache\Temp\m720-local-state" --port 8787
node scripts/m716-qa-server.mjs 8740
npm test
node --test <nine targeted .test.mjs files>
node tests/m7_17_1_studio_hardening.e2e.mjs
STUDIO_BASE=http://127.0.0.1:8740 node tests/m7_17_microbiome_studio.e2e.mjs
node tests/m7_18_research_browser.e2e.mjs
node tests/m7_16_local_runtime.e2e.mjs
npm run test:e2e
npm run test:workspace-e2e
node tests/uiux_browser.e2e.mjs
node tests/sixteen_s.e2e.mjs
node tests/m7_4_2_browser.e2e.mjs
node tests/m7_20_assistant_context.e2e.mjs
node _m720-integration-check.mjs
git diff --check
git diff --check 551767f HEAD
```
