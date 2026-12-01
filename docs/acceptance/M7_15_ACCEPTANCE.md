# M7.15 Product Acceptance Evidence

Concise acceptance record. **No scientific jobs submitted; no production/staging or D1 changes; no new provider/model calls; no R2 provisioning.** This document deliberately separates what was actually clicked in a browser from what was only rendered/screenshotted and from unit/mocked-lifecycle tests.

- Branch `sync/m7-15-github-source-of-truth`; acceptance pass started at `f5ecbc55680e3040032a92c3859c286fb38759e6`; evidence commit `2df6f168c4e6240dc2954ade3522cf627d0a512d`.
- Environment: isolated read-only local preview `scripts/m715-preview.mjs` (no D1/secrets/provider; GET-only; 405 writes; `{}`/404 unsupported API). **Read-only preview data, not live production.**
- Chromium viewports: desktop 1440×900, tablet 768×1024, mobile 390×844.

## Evidence categories (read this first)

| Category | What it means | Evidence |
|---|---|---|
| **A. Actual browser interaction** | A named Playwright E2E clicked the stated controls and asserted DOM/results. | `m7_14_microbiome.e2e.mjs`, `phylo_page.e2e.mjs`, `workspace.e2e.mjs`, plus the JS unit tests that drive real DOM (`m7_11_*`, `m7_12_*`, `m7_13_*`). |
| **B. Page render / responsive screenshot** | Page loaded, HTTP status, H1, console errors, failed requests, horizontal overflow, screenshot. **No claim that every control or download was clicked.** | `run-acceptance.cjs`, `evidence/results.json`, `evidence/*.png` (24 renders + 1 recorded download). |
| **C. Unit / mocked lifecycle** | Offline fake D1 + injected fetch; no provider call. | `npm test` (1041 tests), including provider 401/403/429, consent, governor, artifacts, authz. |
| **D. Genuine stored / recovered result** | Original M7.14.3 run and exported artifacts; not recomputed in this pass. | `job_a8817e35d7534d98` read-only snapshot and its eight checksum-matching exports. |

## Workflow results

| # | Workflow | Result used | Evidence category | Finding |
|---|---|---|---|---|
| 1 | Homepage & sequence analysis | Static app | **B** + **C** | Navigation/entry points render at all three viewports; no console errors or overflow. FASTA validation, stats, JSON/CSV/FASTA export wiring and empty/error states are asserted by **C**; the browser harness only rendered the page and checked layout. |
| 2 | 16S identification | Offline fixtures + mocked NCBI lifecycle | **B** + **C** | Honest partial/unavailable where no valid RID/verified result; deterministic plan, consent, submission gate and RID recovery are covered by **C**. **No real NCBI PUT.** The browser harness did not submit. |
| 3 | Phylogenetics | Fixtures + recovered runs | **A** (`phylo_page.e2e.mjs`) + **B** | FASTA validation, plan/tool versions, approval, progress, tree SVG, support labels, metrics, interpretation and reopen/recovery asserted by **A**; no Galaxy submission. |
| 4 | Protein annotation | Genuine stored annotation fixtures | **A** (`m7_13_protein_ui.test.mjs`) + **B** | Validation/plan, Route A/B labels, genuine evidence and architecture viewer, table/detail, interpretation/report/export assertions come from **A**; no InterProScan submission. |
| 5 | Microbiome | `job_a8817e35d7534d98` read-only snapshot | **A** (`m7_14_microbiome.e2e.mjs`) + **D** + **B** | Loads directly without new upload/plan; 702 ASVs/34 samples/134,820 reads from the actual result; taxonomy and per-sample proportions labelled; alpha; Bray–Curtis; real deterministic PCoA; provenance/limits. E2E clicked plan/approval and checked 768px/390px layout. |
| 6 | Workspace | Static + fixtures | **A** (`workspace.e2e.mjs`) + **B** | Projects/access modes, metadata-only registration, catalog, run list/detail, demo labelled precomputed/not executed asserted by **A**; no D1 writes. |
| 7 | Research history | Stored entries + recovery snapshot | **A** (`m7_12_research_history.test.mjs`) + **B** | Filters, open prior run, server-side recovery, artifacts/report/provenance/checksum asserted by **A**; missing/deleted honest in the isolated preview (`{}` fallback). |
| 8 | AI assistant | Read-only contextual snapshot | **B** + **C** | Conversation/composer/catalog/plan/activity were only page-rendered/checked by JS unit tests; provider status is **unavailable** in the isolated preview. No fabricated replies and no paid LLM request. |

## What was actually done in the browser harness

`run-acceptance.cjs` loaded 8 pages × 3 viewports = 24 renders, captured screenshots, recorded HTTP status, H1, console errors, failed requests, `pageerror`, and horizontal overflow. It then clicked **one** download (`feature-table.tsv`) and verified its SHA-256. It did **not** click every button, export, form or navigation item; no such claim is made here. The named E2E tests above are the only browser interactions asserted beyond that.

## Export / checksum

`feature-table.tsv` downloaded in Chromium: `72865` bytes, SHA-256 `ba92b7020d63f5679c43c79832f9c6a2c244faed2b4ef824fdec746b06c0f697`, matching the stored value for the genuine run. The other seven exports are checksum-verified in the stored snapshot/unit tests, **not** re-downloaded in this browser pass. No invented data.

## Console / network status

Microbiome, homepage, workspace, history, phylo, protein, 16S: no console errors, no failed requests, no `pageerror`, no horizontal overflow. **Assistant (isolated preview):** two `HTTP 404` resource notices because no provider API is present; page renders; no `requestfailed` network failures; no fabricated output.

## Defects found & fixed

The M7.15 acceptance pass found no P0/P1 scientific defect. An independent security review subsequently found authorization gaps; those are remediated on this branch by Better Auth human sessions, operator-token separation, owner/dataset/provider/operation/scope-bound consent, cross-user rejection, and authenticated artifact upload with quota. See the remediation commit and `m7_15_authz.test.mjs`. Scientific behavior and M7.14.3 were preserved.

## Tests (exact counts, final remediation state)

`npm ci` + `npx playwright install --with-deps chromium` + `npm test`: **1048/1048 pass** (baseline 1041; remediation adds 7 authorization tests without weakening any existing test; independent tester reproduced the suite). E2E: microbiome/phylo/workspace PASS. `git diff --check` 0. Plugin compliance + `24 passed`. Python suite on local Python 3.14 is not green (baseline; CI Python 3.11 previously passed; no Python change). `SMARTBIO_PLUGIN_DIR_TRUSTED=1`.

## Remaining limitations

Isolated read-only preview: no live provider/model, no writable API, no D1; original raw `.qza` not proxied; historical `Cloudflare Pages` docs labelled legacy; Python 3.11 CI vs local 3.14; assistant provider availability honest. Better Auth human sessions require operator-provisioned `BETTER_AUTH_SECRET` and `AUTH_ENABLED=true`; no secret, OAuth client or mail provider was invented, and external configuration is fail-closed. No production/staging/D1/secret/provider/scientific service was modified.

The subsequent local-runtime pass (human researcher session UI, isolated writable D1 and real browser interactions) is recorded separately in [`M7_16A_ACCEPTANCE.md`](M7_16A_ACCEPTANCE.md); the counts above are unchanged.
