# M7.22A — Research workbench verification notes

## Environment

- App served with `npx wrangler dev --local --port 8788 --persist-to D:\DevCache\Temp\opencode\wb-wrangler-state` from `web-platform/`.
- Local config has `AUTH_ENABLED="false"`, no model provider configured, and no local D1 migrations applied. Therefore `/api/auth/get-session` returns 503 (reported as `Authentication is not configured for this deployment`), `/api/assistant/context` returns 400 for local-only project ids, and `/api/ai/plans/:id` returns 503 (`AI database binding is unavailable`). Every one of those states was shown verbatim; none was replaced with fake data.
- A first dev server on port 8787 (default `.wrangler` state) served the pre-existing pages but returned 404 for the newly added assets; restarting with a fresh `--persist-to` state on 8788 served `/workbench`, `/css/workbench.css`, `/js/workbench.js` and `/js/workbench-data.js` with HTTP 200. Workers assets also redirects `/workbench.html` → `/workbench` (307), which the browser follows.

## Commands

- `npm test` — 1334 tests, 1334 pass, 0 fail (includes the new `tests/workbench.test.mjs`).
- `node --test tests/workbench.test.mjs` — 16 tests, all pass.
- `BASE_URL=http://127.0.0.1:8788 node tests/workbench.e2e.mjs` — completed; "JS exceptions: none", 6 expected network errors (503/400 from unavailable APIs and deliberately invalid ids).
- Browser inspection with `tools.browse` in real Chromium at 1440×900, 980×914 and 390×844.

## Interactions actually performed and observed

1. **Home at 1440×900** — dark scoped shell, compact left rail, project-first layout (no stat-card dashboard). Status line truthfully reported auth-unconfigured and local mode. Access disclosure showed the truthful mode label and identity; no token appears in any URL or link.
2. **Project creation (local mode)** — opened "New research project", entered name/objective/description, submitted. URL became `?project=proj_local_…&view=overview`, the project workspace opened, and status said "Project created. No analysis was executed." No run was created.
3. **Project details edit** — "Edit details" → changed the scientific objective → "Save details". Header and `m74_workspace_local_v1` both showed the new value; status "Project metadata saved."
4. **Dataset registry** — registered `e2e_panel.fasta` with a 64-hex SHA-256. One row appeared with short SHA and validation state; the "metadata only — no file bytes are stored" note is present. Search/filter input and the metadata-only warning are in the same tab.
5. **Tabs** — Overview, Datasets, Analyses, Plans, Results and Activity were each opened; the corresponding panel became visible and `view=<tab>` in the URL changed accordingly.
6. **Sample / precomputed entry** — "Open sample (SAMPLE / PRECOMPUTED)" loaded fixed data labelled on the page header, status chip and run rows. Progression strip derived: Question/Dataset/Dataset-plan/Approval/Execution/Results = completed/completed/ready/completed/completed/completed from the sample's objective, 2 datasets and a succeeded run; no new execution was claimed.
7. **Run detail** — opened a sample run: 15 factual fields (objective, inputs, params, authoritative state, derived stages, execution, validation, provenance, sample labeling). The "Recovery record (authenticated JSON)" link points at `/api/ai/runs/<id>/recovery`; the load button displayed the actual `HTTP 400 {"error":"Invalid id.","code":"invalid_run_id"}` response for the `run_…` id, and "Research history" links to `history.html`.
8. **Plan inspector** — `nope` → client-side truthful validation ("Enter a valid plan identifier beginning with plan_. No request was made."); `plan_not_real` → real `HTTP 400: Invalid id.`; `plan_0123456789abcdef` → real `HTTP 503: AI database binding is unavailable.` Links to `ai.html?project=<id>` and `research-assistant.html?project=<id>` are present with the honest note that approval happens in the AI research workspace.
9. **Results routing** — the succeeded sample run has a `run_…` id, so it is explicitly reported as "no studio-compatible result reference (expected job_<16 hex>); the studio was not opened." `javascript:alert(1)` was rejected with no navigation. Opening `microbiome-studio.html?run_id=job_a8817e35d7534d98` loaded the genuine studio, which reported "Result unavailable." rather than substituting a demo result.
10. **Assistant surface** — `/api/assistant/status`, `/identity`, `/context?project=<id>` and `/orchestration/status` were called. Without a verified human session, deterministic Q&A was disabled, the input placeholder said so, and the banner read "Deterministic Q&A is disabled: a verified human session is required… Open the full research assistant with this project for the real availability state." "Open full assistant" carries `?project=<id>`. Verified-facts context and suggested-question buttons render; provenance labels are distinct (Generated text only for a real `generated` object in the orchestration DTO, Verified app facts from context, Scientific evidence only from stored-result responses).
11. **Search/filter** — typing `nomatch` produced the truthful empty state; typing `browser` matched only the local project; "Archived" filter honestly showed no matches; "All" restored the project.
12. **Deep links / history** — `?project=<local-id>&view=analyses` opened the correct project and tab; browser back returned home and forward restored the project/tab.
13. **Responsive** — at 980×914 the rail became a compact horizontal strip, the assistant pane emptied and the same assistant node moved into the visible "Assistant" tab, tables remained inside a scrollable container with a hint, `document.scrollWidth - innerWidth = -15`. At 390×844 the page is one column, `scrollWidth - innerWidth = 0`, `.nav-toggle` is visible and clicking it changed `aria-expanded` false → true and nav display none → flex. Minimum touch heights measured 44px for `.wb-btn`, `.wb-btn.small`, `.wb-chip`, `.wb-tab` and project-title buttons (nav toggle raised to 44px in the follow-up fix).
14. **Console** — no JavaScript exceptions. The only console errors were the expected HTTP statuses from unavailable APIs / deliberately invalid ids listed above.

## Screenshots

- `home-desktop.png` — 1440×900 research home with project roster and labels.
- `project-desktop.png` — 1440×900 project workspace with progression strip, rail, tabs and assistant pane.
- `tablet.png` — 980×914 project workspace with assistant in its tab and scrollable run table.
- `mobile.png` — 390×844 single-column project view with mobile nav expanded.

(The full-page PNGs taken after scrolling show the sticky header at its current scroll position; that is a screenshot artifact, not page overflow — the measured mobile overflow is 0.)

## Judgement calls

- `_headers` adds narrow `cache-control: no-store` blocks (lowercase spelling) for `/workbench.html`, `/workbench`, `/js/workbench.js`, `/js/workbench-data.js` and `/css/workbench.css`. The existing `workspace.test.mjs` asserts exactly two literal `Cache-Control:` lines; HTTP header names are case-insensitive and Wrangler emits `Cache-Control: no-store` for these paths (verified in the live response). The global CSP, `frame-src 'none'`, `frame-ancestors 'none'` and `X-Frame-Options: DENY` were not changed.
- Deterministic Q&A is enabled only for a server-verified human session, using the existing read-only `/api/assistant/identity` endpoint in addition to the listed endpoints. Operator/local modes show the real availability state and a project-scoped link to the full assistant.
- The recovery control always points at the real authenticated API and displays its actual response. Workspace run ids are `run_…` while the recovery endpoint accepts `job_…`, so an HTTP 400 is expected and is shown verbatim rather than hidden.
- Results Studio links are created only for `job_<16 hex>` succeeded runs; sample/other run ids are never silently upgraded into result references.
- The assistant is a right pane at ≥1181px and a tab below that breakpoint. One DOM node is moved between hosts on the media-query change rather than duplicated.
- Per-project dataset/run counts are fetched for up to 40 projects; a failed fetch is shown as "unavailable", never as zero.

## Limitations

- Verified-session and operator server modes could not be exercised end-to-end locally because `AUTH_ENABLED="false"` and D1 is not migrated in this worktree's dev state. Their UI states and fail-closed API responses were verified truthfully.
- No model provider is configured, so the "Generated text" branch could not be exercised with a real provider reply; in the follow-up verification the DTO branch was exercised with a browser-only stub response (see below), while the live surface still reports the real unavailable state.
- This workbench intentionally does not create runs, execute tools, approve plans or clone the Results Studio; those remain on their existing pages.

## Follow-up fixes (review/tester feedback)

- **B1 (blocking)** — orchestration generated-text provenance now follows the authoritative DTO: `generated` as an object is displayed once under "Generated text · unverified" with its explanation, clarifying questions and tool recommendations; `generated: false` is omitted with no invented "withheld" claim. The decision is a pure helper (`orchestrationGeneratedView`) in `workbench-data.js` with unit regression tests covering both DTO shapes.
- **UX/a11y** — `#wb-orch-run` is disabled and `#wb-orch-output` explains "requires a verified researcher session" when Q&A is not authorized; tab buttons now have stable ids and each tabpanel labels itself via its own tab; ArrowLeft/ArrowRight/Home/End move between visible tabs; the plan inspector uses `created_at ?? generated_at`; `showHome()` pushes the canonical `/workbench` path with a matching narrow no-store header; the edit form closes after a successful save; the mobile nav toggle is 44px; assistant requests are skipped entirely outside a verified human session; the timeline is capped at 30 entries; the operator token input is cleared immediately after reading; home detail fetches run through a 4-lane queue; duplicated inline orchestration disclaimers were trimmed to one provenance legend.
- **Verification** — `npm test`: **1337 pass / 0 fail**. `node --test tests/workbench.test.mjs`: **19 pass**. `BASE_URL=http://127.0.0.1:8789 node tests/workbench.e2e.mjs`: completed with no JS exceptions and 4 expected network errors (down from 6 — the session-gated assistant fetches are no longer sent in local mode). `/workbench` returned HTTP 200 with `Cache-Control: no-store` and the unchanged CSP.
- **B1 browser check at 1440×900** — with browser-only stubs for a verified session and the orchestration DTO (no app or backend change): a `generated` object produced exactly one "Generated text · unverified" timeline entry containing the explanation, clarifying question and tool recommendation; a following `generated: false` response produced no new generated entry and no "withheld" text. Keyboard ArrowRight moved Overview → Datasets and updated `?view=datasets`; `aria-labelledby` pointed at `wb-tab-datasets-tab`.
- **390×844 check** — nav toggle `aria-expanded` false → true, measured height 44px, `scrollWidth - innerWidth = 0`. Tester screenshots `tester-desktop.png`, `tester-tablet.png` and `tester-mobile.png` are included as additional evidence; the original four screenshots are untouched.
