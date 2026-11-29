// M7.21 OFFLINE MODEL TEST DOUBLE — not a real AI model; offline fixture only.
//
// This file is an explicitly labelled fixture. It is injected via
// `deps.adapterFactory` in tests only. Production never imports this file and
// never returns the canned objects defined below. Every payload produced from
// this double carries `test_double: true` and the label below, so it can never
// masquerade as a real provider response.

export const TEST_DOUBLE_LABEL = "TEST DOUBLE — not a real AI model; offline fixture only";

import { ALLOWED_DATABASE, ALLOWED_PROGRAM } from "../../functions/api/blast/_lib.js";

export const VALID_PROJECT_ID = "proj_a1b2c3d4e5f60718";
export const VALID_DATASET_ID = "ds_0123456789abcdef";
export const OTHER_PROJECT_ID = "proj_ffeeddccbbaa9988";
export const VALID_RUN_ID = "job_1234567890abcdef";

// Unique markers for provenance tests. Every one of these is model-authored
// and must appear ONLY in the `generated` (unverified) payload section.
export const MODEL_ONLY_SENTINELS = Object.freeze({
  explanation: "MODEL_ONLY_SENTINEL_EXPLANATION",
  clarifying: "MODEL_ONLY_SENTINEL_CLARIFYING",
  observation: "MODEL_ONLY_SENTINEL_DATASET_OBSERVATION",
  rationale: "MODEL_ONLY_SENTINEL_RATIONALE",
  data_required: "MODEL_ONLY_SENTINEL_DATA_REQUIRED",
  expected_output: "MODEL_ONLY_SENTINEL_EXPECTED_OUTPUT",
  assumption: "MODEL_ONLY_SENTINEL_ASSUMPTION",
  missing_prerequisite: "MODEL_ONLY_SENTINEL_MISSING_PREREQUISITE",
  step_limitation: "MODEL_ONLY_SENTINEL_STEP_LIMITATION",
  required_input: "MODEL_ONLY_SENTINEL_REQUIRED_INPUT",
  recommendation: "MODEL_ONLY_SENTINEL_RECOMMENDATION_WHY",
  limitation: "MODEL_ONLY_SENTINEL_LIMITATION",
  evidence_note: "MODEL_ONLY_SENTINEL_EVIDENCE_NOTE"
});

export const ALL_SENTINELS = Object.freeze(Object.values(MODEL_ONLY_SENTINELS));

function baseResponse(overrides = {}) {
  const s = MODEL_ONLY_SENTINELS;
  return {
    explanation: `${s.explanation}: local profiling may be appropriate after real inputs and approval exist.`,
    clarifying_questions: [`${s.clarifying}: which owned dataset should supply the sequences?`],
    // The observation must contain a supplied context token to pass grounding.
    dataset_observations: [`${s.observation}: ${VALID_PROJECT_ID} lists one registered dataset.`],
    proposed_steps: [{
      tool_id: "sequence-stats.profile",
      rationale: `${s.rationale}: the catalog declares local descriptive FASTA statistics.`,
      data_required: `${s.data_required}: a real FASTA dataset owned by the researcher.`,
      params: { sequence_type: "dna" },
      expected_outputs: ["validation", "statistics", `${s.expected_output}: descriptive summary`],
      scientific_assumptions: [`${s.assumption}: the dataset contains nucleotide records.`],
      missing_prerequisites: [`${s.missing_prerequisite}: supply an owned dataset.`],
      limitations: [`${s.step_limitation}: statistics are descriptive only.`]
    }],
    required_inputs: [`${s.required_input}: registered FASTA dataset`],
    tool_recommendations: [{
      tool_id: "sequence-stats.profile",
      why: `${s.recommendation}: it is the only advertised local profiling tool.`
    }],
    limitations: [`${s.limitation}: nothing was executed or approved.`],
    expected_outputs: [`${s.expected_output}: descriptive statistics if a real tool later runs.`],
    sources_evidence: [{
      ref: VALID_PROJECT_ID,
      note: `${s.evidence_note}: project id supplied by the owner-scoped context API.`
    }],
    status: "proposed",
    ...overrides
  };
}

export function validDoubleResponse(overrides = {}) {
  return baseResponse(overrides);
}

/**
 * @param {object} [options]
 * @param {string} [options.mode] Scenario: valid, text_json, malformed,
 *   unknown_tool, unknown_key, over_cap, non_object, ready_status,
 *   unknown_param, out_of_enum, function_param, timeout, auth, connection,
 *   association_blast, identification_blast, empty_usage.
 */
export function createModelDouble(options = {}) {
  const mode = options.mode ?? "valid";
  const calls = [];
  const label = TEST_DOUBLE_LABEL;

  function structuredFor(request) {
    switch (mode) {
      case "valid":
        return baseResponse();
      case "text_json":
        return baseResponse({ explanation: "Labelled offline double: structured answer supplied as JSON text." });
      case "ready_status":
        return baseResponse({ status: "ready" });
      case "unknown_tool":
        return baseResponse({ proposed_steps: [baseResponse().proposed_steps[0], {
          ...baseResponse().proposed_steps[0], tool_id: "magic.invented-tool"
        }] });
      case "unknown_key":
        return { ...baseResponse(), invented_execution_flag: true };
      case "over_cap":
        return baseResponse({ clarifying_questions: Array.from({ length: 9 }, (_, i) => `Question ${i}`) });
      case "non_object":
        return ["not", "an", "object"];
      case "unknown_param":
        return baseResponse({ proposed_steps: [{
          ...baseResponse().proposed_steps[0], params: { sequence_type: "dna", invented_flag: "yes" }
        }] });
      case "out_of_enum":
        return baseResponse({ proposed_steps: [{
          ...baseResponse().proposed_steps[0], params: { sequence_type: "rna" }
        }] });
      case "function_param":
        return baseResponse({ proposed_steps: [{
          ...baseResponse().proposed_steps[0],
          params: { sequence_type: function untrustedFunction() { return "dna"; } }
        }] });
      case "association_blast":
        return baseResponse({
          explanation: `${MODEL_ONLY_SENTINELS.explanation}: incorrectly proposes BLAST for an association question.`,
          proposed_steps: [{
            ...baseResponse().proposed_steps[0],
            tool_id: "ncbi.blastn",
            rationale: `${MODEL_ONLY_SENTINELS.rationale}: incorrectly claimed to answer an association question.`,
            params: { database: ALLOWED_DATABASE, program: ALLOWED_PROGRAM }
          }],
          tool_recommendations: [{
            tool_id: "microbiome-16s.taxonomy",
            why: `${MODEL_ONLY_SENTINELS.recommendation}: incorrect taxonomy suggestion.`
          }]
        });
      case "identification_blast":
        return baseResponse({
          explanation: `${MODEL_ONLY_SENTINELS.explanation}: proposes consent-gated BLAST for an identification question.`,
          proposed_steps: [{
            ...baseResponse().proposed_steps[0],
            tool_id: "ncbi.blastn",
            rationale: `${MODEL_ONLY_SENTINELS.rationale}: real homology evidence is needed for identification.`,
            params: { database: ALLOWED_DATABASE, program: ALLOWED_PROGRAM }
          }],
          tool_recommendations: []
        });
      default:
        return baseResponse();
    }
  }

  const adapter = {
    // Explicit marker so no payload from this adapter is ever shown as real AI.
    test_double: true,
    label,
    id: () => "ninerouter",
    config: () => ({
      provider: "ninerouter",
      enabled: options.enabled !== false,
      configured: options.configured !== false,
      selected_model: "offline-test-model", model_count: 1, test_double: true, label
    }),
    async models() {
      return [{
        id: "offline-test-model", name: label, source: label,
        discovery_mode: "fixture", available: true, executable: true
      }];
    },
    async submitJob(request = {}, ctx = {}) {
      calls.push({ request, ctx, label });
      if (mode === "timeout") {
        return {
          provider: "ninerouter", status: "failed", output: {},
          error: { code: "provider_timeout", status: 0, message: "provider request timed out", retryable: false }
        };
      }
      if (mode === "auth") {
        return {
          provider: "ninerouter", status: "failed", output: {},
          error: { code: "invalid_api_key", status: 401, message: "provider rejected credentials", retryable: false }
        };
      }
      if (mode === "connection") {
        return {
          provider: "ninerouter", status: "failed", output: {},
          error: { code: "network_error", status: 0, message: "provider network failure", retryable: true }
        };
      }
      const structured = structuredFor(request);
      const output = {
        structured: mode === "text_json" || mode === "malformed" || mode === "non_object" ? undefined : structured,
        text: mode === "malformed" ? "{\"explanation\": \"incomplete\"" : JSON.stringify(structured),
        model: "offline-test-model",
        usage: mode === "empty_usage" ? undefined : { input_tokens: 12, output_tokens: 7, total_tokens: 19 }
      };
      return {
        provider: "ninerouter", provider_job_id: "router_offline_double",
        status: "succeeded", output, label
      };
    }
  };
  adapter.calls = calls;
  return adapter;
}
