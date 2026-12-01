# M7.22B — Researcher Journey Browser Acceptance Report

**Result: PASS.** 15/15 scenarios, 219/219 assertions. Final run: 2026-11-30.
Worktree: `D:\DevCache\Temp\m722b-workflow`, branch `implementation/m7-22b-research-workflow`.
No product source file was modified by this testing work. No provider was contacted,
no consent was granted, no scientific job was submitted, nothing was deployed/pushed.

## Files created / modified (all test-side)

| File | Purpose |
| --- | --- |
| `web-platform/tests/m7_22b_research_workflow.e2e.mjs` | Playwright browser acceptance suite (15 scenarios) |
| `web-platform/tests/helpers/m722b-local-runtime.mjs` | Isolated local Worker/shim lifecycle, migrations, genuine-result seed |
| `web-platform/tests/helpers/m722b-qa-shim.mjs` | Port-parameterised twin of the M7.16 read-only evidence proxy (test helper only) |
| `web-platform/package.json` | Additive `test:m722b` script |
| `evidence-m7-22b/*.png`, `*.assertions.json`, `results.json` | Screenshots and per-screenshot exact assertion evidence |
| `docs/M7_22B_TEST_REPORT.md` | This report |

## Exact commands run

From `D:\DevCache\Temp\m722b-workflow\web-platform`:

```powershell
# Existing unit suite (run twice; final result shown)
node --test tests/m7_22b_workflow.test.mjs
#   tests 13 | pass 13 | fail 0 | exit 0

# Browser acceptance suite (final, authoritative run)
npm run test:m722b
#   M7.22B E2E: 15/15 scenarios passed; 219/219 assertions passed; 0 failed.
#   exit 0
```

Equivalent direct command: `node tests/m7_22b_research_workflow.e2e.mjs`.
The suite auto-starts an isolated Worker on `127.0.0.1:8797` and its own QA shim on
`127.0.0.1:8747`, applies all 16 migrations to
`D:\DevCache\Temp\m722b-e2e-state`, and seeds one minimal verbatim subset of the
genuine M7.14.3 snapshot so the in-process interpretation reader has real stored
fields. Override with `M722B_WORKER_PORT`, `M722B_SHIM_PORT`, `M722B_STATE_DIR`.

An earlier attempt to use the documented setup command failed on Windows:

```powershell
node web-platform/scripts/m716-local-setup.mjs "D:\DevCache\Temp\m722b-e2e-state"
# Error: Migration 0001_create_blast_requests.sql failed (exit null)
```

Cause: that script spawns `npx.cmd` via `spawnSync` without `shell: true`, which
returns `status: null` on Windows. Workaround (no product change): invoke the cached
Wrangler JS entry point directly with `process.execPath` from the test helper. Migrations
then applied successfully (16 files; re-application skips the benign "duplicate column /
already exists" cases).

## Scenario-by-scenario result

| # | Scenario | Assertions | Result |
| --- | --- | --- | --- |
| S01 | Real sign-up → session cookie; reload; sign-out at end → protected endpoints 401 | 6 | PASS |
| S02 | Project created via UI; dataset + draft run; `m74_workspace_local_v1` cleared; reopened from owner-scoped API | 13 | PASS |
| S03 | Dataset metadata: real filename, 64-hex SHA-256, `size_bytes=4321`, stored `validation_state:"warn"`, `availability:"metadata_only"`; no hash/bytes leak | 13 | PASS |
| S04 | `POST /api/assistant/questions` with project → `question_kind:"taxa_association"`, `evidence.from_project` has real `project.id`/`project.name` | 7 | PASS |
| S05 | `POST /api/assistant/orchestration/reason` → typed 503 (`X-Orchestration-Error: assistant_provider_unavailable`), `generated:false`, deterministic `app_state`; `POST /api/assistant/plans` deterministic, `submitted:false` | 18 | PASS |
| S06 | Association → `status:"blocked"`, no BLASTN step/alternative; identification → `ncbi.blastn` with `consent_required:true`, `external_egress:true`, `submitted:false` | 12 | PASS |
| S07 | `requires_approval:true`, no plan/reason submission, run count unchanged; consent `granted:false` → 403 + `X-Governor-Reason: consent_denied`; anonymous consent → 401 | 12 | PASS |
| S08 | `execution.available:false`, real reason `no_enabled_execution_provider`, step `unavailable`, all provider flags disabled, no progress/finished claim | 9 | PASS |
| S09 | Studio result: 34 samples, 702 assignments, 134,820 reads, PC1 50.61% (0.506088), first PC1 −0.507929, `status:succeeded`, `execution_mode:real`, labelled public demo | 30 | PASS |
| S10 | Real `feature-table.tsv` download: 72,865 bytes; SHA-256 `ba92b702…c0f697`; UI verdict MATCHES | 8 | PASS |
| S11 | `POST /api/assistant/interpret` on the genuine run → 30 evidence items from stored fields, `statistical_findings:[]`, no p-value/significance claim | 12 | PASS |
| S12 | Recovery via shim (genuine snapshot) + product-handler `evidence_only:true`, `recovery_basis`, owner 200 / foreign 403; workspace run history | 23 | PASS |
| S13 | `GET /api/workflow?project&dataset&run`: 8 steps in fixed order and expected states, `access:"human_session"`, no secrets/hash/sequence/storage reference | 35 | PASS |
| S14 | Second real human session: 404 on A's project and on `/api/workflow?project=…`, no id echo, only the two intentional 4xx | 10 | PASS |
| S15 | Sign-out → session `null`, `/api/workflow` 401, `/api/assistant/questions` 401 | 8 | PASS |

Global page checks: no console errors, page errors, failed requests or external hosts on
the main researcher page.

## Genuine evidence values (not generated by this suite)

- Run `job_a8817e35d7534d98`: `status:"succeeded"`, `execution_mode:"real"`, `input.mode:"public"`.
- `asv`: 34 samples, 702 features/ASVs, 134,820 assignable reads.
- `pcoa.variance_explained.PC1 = 0.506088` (50.61%), PC2 = 0.344931; first stored PC1 coordinate −0.507929.
- Export `feature-table.tsv`: **72,865 bytes**, SHA-256
  `ba92b7020d63f5679c43c79832f9c6a2c244faed2b4ef824fdec746b06c0f697`. The browser
  download was hashed locally and matched the stored checksum.
- Final run's owner-scoped test records: project `proj_298fd53942397237`, dataset
  `ds_6f3db9642d755a99`, draft run `run_be89901cfa6b5c46` (unique per run).

## Screenshots and paired assertion evidence

All under `evidence-m7-22b/`. Desktop shots use a 1440×900 viewport, mobile shots
390×844; `fullPage: true` therefore makes PNG heights larger than the viewport.
Each PNG has a same-named `.assertions.json` with exact expected/actual values.

| PNG | JSON | View |
| --- | --- | --- |
| `01-workflow-dto.png` | `01-workflow-dto.assertions.json` | Full workflow DTO rendered as a readable local HTML report (desktop) |
| `02-workspace-project.png` | `02-workspace-project.assertions.json` | Workspace with real project, dataset and draft run |
| `03-workflow-dto.png` | `03-workflow-dto.assertions.json` | DTO with the `warn` validation state and `metadata_only` |
| `04-studio-results.png` | `04-studio-results.assertions.json` | Studio genuine results + PCoA chart |
| `05-studio-exports.png` | `05-studio-exports.assertions.json` | Export list and MATCHES checksum verdict |
| `05-plan-orchestration.png` | `05-plan-orchestration.assertions.json` | Typed 503 reason + deterministic plan |
| `06-recovery.png` | `06-recovery.assertions.json` | Genuine recovery snapshot + handler `evidence_only` |
| `07-interpretation.png` | `07-interpretation.assertions.json` | Interpretation evidence from genuine fields |
| `08-cross-owner.png` | `08-cross-owner.assertions.json` | Second session's neutral 404 |
| `09-signed-out.png` | `09-signed-out.assertions.json` | Workspace after real sign-out |
| `10-workflow-dto-mobile.png` | `10-workflow-dto-mobile.assertions.json` | Mobile DTO report (390×844) |
| `11-studio-mobile.png` | `11-studio-mobile.assertions.json` | Mobile Studio results (390×844) |

Machine-readable full log: `evidence-m7-22b/results.json`.

## Product bugs found

**None in the M7.22B surface under test.** All 15 required scenarios and 219
assertions passed against the current worktree. No endpoint returned a fabricated
success, no fake progress, no invented significance, and no cross-owner data leak.

One **environment/test-infrastructure risk** (not a product bug): other agents'
`wrangler dev` processes already own `127.0.0.1:8787` and `127.0.0.1:8740` in this
machine. Testing the worktree on those ports silently hit an older Worker without
`/api/workflow`, producing false 404s. The suite now uses dedicated ports 8797/8747
and fingerprints the Worker before running; it fails loudly rather than testing a
stale build. If you rerun with `M722B_BASE`/`M722B_WORKER` pointed at 8740/8787,
verify the fingerprint first.

## Honest limitations

1. **QA shim is a read-only evidence server, not the product result handler.** Its
   `/api/ai/workflows/microbiome/result` and `/api/ai/runs/<demo>/recovery` responses
   are the genuine stored snapshots but are served unconditionally: they bypass the
   owner gate and omit `evidence_only:true`. Consequently scenario 12 asserts genuine
   snapshot content via the shim, and asserts `evidence_only:true`, `recovery_basis`
   and the owner/foreign (200/403) boundary against the **real** handler in-process
   with fake D1 (no live job, no provider call). This is a labelled in-process contract
   check, not a browser request.
2. **Local D1 seed for interpretation.** The in-process `/api/assistant/interpret`
   reader calls the result handler directly, so a browser-facing shim cannot supply
   evidence to it. A small, verbatim subset of the genuine snapshot (counts, first
   three alpha samples, `beta.metric`, `pcoa.variance_explained`, three taxonomy rows,
   integrity, limitations) was inserted through `wrangler d1 execute --local` into the
   isolated D1. No job was created and no value was computed. All interpretation
   assertions are therefore about genuinely stored numbers, not a new analysis.
3. **"No bytes" assertion scope.** The DTO intentionally reports `size_bytes` as
   metadata (per the M7.22B contract). The suite bans raw file/sequence bytes, SHA-256
   digests, storage references and owner identifiers; it does not ban the metadata
   size field.
4. **Provider state was not exercised with a real enabled provider.** Provider flags
   are disabled (`GALAXY/SMARTSBIO/NINEROUTER_ENABLED=false`); typed unavailability is
   verified, but no live execution path was tested (intentionally out of scope).
5. **Consent boundary only.** No `granted:true` consent was issued for egress; only
   the 403 denial path and the anonymous 401 path were exercised. Single-use/owner-bound
   consumption was not tested because that would require a provider call.
6. **Dashboard command unavailable.** `D:\Apps\Star-Office-UI\office-status.cmd` does
   not exist on this machine, so the required status updates could not be performed.
7. Screenshots of DTO/plan/recovery/interpretation are **local HTML renderings of real
   API responses**, explicitly labelled as such in the report JSON; they are not
   Session A Workbench UI (which is outside this task's file scope).

## Suggested next fix

No product fix is required. For reproducibility, consider adding `shell: true` (or
calling the Wrangler JS entry point directly) in
`web-platform/scripts/m716-local-setup.mjs` so the documented setup command works on
Windows, and use non-default ports (or a Worker fingerprint check) when several agents
share one machine.
