# STAGING_ACCEPTANCE_REPORT — Smart Bioinformatics AI v1

## Result

**Staging is deployed; the full non-model researcher journey PASSES.** After the explicitly authorized staging-only authentication fix, a dedicated staging test account registers, logs in, logs out, maintains a persistent server-verified session, creates + opens an owned project, references the genuine stored Moving Pictures result, uses Results Studio + history + supported exports, and reloads with state intact (scenarios 1–6, 8, 9 PASS). **Only scenario 7 (the real model-assistant request) is BLOCKED** because the existing 9Router endpoint is **not reachable from Cloudflare** (`connection_failed` / `model_discovery_failed`) and a **genuinely free `auto` route cannot be confirmed**; no paid request, no mock. v1 is **not** claimed as fully released. **Production untouched.** No app code changed. No secret value printed/committed; secrets by name only.

## Deployment facts

- **Deployed commit SHA:** `8ed15eb3931b87e393744b58e6f0eb2fe1ff80c7` (merged v1, PR #2, `phase-1-robustness-safety`; worktree `D:\DevCache\Temp\sbi-staging`, branch `staging/smart-bioinformatics-ai-v1`; no app change applied before deploy; nothing altered in merged history).
- **Worker:** `smart-bioinformatics-toolkit-staging` (existing; reused).
- **Worker version ID (current):** `261e07f3-e4c2-4df5-999f-e8b38535724d`. Prior `4e523096-02c7-48a7-ae7b-c9819836f418`. (`wrangler secret put` created an intermediate version; final current = `261e07f3…`.)
- **Staging URL:** `https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev` (`GET /` → 200, `<title>Smart Bioinformatics AI</title>`). Compat `2026-11-22`, `fetch`. Account `M.2396@nu.edu.eg's Account` `d2209cda…`.
- **Environment:** `--env staging` only; **production untouched**. Build command: none (static `public/`, `assets.directory=./public`, binding `ASSETS`, `run_worker_first=true`); `npm ci`, `wrangler deploy --env staging` (dry-run first), `wrangler` 4.170.0. No production Pages/domain/migration. No committed `wrangler.toml`/`.dev.vars`/secret change (repo `wrangler.toml` unchanged; `--var` applied to staging version only; secret added to staging only).

## Staging-only authorized configuration changes (explicitly authorized; reported + verified)

1. **`BETTER_AUTH_SECRET`:** generated a new random value; `wrangler secret put BETTER_AUTH_SECRET --env staging`. **Value never printed, stored, or committed.** Not a rotation; no existing secret read/overwritten. Confirmed present **by name** (`wrangler secret list`); `onAuth` requires non-empty.
2. **`AUTH_ENABLED`:** `false` → **`true`**, staging only, via `wrangler deploy --env staging --keep-vars --var AUTH_ENABLED:true`. Verified `wrangler versions view …261e07f3…` `AUTH_ENABLED=true`. Committed `wrangler.toml` `[env.staging.vars] AUTH_ENABLED="false"` **not edited**; production `AUTH_ENABLED=false` untouched.
3. **`BETTER_AUTH_BASE_URL`:** **not set** (not required). `worker.js onAuth` calls `createAuth(env, { baseURL: origin })`; `createAuth` uses request origin; `_lib` uses request origin; default `https://localhost` not used on `/api/auth/*`. `onAuth` still requires `AUTH_ENABLED==='true'` + `BETTER_AUTH_SECRET` + bound D1.
4. **Preserved:** staging D1 `BLAST_DB`, all data, **all existing secrets** (`AI_AGENT_TOKEN`, `GALAXY_*`, `INTERPROSCAN_EMAIL`, `MOCK_NCBI`, `NINEROUTER_*`), `NINEROUTER_MODEL=auto`, `NINEROUTER_ENABLED=true`, `GALAXY_ENABLED=true`, `SMARTSBIO_ENABLED=false`, `--keep-vars`. **No credential rotation; no router-key change; no paid/quota change.**

**Other pre-existing conditions noted (not changed):** no `ARTIFACT_SIGNING_KEY`, no R2 `ARTIFACTS` (artifact endpoints fail closed); `MOCK_NCBI` secret exists (name only; no mocked AI/scientific path used); CSP `style-src 'self'` blocks 2 inline styles on homepage (non-blocking; Lighthouse still 1.0; not app-code-changed).

## D1 binding + migration status

- **Binding:** `BLAST_DB` → D1 `smart-bioinformatics-toolkit-staging`, id `72a07465-f0fe-4d32-93af-72bdc18b0cc0`; app `env.BLAST_DB`; WEUR; `ASSETS`; no production D1 (`d277fe22-…`).
- **Complete list (16, lexicographic; `0005` absent):** `0001_create_blast_requests`,`0002_ai_platform`,`0003_blast_consent`,`0004_blast_consent_unique`,`0006_agent_heartbeat`,`0007_provider_governor`,`0008_consent_used_at`,`0009_galaxy_artifacts`,`0010_provider_jobs_detail`,`0011_workspace`,`0012_protein`,`0013_microbiome`,`0014_identity`,`0014_microbiome_result_ownership`,`0015_provider_ownership_consent`,`0016_blast_ownership`.
- **Shared-prefix:** **two `0014`** (`0014_identity`,`0014_microbiome_result_ownership`, ordered identity→microbiome), **one `0016`** (`0016_blast_ownership`); *not* two `0016` (discrepancy vs prompt; nothing edited).
- **Before:** applied through `0011_workspace`. **Pending→applied (staging, additive, after backup):** `0012`,`0013`,`0014_identity`,`0014_microbiome_result_ownership`,`0015`,`0016_blast_ownership`. **After:** *No migrations to apply!* **Additive-only** (`CREATE TABLE/INDEX IF NOT EXISTS`, `ALTER TABLE … ADD COLUMN`, `INSERT OR IGNORE`); no `DROP`/`DELETE`/rewrite. `0014_microbiome_result_ownership` seeds one **ownership** row `microbiome_run_ownership('job_a8817e35d7534d98',NULL,NULL,1)` `is_demo=1` public-read-only, **no result data, no scientific invention** (in-file note “Do NOT apply to any remote/staging D1 as part of this task” = original M7.16B scope; this staging task explicitly applies additive pending to **staging only**). `0014_identity` `0014_microbiome_result_ownership` both applied (user noted `0016`; actual second `0014`, first `0016`; see above).
- **Recovery:** backup before migrating `wrangler d1 export …` → `staging-d1-backup-20261201-232047.sql` (3,216,325 B; restorable; not committed). Staging data preserved. Not blindly applied; **no production migration.**
- **Stored result intact:** `microbiome_runs` has `job_a8817e35d7534d98` (`status=succeeded`, Moving Pictures), unchanged; no scientific job submitted.

## Provider availability (no secret values)

- `AUTH_ENABLED=true`(staging), `GALAXY_ENABLED=true`, **`SMARTSBIO_ENABLED=false`**, `NINEROUTER_ENABLED=true`, **`NINEROUTER_MODEL=auto`**, `NINEROUTER_TIMEOUT=60`, `NCBI_TOOL`. smarts.bio disabled; no scientific execution.
- **Secrets by name only:** `AI_AGENT_TOKEN`,`GALAXY_API_KEY`,`GALAXY_BASE_URL`,`INTERPROSCAN_EMAIL`,`MOCK_NCBI`,`NINEROUTER_API_KEY`,`NINEROUTER_BASE_URL`,`BETTER_AUTH_SECRET`. No values.
- **9Router:** existing gateway; `auto`; no key change; no manual model; no quota change. **Reachability from Cloudflare NOT satisfied:** signed-in `GET /api/providers` → `ninerouter.enabled=true`, `availability=unavailable`, `health.ok=false`, **`error="ninerouter returned HTTP 530"`**, `discovery_mode=unavailable`; signed-in `GET /api/workflow` → `Model generation is unavailable (connection_failed, model_discovery_failed). No text was generated and nothing was simulated.` Assistant → `AI chat is unavailable: no authorized model provider is configured…`. `NINEROUTER_BASE_URL` secret value not printed; no `127.0.0.1` assumption. `GET /api/providers` public view `discovery_performed=false`. **Free `auto` route NOT confirmed. No paid request.**
- `GET /api/auth/config` → not Better-Auth route; `GET /api/auth/get-session` → 200. `execution_mode=real`.

## Browser acceptance (real Chromium, deployed staging URL — not localhost; no production data; dedicated staging test account `staging-acceptance+probe@example.test`; no mocks)

**Screenshots (committed `evidence/`):** `scenario1-desktop.png`, `scenario1-mobile.png`, `scenario4-workbench.png`, `scenario2-3-workbench-signedin.png`, `scenario8-results-studio.png`. Scenario 1 desktop 1440×900 + mobile 390×844 emulation (`touch`,`mobile`,`deviceScaleFactor`).

| # | Scenario | Result | Evidence |
|---|----------|--------|----------|
| 1 | Website loads correctly on desktop and mobile | **PASS** | HTTP 200; title; nav; responsive; screenshots; **Lighthouse a11y/Best-Practices/SEO = 1.0**. Note 2 non-blocking CSP `style-src 'self'` inline-style console errors (pre-existing; not app-code-changed). |
| 2 | Researcher can register or sign in and maintain authenticated session | **PASS** | `POST /api/auth/sign-up/email` (register), `POST /api/auth/sign-in/email`, `POST /api/auth/sign-out`; `GET /api/auth/get-session` 200 `null`→user; **UI “server-verified researcher session”**; **register PASS, login PASS, logout PASS, persistent session PASS**. |
| 3 | Researcher can create and open a project | **PASS** | `New research project`→`Create project`; server project **`proj_3f15afab2a850c76`** `active`; `GET /api/workflow?project=…` `access=human_session`; `dataset_count=0`,`run_count=0`. No analysis executed. |
| 4 | Research Workbench loads and navigation works | **PASS** | `/workbench` + `?project=…&view=assistant`; nav; server-verified session + project. (UI may briefly render “not signed in” before re-validating session; server session + `GET /api/workflow` confirm.) |
| 5 | Assistant opens within project | **PASS** | `view=assistant`; **“Research assistant”**; “Verified app facts”; deterministic project guidance; **model chat unavailable → scenario 7**. |
| 6 | Genuine stored Moving Pictures result referenced; verified measurements visible | **PASS** | `job_a8817e35d7534d98`; `GET /api/ai/workflows/microbiome/result?run_id=…` **200 `status=succeeded`**; **34 samples, 702 ASVs/features, 134820 assignable reads, 702 rep-seqs**; alpha/beta/Bray-Curtis/PCoA; Moving Pictures; `microbiome_run_ownership is_demo=1`. No scientific job; no data invented. |
| 7 | Assistant handles diversity-analysis question; separates verified facts vs AI hypotheses; returns valid structured response | **BLOCKED** | 9Router not reachable from Cloudflare (`connection_failed`,`model_discovery_failed`,`ninerouter returned HTTP 530`,`availability=unavailable`); free `auto` route not confirmed; no authorized model provider. **No real model request; no paid request; no mock; no fabricated AI.** `NINEROUTER_MODEL=auto`; `NINEROUTER_ENABLED=true`; secrets by name; `SMARTSBIO_ENABLED=false`. Verified facts + model text separation intact; deterministic guidance still works. |
| 8 | Results Studio, history, supported exports work | **PASS** | `/microbiome-studio?run_id=job_a8817e35d7534d98`; read-only; “Every sample…read from stored result artifact”; no new analysis; no significance claim; 8-section nav; history; **`exports` incl `feature-table.tsv`**; screenshot. No scientific job. |
| 9 | Refresh preserves expected session and project state | **PASS** | `get-session` `hasUser=true` after reload/navigate; `GET /api/workflow` `project` retained; `proj_3f15afab2a850c76`. |

## Actual assistant request outcome

- **No real `POST /api/assistant/orchestration/reason`.** Scenario 7 **not attempted**. **No paid request. No model identity claimed. No mocked/fabricated AI.** 9Router reachability from Cloudflare **fails** (`connection_failed`/`model_discovery_failed`, `ninerouter returned HTTP 530`, `availability=unavailable`); free `auto` route **not confirmed**. `NINEROUTER_MODEL=auto`; no router-key/quota change; no manual model; `SMARTSBIO_ENABLED=false`; no scientific execution. (Signed-in `GET /api/workflow` performed read-only model-discovery which **failed**; no text generated; nothing simulated; not a paid completion.)

## Remaining blockers

1. **Scenario 7 only:** 9Router `NINEROUTER_BASE_URL` (secret, unreadable) not reachable from Cloudflare (`ninerouter returned HTTP 530`, `availability=unavailable`, `connection_failed`,`model_discovery_failed`) + free `auto` route unconfirmed → no authorized model provider; no real/paid model request. Operator must provide a Cloudflare-reachable (not `127.0.0.1`) 9Router URL + confirm free `auto`; then (already-auth) **at most one** real assistant request. **Not executed.**
2. Non-blocking: no `ARTIFACT_SIGNING_KEY`/R2 `ARTIFACTS`; 2 CSP inline-style errors; UI transient “not signed in” re-render before session re-validation; docs `0014`/`0016` count clarified; original in-file “not remote” notes. No app-code change made.

## Strict-boundary confirmation

Staging only; **production untouched**; no production Pages/domain/migration; no credential rotation; no existing secret printed/read-value/overwritten/replaced; **only new staging `BETTER_AUTH_SECRET` added + staging `AUTH_ENABLED=true`** (authorized; no value disclosed); existing secrets/`NINEROUTER_MODEL=auto`/D1/data preserved; no new external scientific job; no real/paid model request; no fake AI; no app-code change; no production-data test account; no merged-release-history alteration; report on dedicated `staging/smart-bioinformatics-ai-v1`. v1 **not** claimed fully released (scenario 7 blocked).
