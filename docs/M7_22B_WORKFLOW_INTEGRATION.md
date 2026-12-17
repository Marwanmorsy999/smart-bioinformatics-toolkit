# M7.22b — Read-Only Workflow Integration Surface

Status: **implementation, not a live provider integration**. This milestone adds one
read-only composition endpoint and the contract Session A's Workbench can use. It
does not submit work, enable providers, generate model text or create a result.

The Workbench UI now consumes this contract in `web-platform/public/js/workbench.js`
 and `workbench-data.js`.

## New endpoint

`GET /api/workflow` (also `OPTIONS`; every other method returns `405` with
`Allow: GET`). Implemented in `web-platform/functions/api/workflow/index.js`,
wired in `web-platform/worker.js`, with the pure DTO builder in
`web-platform/functions/api/workflow/_lib.js`.

Optional, strictly validated query parameters:

| Parameter | Pattern | Effect |
| --- | --- | --- |
| `project` | `^proj_[0-9a-f]{16}$` | Loads that project's datasets and runs; a non-owned or unknown id is a neutral `404` (`Project not found.`). |
| `dataset` | `^ds_[0-9a-f]{16}$` | Deterministic selection hint only; a foreign id is never echoed. |
| `run` | `^(job\|run)_[0-9a-f]{16}$` | Result/Studio link hint only; a foreign id is never echoed. |

Invalid ids return `400`. Anonymous requests return `401`. `deriveOwner` resolves a
verified human session first, then the existing operator token; `requireDb` checks D1.
All reads are owner-pinned: `SQL.listProjectsByOwner`, `SQL.getWorkspaceProject`,
`SQL.listDatasetsForProject`, `SQL.listRunsForProject` via `getRow`/`listRows`. These
shared statements use `SELECT *`, so dataset byte/hash/storage columns and owner
fields are fetched, but none is projected into the DTO or returned by this endpoint.

### Response DTO (bounded, deterministic)

```
{
  workflow_version: "1.0.0-m7.22b",
  generated_at, execution_mode, access: "human_session" | "operator_token",
  notice: [string],                       // <=20
  project: {id,name,scientific_objective,status,dataset_count,run_count} | null,
  projects: [{id,name,status,dataset_count,run_count}],   // <=200
  datasets: [{id,filename,file_format,validation_state,size_bytes,source,
              availability:"metadata_only",storage_policy:"metadata-only"}], // <=200
  runs: [{id,workflow_id,state,execution_mode}],          // <=200
  ai:        {available, reason, generated:false, notice},
  execution: {available, reason, providers:[{id,enabled,available:false}], notice},
  approval:  {available:true, endpoint_hint:"/api/ai/plans/:id/approve",
              consent_endpoint:"/api/providers/consent", requires_explicit_action:true, notice},
  results:   {state:"inspect_workspace_run"|"verify_with_studio"|"needs_selection",
              studio_url:"microbiome-studio.html?run_id=..."|null,
              workspace_run_id:"run_..."|null,
              workspace_run_url:"/api/workspace/runs/run_..."|null,
              endpoint_hint, public_demo_run_id:"job_a8817e35d7534d98", note},
  steps: [8 objects in fixed order: project, dataset, question, plan,
          review_approval, execution, results, recovery],
  limitations: [string]                  // <=20
}
```

Each step is `{id,title,state,why,what_you_need,uses,available,requires_approval,
expected_result,next_action,api_hints:[...]}`. `state` is one of `complete`, `ready`,
`needs_input`, `requires_approval`, `unavailable`, `verify_with_studio`. For the
results step, `ready` means the owned workspace record can be inspected; it does
not mean a scientific result exists. Every `uses` and `api_hints` value is an
existing `worker.js` route; none is invented by this module.

The builder bounds output to 200 owned projects, datasets and runs. A valid
`?project=` is resolved directly by id and is not subject to that window. If a
requested `?dataset=` or `?run=` belongs to the selected owner/project but falls
beyond the default 200-row window, that one selected record replaces the last
unrequested slot in the bounded DTO. This preserves the researcher's explicit
selection without expanding the response or treating the hint as authorization.
Unknown or foreign IDs are not echoed. The labelled public demo is returned only
when the selected project has no run records; it is never substituted for an
existing workspace run or an invalid private result reference.

The identifier namespaces are intentionally separate: project-level workspace
records use `run_<16 hex>`; legacy AI/Results Studio jobs use `job_<16 hex>`.
For an owned `run_` selection, the DTO returns
`results.state:"inspect_workspace_run"`, `workspace_run_id` and the owner-gated
`workspace_run_url`; `studio_url` is null. The Workbench opens workspace detail,
report, provenance and artifact routes, and never sends `run_` to Results Studio.
A `job_` Studio link is emitted only when that exact id appears in the owner's
authorized run DTO.

`ai` is derived from the real `onOrchestrationStatus` result (with empty `deps`, so
no test double is injected). While the provider is disabled, no provider is contacted;
if it is genuinely enabled, that endpoint's existing read-only discovery call may
occur. `providers` comes from the real `isEnabled(env, id)` flags. `execution_mode`
comes from `envExecutionMode(env)`. `execution.available` is always `false` here
because this read-only surface verifies no credentials or dependencies.

## Endpoint map for the eight steps

All paths below already exist in `worker.js`; this milestone adds no functional
handler other than `GET /api/workflow`.

| Method | Path | Purpose in the journey | Auth / source |
| --- | --- | --- | --- |
| GET | `/api/workflow` | Coherent, bounded state for all eight steps | Human session or operator token; `functions/api/workflow/index.js` |
| GET, POST | `/api/workspace/projects` | Create / list owned projects (step 1) | `deriveOwner`; `functions/api/workspace/projects/index.js` |
| GET, POST | `/api/workspace/projects/:id/datasets` | Metadata-only dataset registration (step 2) | Owner-pinned project; `functions/api/workspace/projects/[id]/datasets.js` |
| GET, POST | `/api/workspace/projects/:id/runs` | Draft run records and run list (steps 2, 8) | Owner-pinned project; `functions/api/workspace/projects/[id]/runs.js` |
| GET | `/api/workspace/runs/:id` | Owned project run detail (`run_`, steps 7–8) | Owner-pinned; `functions/api/workspace/runs/[id]/index.js` |
| GET | `/api/workspace/runs/:id/report` | Stored project run report, if available | Owner-pinned through parent run; `functions/api/workspace/runs/[id]/report.js` |
| GET | `/api/workspace/runs/:id/provenance` | Stored project run provenance, if available | Owner-pinned through parent run; `functions/api/workspace/runs/[id]/provenance.js` |
| GET | `/api/workspace/runs/:id/artifacts` | Stored validated phylogenetics artifacts, if available | Owner-pinned through parent run; `functions/api/workspace/runs/[id]/artifacts.js` |
| GET | `/api/assistant/context` | Owner-scoped project/dataset/run context (steps 1–3) | `deriveOwner`; `functions/api/assistant/research.js` |
| POST | `/api/assistant/questions` | Deterministic question classification (step 3) | Verified human session only; `functions/api/assistant/research.js` |
| GET | `/api/tools/catalog` | Real tool availability, parameters, limitations (step 4) | Public read-only catalog; `functions/api/tools/catalog/index.js` |
| POST | `/api/assistant/plans` | Deterministic proposal with required inputs / blocked status (step 4) | Owner-scoped; `functions/api/assistant/research.js` |
| GET | `/api/assistant/orchestration/status` | Real AI availability reason (steps 3, 6) | Full status only for a verified human session; `functions/api/assistant/orchestration.js` |
| POST | `/api/ai/requests` | Create an **executable** plan from genuine inputs (step 5) | Existing control-plane policy; `functions/api/ai/requests/index.js` |
| POST | `/api/ai/plans/:id/approve` | Explicit approval of an executable plan (step 5) | Existing approval gate; `functions/api/ai/plans/[id]/approve.js` |
| GET | `/api/providers` | Real provider flag discovery (step 6) | Static view for anonymous/operator; human session for live view; `functions/api/providers/index.js` |
| POST | `/api/providers/consent` | Separate scoped consent for external egress (step 5) | Existing consent policy; `functions/api/providers/consent.js` |
| GET | `/api/ai/runs/:id` | Run detail after approval/execution (step 6) | Existing gate; `functions/api/ai/runs/[id]/index.js` |
| GET | `/api/ai/runs/:id/recovery` | Recovery view grounded in a stored run (step 8) | Existing gate; `functions/api/ai/runs/[id]/recovery.js` |
| GET | `/api/ai/runs/:id/report` | Stored report for a run (step 8) | Existing gate; `functions/api/ai/runs/[id]/report.js` |
| GET | `/api/ai/workflows/microbiome/result` | Genuine stored result, verified in Studio (step 7) | Existing owner-scoped result gate; `functions/api/ai/workflows/microbiome/result.js` |
| POST | `/api/assistant/interpret` | Deterministic reading of a genuine stored result (step 7) | Existing owner gate; `functions/api/assistant/research.js` |

## Exact call sequence for Session A's Workbench

1. Call `GET /api/workflow` once with the current session cookie. Propagate
   `?project=<id>` whenever a project is selected. Use `steps` to render the eight
   stages and `notice`/`limitations` verbatim as honesty text.
2. Step 1 — if `project === null`, create/choose a project through
   `POST|GET /api/workspace/projects`; store the returned `proj_` id and reload
   `GET /api/workflow?project=<id>`.
3. Step 2 — register metadata through
   `POST /api/workspace/projects/:id/datasets`; this stores **no bytes**. Display
   `validation_state` exactly as stored and `availability:"metadata_only"`.
4. Step 3 — when signed in as a human, send the researcher's wording to
   `POST /api/assistant/questions` (optionally with `project`). Show its
   `question_kind`, `missing_information` and `clarifying_questions`; never present
   them as model output.
5. Step 4 — call `POST /api/assistant/plans` with the question, `project`, and the
   chosen `dataset`. Show `required_inputs`, `steps`/`status` and `method_alternatives`
   from the existing catalog. A `taxa_association` question is `status:"blocked"` and
   has no BLAST/taxonomy step.
6. Step 5 — only a person approves. To get an executable plan, supply genuine input
   through `POST /api/ai/requests`, then use the existing approval UI →
   `POST /api/ai/plans/:id/approve`. Assistant/orchestration proposals cannot be
   approved directly and are always `submitted:false` until then. External egress
   additionally requires `POST /api/providers/consent`.
7. Step 6 — do **not** submit from the Workbench. Only after approval and a real
   enabled provider may the existing run endpoints be used. This journey always
   reports `execution.state:"unavailable"` and `available:false`.
8. Step 7 — distinguish the resource type before opening a result. A project
   `run_<16 hex>` is inspected through `GET /api/workspace/runs/:id` and, when
   available, its workspace report/provenance/artifact routes. It is not a Studio
   result and must never be passed as `run_id` to Microbiome Studio.
9. A legacy owned `job_<16 hex>` result may be opened in
   `microbiome-studio.html?run_id=<id>` and verified through
   `GET /api/ai/workflows/microbiome/result?run_id=<id>`. A public demo job is
   visibly labelled and is only a demo when no project run exists.
10. Step 8 — for an interrupted workspace `run_` record, inspect the
    workspace detail/report/provenance/artifact routes. For a legacy AI `job_`
    record only, use `GET /api/ai/runs/:id/recovery` and
    `GET /api/ai/runs/:id/report`. Neither path resumes execution from this
    read-only Workbench.

### Workbench integration points

| Page / surface | Calls | State to propagate |
| --- | --- | --- |
| Workbench page | `GET /api/workflow` | Session cookie; `?project=` on every reload; `?dataset=` and `?run=` only as deterministic hints |
| `workspace.html` | `/api/workspace/projects`, `/api/workspace/projects/:id/datasets`, `/api/workspace/projects/:id/runs` | Returned `proj_`/`ds_`/`run_` ids feed the Workbench `?project=` and `?run=` hints |
| `research-assistant.html` / `assistant.html` (existing, unchanged) | `/api/assistant/questions`, `/api/assistant/plans`, `/api/assistant/context`, `/api/tools/catalog`, `/api/assistant/orchestration/status` | Pass the same `project` and `dataset` ids so planning stays owner-scoped and consistent |
| `microbiome-studio.html` | `/api/ai/workflows/microbiome/result`, `/api/assistant/interpret` | Only legacy `job_` results from `results.studio_url` are passed as `?run_id=<id>`; workspace `run_` records stay in Workbench |
| Any approval UI (existing, unchanged) | `/api/ai/requests`, `/api/ai/plans/:id/approve`, `/api/providers/consent` | Only an explicit user action; never auto-submit from the journey |

## Honesty rules (covered by `tests/m7_22b_workflow.test.mjs`)

- `ai.generated` is always `false`; the DTO contains no model-authored text and no
  `generated` section. A labelled test double can never be reported as real.
- With provider flags disabled, `ai.available:false` uses the real reason
  (e.g. `no_enabled_llm_provider`) and the notice says deterministic guidance still
  works. `execution.available:false` explains that no provider flag is enabled and
  no dependency is verified. No progress or completion is claimed.
- Dataset `validation_state` is copied from the stored row
  (`unvalidated|pending|passed|warn|failed`); `availability` is `metadata_only`.
  Registration stores no bytes and produces no result.
- `results.state` is resource-specific. An owned project `run_` is
  `inspect_workspace_run` with a workspace URL and no Studio URL. An owned
  legacy `job_` may produce a Studio URL. The public demo is labelled and is used
  only when the project has no run records. No `run_` ID is ever passed to Studio.
- `approval.requires_explicit_action:true`. Proposals are `submitted:false` and
  cannot be approved directly; executable plans need real inputs via
  `POST /api/ai/requests` first.
- The `plan` step names required inputs, missing metadata, real tool availability,
  parameters, expected outputs and scientific limitations from the existing
  catalog/planner, and states that association/comparative-abundance questions are
  not identification/BLASTN plans. This endpoint generates no plan.
- All arrays and strings are bounded; the output is deterministic for a given input.

## Intentionally not implemented

- No execution, job submission, progress simulation or result fabrication.
- No provider enablement, credential change, paid call or upstream health check
  for anonymous viewers.
- No new scientific tool, functional endpoint or database migration is added by
  the run-type routing fix. Existing owner-gated workspace detail/report/provenance/
  artifact endpoints are reused.
- The journey remains read-only: no execution, new result, provider request or
  mutation is triggered by opening workspace detail.
- No `?question=` parameter: the optional deterministic hint was deliberately
  omitted to keep this surface read-only and free of model text.

## Remaining dependencies (not satisfied by this milestone)

- A real, authorized LLM provider must be configured before the existing
  orchestration status can report `available:true`.
- Execution provider flags and their credentials/dependencies must be genuinely
  configured and verified through the existing provider architecture before any
  execution endpoint is used.
- A genuine stored legacy `job_` result must exist before Studio can verify it;
  the public demo id is demonstration-only.
- Project `run_` records have their own owner-gated workspace detail, report,
  provenance and artifact routes; they are not converted into AI `job_` records.
- Live provider execution and a genuine stored result still require the normal approval and consent gates.
