# Final delivery — Smart Bioinformatics AI

## What actually changed

- `web-platform/functions/api/assistant/_research-context.js`: the project context now reports provider configuration truthfully from server env (enabled/configured) instead of a hard-coded "no enabled provider" status. It performs no discovery and sends no request; an enabled but unconfigured provider still reports `missing_configuration`.
- `web-platform/functions/api/assistant/_orchestration-model.js`: the structured-response prompt now explicitly asks for alpha diversity, Bray-Curtis distances, PCoA variance, missing metadata, supported observations versus hypotheses, appropriate next analyses, verbatim numbers and tool-specific reasons. Strict contract validation is unchanged.
- `web-platform/functions/api/assistant/orchestration.js`: a bounded coercion caps `dataset_observations` to eight ONLY after every element passes the same per-item contract checks (string, non-empty, length cap, verbatim/never rewritten, nothing invented); any invalid element anywhere leaves the array intact so the strict validator fails closed. All other deviations still fail closed.
- `web-platform/public/js/workbench.js`: added a discoverable flagship-question button, kept the provider-disabled state honest, and replaced internal field names in the rendered structured plan with researcher-facing labels. Verified app facts and model-authored text remain in separate sections.
- `web-platform/public/workbench.html`: removed duplicated primary-nav links ("Related tools" rails and the duplicate workspace action); added the flagship question control and placeholder.
- `web-platform/public/research-assistant.html`: corrected a stale description that said no model provider is enabled.
- `web-platform/evidence-final/`: desktop and mobile Playwright screenshots plus a redacted summary of one real, authenticated Workbench run.

No committed `wrangler.toml`, `wrangler.local.toml`, `.dev.vars`, provider key or model-quota logic was added or changed. Model routing stays with the existing 9Router gateway (`NINEROUTER_MODEL=auto`) through the existing adapter, registry and governor.

## Tests

```
cd web-platform && npm test
cd python-engine && $env:SMARTBIO_PLUGIN_DIR_TRUSTED='1'; python -m pytest -q
```

At final verification: JavaScript 1379/1379 pass; Python 244/244 pass.

## Browser evidence

A real Better Auth sign-in was performed in the Workbench UI, the project
`proj_ad23fedde42b56ac` was opened at `?view=assistant`, the genuine stored-result
reference `job_a8817e35d7534d98` was supplied, and the flagship question was sent
through `/api/assistant/orchestration/reason`. The returned model-authored answer
(`agnes-3.0-flash`, routed by `auto`) was rendered under
"Scientific interpretation (AI-generated, unverified)" with "Structured reply: validated",
catalog-checked steps and separate verified evidence (34 samples, 702 ASVs,
134820 reads, sample Shannon values, PCoA variance). Screenshots:
`web-platform/evidence-final/flagship-desktop.png` (1440x900) and
`web-platform/evidence-final/flagship-mobile.png` (390x844); redacted behavioural
summary in `web-platform/evidence-final/browser-summary.json`.

To reproduce locally: sign in with a researcher account, open an owned project with
`view=assistant`, enter the demo run id, choose "Use the flagship diversity question",
and press "Request structured plan". Nothing is approved or executed by this page.

## Local prerequisites (not committed)

The local Worker must have `NINEROUTER_ENABLED=true`, `NINEROUTER_MODEL=auto`,
`NINEROUTER_BASE_URL=http://127.0.0.1:20128/v1` and the key supplied as a local
secret. The existing operator budget endpoint
(`POST /api/providers/budget`) must have a real configured request total; with an
unknown budget the governor correctly refuses the request. For this run the local
demo project, governor allowance and genuine Moving Pictures result row were seeded
into the gitignored local D1 state from the committed public preview snapshot.

## Honest limitations

- The gateway routes `auto` to different underlying models; occasional transient provider failures or schema deviations can still produce an honest typed error instead of generated text. The UI explains the failure and leaves the verified app facts visible.
- Model text is unverified phrasing. Derived ranges or percentages occasionally appear even though the prompt forbids them; scientific values used by the app still come only from stored artifacts.
- No scientific job was submitted: Galaxy, BLAST and all other execution providers remain disabled for this demo.
- The full-page screenshots are long because the Workbench shows every structured section; the generated answer and verified facts are both visible in them.
