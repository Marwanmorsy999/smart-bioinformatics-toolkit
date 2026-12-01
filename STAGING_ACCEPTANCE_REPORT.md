# STAGING_ACCEPTANCE_REPORT — Smart Bioinformatics AI v1

## Result

**Staging is deployed and reachable; the genuine researcher acceptance journey is BLOCKED at authentication.**
v1 is **not** claimed as fully released. No production resource was modified. No application code was changed. No secret was read, printed, rotated, overwritten, or replaced. No scientific job was submitted. No real (paid) model request was made.

## Deployment facts

- **Deployed commit SHA:** `8ed15eb3931b87e393744b58e6f0eb2fe1ff80c7` (merged v1, PR #2, on `phase-1-robustness-safety`; worktree `D:\DevCache\Temp\sbi-staging`, branch `staging/smart-bioinformatics-ai-v1`, clean at deploy time). No app change applied before deploy.
- **Worker:** `smart-bioinformatics-toolkit-staging` (existing; reused, not replaced).
- **Worker version ID:** `4e523096-02c7-48a7-ae7b-c9819836f418` (compatibility date `2026-11-22`, `fetch` handler; created 2026-12-01T21:22:11Z; deployed with `wrangler deploy --env staging --keep-vars`, `wrangler` 4.170.0; dry-run first).
- **Staging URL:** `https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev` (`GET /` → HTTP 200, `<title>Smart Bioinformatics AI</title>`; account `M.2396@nu.edu.eg's Account`, id `d2209cdaa4e0bfe7fc1cb4bc0bb8b84e`).
- **Environment:** `--env staging` only. Production Worker `smart-bioinformatics-toolkit` and production D1 `smart-bioinformatics-toolkit-blast` (`d277fe22-…`) untouched; no production Pages/domain/migration.
- **No committed `wrangler.toml`/`.dev.vars`/secret change;** repo staging `wrangler.toml` inspected; build command: none (static `public/` assets + Worker; `assets.directory=./public`, binding `ASSETS`, `run_worker_first=true`); only install `npm ci`, deploy `wrangler deploy --env staging`.

## D1 binding + migration status

- **Binding:** `BLAST_DB` → D1 `smart-bioinformatics-toolkit-staging`, database id `72a07465-f0fe-4d32-93af-72bdc18b0cc0` (matches committed staging config; app reads `env.BLAST_DB`; WEUR; 32 tables pre-migration; bound on worker version `4e523096…`). No other D1; no production D1.
- **Complete migration list (16 files in `web-platform/migrations`, lexicographic):** `0001_create_blast_requests`, `0002_ai_platform`, `0003_blast_consent`, `0004_blast_consent_unique`, `0006_agent_heartbeat`, `0007_provider_governor`, `0008_consent_used_at`, `0009_galaxy_artifacts`, `0010_provider_jobs_detail`, `0011_workspace`, `0012_protein`, `0013_microbiome`, `0014_identity`, `0014_microbiome_result_ownership`, `0015_provider_ownership_consent`, `0016_blast_ownership`. (`0005` is absent in repo.)
- **Shared-prefix check (per instructions):** there are **two `0014`-prefixed** files (`0014_identity.sql`, `0014_microbiome_result_ownership.sql`) ordered `0014_identity` then `0014_microbiome_result_ownership`, **not** two `0016`. Only **one** `0016`-prefixed file: `0016_blast_ownership.sql`. (Discrepancy noted honestly; no file edited.)
- **Remote ledger (before):** applied through `0011_workspace`; **pending:** `0012_protein`, `0013_microbiome`, `0014_identity`, `0014_microbiome_result_ownership`, `0015_provider_ownership_consent`, `0016_blast_ownership`.
- **Applied (staging only, additive):** all 6 pending applied via `wrangler d1 migrations apply … --remote --env staging`. Verified **no `DROP`/`DELETE FROM`/`ALTER … RENAME|DROP`** in any pending file. `0014_identity` pure `CREATE TABLE/INDEX IF NOT EXISTS`; `0014_microbiome_result_ownership` `CREATE TABLE/INDEX IF NOT EXISTS` + `INSERT OR IGNORE` one **ownership** seed (`microbiome_run_ownership('job_a8817e35d7534d98',NULL,NULL,1)`, `is_demo=1`, public-read-only, **no result data, no existing-row rewrite, no scientific result invented**); `0016` `ALTER TABLE … ADD COLUMN` (legacy rows `NULL`, fail-closed), `CREATE INDEX IF NOT EXISTS`. After: `wrangler d1 migrations list … --remote` → **“No migrations to apply!”**
- **Scope note:** `0014_microbiome_result_ownership.sql` carries an in-file comment “Do NOT apply to any remote/staging D1 as part of this task” (original M7.16B scope); **this staging task explicitly applies additive pending migrations to staging only**; nothing existing is altered. `0014_identity` etc. are repo-standard. Nothing edited.
- **Preservation + recovery:** staging data not deleted; backup taken **before** migrating: `wrangler d1 export smart-bioinformatics-toolkit-staging --remote --env staging --output …staging-d1-backup-20261201-232047.sql` (3,216,325 bytes). Recovery = restore from this export; migrations are forward-only additive. No production migration.
- **Not blindly applied:** established current applied schema + pending list + additive nature + backup first.

## Provider availability (no secret values disclosed)

- `AUTH_ENABLED` = **`false`** (committed staging `wrangler.toml` + live version `4e523096…`; not `"true"`).
- `GALAXY_ENABLED=true`, **`SMARTSBIO_ENABLED=false`** (smarts.bio kept disabled), `NINEROUTER_ENABLED=true`, **`NINEROUTER_MODEL=auto`**, `NINEROUTER_TIMEOUT=60`, `NCBI_TOOL=smart-bioinformatics-toolkit`.
- **9Router:** existing gateway preserved; `auto` routing unchanged; no manual model selection; no quota/budget change. Secrets present **by name only**: `NINEROUTER_API_KEY`, `NINEROUTER_BASE_URL`. Other secrets by name: `AI_AGENT_TOKEN`, `GALAXY_API_KEY`, `GALAXY_BASE_URL`, `INTERPROSCAN_EMAIL`, `MOCK_NCBI`. **Missing:** `BETTER_AUTH_SECRET`, `BETTER_AUTH_BASE_URL`, `ARTIFACT_SIGNING_KEY`, R2 `ARTIFACTS`.
- `GET /api/providers` (public) → `execution_mode=real`, `discovery_performed=false`, **`ninerouter.availability=unknown`**, “Public capability view… Sign in with a verified human session for live discovery.” No discovery; no provider health/model call in public view.
- **9Router reachability from Cloudflare:** **not verified.** `NINEROUTER_BASE_URL` is a secret whose value is not printed; cannot read it; in v1 *local* reproduction used `http://127.0.0.1:20128/v1`, which a deployed Worker cannot reach. The user’s warning applies; reachability requires a verified session + a single real call, which is blocked (below). **No local `127.0.0.1` assumption made for staging.**
- **Free route:** **not confirmed.** Cannot verify pricing/free `auto` route; **no paid request made.**

## Browser acceptance (real Chromium, deployed staging URL — not localhost)

Tool: Chromium via browser automation; real staging URL. Desktop 1440×900 and mobile 390×844 (`mobile`, `touch`, `deviceScaleFactor`, `scale`) emulation; console + Lighthouse captured. No production data. No mocks.

**Screenshots (committed `evidence/`):**
- `evidence/scenario1-desktop.png` — homepage, desktop full-page.
- `evidence/scenario1-mobile.png` — homepage, mobile full-page.
- `evidence/scenario4-workbench.png` — `/workbench`, desktop.

**Scenario results:**

| # | Scenario | Result | Evidence / cause |
|---|----------|--------|------------------|
| 1 | Website loads correctly on desktop and mobile | **PASS** | HTTP 200; title “Smart Bioinformatics AI”; nav/links render; responsive mobile; screenshots. **Lighthouse: Accessibility 1.0, Best Practices 1.0, SEO 1.0; no failures.** Minor note: 2 non-blocking console errors `Content Security Policy: style-src 'self' … blocked` inline style at homepage lines ~179/188 (pre-existing app markup; not introduced here; not app-code change; page + a11y still pass). |
| 2 | Researcher can register or sign in and maintain authenticated session | **BLOCKED** | `AUTH_ENABLED=false` + no `BETTER_AUTH_SECRET` → `POST /api/auth/sign-up/email` **503** `{"error":"Authentication is not configured for this deployment.","execution_mode":"real"}`; `POST /api/auth/sign-in/email` **503** same. `worker.js onAuth` requires `AUTH_ENABLED==='true'` + `BETTER_AUTH_SECRET` + D1. UI: “Authentication is not configured… local browser session… no server-verified researcher identity.” No account created. No server session. |
| 3 | Researcher can create and open a project | **BLOCKED** | Requires verified researcher identity (scenario 2). No session. |
| 4 | Research Workbench loads and navigation works | **PASS (partial)** | `/workbench` loads; nav + controls render; “Create account”/“Sign in” present. **Server-verified researcher identity not available** (scenario 2); owned-project creation blocked. |
| 5 | Assistant opens within project | **BLOCKED** | No owned project / verified session. |
| 6 | Genuine stored Moving Pictures result referenced; verified measurements visible | **BLOCKED** | Requires authenticated owned stored result; can’t reference stored result (`job_…`) without session; **no scientific job submitted; no stored scientific result created**; migration `0014_microbiome_result_ownership` only seeds an **ownership** marker (`is_demo=1`, `owner=NULL`, no result data; not verified; auth-gated; see migration notes). (Committed public `preview/m715-result-snapshot.json` is not the authenticated stored-result path.) |
| 7 | Assistant handles diversity-analysis question; separates verified facts vs AI hypotheses; returns valid structured response | **BLOCKED** | No session; **9Router reachability from Cloudflare unverified; free `auto` route unconfirmed; provider discovery not performed; `ninerouter.availability=unknown`.** **No real model request made; no mocked response; no paid request.** `NINEROUTER_MODEL=auto`; `SMARTSBIO_ENABLED=false`. |
| 8 | Results Studio, history, supported exports work | **BLOCKED** | No session; no stored result; no scientific job; can’t verify exports. |
| 9 | Refresh preserves expected session and project state | **BLOCKED** | No server-verified session/project (scenario 2). |

## Actual assistant request outcome

- **Not attempted.** No real `POST /api/assistant/orchestration/reason`. **No paid request.** **No model identity reported.** **No mocked/fabricated AI.** Blocked because (a) no verified session, (b) `AUTH_ENABLED=false`, (c) no `BETTER_AUTH_SECRET`, (d) 9Router reachability from Cloudflare not verifiable without reading the secret URL + a real call, (e) free `auto` route not confirmed. `NINEROUTER_MODEL=auto`, `NINEROUTER_ENABLED=true`, `NINEROUTER_*` secrets present by name only. No provider config/quota changed; `SMARTSBIO_ENABLED=false`; no scientific execution.

## Real staging blockers / remaining user-visible blockers

1. **Auth not configured:** `AUTH_ENABLED=false` and **`BETTER_AUTH_SECRET` not set** on staging → `/api/auth/*` 503; no researcher sign-in; scenarios 2–9 blocked. (Repo: “M7.15 human auth is OFF on staging until a secret is installed and migrations are applied.” `0014_identity` now applied.) Better Auth built-in email/password; `requireEmailVerification=false`; no email sent; no OAuth; `BETTER_AUTH_BASE_URL` unset (uses request origin; `baseURL` passed `{baseURL: origin}`).
2. **9Router not proven from Cloudflare:** `NINEROUTER_BASE_URL` secret value unreadable; reachability unverified; free route unconfirmed; can’t run `/api/providers` live discovery or the single real assistant test without auth. No `NINEROUTER_BASE_URL=127.0.0.1…` assumption.
3. **No genuine stored Moving Pictures result on staging / no owned project** (auth); scientific-result + Results Studio + exports scenarios blocked; no scientific job submitted.
4. **`ARTIFACT_SIGNING_KEY` + R2 `ARTIFACTS` not present** → artifact endpoints fail closed (not exercised; no artifact scenario in this journey).
5. **Minor (non-blocking):** 2 CSP `style-src 'self'` inline-style console errors on homepage; accessibility still Lighthouse 1.0; not app-code-changed here.
6. **Docs discrepancy:** user stated two `0016`-prefixed migrations; merged source has **two `0014`** + **one `0016_blast_ownership`** (reported; nothing edited). Earlier `STAGING` repo note `AUTH_ENABLED=false` matches reality.

**Scientific-result limitations carried from v1:** generated text unverified; verified facts separate; `auto` routes to varying models; transient typed errors; derived ranges possible; no scientific execution; no invented numbers; `SMARTSBIO_ENABLED=false`; `GALAXY_*` present but no scientific job submitted; hypothesis-level without metadata.

## Strict-boundary confirmation

Staging only. **Production untouched.** No production Pages/domain/migration. No credential rotation; no secret printed/read-value/overwritten/replaced; secrets by **name only**. No new external scientific job. No real model request; no paid request; no fake AI. No app-code change. No production-data test account. No merged-release-history alteration; report on dedicated branch `staging/smart-bioinformatics-ai-v1`. v1 **not** claimed fully released.

## Suggested authorization to clear blocker 1 (not performed)

On **staging only**: install a generated `BETTER_AUTH_SECRET` (no value disclosed), set `AUTH_ENABLED=true` (and `BETTER_AUTH_BASE_URL` if needed), preserve existing D1 + secrets, use a **dedicated staging test account**, re-run scenarios 2–9, then make **at most one** real assistant `auto` request **only if a free route + 9Router-from-Cloudflare reachability are confirmed**. Not executed pending authorization.
