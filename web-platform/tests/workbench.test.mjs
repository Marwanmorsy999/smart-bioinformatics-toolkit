// M7.22A workbench tests. Pure-helper behaviour plus static source assertions
// that keep the honesty contract (textContent only, no token in URLs) intact.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import * as D from "../public/js/workbench-data.js";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const html = read("../public/workbench.html");
const css = read("../public/css/workbench.css");
const controller = read("../public/js/workbench.js");
const helpers = read("../public/js/workbench-data.js");
const headers = read("../public/_headers");
const workspaceHtml = read("../public/workspace.html");
const assistantHtml = read("../public/research-assistant.html");

const SHA = "a".repeat(64);
const PROJECT = { id: "proj_0000000000000001", name: "Isolate panel", scientific_objective: "Compare isolates", status: "active", created_at: "2026-01-01T00:00:00.000Z" };

test("helpers are DOM-free and deterministic", () => {
  for (const forbidden of ["document.", "window.", "fetch(", "localStorage.", "localStorage["]) {
    assert.equal(helpers.includes(forbidden), false, `helper module uses ${forbidden}`);
  }
  assert.deepEqual(D.emptyLocalState(), { projects: [], datasets: [], runs: [] });
});

test("display legend matches the 11 authoritative run states", () => {
  assert.equal(D.RUN_STATES.length, 11);
  assert.deepEqual([...D.RUN_STATES], [
    "draft", "planned", "awaiting_approval", "queued", "running",
    "execution_completed", "artifact_retrieval", "validation", "succeeded", "failed", "cancelled"
  ]);
});

test("project create validation mirrors the server rules", () => {
  assert.match(D.validateProjectCreate({ name: "" }).error, /name is required/);
  assert.match(D.validateProjectCreate({ name: "ok", status: "paused" }).error, /status must be/);
  assert.match(D.validateProjectCreate({ name: "x".repeat(201) }).error, /too long/);
  assert.deepEqual(D.validateProjectCreate({ name: "Study", status: "archived" }).value, {
    name: "Study", description: "", scientific_objective: "", status: "archived"
  });
  assert.match(D.validateProjectPatch({}).error, /No editable project fields/);
  assert.match(D.validateProjectPatch({ name: "" }).error, /name must not be empty/);
});

test("dataset validation rejects fabricated URLs and short hashes", () => {
  assert.match(D.validateDatasetCreate({ filename: "a.fasta", sha256: "abc", size_bytes: 1 }).error, /sha256/);
  assert.match(D.validateDatasetCreate({ filename: "../a.fasta", sha256: SHA, size_bytes: 1 }).error, /path separators/);
  assert.match(D.validateDatasetCreate({ filename: "a.fasta", sha256: SHA, size_bytes: -1 }).error, /size_bytes/);
  assert.match(D.validateDatasetCreate({ filename: "a.fasta", sha256: SHA, size_bytes: 1, url: "https://x" }).error, /Public URL fields/);
  assert.match(D.validateDatasetCreate({ filename: "a.fasta", sha256: SHA, size_bytes: 1, provider_history_ref: "https://x" }).error, /reference, not a public URL/);
  assert.equal(D.validateDatasetCreate({ filename: "a.fasta", sha256: SHA, size_bytes: 12 }).error, null);
});

test("local mutations keep workspace DTO shapes and never execute analysis", () => {
  const options = { now: 1700000000000, random: () => 0.5, idFactory: (prefix) => `${prefix}_fixed` };
  const created = D.createLocalProject(D.emptyLocalState(), { name: "Local study" }, options);
  assert.equal(created.error, null);
  assert.equal(created.project.id, "proj_fixed");
  assert.equal(created.project.is_demo, false);
  assert.equal(created.project.created_at, new Date(1700000000000).toISOString());
  assert.equal(Object.hasOwn(created.project, "state"), false);

  const withDataset = D.createLocalDataset(created.state, "proj_fixed", {
    filename: "reads.fasta", sha256: SHA, size_bytes: 10
  }, options);
  assert.equal(withDataset.error, null);
  assert.equal(withDataset.dataset.project_id, "proj_fixed");
  assert.equal(withDataset.dataset.storage_ref, "metadata-only://none");

  const patched = D.patchLocalProject(withDataset.state, "proj_fixed", { status: "archived" }, options);
  assert.equal(patched.state.projects[0].status, "archived");
  assert.match(D.patchLocalProject(patched.state, "missing", { status: "active" }, options).error, /not found/);
});

test("local state parsing ignores unexpected fields and broken JSON", () => {
  assert.deepEqual(D.normalizeLocalState("not json"), D.emptyLocalState());
  const parsed = D.normalizeLocalState(JSON.stringify({
    projects: [PROJECT, null], datasets: [{ id: "ds_1" }], runs: "wrong", token: "secret"
  }));
  assert.equal(parsed.projects.length, 1);
  assert.equal(parsed.datasets.length, 1);
  assert.deepEqual(parsed.runs, []);
  assert.equal(Object.hasOwn(parsed, "token"), false);
});

test("progression strip derives honest states from real records", () => {
  const empty = D.workflowStages({ project: {}, datasets: [], runs: [] });
  assert.deepEqual(empty.map((stage) => stage.status),
    ["not started", "not started", "not started", "not started", "not started", "unavailable"]);

  const planned = D.workflowStages({
    project: PROJECT, datasets: [{}], runs: [{ state: "planned" }]
  });
  assert.deepEqual(planned.map((stage) => stage.status),
    ["completed", "completed", "ready", "not started", "not started", "unavailable"]);

  const awaiting = D.workflowStages({
    project: PROJECT, datasets: [{}], runs: [{ state: "awaiting_approval" }]
  });
  assert.equal(awaiting[3].status, "awaiting approval");
  assert.equal(awaiting[5].status, "unavailable");

  const running = D.workflowStages({
    project: PROJECT, datasets: [{}], runs: [{ state: "running" }]
  });
  assert.equal(running[4].status, "in progress");
  assert.equal(running[5].status, "unavailable");

  const succeeded = D.workflowStages({
    project: PROJECT, datasets: [{}], runs: [{ state: "succeeded" }]
  });
  assert.deepEqual(succeeded.map((stage) => stage.status),
    ["completed", "completed", "completed", "completed", "completed", "completed"]);

  const failed = D.workflowStages({ project: PROJECT, datasets: [], runs: [{ state: "failed" }] });
  assert.equal(failed[4].status, "unavailable");
  assert.equal(failed[5].status, "unavailable");
});

test("counts, attention and activity are computed only from supplied data", () => {
  const runs = [
    { state: "succeeded", created_at: "2026-01-02T00:00:00.000Z" },
    { state: "awaiting_approval", created_at: "2026-01-03T00:00:00.000Z" },
    { state: "failed", created_at: "2026-01-04T00:00:00.000Z" },
    { state: "cancelled", created_at: "2026-01-01T00:00:00.000Z" }
  ];
  assert.equal(D.completedCount(runs), 1);
  assert.equal(D.attentionCount(runs), 3);
  assert.equal(D.isAttentionRun(runs[0]), false);
  assert.equal(D.lastActivity(PROJECT, runs, []), "2026-01-04T00:00:00.000Z");
  assert.equal(D.lastActivity({}, [], []), null);
  assert.equal(D.mostRecentlyActive([PROJECT], { [PROJECT.id]: runs }, {}), PROJECT.id);
});

test("search and filter chips narrow the project roster", () => {
  const projects = [
    PROJECT,
    { id: "proj_0000000000000002", name: "Archived set", scientific_objective: "Other", status: "archived" }
  ];
  const runs = { [PROJECT.id]: [{ state: "failed" }], proj_0000000000000002: [] };
  assert.equal(D.filterProjects(projects, runs, { query: "isolate" }).length, 1);
  assert.equal(D.filterProjects(projects, runs, { query: "missing" }).length, 0);
  assert.equal(D.filterProjects(projects, runs, { filter: "active" }).length, 1);
  assert.equal(D.filterProjects(projects, runs, { filter: "archived" }).length, 1);
  assert.deepEqual(D.filterProjects(projects, runs, { filter: "attention" }).map((p) => p.id), [PROJECT.id]);
  assert.equal(D.filterProjects(projects, runs, { query: "OTHER", filter: "archived" }).length, 1);
});

test("deep links validate project ids and tab names", () => {
  assert.deepEqual(D.parseWorkbenchUrl("?project=proj_0000000000000001&view=analyses"), {
    projectId: "proj_0000000000000001", view: "analyses", hadProjectParam: true
  });
  assert.equal(D.parseWorkbenchUrl("?project=nope&view=evil").projectId, null);
  assert.equal(D.parseWorkbenchUrl("?project=proj_0000000000000001&view=evil").view, "overview");
  assert.equal(D.buildWorkbenchUrl(PROJECT.id, "plans"), "?project=proj_0000000000000001&view=plans");
  assert.equal(D.buildWorkbenchUrl(PROJECT.id, "evil"), "?project=proj_0000000000000001&view=overview");
});

test("studio references are strict: workspace run ids are not result ids", () => {
  assert.equal(D.isStudioRunId("job_a8817e35d7534d98"), true);
  assert.equal(D.isStudioRunId("run_0000000000000001"), false);
  assert.equal(D.isStudioRunId("job_A8817E35D7534D98"), false);
  assert.equal(D.isStudioRunId("javascript:alert(1)"), false);
  assert.equal(D.shortSha(SHA), `${SHA.slice(0, 12)}…`);
  assert.equal(D.isSample({ sample: true }), true);
  assert.equal(D.isSample({ is_demo: true }), true);
  assert.equal(D.isSample({}), false);
});

test("HTML exposes the project-centric workbench shell and every integration point", () => {
  for (const id of [
    "wb-main", "wb-access", "wb-mode-label", "wb-project-list", "wb-project-form",
    "wb-open-sample", "wb-project", "wb-view-name", "wb-progress-list", "wb-tabs",
    "wb-tab-overview", "wb-tab-datasets", "wb-tab-analyses", "wb-tab-plans",
    "wb-tab-assistant", "wb-tab-results", "wb-tab-activity", "wb-datasets-body",
    "wb-runs-body", "wb-run-detail", "wb-plan-output", "wb-assistant", "wb-assistant-timeline",
    "wb-results-list", "wb-activity-list", "wb-recovery-link"
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
  }
  assert.match(html, /class="topbar app-header"/);
  assert.match(html, /class="nav-toggle"/);
  assert.match(html, /id="primary-nav" class="top-nav"/);
  assert.match(html, /<script src="js\/nav\.js"><\/script>/);
  assert.match(html, /class="wb-app"/);
  assert.match(html, /Research workspace<\/a>/);
  assert.match(html, /SAMPLE \/ PRECOMPUTED/);
});

test("workbench links are not exposed by the public assistant navigation", () => {
  assert.equal((workspaceHtml.match(/<a href="workbench\.html">Research workbench<\/a>/g) ?? []).length, 1);
  assert.equal((assistantHtml.match(/<a href="workbench\.html">Research workbench<\/a>/g) ?? []).length, 0);
  assert.doesNotMatch(assistantHtml, /href="workspace\.html"|href="history\.html"/);
});

test("narrow no-store cache rules leave the global security policy intact", () => {
  for (const path of ["/workbench.html", "/workbench", "/js/workbench.js", "/js/workbench-data.js", "/css/workbench.css"]) {
    // Header names are case-insensitive; the existing M7.4 test hard-codes
    // exactly two literal "Cache-Control:" lines, so these narrow additions
    // use the equivalent lowercase spelling.
    assert.match(headers, new RegExp(`^${path.replace(/\//g, "\\/").replace(/\./g, "\\.")}\\r?\\n  cache-control: no-store`, "m"));
  }
  assert.match(headers, /Content-Security-Policy: default-src 'self' blob:/);
  assert.match(headers, /frame-src 'none'; frame-ancestors 'none'/);
  assert.match(headers, /X-Frame-Options: DENY/);
  assert.equal(headers.includes("frame-src 'self'"), false);
});

test("controller honours the textContent and token-safety contract", () => {
  assert.equal(controller.includes("innerHTML"), false);
  assert.equal(controller.includes("outerHTML"), false);
  assert.equal(controller.includes("insertAdjacentHTML"), false);
  assert.match(controller, /from "\.\/auth-session\.js"/);
  assert.match(controller, /from "\.\/workbench-data\.js"/);
  assert.match(controller, /headers\["X-Agent-Token"\] = state\.token/);
  // No token is ever interpolated into a URL or a link.
  assert.equal(/href\s*=\s*`[^`]*\$\{state\.token\}/.test(controller), false);
  assert.equal(/fetch\(`[^`]*\$\{state\.token\}/.test(controller), false);
  assert.match(controller, /AUTH_UNCONFIGURED_MESSAGE/);
  assert.match(controller, /D\.isWorkspaceRunId\(id\)/);
  assert.match(controller, /api\/workspace\/runs/);
  assert.match(controller, /api\/ai\/runs/);
  assert.doesNotMatch(controller, /may reject a reference that is not a job_/);
});

test("orchestration generated text renders only for a genuine generated object", () => {
  // Authoritative DTO: generated is an object when a provider replied, and
  // `false` on unavailable/error paths. `generated: true` is a chat-only shape.
  const payload = {
    generated: {
      by: "model", provider: "ninerouter", evidence_status: "unverified",
      explanation: "Model-authored phrasing, not a measurement.",
      clarifying_questions: ["Which variable?"],
      tool_recommendations: [{ tool_id: "sequence-stats.profile", why: "descriptive statistics" }]
    },
    app_state: { plan: { status: "proposed" } }
  };
  const view = D.orchestrationGeneratedView(payload);
  assert.ok(view);
  assert.equal(view.label, "Generated text · unverified");
  assert.equal(view.tone, "generated");
  assert.match(view.lines.join(" "), /Model-authored phrasing, not a measurement/);
  assert.match(view.lines.join(" "), /Which variable\?/);
  assert.match(view.lines.join(" "), /sequence-stats\.profile/);

  // A false flag means omit the section; never invent a reason for withholding.
  assert.equal(D.orchestrationGeneratedView({ generated: false }), null);
  assert.equal(D.orchestrationGeneratedView({ generated: true }), null);
  assert.equal(D.orchestrationGeneratedView({}), null);
  assert.equal(D.orchestrationGeneratedView({ generated: [] }), null);
  assert.equal(controller.includes("withheld"), false);
  assert.equal(controller.includes("body.generated === true"), false);
  assert.match(controller, /D\.orchestrationGeneratedView\(body\)/);
});

test("plan timestamp and bounded concurrency helpers are deterministic", async () => {
  assert.equal(D.planTimestamp({ created_at: "2026-01-01T00:00:00.000Z", generated_at: "2026-01-02T00:00:00.000Z" }), "2026-01-01T00:00:00.000Z");
  assert.equal(D.planTimestamp({ generated_at: "2026-01-02T00:00:00.000Z" }), "2026-01-02T00:00:00.000Z");
  assert.equal(D.planTimestamp({}), "not reported");

  let inFlight = 0;
  let peak = 0;
  const results = await D.mapBounded([1, 2, 3, 4, 5, 6, 7], 4, async (value) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await Promise.resolve();
    inFlight -= 1;
    return value * 2;
  });
  assert.deepEqual(results, [2, 4, 6, 8, 10, 12, 14]);
  assert.ok(peak <= 4, `peak concurrency ${peak} exceeds 4`);
});

test("tab ARIA, canonical URL, session gating and request hygiene are wired", () => {
  for (const view of ["overview", "datasets", "analyses", "plans", "assistant", "results", "activity"]) {
    assert.match(html, new RegExp(`id="wb-tab-${view}-tab"`));
    assert.match(html, new RegExp(`aria-labelledby="wb-tab-${view}-tab"`));
  }
  assert.match(controller, /\["ArrowLeft", "ArrowRight", "Home", "End"\]/);
  assert.match(controller, /location\.pathname\.replace\(\/\\\.html\$\/, ""\)/);
  assert.match(controller, /const readyForApi = serverMode\(\) && state\.accessMode === "session"/);
  assert.match(controller, /D\.mapBounded\(projects, 4,/);
  assert.match(controller, /while \(list\.children\.length > 30\)/);
  assert.match(controller, /\$\("wb-agent-token"\)\.value = "";/);
  assert.match(controller, /\$\("wb-edit-form"\)\.hidden = true;/);
  assert.match(css, /height: 44px; flex-basis: 44px/);
});

test("dark palette is workbench-scoped and AA-oriented", () => {
  for (const variable of ["--wb-bg", "--wb-surface", "--wb-line", "--wb-ink", "--wb-muted", "--wb-accent"]) {
    assert.match(css, new RegExp(`${variable}:`));
  }
  assert.match(css, /\.wb-app\s*\{/);
  assert.match(css, /@media \(max-width: 640px\)/);
  assert.match(css, /@media \(max-width: 980px\)/);
  assert.match(css, /overflow-x: auto/);
  assert.equal(css.includes("linear-gradient"), false);
});

// -------------------------------------------------- M7.22C journey integration

const JOURNEY_STEPS = {
  steps: [
    { id: "project", title: "Choose a project", state: "complete", why: "trace evidence",
      what_you_need: "an owned project", next_action: "keep it selected", expected_result: "a bounded summary",
      uses: "/api/workflow", api_hints: ["/api/workspace/projects"] },
    { id: "dataset", title: "Register dataset metadata", state: "needs_input" },
    { id: "question", title: "Ask a research question", state: "ready" },
    { id: "review_approval", title: "Approve explicitly", state: "requires_approval", requires_approval: true },
    { id: "execution", title: "Run an approved plan", state: "unavailable" },
    { id: "results", title: "Verify results in Studio", state: "verify_with_studio" }
  ]
};

test("workflowStageViews maps DTO steps to honest, bounded researcher views", () => {
  const views = D.workflowStageViews(JOURNEY_STEPS);
  assert.deepEqual(views.map((view) => view.stateLabel), [
    "complete", "needs input", "ready", "needs approval", "unavailable", "verify in Studio"
  ]);
  assert.equal(views[0].id, "project");
  assert.equal(views[0].title, "Choose a project");
  const detailText = views[0].detail.map((line) => `${line.label}: ${line.text}`).join(" ");
  assert.match(detailText, /trace evidence/);
  assert.match(detailText, /an owned project/);
  assert.match(detailText, /keep it selected/);
  assert.match(detailText, /a bounded summary/);
  // Internal API terminology is never part of researcher-facing detail.
  assert.equal(detailText.includes("/api/"), false);
  assert.equal(views[3].requiresApproval, true);
  assert.equal(D.workflowChipTone("complete"), "good");
  assert.equal(D.workflowChipTone("needs_input"), "warn");
  assert.equal(D.workflowChipTone("unavailable"), "bad");
  assert.equal(D.workflowChipTone("unknown_state"), "");

  for (const empty of [null, undefined, {}, { steps: "nope" }, { steps: [null, 3, []] }]) {
    assert.deepEqual(D.workflowStageViews(empty), []);
  }
});

test("withProjectParam appends or replaces project without losing other state", () => {
  const id = "proj_0000000000000001";
  assert.equal(D.withProjectParam("ai.html", id), `ai.html?project=${id}`);
  assert.equal(D.withProjectParam("microbiome-studio.html?run_id=job_a8817e35d7534d98", id),
    `microbiome-studio.html?run_id=job_a8817e35d7534d98&project=${id}`);
  assert.equal(D.withProjectParam("history.html?project=proj_old&view=analyses", id),
    `history.html?project=${id}&view=analyses`);
  assert.equal(D.withProjectParam("workspace.html?view=x#anchor", id),
    `workspace.html?view=x&project=${id}#anchor`);
  assert.equal(D.withProjectParam("ai.html", ""), "ai.html");
  assert.equal(D.withProjectParam("ai.html?run_id=job_a8817e35d7534d98", null),
    "ai.html?run_id=job_a8817e35d7534d98");
  assert.equal(D.withProjectParam("ai.html", "  "), "ai.html");
});

test("workflowResultsTarget returns the DTO link and never substitutes the demo", () => {
  const owned = {
    results: {
      studio_url: "microbiome-studio.html?run_id=job_1111111111111111",
      public_demo_run_id: "job_a8817e35d7534d98", note: "verify in Studio"
    },
    runs: [{ id: "job_1111111111111111" }]
  };
  assert.equal(D.workflowResultsTarget(owned), owned.results.studio_url);
  // An owned run was requested: a demo link must be rejected, not substituted.
  assert.equal(D.workflowResultsTarget({
    ...owned, results: { ...owned.results, studio_url: "microbiome-studio.html?run_id=job_a8817e35d7534d98" }
  }), null);
  for (const bad of [{}, { results: {} },
    { results: { studio_url: "javascript:alert(1)" } },
    { results: { studio_url: "microbiome-studio.html?run_id=run_0000000000000001" } },
    { results: { studio_url: "microbiome-studio.html?run_id=job_XYZ" } }]) {
    assert.equal(D.workflowResultsTarget(bad), null);
  }
});

test("workflow workspace-run target only returns an owned run_ detail and Studio rejects unowned job_ ids", () => {
  const runId = "run_1111111111111111";
  const dto = {
    runs: [{ id: runId }],
    results: {
      workspace_run_id: runId,
      workspace_run_url: `/api/workspace/runs/${runId}`
    }
  };
  assert.equal(D.isWorkspaceRunId(runId), true);
  assert.equal(D.workflowWorkspaceRunId(dto), runId);
  assert.equal(D.workflowWorkspaceRunId({
    ...dto, results: { ...dto.results, workspace_run_url: `/api/ai/runs/${runId}` }
  }), null);
  assert.equal(D.workflowWorkspaceRunId({ ...dto, runs: [] }), null);
  assert.equal(D.workflowWorkspaceRunId({
    ...dto, results: { ...dto.results, workspace_run_id: "run_ffffffffffffffff" }
  }), null);
  assert.equal(D.isWorkspaceRunId("job_1111111111111111"), false);
  assert.equal(D.workflowResultsTarget({
    runs: [{ id: runId }],
    results: {
      studio_url: "microbiome-studio.html?run_id=job_2222222222222222",
      public_demo_run_id: "job_a8817e35d7534d98"
    }
  }), null, "a syntactically valid job_ id is not owned merely because the user supplied it");
  assert.equal(D.workflowResultsTarget({
    runs: [],
    results: {
      studio_url: "microbiome-studio.html?run_id=job_a8817e35d7534d98",
      public_demo_run_id: "job_a8817e35d7534d98"
    }
  }), "microbiome-studio.html?run_id=job_a8817e35d7534d98", "the labelled demo is allowed when no owned run exists");
});

test("workflow hints are validated context, never authorization", () => {
  assert.deepEqual(D.parseWorkflowHints(
    "?project=proj_0000000000000001&dataset=ds_aaaaaaaaaaaaaaaa&run=job_bbbbbbbbbbbbbbbb"),
    { dataset: "ds_aaaaaaaaaaaaaaaa", run: "job_bbbbbbbbbbbbbbbb" });
  assert.deepEqual(D.parseWorkflowHints("?dataset=../secret&run=javascript:alert(1)"),
    { dataset: null, run: null });
  assert.deepEqual(D.parseWorkflowHints("not a query"), { dataset: null, run: null });
});

test("journeyNotes de-duplicates and bounds DTO caveats", () => {
  const notes = D.journeyNotes({
    limitations: ["No bytes stored.", "No bytes stored.", "No statistical test was run."],
    notice: ["No bytes stored.", "Nothing was submitted."]
  }, 3);
  assert.deepEqual(notes, ["No bytes stored.", "No statistical test was run.", "Nothing was submitted."]);
  assert.deepEqual(D.journeyNotes({}), []);
  assert.equal(D.journeyNotes({ limitations: ["x".repeat(3000)] })[0].length, 700);
});

test("/api/workflow is the primary, same-origin journey source", () => {
  assert.match(controller, /apiRaw\(`\/api\/workflow\?\$\{params\.toString\(\)\}`\)/);
  assert.match(controller, /credentials: "same-origin"/);
  assert.match(controller, /if \(state\.accessMode === "operator" && state\.token\) headers\["X-Agent-Token"\] = state\.token/);
  assert.match(controller, /const generation = \+\+state\.workflowRequestId/);
  assert.match(controller, /if \(generation !== state\.workflowRequestId\) return D\.WORKFLOW_REQUEST_STALE/);
  assert.match(controller, /D\.parseWorkflowHints\(window\.location\.search\)/);
  assert.match(controller, /renderJourney\(dto\)/);
  // Internal API terminology is never written to the DOM.
  for (const internal of ["api_hints", "endpoint_hint", "consent_endpoint"]) {
    assert.equal(controller.includes(internal), false, `${internal} leaked into the controller`);
  }
  assert.equal(controller.includes("innerHTML"), false);
});

test("workbench shell exposes the Research journey panel and provenance disclosure", () => {
  for (const id of ["wb-journey", "wb-journey-status", "wb-journey-steps", "wb-journey-ai",
    "wb-journey-execution", "wb-journey-providers", "wb-journey-approval", "wb-journey-results",
    "wb-journey-limitations", "wb-journey-provenance", "wb-journey-provenance-text"]) {
    assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
  }
  assert.match(html, /Research journey/);
  assert.match(html, /<details id="wb-journey-provenance" class="wb-details">/);
  assert.match(css, /\.wb-app \.wb-journey-step/);
  assert.match(css, /\.wb-app \.wb-journey-step-head/);
});

test("every outbound navigation link propagates the active project", () => {
  for (const target of ["workspace.html", "research-assistant.html", "ai.html", "history.html", "microbiome-studio.html"]) {
    assert.match(html, new RegExp(`data-wb-project-link="${target.replace(/\./g, "\\.")}"`));
  }
  assert.match(controller, /D\.withProjectParam\(link\.dataset\.wbProjectLink, id\)/);
  assert.match(controller, /D\.withProjectParam\(target, state\.currentProjectId\)/);
  assert.match(controller, /D\.withProjectParam\("research-assistant\.html", state\.currentProjectId\)/);
  assert.match(controller, /D\.withProjectParam\("ai\.html", id\)/);
});


test("Workbench auto-opens only one safe project and supports one-click auto-planning", () => {
  assert.match(controller, /chooseDefaultProject\(state\.projects\)/);
  assert.match(controller, /!state\.explicitProjectLink/);
  assert.match(controller, /buildAutomaticPlanQuestion\(\{/);
  assert.match(controller, /runOrchestration\(\{ automatic: true \}\)/);
  assert.match(html, /id="wb-orch-auto"/);
});

test("Workbench dataset registry can fill metadata from a local file without upload", () => {
  assert.match(html, /id="wb-ds-file"/);
  assert.match(html, /id="wb-ds-file-status"/);
  assert.match(controller, /describeLocalDatasetFile\(file\)/);
  assert.match(controller, /No file bytes are uploaded or stored/);
});


test("microbiome bundle registration uses one atomic server request and retry-safe messaging", () => {
  const start = controller.indexOf("async function registerMicrobiomeBundle");
  const end = controller.indexOf("async function registerDataset", start);
  assert.ok(start >= 0 && end > start, "bundle registration controller exists");
  const handler = controller.slice(start, end);
  assert.equal((handler.match(/await api\(/g) ?? []).length, 1,
    "all three metadata records must use one API request");
  assert.match(handler, /datasets:\s*roles\.map/);
  assert.match(handler, /registeredCount\s*=\s*Object\.keys\(registered\)\.length/);
  assert.match(handler, /atomic request/i);
  assert.match(handler, /reuses matching role\/checksum records on retry/i);
  assert.match(handler, /No workflow was submitted/i);
});
