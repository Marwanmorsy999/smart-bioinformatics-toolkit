# M7.16A Local Runtime Acceptance and Product Hardening

**LOCAL ONLY.** No deploy, no hosted D1/R2/DNS/secret changes, no provider or model
calls, no scientific job submission, no email and no external auth provider. The
genuine M7.14.3 run `job_a8817e35d7534d98` and all scientific behavior were left
unchanged. All browser evidence below was produced on `127.0.0.1` against an
isolated local Worker and a QA-only evidence shim.

## Defect fixed

`public/workspace.html` and `public/js/workspace.js` previously offered only a
local browser session or the `X-Agent-Token` operator identity, and the banner
said no visitor login existed. The backend already supported Better Auth
email/password sessions, so the UI now exposes a **Researcher access** panel:

- same-origin, cookie-only `get-session` / `sign-up/email` / `sign-in/email` /
  `sign-out` via `public/js/auth-session.js`; no token in localStorage or a URL,
  no email sending, no OAuth;
- labelled identity/session state, Create account, Sign in and Sign out;
- on a verified server session all workspace create/open/edit/archive/dataset/
  plan-run operations use the real owner-scoped APIs with cookies;
- 503 with the explicit not-configured code/message shows "Authentication is not
  configured for this deployment" and keeps the honest local fallback — never
  a fake login; any other fail-closed 503 is reported as "Authentication is
  unavailable; try again" instead of being mislabelled;
- 401/expired session re-checks the cookie and falls back to a truthful
  signed-out/local state;
- the operator token remains explicit-input-only, is never a visitor login and
  is never sent while a human session is active (a human session wins).

The banner now states all three real modes. The Faith's PD cell was an
unexplained dash; `renderAlpha` now shows the stored reason (a valid rooted tree
is required) without inventing a value.

## Reproducing the isolated local runtime

From the repository root, on any machine with Node >= 22.5 and Wrangler:

1. `npm ci --prefix web-platform` and install Playwright chromium once.
2. `node web-platform/scripts/m716-local-setup.mjs <isolated-state-dir>`
   - generates a fresh secret and UUID into gitignored `web-platform/.dev.vars`
     and `web-platform/wrangler.local.toml` (from the tracked examples);
   - applies every migration in `web-platform/migrations` with an explicit
     `wrangler d1 execute <name> --local --config wrangler.local.toml
     --persist-to <isolated-state-dir> --file <migration>`;
   - prints the exact dev-server command.
3. `npx wrangler dev --local --config wrangler.local.toml --persist-to <isolated-state-dir> --port 8787`
4. `npm run test:m716 --prefix web-platform`

No command in these files targets a hosted resource. The generated secret, DB
state, cookies and screenshots from temp directories are never committed;
`wrangler.local.toml`, `.dev.vars`, `.wrangler/` and `test-results/` are ignored.
The tracked `wrangler.local.example.toml` has only a placeholder local DB id, and
a unit test guards it against hosted ids/flags.

## What was actually clicked in Chromium

`npm run test:m716` (`web-platform/tests/m7_16_local_runtime.e2e.mjs`) connects
to `127.0.0.1:8740` (`web-platform/scripts/m716-qa-server.mjs`, a QA-only shim
that proxies cookies/bodies/downloads to the local Worker on `8787` and serves
two labelled read-only genuine-evidence endpoints with
`X-M7-16-Evidence: genuine-readonly-snapshot`). It spawns the shim itself if
needed and uses unique synthetic `@example.test` addresses per run.

Real interactions performed and asserted:

1. Sign up researcher A through the new UI; identity label and server-verified
   session survive reload.
2. Sign out, sign in again through the UI; session persists after reload.
3. Create a project, register dataset metadata with a valid 64-hex SHA-256, and
   click "Create planned run" (recorded server-side as a draft, never executed).
4. Clear `localStorage`, reload and reopen the project: project, dataset and run
   all come back from the owner-scoped server APIs; a direct in-page GET with the
   cookie returns 200.
5. Sign up researcher B; an in-page GET of A's project id with B's cookie returns
   **404** and no project body.
6. Enter the local operator token from gitignored `.dev.vars`: operator routes
   return 200, but `POST /api/providers/consent` with only `X-Agent-Token`
   returns **401** (not success). Then sign in as A and verify the human session
   takes precedence (operator button disabled). While that session is active,
   click the operator panel's "Sign out and return to local session" control and
   assert it performs a REAL sign-out: identity becomes "Not signed in", a
   following in-page `get-session` returns `null`, and a reload stays signed out
   — never a false local label with a valid cookie.
7. Open `/microbiome.html?run_id=job_a8817e35d7534d98`: 702 ASVs / 34 samples /
   134,820 assignable reads, taxonomy, alpha diversity, Bray–Curtis and real
   PCoA match the genuine snapshot; no invented sentinel values; Faith's PD is
   shown unavailable with the stored rooted-tree reason.
8. Click the `feature-table.tsv` download: **72,865 bytes**, SHA-256
   `ba92b7020d63f5679c43c79832f9c6a2c244faed2b4ef824fdec746b06c0f697`.
9. Open assistant, 16S, phylo and protein pages: each shows a truthful
   unavailable/partial state and its submission controls stay disabled.
10. At 1440×900 and 390×844 assert no horizontal overflow, no console errors,
    no page errors, no failed requests, no unexpected redirects and no request
    to any host other than `127.0.0.1` (blast/ncbi/galaxy/interproscan/9router/
    smarts.bio never escaped).

**Result: PASS** — all 10 interaction groups above, 8 page observation sets
clean. Fourteen screenshots are tracked under `docs/acceptance/m716-evidence/`
(workspace x4, microbiome x2, assistant/16S/phylo/protein x8).

## Verification (exact)

- `npm test`: **1063 tests, 1063 pass, 0 fail, 0 skipped** (was 1050 before the
  13 new M7.16A tests; no existing test was deleted or weakened — one exact
  banner-string assertion was updated to the new truthful copy and strengthened
  with researcher-panel id checks).
- `npm run test:m716`: **PASS** with the assertions listed above, including the
  real sign-out triggered by the operator-panel return control in session mode.
- `git diff --check`: **0 errors**.
- `SMARTBIO_PLUGIN_DIR_TRUSTED=1 python scripts/check_plugins.py`:
  **PLUGIN COMPLIANCE OK**, exit 0. With the same trust flag, the exact narrow
  command `python -m pytest -q python-engine/tests/test_plugin_framework.py
  docs/plugins/template/tests` is green (**24 passed**, tester-verified), and
  the full `python -m pytest python-engine/tests -q` suite is **244 passed**
  (reproduced here).
- `python -m pytest python-engine/tests -q` **without** the trust flag:
  **194 passed, 50 failed**. The exact cause, verified by the independent
  tester, is the plugin-directory trust guard: this checkout lives under a
  temporary directory, so plugin discovery refuses the untrusted directory and
  every plugin-dependent test fails closed. The base commit fails identically
  (194/50); this is an environment condition, not a regression. Setting
  `SMARTBIO_PLUGIN_DIR_TRUSTED=1` explicitly acknowledges the temp-directory
  host and turns the suite green (244 passed) without changing or weakening the
  guard. No Python code was changed.
- `git status` at handoff: only the files listed below; generated secret, DB
  files, cookies and temp download are not present.

## Limitations

- The QA shim is a local test fixture, not a product endpoint; only two GET
  evidence endpoints are served from the stored snapshots, and no scientific
  job is submitted. Other seven exports were checksum-verified in the stored
  snapshot, not re-downloaded.
- No claim is made about Faith's PD, VSEARCH `.qzv` parsing, SILVA MD5 fallback
  integrity or statistically supported phylogeny. The stored run's own reasons
  and limitations are shown.
- Human login requires the operator-provisioned local secret and
  `AUTH_ENABLED=true`; unconfigured deployments fail closed with a clear
  message and a labelled local fallback.
- Only a local isolated D1 was used; no hosted resource, provider or external
  auth/email was touched.
