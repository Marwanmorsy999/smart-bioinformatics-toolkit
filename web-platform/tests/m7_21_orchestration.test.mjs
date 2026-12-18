// M7.21 integration tests: project-aware orchestration handlers, owner scoping,
// data minimization, catalog validation, science guardrails and approval gates.
//
// ALL model calls use the explicitly labelled OFFLINE TEST DOUBLE injected via
// deps.adapterFactory. No real provider is enabled or contacted; the fetch
// stub throws if any code attempts an outbound request.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  onOrchestrationStatus, onOrchestrationReason, buildModelContext, assembleValidatedPlan,
  MAX_MODEL_CONTEXT_CHARS
} from "../functions/api/assistant/orchestration.js";
import { listCatalog, getCatalogEntry } from "../providers/tools/registry.js";
import { buildPlan, DETERMINISTIC_PROVIDER } from "../functions/api/ai/planner.js";
import { onRequest as getStoredPlan } from "../functions/api/ai/plans/[id]/index.js";
import { onRequest as approveStoredPlan } from "../functions/api/ai/plans/[id]/approve.js";
import {
  createModelDouble, validDoubleResponse, TEST_DOUBLE_LABEL,
  MODEL_ONLY_SENTINELS, ALL_SENTINELS
} from "./fixtures/m7_21_model_double.mjs";
import {
  setup, secondHuman, makeContext, testDeps, DEFAULT_BODY, DOUBLE_ENV_FLAG,
  PROJECT_A, PROJECT_B, DATASET_A, RUN_A, AGENT_TOKEN
} from "./helpers/m7_21.mjs";

const ORCH_SOURCE = fileURLToPath(new URL("../functions/api/assistant/orchestration.js", import.meta.url));

async function reasonWith(fixture, { mode = "valid", body = DEFAULT_BODY, deps, session = fixture.session, env, headers = {} } = {}) {
  const double = createModelDouble({ mode });
  const chosenDeps = deps ?? testDeps(double);
  // The flag is set only in memory, alongside an injected OFFLINE TEST DOUBLE.
  const chosenEnv = env ?? { ...fixture.env, ...DOUBLE_ENV_FLAG };
  const response = await onOrchestrationReason(makeContext(chosenEnv, {
    method: "POST", path: "/api/assistant/orchestration/reason",
    body, session, headers, deps: chosenDeps
  }));
  return { response, json: await response.json(), double, deps: chosenDeps };
}

// ---------------------------------------------------------- disabled by default

test("status: disabled payload is exact and truthful with zero outbound calls", async () => {
  const fixture = await setup();
  const response = await onOrchestrationStatus(makeContext(fixture.env, { session: fixture.session }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.available, false);
  assert.equal(body.reason, "no_enabled_llm_provider");
  assert.equal(body.enabled, false);
  assert.equal(body.configured, false);
  assert.equal(body.provider, "ninerouter");
  assert.equal(body.generated, false);
  assert.equal(body.type, "assistant_provider_unavailable");
  assert.match(body.notice, /no authorized model provider is configured/);
  assert.equal(fixture.records.length, 0);
});

test("reason: disabled returns 503 typed error with no generated content", async () => {
  const fixture = await setup();
  const response = await onOrchestrationReason(makeContext(fixture.env, {
    method: "POST", path: "/api/assistant/orchestration/reason",
    body: DEFAULT_BODY, session: fixture.session
  }));
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.generated, false);
  assert.equal(body.generated_section, null);
  assert.equal(body.reason, "no_enabled_llm_provider");
  assert.equal(body.type, "assistant_provider_unavailable");
  assert.ok(body.app_state?.deterministic === true);
  assert.ok(body.app_state?.context?.project);
  assert.ok(body.app_state?.plan);
  assert.equal(body.app_state.plan.execution.submitted, false);
  assert.equal(body.app_state.plan.execution.requires_approval, true);
  assert.equal(fixture.records.length, 0);
});

test("reason: disabled path includes a conservative deterministic plan, not an AI answer", async () => {
  const fixture = await setup();
  const { json } = await reasonWith(fixture, {
    mode: "disabled",
    deps: testDeps(createModelDouble({ enabled: false, configured: false }))
  });
  assert.equal(json.generated, false);
  assert.ok(["blocked", "incomplete", "proposed"].includes(json.app_state.plan.status));
  assert.equal(json.app_state.plan.execution.submitted, false);
  // App-owned, catalog-backed steps may be shown; none is executable.
  assert.ok(json.app_state.plan.steps.some((step) => step.tool_id === "sequence-stats.profile"));
  assert.equal(json.app_state.plan.steps.every((step) => step.executable === false), true);
});

test("reason: paid-authorized server mode permits orchestration without zero-cost attestation", async () => {
  const fixture = await setup();
  const env = {
    ...fixture.env,
    NINEROUTER_ENABLED: "true",
    NINEROUTER_MODEL: "auto",
    NINEROUTER_PAID_AUTHORIZED: "true",
    NINEROUTER_ZERO_COST_VERIFIED: undefined,
    NINEROUTER_ZERO_COST_POLICY: undefined
  };
  const { response, json, double } = await reasonWith(fixture, { env });

  assert.equal(response.status, 200);
  assert.equal(json.available, true);
  assert.equal(json.generated.by, "model");
  assert.equal(json.generated.test_double, true);
  assert.equal(double.calls.length, 1, "the explicitly authorized mode must reach the injected offline adapter");
  assert.equal(json.app_state.validation.model_response_received, true);
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("reason: stale PLAN reservations are reconciled before the new planning reservation", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const deps = testDeps(double);
  const originalFactory = deps.governorFactory;
  let reconciliationArgs = null;
  deps.governorFactory = async () => {
    const governor = await originalFactory();
    const originalReleaseStale = governor.releaseStaleReservations.bind(governor);
    governor.releaseStaleReservations = async (options) => {
      reconciliationArgs = options;
      return [{
        reservation_id: "rsv_stale_test",
        amount: 1,
        at: "2026-12-12T23:31:25.322Z",
        age_ms: 518400000
      }];
    };
    return governor;
  };

  const { response, json } = await reasonWith(fixture, { deps });
  assert.equal(response.status, 200);
  assert.equal(json.generated.by, "model");
  assert.deepEqual(reconciliationArgs, {
    provider: "ninerouter",
    unit: "requests",
    category: "workflow_planning",
    operation: "plan",
    maxAgeMs: 10 * 60 * 1000
  });
  const reconciliationAudit = deps.auditRecords.find((entry) =>
    entry.action === "orchestration_stale_reservations_released");
  assert.ok(reconciliationAudit);
  assert.equal(reconciliationAudit.target, "assistant_orchestration");
  assert.equal(reconciliationAudit.detail.released_count, 1);
  assert.equal(reconciliationAudit.detail.age_threshold_ms, 10 * 60 * 1000);
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("reason: structured PLAN uses its own bounded timeout without extending ordinary provider calls", async () => {
  const fixture = await setup();

  const defaultPlanDouble = createModelDouble();
  const defaultEnv = { ...fixture.env, ...DOUBLE_ENV_FLAG, NINEROUTER_TIMEOUT: "25" };
  const defaultResult = await reasonWith(fixture, {
    env: defaultEnv,
    deps: testDeps(defaultPlanDouble)
  });
  assert.equal(defaultResult.response.status, 200);
  assert.equal(defaultPlanDouble.calls.length, 1);
  assert.equal(defaultPlanDouble.calls[0].ctx.timeoutMs, 120000,
    "PLAN defaults to a separate 120-second provider timeout.");

  const configuredPlanDouble = createModelDouble();
  const configuredEnv = {
    ...fixture.env,
    ...DOUBLE_ENV_FLAG,
    NINEROUTER_TIMEOUT: "25",
    NINEROUTER_PLAN_TIMEOUT: "75"
  };
  const configuredResult = await reasonWith(fixture, {
    env: configuredEnv,
    deps: testDeps(configuredPlanDouble)
  });
  assert.equal(configuredResult.response.status, 200);
  assert.equal(configuredPlanDouble.calls.length, 1);
  assert.equal(configuredPlanDouble.calls[0].ctx.timeoutMs, 75000,
    "The server-only PLAN timeout override must be honored independently.");
});

// ---------------------------------------------------------- authorization

test("reason: configured auto planning does not depend on a separate model-discovery request", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  let discoveryCalls = 0;
  double.models = async () => {
    discoveryCalls += 1;
    throw new Error("model discovery is temporarily unavailable");
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });

  assert.equal(response.status, 200);
  assert.equal(json.generated.by, "model");
  assert.equal(json.generated.test_double, true);
  assert.equal(double.calls.length, 1, "the authorized auto completion must be submitted exactly once");
  assert.equal(discoveryCalls, 0, "planning must not issue redundant /v1/models discovery before inference");
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("reason: malformed structured model output is distinct from transport failure", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  double.submitJob = async () => ({
    provider: "ninerouter",
    status: "failed",
    output: {},
    error: {
      code: "invalid_structured_output",
      status: 502,
      message: "ninerouter returned a completion that was not a parseable structured plan.",
      structured_output: {
        finish_reason: "length", text_length: 2048, tool_calls_count: 0,
        output_tokens: 2048, total_tokens: 4096, refusal_present: false
      }
    }
  });
  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });

  assert.equal(response.status, 502);
  assert.equal(json.reason, "invalid_structured_output");
  assert.equal(json.generated, false);
  assert.equal(json.app_state.validation.provider_failure_class, "malformed_model_output");
  assert.equal(json.app_state.validation.provider_error_code, "invalid_structured_output");
  assert.equal(json.app_state.validation.provider_response_received, true);
  assert.equal(json.app_state.validation.provider_finish_reason, "length");
  assert.equal(json.app_state.validation.provider_output_text_length, 2048);
  assert.equal(json.app_state.validation.provider_tool_calls_count, 0);
  assert.equal(json.app_state.validation.provider_output_tokens, 2048);
  assert.equal(json.app_state.validation.provider_total_tokens, 4096);
  assert.equal(json.app_state.validation.provider_refusal_present, false);
  assert.equal(JSON.stringify(json).includes("ninerouter returned a completion"), false);
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("reason: provider transport diagnostics expose only bounded safe metadata", async () => {
  const fixture = await setup();
  const double = createModelDouble({ mode: "connection" });
  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });

  assert.equal(response.status, 502);
  assert.equal(json.reason, "connection_failed");
  assert.equal(json.generated, false);
  assert.equal(json.app_state.validation.provider_failure_class, "transport_error");
  assert.equal(json.app_state.validation.provider_error_code, "network_error");
  assert.equal(json.app_state.validation.provider_http_status, null);
  assert.equal(json.app_state.validation.provider_response_received, false);
  assert.equal(JSON.stringify(json).includes("provider network failure"), false);
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("reason: anonymous request is 401 and no model double is called", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const response = await onOrchestrationReason(makeContext(fixture.env, {
    method: "POST", path: "/api/assistant/orchestration/reason",
    body: DEFAULT_BODY, deps: testDeps(double)
  }));
  assert.equal(response.status, 401);
  assert.equal(double.calls.length, 0);
});

test("reason: operator token is never promoted to a human principal", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const response = await onOrchestrationReason(makeContext(fixture.env, {
    method: "POST", path: "/api/assistant/orchestration/reason",
    body: DEFAULT_BODY, headers: { "X-Agent-Token": AGENT_TOKEN }, deps: testDeps(double)
  }));
  assert.equal(response.status, 401);
  assert.equal(double.calls.length, 0);
});

test("reason: auth-unconfigured session is 503, not anonymous", async () => {
  const fixture = await setup();
  const env = { ...fixture.env, AUTH_ENABLED: undefined };
  const double = createModelDouble();
  const response = await onOrchestrationReason(makeContext(env, {
    method: "POST", path: "/api/assistant/orchestration/reason",
    body: DEFAULT_BODY, session: fixture.session, deps: testDeps(double)
  }));
  assert.equal(response.status, 503);
  assert.equal(double.calls.length, 0);
});

test("reason: cross-owner project is 404 without leaking existence", async () => {
  const fixture = await setup();
  const other = await secondHuman(fixture.fetchImpl, fixture.db, "m721-other-researcher");
  const double = createModelDouble();
  const response = await onOrchestrationReason(makeContext(other.env, {
    method: "POST", path: "/api/assistant/orchestration/reason",
    body: { ...DEFAULT_BODY, project: PROJECT_A }, session: other.session, deps: testDeps(double)
  }));
  assert.equal(response.status, 404);
  const body = await response.json();
  assert.match(body.error, /Project not found/);
  assert.equal(double.calls.length, 0);
});

test("reason: client-supplied owner fields are rejected with 400", async () => {
  const fixture = await setup();
  for (const key of ["owner", "researcher_id", "user_id"]) {
    const double = createModelDouble();
    const response = await onOrchestrationReason(makeContext(fixture.env, {
      method: "POST", path: "/api/assistant/orchestration/reason",
      body: { ...DEFAULT_BODY, [key]: "usr_attacker" }, session: fixture.session, deps: testDeps(double)
    }));
    assert.equal(response.status, 400, `${key} must be rejected`);
    assert.equal(double.calls.length, 0);
  }
});

test("reason: invalid id grammar is rejected before any provider call", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const cases = [
    { ...DEFAULT_BODY, project: "proj_xyz" },
    { ...DEFAULT_BODY, dataset: "ds_bad" },
    { ...DEFAULT_BODY, result_run: "not-a-run" },
    { ...DEFAULT_BODY, question: "x".repeat(2001) }
  ];
  for (const body of cases) {
    const response = await onOrchestrationReason(makeContext(fixture.env, {
      method: "POST", path: "/api/assistant/orchestration/reason",
      body, session: fixture.session, deps: testDeps(double)
    }));
    assert.equal(response.status, 400);
  }
  assert.equal(double.calls.length, 0);
});

// ---------------------------------------------------------- data minimization

test("model context is minimized: no bytes, refs, digests, owners, emails or secrets", async () => {
  const fixture = await setup();
  const { double, json } = await reasonWith(fixture);
  assert.equal(json.available, true);
  const sent = double.calls[0].request.message;
  for (const forbidden of [
    "size_bytes", "storage_ref", "sha256", "r2://private-bucket", "secret-samples",
    "987654", "usr_", "m721-human@example", "OUTBOUND_FETCH_FORBIDDEN",
    fixture.session.userId
  ]) {
    assert.equal(sent.includes(forbidden), false, `model context leaked ${forbidden}`);
  }
  assert.ok(sent.length <= 6000 + 2000, "model context must be bounded");
  assert.equal(json.app_state.context_chars <= 6000, true);
  assert.deepEqual(json.app_state.context_sources, ["/api/assistant/context", "/api/tools/catalog"]);
  assert.equal(fixture.records.length, 0);
});

test("buildModelContext bounds serialized size and advertises only available tools", () => {
  const catalog = listCatalog();
  const context = {
    project: { id: "proj_a1b2c3d4e5f60718", name: "x".repeat(5000), description: "y".repeat(5000), dataset_count: 1, run_count: 1 },
    datasets: Array.from({ length: 30 }, (_, i) => ({ id: `ds_${i.toString(16).padStart(16, "0")}`, filename: `f${i}.fasta` })),
    runs: Array.from({ length: 30 }, (_, i) => ({ id: `run_${i.toString(16).padStart(16, "0")}`, state: "planned" }))
  };
  const minimized = buildModelContext({ context, catalog });
  assert.ok(minimized.chars <= 6000);
  assert.equal(minimized.context.advertised_tools.length <= 20, true);
  assert.equal(minimized.context.runs.length <= 30, true);
  assert.equal(minimized.context.datasets.every((item) => !Object.hasOwn(item, "size_bytes")), true);
});

test("model context preserves partial capability readiness instead of upgrading availability to live readiness", () => {
  const minimized = buildModelContext({
    context: { project: { id: "proj_a1b2c3d4e5f60718", name: "Phylo project" }, datasets: [], runs: [] },
    catalog: [
      {
        id: "msa-phylogenetics",
        available: true,
        availability: "partial",
        production_ready: false,
        availability_reason: "remote end-to-end result not verified",
        execution_location: ["python", "external"],
        scientific_purpose: "Build an alignment and phylogenetic tree.",
        limitations: ["Live MAFFT → IQ-TREE completion is not verified."]
      },
      {
        id: "disabled.private-tool",
        available: false,
        availability: "disabled",
        scientific_purpose: "Must not be advertised."
      }
    ]
  });

  assert.equal(minimized.context.advertised_tools.length, 1,
    "disabled capabilities stay out of the model's advertised tool list");
  const [phylo] = minimized.context.advertised_tools;
  assert.equal(phylo.id, "msa-phylogenetics");
  assert.equal(phylo.available, true,
    "available still means a catalog path exists, not that execution is verified");
  assert.equal(phylo.availability, "partial");
  assert.equal(phylo.production_ready, false);
  assert.equal(phylo.availability_reason, "remote end-to-end result not verified");
  assert.deepEqual(phylo.execution_location, ["python", "external"]);
  assert.match(phylo.limitations.join(" "), /Live MAFFT/);
  assert.match(minimized.context.notice, /not an end-to-end verified execution path/i);
  assert.match(minimized.context.notice, /genuine provider job\/result and provenance/i);
  assert.ok(minimized.chars <= MAX_MODEL_CONTEXT_CHARS);
});

test("model context carries an explicit not-a-measurement notice", async () => {
  const fixture = await setup();
  const { double } = await reasonWith(fixture);
  assert.match(double.calls[0].request.message, /not a measurement/i);
  assert.match(double.calls[0].request.message, /owner-scoped server APIs/i);
});

// ---------------------------------------------------------- catalog validation

test("unknown tool ids are rejected and omitted from executable steps", async () => {
  const fixture = await setup();
  const { json } = await reasonWith(fixture, { mode: "unknown_tool" });
  assert.equal(json.available, true);
  const rejected = json.app_state.validation.rejected_tools;
  assert.ok(rejected.some((item) => item.tool_id === "magic.invented-tool" && item.reason === "not_in_catalog"));
  // The model text stays in `generated` (marked rejected); app_state steps are
  // catalog-checked only.
  assert.equal(json.app_state.plan.steps.some((step) => step.tool_id === "magic.invented-tool"), false);
  assert.ok(json.generated.proposed_steps.some((step) => step.tool_id === "magic.invented-tool"
    && step.reason_code === "not_in_catalog"));
  assert.equal(json.app_state.plan.execution.submitted, false);
});

test("unknown params and out-of-enum values are stripped with reasons", async () => {
  const fixture = await setup();
  const unknown = await reasonWith(fixture, { mode: "unknown_param" });
  assert.ok(unknown.json.app_state.validation.rejected_params.some((item) => item.key === "invented_flag"));
  assert.equal(Object.hasOwn(unknown.json.app_state.plan.steps[0].params, "invented_flag"), false);
  const enumCase = await reasonWith(fixture, { mode: "out_of_enum" });
  assert.ok(enumCase.json.app_state.validation.rejected_params.some((item) => item.reason === "outside_enum"));
  assert.equal(enumCase.json.app_state.plan.steps[0].params.sequence_type, undefined);
});

test("missing required params/inputs mark a step incomplete and never invent values", async () => {
  const fixture = await setup();
  const double = createModelDouble({
    mode: "valid",
    // Build a response with params removed entirely.
  });
  const raw = validDoubleResponse();
  raw.proposed_steps[0].params = {};
  double.submitJob = async () => ({
    provider: "ninerouter", status: "succeeded",
    output: { structured: raw, model: "offline-test-model" }
  });
  const { json } = await reasonWith(fixture, { deps: testDeps(double) });
  const step = json.app_state.plan.steps[0];
  assert.equal(step.status, "incomplete");
  assert.ok(step.missing_prerequisites.some((item) => /sequence_type/.test(item)));
  assert.ok(step.missing_prerequisites.some((item) => /fasta_text/.test(item)));
  assert.equal(json.app_state.plan.status, "incomplete");
});

test("unavailable catalog tools never become executable steps", () => {
  const catalog = listCatalog();
  const unavailable = catalog.find((entry) => entry.available !== true);
  assert.ok(unavailable, "the real catalog has non-available entries");
  const validated = validDoubleResponse({
    proposed_steps: [{ ...validDoubleResponse().proposed_steps[0], tool_id: unavailable.id }],
    tool_recommendations: []
  });
  const assembly = assembleValidatedPlan({
    validated, catalog, question: "Profile this FASTA with local statistics"
  });
  assert.equal(assembly.plan.steps.length, 0);
  assert.ok(assembly.unavailable_candidates.some((item) => item.tool_id === unavailable.id));
  assert.equal(assembly.plan.execution.submitted, false);
});

// ---------------------------------------------------------- science guardrails

test("M7.18.2: taxa-difference question blocks BLAST/taxonomy with an honest limitation", async () => {
  const fixture = await setup();
  const question = "Which taxa differ in abundance between the treatment and control groups?";
  const { json, double } = await reasonWith(fixture, {
    mode: "association_blast",
    body: { ...DEFAULT_BODY, question }
  });
  assert.equal(json.app_state.plan.association_blocked, true);
  assert.equal(json.app_state.plan.status, "blocked");
  assert.equal(json.app_state.plan.steps.length, 0);
  for (const rejected of json.app_state.validation.rejected_tools) {
    assert.equal(rejected.reason, "association_intent_blocks_identification");
  }
  assert.ok(json.app_state.plan.required_inputs.some((item) => /abundance table/i.test(item)));
  assert.ok(json.app_state.plan.limitations.some((item) => /cannot answer it/i.test(item)));
  assert.match(double.calls[0].request.system, /taxa-association question cannot be answered/i);
});

test("genuine identification question may propose consent-gated BLAST only", async () => {
  const fixture = await setup();
  const question = "Identify this sequence by BLASTN homology search";
  const { json } = await reasonWith(fixture, {
    mode: "identification_blast", body: { ...DEFAULT_BODY, question }
  });
  const blast = json.app_state.plan.steps.find((step) => step.tool_id === "ncbi.blastn");
  assert.ok(blast, "identification question should keep a BLAST proposal");
  assert.equal(blast.external_egress, true);
  assert.equal(blast.consent_required, true);
  assert.equal(blast.requires_separate_consent, true);
  assert.equal(blast.executable, false);
  assert.equal(json.app_state.plan.execution.submitted, false);
  assert.equal(json.app_state.plan.execution.consent_required, true);
});

test("association wording takes precedence over score-based classification", () => {
  const question = "Compare genus abundance between groups to test a taxa association";
  const deterministic = buildPlan({ text: question, datasetId: DATASET_A, provider: DETERMINISTIC_PROVIDER });
  const assembly = assembleValidatedPlan({
    validated: validDoubleResponse(), catalog: listCatalog(), question, deterministic
  });
  assert.equal(assembly.association_blocked, true);
  assert.equal(assembly.plan.status, "blocked");
});

// ---------------------------------------------------------- validation failures

test("compatible structured data requirements and source aliases normalize without bypassing evidence allowlists", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    const output = result.output.structured;
    output.proposed_steps[0].data_required = {
      datasets: ["registered FASTA"],
      formats: ["FASTA"]
    };
    output.sources_evidence = [
      { id: PROJECT_A, description: "Project metadata returned by the owner-scoped context API." },
      { id: "proj_foreign00000001", description: "Unowned project source must not be retained." }
    ];
    result.output.text = JSON.stringify(output);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 200);
  assert.equal(json.available, true);
  assert.equal(
    json.generated.proposed_steps[0].data_required,
    JSON.stringify({ datasets: ["registered FASTA"], formats: ["FASTA"] })
  );
  assert.deepEqual(json.generated.sources_evidence, [{
    ref: PROJECT_A,
    note: "Project metadata returned by the owner-scoped context API."
  }]);
  assert.deepEqual(json.app_state.validation.rejected_sources, [
    { reason_code: "not_in_supplied_context" }
  ]);
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("source_id/fact aliases normalize and unrecognized model statuses stay incomplete", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    const output = result.output.structured;
    output.sources_evidence = [
      { source_id: PROJECT_A, fact: "Owner-scoped project metadata from the context API." },
      { source_id: "proj_foreign00000001", fact: "Unowned source must be rejected." }
    ];
    output.status = "ready_for_review";
    result.output.text = JSON.stringify(output);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 200);
  assert.equal(json.available, true);
  assert.equal(json.generated.status, "incomplete");
  assert.deepEqual(json.generated.sources_evidence, [{
    ref: PROJECT_A,
    note: "Owner-scoped project metadata from the context API."
  }]);
  assert.deepEqual(json.app_state.validation.rejected_sources, [
    { reason_code: "not_in_supplied_context" }
  ]);
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("key/assertion evidence aliases normalize while keeping owner-context filtering", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    result.output.structured.sources_evidence = [
      { key: PROJECT_A, assertion: "The owner-scoped context API supplied this project record." },
      { key: "proj_foreign00000001", assertion: "A foreign project reference must still be rejected." }
    ];
    result.output.text = JSON.stringify(result.output.structured);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 200);
  assert.equal(json.available, true);
  assert.deepEqual(json.generated.sources_evidence, [{
    ref: PROJECT_A,
    note: "The owner-scoped context API supplied this project record."
  }]);
  assert.deepEqual(json.app_state.validation.rejected_sources, [
    { reason_code: "not_in_supplied_context" }
  ]);
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("source_key/evidence_description aliases normalize and keep the owner-context filter", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    result.output.structured.sources_evidence = [
      { source_key: PROJECT_A, evidence_description: "The owner-scoped context API supplied the project record." },
      { source_key: "proj_foreign00000001", evidence_description: "A foreign reference must still be rejected." }
    ];
    result.output.text = JSON.stringify(result.output.structured);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 200);
  assert.equal(json.available, true);
  assert.deepEqual(json.generated.sources_evidence, [{
    ref: PROJECT_A,
    note: "The owner-scoped context API supplied the project record."
  }]);
  assert.deepEqual(json.app_state.validation.rejected_sources, [
    { reason_code: "not_in_supplied_context" }
  ]);
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("claim alias normalizes to an evidence note and unowned refs remain excluded", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    result.output.structured.sources_evidence = [
      { ref: PROJECT_A, claim: "The context API supplied the project record." },
      { ref: "proj_foreign00000001", claim: "An unowned reference must be rejected." }
    ];
    result.output.text = JSON.stringify(result.output.structured);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 200);
  assert.equal(json.available, true);
  assert.deepEqual(json.generated.sources_evidence, [{
    ref: PROJECT_A,
    note: "The context API supplied the project record."
  }]);
  assert.deepEqual(json.app_state.validation.rejected_sources, [
    { reason_code: "not_in_supplied_context" }
  ]);
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("category-map evidence output normalizes nested records and filters refs against owner context", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    const output = result.output.structured;
    output.sources_evidence = {
      catalog: [
        { id: "/api/tools/catalog", description: "The available tool catalog came from the server catalog API." }
      ],
      context: [
        { id: PROJECT_A, assertion: "The project is present in the owner-scoped context." },
        { id: "proj_foreign00000001", fact: "This foreign project must be rejected." }
      ],
      document_reference: [
        { id: "doc_reference_unverified", note: "A model-created document is not an owner-scoped source." }
      ]
    };
    result.output.text = JSON.stringify(output);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 200);
  assert.equal(json.available, true);
  assert.deepEqual(json.generated.sources_evidence, [
    { ref: "/api/tools/catalog", note: "The available tool catalog came from the server catalog API." },
    { ref: PROJECT_A, note: "The project is present in the owner-scoped context." }
  ]);
  assert.deepEqual(json.app_state.validation.rejected_sources, [
    { reason_code: "not_in_supplied_context" },
    { reason_code: "not_in_supplied_context" }
  ]);
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("tool cards misplaced in sources_evidence become catalog-checked recommendations, not evidence", async () => {
  const fixture = await setup();
  const catalogTool = listCatalog().find((entry) => entry.available === true);
  assert.ok(catalogTool, "a real available catalog tool is required for this test");
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    const output = result.output.structured;
    output.tool_recommendations = [];
    output.sources_evidence = [[
      {
        tool_id: catalogTool.id,
        purpose: "This real catalog tool matches the requested analysis.",
        params: { invented_parameter: "must never be promoted" }
      },
      {
        tool_id: "not.a.real.catalog.tool",
        purpose: "An unknown tool must be rejected."
      }
    ]];
    result.output.text = JSON.stringify(output);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 200);
  assert.equal(json.available, true);
  assert.deepEqual(json.generated.sources_evidence, []);
  assert.ok(json.generated.tool_recommendations.some((item) =>
    item.tool_id === catalogTool.id && item.why === "This real catalog tool matches the requested analysis."
  ));
  assert.ok(json.generated.tool_recommendations.some((item) =>
    item.tool_id === "not.a.real.catalog.tool" && item.status === "rejected"
  ));
  assert.equal(JSON.stringify(json.generated.tool_recommendations).includes("invented_parameter"), false);
  assert.ok(json.app_state.validation.rejected_tools.some((item) =>
    item.tool_id === "not.a.real.catalog.tool" && item.reason === "not_in_catalog"
  ));
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("long model observations and expected outputs are bounded to contract limits", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    const output = result.output.structured;
    output.dataset_observations = [`Project ${PROJECT_A} ${"observation ".repeat(80)}`];
    output.expected_outputs = [`Output ${"description ".repeat(80)}`];
    result.output.text = JSON.stringify(output);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 200);
  assert.equal(json.available, true);
  assert.equal(json.generated.dataset_observations[0].length, 400);
  assert.equal(json.generated.expected_outputs[0].length, 400);
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("structured top-level list values are preserved and a single object evidence record is normalized", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    const output = result.output.structured;
    output.dataset_observations = { project_id: PROJECT_A, status: "draft" };
    output.required_inputs = { fasta: "A genuine owned FASTA input" };
    output.expected_outputs = { profile: "Descriptive sequence statistics" };
    output.sources_evidence = {
      source: { id: PROJECT_A },
      evidence: "The project record came from the owner-scoped context API."
    };
    result.output.text = JSON.stringify(output);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 200);
  assert.equal(json.available, true);
  assert.deepEqual(json.generated.dataset_observations, [
    JSON.stringify({ project_id: PROJECT_A, status: "draft" })
  ]);
  assert.deepEqual(json.generated.required_inputs, [
    JSON.stringify({ fasta: "A genuine owned FASTA input" })
  ]);
  assert.deepEqual(json.generated.expected_outputs, [
    JSON.stringify({ profile: "Descriptive sequence statistics" })
  ]);
  assert.deepEqual(json.generated.sources_evidence, [{
    ref: PROJECT_A,
    note: "The project record came from the owner-scoped context API."
  }]);
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("source/evidence alias is normalized and source identifiers remain context-gated", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    result.output.structured.sources_evidence = [
      { source: { id: PROJECT_A }, evidence: "The context API supplied this project record." },
      { source: { id: "proj_foreign00000001" }, evidence: "Unowned reference must not survive." }
    ];
    result.output.text = JSON.stringify(result.output.structured);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 200);
  assert.equal(json.available, true);
  assert.deepEqual(json.generated.sources_evidence, [{
    ref: PROJECT_A,
    note: "The context API supplied this project record."
  }]);
  assert.deepEqual(json.app_state.validation.rejected_sources, [
    { reason_code: "not_in_supplied_context" }
  ]);
  assert.match(double.calls[0].request.system, /data_required MUST be one string/);
  assert.match(double.calls[0].request.system, /sources_evidence item MUST contain exactly two keys/);
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("value/ref source evidence records normalize into unverified notes and retain owner-context filtering", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    const output = result.output.structured;
    output.sources_evidence = [
      { ref: PROJECT_A, value: "Project metadata was supplied by the owner-scoped context API." },
      { ref: "proj_foreign00000001", value: "A foreign project reference must still be rejected." }
    ];
    result.output.text = JSON.stringify(output);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 200);
  assert.equal(json.available, true);
  assert.equal(json.app_state.validation.valid, true);
  assert.equal(json.app_state.validation.model_response_received, true);
  assert.deepEqual(json.generated.sources_evidence, [{
    ref: PROJECT_A,
    note: "Project metadata was supplied by the owner-scoped context API."
  }]);
  assert.deepEqual(json.app_state.validation.rejected_sources, [
    { reason_code: "not_in_supplied_context" }
  ]);
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("missing optional top-level collections normalize to empty arrays without inventing content", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    const output = result.output.structured;
    delete output.dataset_observations;
    output.required_inputs = null;
    delete output.expected_outputs;
    output.sources_evidence = null;
    result.output.text = JSON.stringify(output);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 200);
  assert.equal(json.available, true);
  assert.deepEqual(json.generated.dataset_observations, []);
  assert.deepEqual(json.generated.required_inputs, []);
  assert.deepEqual(json.generated.expected_outputs, []);
  assert.deepEqual(json.generated.sources_evidence, []);
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("invalid evidence collection reports only its shape and never echoes model content", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    result.output.structured.sources_evidence = "private model-only evidence text";
    result.output.text = JSON.stringify(result.output.structured);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 502);
  assert.equal(json.reason, "validation_error");
  assert.deepEqual(json.app_state.validation.model_field_shapes.sources_evidence, {
    type: "string"
  });
  assert.equal(JSON.stringify(json).includes("private model-only evidence text"), false);
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("unknown keys in a model response produce a typed validation_error", async () => {
  const fixture = await setup();
  const { response, json } = await reasonWith(fixture, { mode: "unknown_key" });
  assert.equal(response.status, 502);
  assert.equal(json.reason, "validation_error");
  assert.equal(json.generated, false);
  assert.equal(json.generated_section, null);
  assert.ok(json.app_state.validation.errors.length > 0);
});

test("malformed JSON response produces validation_error, never a fabricated reply", async () => {
  const fixture = await setup();
  const { response, json } = await reasonWith(fixture, { mode: "malformed" });
  assert.equal(response.status, 502);
  assert.equal(json.reason, "validation_error");
  assert.equal(json.generated, false);
  assert.match(json.error, /did not return a parseable structured object/);
});

test("non-object model output is rejected by the contract", async () => {
  const fixture = await setup();
  const { response, json } = await reasonWith(fixture, { mode: "non_object" });
  assert.equal(response.status, 502);
  assert.equal(json.reason, "validation_error");
  assert.equal(json.generated, false);
});

test("over-cap model output is rejected by the contract", async () => {
  const fixture = await setup();
  const { response, json } = await reasonWith(fixture, { mode: "over_cap" });
  assert.equal(response.status, 502);
  assert.equal(json.reason, "validation_error");
});

test("model status 'ready' is normalized to a conservative plan status", async () => {
  const fixture = await setup();
  const { json } = await reasonWith(fixture, { mode: "ready_status" });
  assert.equal(json.generated.status, "incomplete");
  assert.ok(["incomplete", "blocked", "proposed"].includes(json.app_state.plan.status));
});

// ---------------------------------------------------------- provider errors

test("provider auth rejection returns 502 auth_failed with auth_ok false", async () => {
  const fixture = await setup();
  const { response, json } = await reasonWith(fixture, { mode: "auth" });
  assert.equal(response.status, 502);
  assert.equal(json.reason, "auth_failed");
  assert.equal(json.auth_ok, false);
  assert.equal(json.generated, false);
  assert.equal(fixture.records.length, 0);
});

test("provider timeout returns 504 provider_timeout without model text", async () => {
  const fixture = await setup();
  const { response, json } = await reasonWith(fixture, { mode: "timeout" });
  assert.equal(response.status, 504);
  assert.equal(json.reason, "provider_timeout");
  assert.equal(json.generated, false);
  assert.ok(!JSON.stringify(json).includes("provider request timed out"));
});

test("provider connection failure returns 502 without model text", async () => {
  const fixture = await setup();
  const { response, json } = await reasonWith(fixture, { mode: "connection" });
  assert.equal(response.status, 502);
  assert.equal(json.reason, "connection_failed");
  assert.equal(json.generated, false);
});

test("rate limiter refusal fails closed before a model call", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const seen = [];
  const deps = testDeps(double, {
    rateLimiter: (request, scope, limit, windowMs) => {
      seen.push({ scope, limit, windowMs });
      return new Response("rate limited", { status: 429 });
    }
  });
  const { response, json } = await reasonWith(fixture, { deps });
  assert.equal(response.status, 429);
  assert.equal(json.reason, "rate_limited");
  assert.equal(seen[0].scope, "orchestration");
  assert.equal(double.calls.length, 0);
});

// ---------------------------------------------------------- payload separation

test("successful payload separates generated text from deterministic app state", async () => {
  const fixture = await setup();
  const { json, deps } = await reasonWith(fixture);
  assert.equal(json.generated.by, "model");
  assert.equal(json.generated.evidence_status, "unverified");
  assert.equal(json.generated.test_double, true);
  assert.equal(json.generated.label, TEST_DOUBLE_LABEL);
  assert.equal(json.app_state.deterministic, true);
  for (const key of ["context", "validation", "plan", "execution"]) {
    assert.ok(Object.hasOwn(json.app_state, key), `app_state is missing ${key}`);
  }
  assert.ok(deps.auditRecords.length >= 1);
});

test("telemetry contains no secrets, owner, project, filenames or raw bodies", async () => {
  const fixture = await setup();
  const auditRecords = [];
  await reasonWith(fixture, { deps: testDeps(createModelDouble(), { auditRecords }) });
  const detail = JSON.stringify(auditRecords.map((record) => record.detail));
  for (const forbidden of ["usr_", fixture.session.userId, PROJECT_A, "secret-samples", "r2://private", "input_tokens"]) {
    if (forbidden === "input_tokens") continue; // provider-reported counters are allowed
    assert.equal(detail.includes(forbidden), false, `audit leaked ${forbidden}`);
  }
  assert.match(detail, /offline-test-model/);
  assert.match(detail, /TEST DOUBLE/);
});

test("provider-reported usage is preserved; missing usage is not synthesized", async () => {
  const fixture = await setup();
  const reported = await reasonWith(fixture);
  assert.deepEqual(reported.json.generated.usage, { input_tokens: 12, output_tokens: 7, total_tokens: 19 });
  assert.equal(reported.json.generated.usage_source, "response.usage");
  const absent = await reasonWith(fixture, { deps: testDeps(createModelDouble({ mode: "empty_usage" })) });
  assert.equal(absent.json.generated.usage, null);
  assert.equal(absent.json.generated.usage_source, "not_reported");
});

test("approval boundary is fixed by app code and no execution endpoint is called", async () => {
  const fixture = await setup();
  const { json } = await reasonWith(fixture, { mode: "identification_blast" });
  const execution = json.app_state.plan.execution;
  assert.equal(execution.submitted, false);
  assert.equal(execution.requires_approval, true);
  assert.equal(execution.approval_via, "existing plan approval UI");
  assert.match(execution.approval_endpoint_hint, /^\/api\/ai\/plans\/plan_[0-9a-f]{16}\/approve$/);
  assert.equal(json.approval.available, true);
  assert.match(execution.notice, /Nothing was submitted, approved or executed/);
  assert.equal(json.app_state.plan.status === "approved", false);
  assert.equal(json.app_state.plan.status === "executed", false);
  assert.equal(json.app_state.plan.steps.every((step) => step.executable === false), true);
  const source = readFileSync(ORCH_SOURCE, "utf8");
  assert.doesNotMatch(source, /OPERATIONS\.SUBMIT_JOB/);
  assert.doesNotMatch(source, /granted\s*:\s*true/);
  assert.doesNotMatch(source, /approve\.js/);
});

test("result_run context is bounded and a run_ id is honestly skipped", async () => {
  const fixture = await setup();
  const withRun = await reasonWith(fixture, { body: { ...DEFAULT_BODY, result_run: RUN_A.replace("run_", "job_") } });
  assert.equal(withRun.json.available, true);
  assert.ok(Array.isArray(withRun.json.app_state.context.result_observations));
  const withRunId = await reasonWith(fixture, { body: { ...DEFAULT_BODY, result_run: RUN_A } });
  assert.match(withRunId.json.app_state.context.result_context_note, /job_ ids only/);
});

test("all advertised tools come from the real catalog", async () => {
  const catalog = listCatalog();
  const advertised = catalog.filter((entry) => entry.available === true).map((entry) => entry.id);
  assert.ok(advertised.length > 0);
  assert.ok(getCatalogEntry("ncbi.blastn"));
  assert.equal(advertised.includes("sequence-stats.profile"), true);
});

// ---------------------------------------------------------- provenance boundary

test("provenance: every model-only sentinel is in generated, none in app_state (success)", async () => {
  const fixture = await setup();
  const { json } = await reasonWith(fixture);
  const generated = JSON.stringify(json.generated);
  const appState = JSON.stringify(json.app_state);
  for (const sentinel of ALL_SENTINELS) {
    assert.equal(generated.includes(sentinel), true, `${sentinel} missing from generated`);
    assert.equal(appState.includes(sentinel), false, `${sentinel} leaked into app_state`);
  }
  assert.equal(Object.values(MODEL_ONLY_SENTINELS).length, ALL_SENTINELS.length);
});

test("provenance: blocked association plan carries no model text in app_state", async () => {
  const fixture = await setup();
  const { json } = await reasonWith(fixture, {
    mode: "association_blast",
    body: { ...DEFAULT_BODY, question: "Which taxa differ in abundance between the treatment and control groups?" }
  });
  assert.equal(json.app_state.plan.status, "blocked");
  const generated = JSON.stringify(json.generated);
  const appState = JSON.stringify(json.app_state);
  for (const sentinel of ALL_SENTINELS) {
    assert.equal(appState.includes(sentinel), false, `${sentinel} leaked into blocked app_state`);
    assert.equal(generated.includes(sentinel), true, `${sentinel} missing from generated`);
  }
});

test("app_state steps contain only catalog/deterministic facts", () => {
  const validated = validDoubleResponse();
  const assembly = assembleValidatedPlan({
    validated, catalog: listCatalog(), question: "Profile this FASTA with local statistics",
    deterministic: buildPlan({ text: "Profile this FASTA with local statistics", datasetId: DATASET_A, provider: DETERMINISTIC_PROVIDER })
  });
  const step = assembly.plan.steps[0];
  for (const key of ["rationale", "data_required", "scientific_assumptions"]) {
    assert.equal(Object.hasOwn(step, key), false, `app_state step must not carry ${key}`);
  }
  assert.deepEqual(step.params, { sequence_type: "dna" }); // catalog enum authorised
  assert.ok(step.expected_outputs.includes("validation"));
  assert.ok(step.missing_prerequisites.some((item) => /fasta_text/.test(item)));
  assert.equal(assembly.plan.evidence_basis.context_sources.length >= 2, true);
});

test("non-enum model param values are withheld from app_state but kept in generated", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const raw = validDoubleResponse();
  raw.proposed_steps[0].params = { sequence_type: "dna" };
  // Add a schema-valid but non-enum string value on a tool that declares one.
  raw.proposed_steps[0].tool_id = "protein.validate";
  // `accession` is schema-valid and scalar, but catalog-authorised only by the
  // model; it must be withheld from app_state and kept in generated.
  raw.proposed_steps[0].params = { accession: "MODEL_ONLY_ACCESSION" };
  double.submitJob = async () => ({
    provider: "ninerouter", status: "succeeded",
    output: { structured: raw, model: "offline-test-model" }
  });
  const { json } = await reasonWith(fixture, { deps: testDeps(double) });
  const appState = JSON.stringify(json.app_state);
  assert.equal(appState.includes("MODEL_ONLY_ACCESSION"), false);
  assert.equal(JSON.stringify(json.generated).includes("MODEL_ONLY_ACCESSION"), true);
});

// ---------------------------------------------------------- context bound regression

test("oversized catalog cannot break the 6000-character model context guarantee", () => {
  const oversized = listCatalog().concat(Array.from({ length: 60 }, (_, i) => ({
    id: `tool.oversized-${i.toString(16).padStart(16, "0")}`,
    kind: "tool", available: true, availability: "available",
    scientific_purpose: `Oversized catalog purpose ${i} `.repeat(12),
    params_schema: { properties: Object.fromEntries(Array.from({ length: 20 }, (_, k) => [`param_${k}_${i}`, { type: "string" }])) },
    input_schema: { properties: {} },
    limitations: Array.from({ length: 20 }, (_, k) => `Oversized limitation ${k} `.repeat(12))
  })));
  const context = {
    project: { id: PROJECT_A, name: "Oversized context", description: "x".repeat(4000), scientific_objective: "y".repeat(4000), dataset_count: 30, run_count: 30 },
    datasets: Array.from({ length: 30 }, (_, i) => ({ id: `ds_${i.toString(16).padStart(16, "0")}`, filename: `file-${i}.fasta` })),
    runs: Array.from({ length: 30 }, (_, i) => ({ id: `run_${i.toString(16).padStart(16, "0")}`, state: "planned" }))
  };
  const result = buildModelContext({ context, catalog: oversized, resultObservations: Array.from({ length: 6 }, () => "z".repeat(300)) });
  assert.equal(result.truncated, true);
  assert.equal(result.chars, result.text.length);
  assert.ok(result.chars <= MAX_MODEL_CONTEXT_CHARS, `context was ${result.chars} chars`);
});

// ---------------------------------------------------------- binding / fail-closed coverage

test("unknown dataset is silently unbound and never appears in model context or payload", async () => {
  const fixture = await setup();
  const foreignDataset = "ds_deadbeefdeadbeef";
  const { json, double } = await reasonWith(fixture, { body: { ...DEFAULT_BODY, dataset: foreignDataset } });
  assert.equal(json.available, true);
  assert.equal(json.app_state.plan.dataset_id, null);
  const serialized = JSON.stringify({ app_state: json.app_state, generated: json.generated, sent: double.calls[0].request.message });
  assert.equal(serialized.includes(foreignDataset), false);
});

test("cross-owner dataset id is never bound or echoed", async () => {
  const fixture = await setup();
  const otherOwnerDataset = "ds_aaaaaaaaaaaaaaaa";
  const { json, double } = await reasonWith(fixture, { body: { ...DEFAULT_BODY, dataset: otherOwnerDataset } });
  assert.equal(json.app_state.plan.dataset_id, null);
  assert.equal(JSON.stringify(json.app_state).includes(otherOwnerDataset), false);
  assert.equal(double.calls[0].request.message.includes(otherOwnerDataset), false);
});

test("unavailable result_run is not bound and no foreign run id appears in the payload", async () => {
  const fixture = await setup();
  const foreignRun = "job_ffffffffffffffff";
  const { json, double } = await reasonWith(fixture, { body: { ...DEFAULT_BODY, result_run: foreignRun } });
  assert.equal(json.available, true);
  assert.deepEqual(json.app_state.context.result_observations, []);
  const serialized = JSON.stringify({ app_state: json.app_state, generated: json.generated, sent: double.calls[0].request.message });
  assert.equal(serialized.includes(foreignRun), false);
  assert.match(json.app_state.context.result_context_note, /not available|unavailable/i);
});

test("function-typed param response fails closed with validation_error", async () => {
  const fixture = await setup();
  const { response, json } = await reasonWith(fixture, { mode: "function_param" });
  assert.equal(response.status, 502);
  assert.equal(json.reason, "validation_error");
  assert.equal(json.generated, false);
  assert.equal(json.approval.available, true);
  assert.equal(json.plan.plan_id, json.approval.plan_id);
  assert.equal(json.app_state.execution.approval_available, true);
  const appState = JSON.stringify(json.app_state);
  assert.equal(appState.includes("untrustedFunction"), false);
  assert.equal(appState.includes(MODEL_ONLY_SENTINELS.rationale), false);
});


test("known evidence type/caveat metadata is retained as unverified note text and owner-filtered", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    result.output.structured.sources_evidence = [
      {
        ref: PROJECT_A,
        note: "Owner-scoped project metadata.",
        type: "project_metadata",
        caveat: "Metadata only; it is not a scientific measurement."
      },
      {
        ref: "proj_foreign00000001",
        note: "A foreign project reference.",
        type: "project_metadata",
        caveat: "This reference is not present in the owner's context."
      }
    ];
    result.output.text = JSON.stringify(result.output.structured);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 200);
  assert.equal(json.available, true);
  assert.deepEqual(json.generated.sources_evidence, [{
    ref: PROJECT_A,
    note: "Owner-scoped project metadata. Evidence type: project_metadata. Caveat: Metadata only; it is not a scientific measurement."
  }]);
  assert.deepEqual(json.app_state.validation.rejected_sources, [
    { reason_code: "not_in_supplied_context" }
  ]);
  assert.equal(json.app_state.validation.valid, true);
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("unknown evidence metadata remains a strict validation error", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    result.output.structured.sources_evidence = [{
      ref: PROJECT_A,
      note: "Owner-scoped evidence.",
      fabricated_scope: "must not be silently accepted"
    }];
    result.output.text = JSON.stringify(result.output.structured);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 502);
  assert.equal(json.available, false);
  assert.equal(json.app_state.validation.valid, false);
  assert.equal(json.app_state.validation.model_response_received, true);
  assert.ok(json.app_state.validation.errors.some((error) =>
    error === "sources_evidence[0].fabricated_scope is not an allowlisted field."));
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});


test("nested evidence arrays and category maps normalize only explicit references; structured observations remain verbatim JSON text", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    result.output.structured.dataset_observations = [{
      project_id: PROJECT_A,
      status: "draft"
    }];
    result.output.structured.sources_evidence = [
      [
        {
          ref: PROJECT_A,
          note: "Project metadata from the owner-scoped context API.",
          type: "project_metadata",
          caveat: "Metadata only; not a measurement."
        },
        {
          ref: "proj_foreign00000001",
          note: "A foreign project reference."
        }
      ],
      {
        catalog: [
          { ref: DATASET_A, note: "Dataset record from the supplied catalog context." }
        ],
        document_reference: [
          { ref: "document_not_in_context", note: "Unrecognized document reference." }
        ]
      }
    ];
    result.output.text = JSON.stringify(result.output.structured);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 200);
  assert.equal(json.available, true);
  assert.deepEqual(json.generated.dataset_observations, [
    JSON.stringify({ project_id: PROJECT_A, status: "draft" })
  ]);
  assert.deepEqual(json.generated.sources_evidence, [
    {
      ref: PROJECT_A,
      note: "Project metadata from the owner-scoped context API. Evidence type: project_metadata. Caveat: Metadata only; not a measurement."
    },
    {
      ref: DATASET_A,
      note: "Dataset record from the supplied catalog context."
    }
  ]);
  assert.deepEqual(json.app_state.validation.rejected_sources, [
    { reason_code: "not_in_supplied_context" },
    { reason_code: "not_in_supplied_context" }
  ]);
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("bare category labels inside sources_evidence are not promoted to references", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    result.output.structured.sources_evidence = ["catalog", "document_reference"];
    result.output.text = JSON.stringify(result.output.structured);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 502);
  assert.equal(json.available, false);
  assert.equal(json.app_state.validation.valid, false);
  assert.ok(json.app_state.validation.errors.some((error) =>
    error === "sources_evidence[0] must be a plain object."));
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});


test("citation string and structured values normalize to unverified evidence notes", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    result.output.structured.sources_evidence = [
      {
        ref: PROJECT_A,
        citation: "The project metadata was returned by the owner-scoped context API."
      },
      {
        ref: DATASET_A,
        citation: {
          source: "registered_dataset_metadata",
          caveat: "Metadata only; no scientific result is asserted."
        }
      },
      {
        ref: "proj_foreign00000001",
        citation: "This unowned project must still be rejected."
      }
    ];
    result.output.text = JSON.stringify(result.output.structured);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 200);
  assert.equal(json.available, true);
  assert.deepEqual(json.generated.sources_evidence, [
    {
      ref: PROJECT_A,
      note: "The project metadata was returned by the owner-scoped context API."
    },
    {
      ref: DATASET_A,
      note: JSON.stringify({
        source: "registered_dataset_metadata",
        caveat: "Metadata only; no scientific result is asserted."
      })
    }
  ]);
  assert.deepEqual(json.app_state.validation.rejected_sources, [
    { reason_code: "not_in_supplied_context" }
  ]);
  assert.equal(json.app_state.validation.valid, true);
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("citation is normalized only as a note alias; arbitrary extra citation metadata still fails closed", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    result.output.structured.sources_evidence = [{
      ref: PROJECT_A,
      citation: "Owner-scoped metadata citation.",
      citation_format: "must remain unrecognized"
    }];
    result.output.text = JSON.stringify(result.output.structured);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 502);
  assert.equal(json.available, false);
  assert.equal(json.app_state.validation.valid, false);
  assert.ok(json.app_state.validation.errors.some((error) =>
    error === "sources_evidence[0].citation_format is not an allowlisted field."));
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});


test("string and structured locator metadata is retained only as an inert unverified note", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    result.output.structured.sources_evidence = [
      {
        ref: PROJECT_A,
        note: "Owner-scoped project record.",
        locator: "catalog://project-metadata"
      },
      {
        ref: DATASET_A,
        note: "Owner-scoped dataset record.",
        locator: { section: "datasets", item: DATASET_A }
      },
      {
        ref: "proj_foreign00000001",
        note: "Foreign project should be filtered.",
        locator: { section: "projects", item: "foreign" }
      }
    ];
    result.output.text = JSON.stringify(result.output.structured);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 200);
  assert.equal(json.available, true);
  assert.deepEqual(json.generated.sources_evidence, [
    {
      ref: PROJECT_A,
      note: "Owner-scoped project record. Evidence locator (unverified): catalog://project-metadata"
    },
    {
      ref: DATASET_A,
      note: `Owner-scoped dataset record. Evidence locator (unverified): {"section":"datasets","item":"${DATASET_A}"}`
    }
  ]);
  assert.deepEqual(json.app_state.validation.rejected_sources, [
    { reason_code: "not_in_supplied_context" }
  ]);
  assert.equal(json.app_state.validation.valid, true);
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("malformed locator metadata remains a strict validation failure", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    result.output.structured.sources_evidence = [{
      ref: PROJECT_A,
      note: "Owner-scoped project record.",
      locator: 42
    }];
    result.output.text = JSON.stringify(result.output.structured);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 502);
  assert.equal(json.available, false);
  assert.equal(json.app_state.validation.valid, false);
  assert.ok(json.app_state.validation.errors.some((error) =>
    error === "sources_evidence[0].locator is not an allowlisted field."));
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});


test("statement string and structured values normalize to unverified evidence notes", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    result.output.structured.sources_evidence = [
      { ref: PROJECT_A, statement: "Owner-scoped project metadata." },
      {
        ref: DATASET_A,
        statement: { observation: "Dataset registration metadata", measurement: false }
      },
      { ref: "proj_foreign00000001", statement: "Foreign project evidence." }
    ];
    result.output.text = JSON.stringify(result.output.structured);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 200);
  assert.equal(json.available, true);
  assert.deepEqual(json.generated.sources_evidence, [
    { ref: PROJECT_A, note: "Owner-scoped project metadata." },
    {
      ref: DATASET_A,
      note: JSON.stringify({ observation: "Dataset registration metadata", measurement: false })
    }
  ]);
  assert.deepEqual(json.app_state.validation.rejected_sources, [
    { reason_code: "not_in_supplied_context" }
  ]);
  assert.equal(json.app_state.validation.valid, true);
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});

test("unknown evidence fields are still rejected alongside a valid statement alias", async () => {
  const fixture = await setup();
  const double = createModelDouble();
  const originalSubmitJob = double.submitJob.bind(double);
  double.submitJob = async (...args) => {
    const result = await originalSubmitJob(...args);
    result.output.structured.sources_evidence = [{
      ref: PROJECT_A,
      statement: "Owner-scoped project metadata.",
      fabricated_status: "approved"
    }];
    result.output.text = JSON.stringify(result.output.structured);
    return result;
  };

  const { response, json } = await reasonWith(fixture, { deps: testDeps(double) });
  assert.equal(response.status, 502);
  assert.equal(json.available, false);
  assert.equal(json.app_state.validation.valid, false);
  assert.ok(json.app_state.validation.errors.some((error) =>
    error === "sources_evidence[0].fabricated_status is not an allowlisted field."));
  assert.equal(json.app_state.execution.submitted, false);
  assert.equal(json.app_state.execution.requires_approval, true);
});


// ----------------------------------------------------- saved approval handoff

test("orchestration persists a canonical owner-scoped plan that Workspace can retrieve and explicitly approve", async () => {
  const fixture = await setup();
  const { json } = await reasonWith(fixture);
  assert.equal(json.approval.available, true);
  assert.match(json.approval.plan_id, /^plan_[0-9a-f]{16}$/);
  assert.equal(json.plan.plan_id, json.approval.plan_id);
  assert.equal(json.plan.fasta_preflight.valid, true);
  assert.equal(json.app_state.execution.approval_available, true);
  assert.equal(json.app_state.execution.approval_endpoint, json.approval.approval_endpoint);

  // Generation persists request/plan metadata but never queues work or grants consent.
  const requestRow = fixture.state.tables.ai_requests.find((row) => row.public_id === json.plan.request_id);
  const planRow = fixture.state.tables.plans.find((row) => row.public_id === json.plan.plan_id);
  assert.ok(requestRow);
  assert.equal(requestRow.owner, fixture.session.owner);
  assert.equal(requestRow.dataset_id, DATASET_A);
  assert.ok(planRow);
  assert.equal(planRow.owner, fixture.session.owner);
  assert.equal(JSON.parse(planRow.plan_json).plan_id, json.plan.plan_id);
  assert.equal((fixture.state.tables.jobs ?? []).length, 0);
  assert.equal((fixture.state.tables.blast_consents ?? []).length, 0);

  // Workspace uses the existing owner-checked plan retrieval route.
  const read = makeContext(fixture.env, {
    method: "GET", path: `/api/ai/plans/${json.plan.plan_id}`, session: fixture.session
  });
  read.params = { id: json.plan.plan_id };
  const readResponse = await getStoredPlan(read);
  assert.equal(readResponse.status, 200);
  const stored = await readResponse.json();
  assert.equal(stored.plan_id, json.plan.plan_id);
  assert.equal(stored.steps[0].id, "step_1");

  // Another verified researcher cannot retrieve the saved plan.
  const stranger = await secondHuman(fixture.fetchImpl, fixture.db);
  const crossOwnerRead = makeContext(stranger.env, {
    method: "GET", path: `/api/ai/plans/${json.plan.plan_id}`, session: stranger.session
  });
  crossOwnerRead.params = { id: json.plan.plan_id };
  const denied = await getStoredPlan(crossOwnerRead);
  assert.equal(denied.status, 403);

  // Only the explicit approval request queues a job; repeated approval is idempotent.
  const approvalBody = {
    approvals: [{ step_id: stored.steps[0].id, approved: true, consent_granted: true }],
    consents: []
  };
  const approveContext = makeContext(fixture.env, {
    method: "POST", path: `/api/ai/plans/${json.plan.plan_id}/approve`,
    body: approvalBody, session: fixture.session
  });
  approveContext.params = { id: json.plan.plan_id };
  const approved = await approveStoredPlan(approveContext);
  assert.equal(approved.status, 200);
  const approvedBody = await approved.json();
  assert.equal(approvedBody.job_ids.length, 1);
  assert.equal((fixture.state.tables.jobs ?? []).length, 1);

  const repeatedContext = makeContext(fixture.env, {
    method: "POST", path: `/api/ai/plans/${json.plan.plan_id}/approve`,
    body: approvalBody, session: fixture.session
  });
  repeatedContext.params = { id: json.plan.plan_id };
  const repeated = await approveStoredPlan(repeatedContext);
  assert.equal(repeated.status, 200);
  assert.deepEqual((await repeated.json()).job_ids, approvedBody.job_ids);
  assert.equal((fixture.state.tables.jobs ?? []).length, 1);
  assert.equal(fixture.records.length, 0);
});

test("metadata-only registered datasets never produce an approval-ready or empty-input plan", async () => {
  const fixture = await setup();
  const dataset = fixture.state.tables.datasets.find((row) => row.public_id === DATASET_A);
  dataset.fasta_text = null;

  const { json } = await reasonWith(fixture);
  assert.equal(json.approval.available, false);
  assert.equal(json.approval.reason, "dataset_bytes_unavailable");
  assert.equal(json.plan, null);
  assert.equal(json.app_state.execution.approval_available, false);
  assert.equal((fixture.state.tables.ai_requests ?? []).length, 0);
  assert.equal((fixture.state.tables.plans ?? []).length, 0);
  assert.equal((fixture.state.tables.jobs ?? []).length, 0);
});

test("16S orchestration handoff preserves the existing separate consent gate", async () => {
  const fixture = await setup();
  const body = {
    ...DEFAULT_BODY,
    question: "Identify taxa from this 16S sequence using BLAST"
  };
  const { json } = await reasonWith(fixture, { body });
  assert.equal(json.approval.available, true);
  assert.equal(json.plan.steps[0].tool_id, "ncbi.blastn");
  assert.equal(json.plan.steps[0].external_egress, true);
  assert.equal(json.plan.steps[0].consent_required, true);
  assert.equal((fixture.state.tables.jobs ?? []).length, 0);
  assert.equal((fixture.state.tables.blast_consents ?? []).length, 0);

  const approveWithoutConsent = makeContext(fixture.env, {
    method: "POST",
    path: `/api/ai/plans/${json.plan.plan_id}/approve`,
    body: { approvals: [{ step_id: "step_1", approved: true, consent_granted: false }] },
    session: fixture.session
  });
  approveWithoutConsent.params = { id: json.plan.plan_id };
  const response = await approveStoredPlan(approveWithoutConsent);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.skipped, [{ step_id: "step_1", reason: "consent_denied" }]);
  assert.equal(result.job_ids.length, 0);
  assert.equal((fixture.state.tables.jobs ?? []).length, 0);
  assert.equal((fixture.state.tables.blast_consents ?? []).length, 0);
  assert.equal(fixture.records.length, 0);
});


test("taxa-association intent cannot create an approval-ready BLAST plan", async () => {
  const fixture = await setup();
  const body = {
    ...DEFAULT_BODY,
    question: "Compare taxa abundance between disease and control samples."
  };
  const { json } = await reasonWith(fixture, { body });
  assert.equal(json.app_state.plan.association_blocked, true);
  assert.equal(json.approval.available, false);
  assert.equal(json.approval.reason, "no_supported_plan");
  assert.equal(json.plan, null);
  assert.equal((fixture.state.tables.ai_requests ?? []).length, 0);
  assert.equal((fixture.state.tables.plans ?? []).length, 0);
  assert.equal((fixture.state.tables.jobs ?? []).length, 0);
  assert.equal((fixture.state.tables.blast_consents ?? []).length, 0);
  assert.equal(fixture.records.length, 0);
});
