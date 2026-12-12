// M7.23 live research assistant tests.
//
// Pure helper behaviour plus static source assertions. No model provider is
// enabled, contacted or simulated. No scientific job is submitted or executed.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import * as D from "../public/js/workbench-data.js";
import { RESEARCH_NOTICE } from "../functions/api/assistant/_research-context.js";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const controller = read("../public/js/workbench.js");
const html = read("../public/workbench.html");
const data = read("../public/js/workbench-data.js");
const css = read("../public/css/workbench.css");
const ninerouter = read("../providers/ninerouter/index.js");
const orchestration = read("../functions/api/assistant/orchestration.js");
const researchContext = read("../functions/api/assistant/_research-context.js");

const PROJECT = { id: "proj_0000000000000001", name: "Isolate panel", scientific_objective: "Compare isolates", status: "active" };

test("RESEARCH_NOTICE is honest about unverified generated phrasing and separate consent", () => {
  assert.doesNotMatch(RESEARCH_NOTICE, /no text is AI-generated/i);
  assert.doesNotMatch(RESEARCH_NOTICE, /no model provider is enabled/i);
  assert.match(RESEARCH_NOTICE, /nothing is executed/i);
  assert.match(RESEARCH_NOTICE, /separate scoped consent/i);
  assert.match(RESEARCH_NOTICE, /approval UI/i);
});

test("orchestrationGeneratedView renders only for a genuine generated object", () => {
  const payload = {
    generated: {
      by: "model", provider: "ninerouter", model: "auto", evidence_status: "unverified",
      test_double: false,
      explanation: "Model-authored phrasing, not a measurement.",
      clarifying_questions: ["Which variable?"],
      tool_recommendations: [{ tool_id: "sequence-stats.profile", why: "descriptive statistics" }],
      proposed_steps: [{ tool_id: "sequence-stats.profile", rationale: "r" }],
      required_inputs: ["owned FASTA"],
      limitations: ["unverified"],
      expected_outputs: ["statistics"],
      sources_evidence: [{ ref: "/api/assistant/context", note: "n" }],
      dataset_observations: ["dataset_count: 2"]
    },
    app_state: { plan: { status: "proposed" } }
  };
  const view = D.orchestrationGeneratedView(payload);
  assert.ok(view);
  assert.equal(view.label, D.ORCHESTRATION_GENERATED_LABEL);
  assert.equal(view.tone, "generated");
  assert.match(view.lines.join(" "), /Model-authored phrasing, not a measurement/);
  assert.match(view.lines.join(" "), /Which variable\?/);
  assert.match(view.lines.join(" "), /sequence-stats\.profile/);
  assert.equal(view.by, "model");
  assert.equal(view.provider, "ninerouter");
  assert.equal(view.model, "auto");
  assert.equal(view.evidence_status, "unverified");
  assert.equal(view.test_double, false);
  assert.equal(view.test_double_label, null);
  assert.ok(Array.isArray(view.proposed_steps) && view.proposed_steps.length === 1);
  assert.ok(Array.isArray(view.required_inputs) && view.required_inputs.includes("owned FASTA"));
  assert.ok(Array.isArray(view.limitations) && view.limitations.includes("unverified"));
  assert.ok(Array.isArray(view.expected_outputs) && view.expected_outputs.includes("statistics"));
  assert.ok(Array.isArray(view.sources_evidence) && view.sources_evidence.length === 1);
  assert.ok(Array.isArray(view.dataset_observations) && view.dataset_observations.includes("dataset_count: 2"));

  assert.equal(D.orchestrationGeneratedView({ generated: false }), null);
  assert.equal(D.orchestrationGeneratedView({ generated: true }), null);
  assert.equal(D.orchestrationGeneratedView({}), null);
  assert.equal(D.orchestrationGeneratedView({ generated: [] }), null);
});

test("orchestrationPlanView returns verified app facts and never approved/executed/submitted", () => {
  const payload = {
    available: true,
    generated: false,
    app_state: {
      context_sources: ["/api/assistant/context", "/api/tools/catalog"],
      context_chars: 1234,
      context_truncated: true,
      catalog_version: "1.0.0-m7.4",
      context: { advertised_tools: [{ id: "sequence-stats.profile", scientific_purpose: "descriptive statistics" }] },
      validation: { valid: true, model_response_received: true, rejected_tools: [], rejected_params: [], rejected_sources: [], ungrounded_observations_count: 0 },
      plan: {
        status: "proposed",
        question_kind: "general_method",
        association_blocked: false,
        explicit_identification: false,
        dataset_id: null,
        objective: "Deterministic catalog plan",
        steps: [{ id: "orch_step_1", tool_id: "sequence-stats.profile", status: "proposed", params: { sequence_type: "dna" }, missing_prerequisites: [], limitations: ["l"], catalog_availability: "available", available: true, executable: false, external_egress: false, consent_required: false, catalog_version: "1.0.0-m7.4", expected_outputs: ["stats"] }],
        tool_recommendations: [{ tool_id: "sequence-stats.profile", available: true, executable: false, external_egress: false, catalog_availability: "available" }],
        required_inputs: ["owned FASTA"],
        clarifying_questions: ["Which objective?"],
        limitations: ["none"],
        expected_outputs: ["stats"],
        execution: { submitted: false, requires_approval: true, consent_required: false, approval_via: "existing plan approval UI", notice: "Nothing was submitted." }
      }
    }
  };
  const view = D.orchestrationPlanView(payload);
  assert.ok(view);
  assert.equal(view.kind, "verified_app_state");
  assert.equal(view.available, true);
  assert.equal(view.plan_status, "proposed");
  assert.equal(view.context_truncated, true);
  assert.equal(view.context_chars, 1234);
  assert.equal(view.catalog_version, "1.0.0-m7.4");
  assert.equal(view.approved, false);
  assert.equal(view.executed, false);
  assert.equal(view.submitted, false);
  assert.equal(view.steps.length, 1);
  assert.equal(view.steps[0].tool_id, "sequence-stats.profile");
  assert.equal(view.steps[0].tool_purpose, "descriptive statistics");
  assert.equal(view.steps[0].executable, false);
  assert.equal(view.execution.submitted, false);
  assert.equal(view.execution.requires_approval, true);
  assert.equal(view.execution.consent_required, false);
  assert.equal(view.rejected_tools.length, 0);

  assert.equal(D.orchestrationPlanView(null), null);
  assert.equal(D.orchestrationPlanView({}), null);
  assert.equal(D.orchestrationPlanView({ app_state: null }), null);
});

test("orchestrationPlanView is null when app_state is missing", () => {
  assert.equal(D.orchestrationPlanView({ generated: { explanation: "x" } }), null);
});

test("orchestrationFollowUps is bounded and deterministic", () => {
  const payload = {
    generated: { clarifying_questions: ["Q1", "Q1", "Q2"] },
    app_state: { plan: { clarifying_questions: ["Q3"], required_inputs: ["input A", "input A"] } }
  };
  const list = D.orchestrationFollowUps(payload, 3);
  assert.deepEqual(list, ["Q1", "Q2", "Q3"]);
  assert.equal(D.orchestrationFollowUps({}, 2).length, 2);
  assert.equal(D.orchestrationFollowUps({}, 0).length, 0);
});

test("static workbench controller keeps honest rendering and no unsafe injection", () => {
  assert.match(controller, /D\.orchestrationGeneratedView\(body\)/);
  assert.match(controller, /D\.orchestrationPlanView\(body\)/);
  assert.match(controller, /D\.orchestrationFollowUps\(body/);
  assert.match(controller, /aria-busy/);
  assert.match(controller, /wb-orch-followups/);
  assert.match(controller, /renderOrchestration/);
  assert.equal(controller.includes("innerHTML"), false, "no innerHTML injection");
  assert.equal(controller.includes("body.generated === true"), false);
  assert.equal(controller.includes("withheld"), false);
  assert.match(controller, /server\/catalog state/);
  assert.match(controller, /disabled = wasDisabled/);
});

test("static workbench html keeps orchestration structure and provenance", () => {
  assert.match(html, /id="wb-orch-status"/);
  assert.match(html, /id="wb-orch-question"/);
  assert.match(html, /id="wb-orch-run"/);
  assert.match(html, /id="wb-orch-output"/);
  assert.match(html, /id="wb-orch-followups"/);
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /Provenance:/);
  assert.match(html, /Nothing is approved or executed|nothing is approved or executed/i);
});

test("ninerouter keeps separate bounded server-only chat and PLAN token caps", () => {
  assert.match(ninerouter, /NINEROUTER_MAX_TOKENS/);
  assert.match(ninerouter, /NINEROUTER_PLAN_MAX_TOKENS/);
  assert.match(ninerouter, /max_tokens = plan === true \? defaultPlanMaxTokens : defaultMaxTokens/);
  assert.match(ninerouter, /maxTokensFrom/);
  assert.match(ninerouter, /planMaxTokensFrom/);
  assert.match(ninerouter, /boundedMaxTokens/);
  assert.doesNotMatch(ninerouter, /127\.0\.0\.1/);
  assert.doesNotMatch(ninerouter, /localhost/);
  assert.doesNotMatch(ninerouter, /console\.(log|info|debug|warn|error)/);
});

test("orchestration route still validates against the real contract and tool catalog", () => {
  assert.match(orchestration, /validateOrchestrationResponse/);
  assert.match(orchestration, /listCatalog/);
  assert.match(orchestration, /buildPlan/);
  assert.match(orchestration, /DETERMINISTIC_PROVIDER/);
  assert.doesNotMatch(orchestration, /NINEROUTER_API_KEY/);
});

test("research context notice no longer claims no provider and no model text", () => {
  assert.doesNotMatch(researchContext, /no model provider is enabled/i);
  assert.doesNotMatch(researchContext, /no text is AI-generated/i);
});
