// M7.21 structured-response contract for project-aware orchestration.
//
// Pure module: no env, no fetch, no D1, no provider calls. The provider's
// output is untrusted text. This validator is the ONLY seam through which a
// model-provided object may enter the platform's plan assembly, and it never
// coerces a malformed value into an executable step.
//
// The model MAY phrase a proposal. It may never declare approval, execution,
// consent or a scientific measurement; those are app-owned fields assembled
// separately in orchestration.js.

export const TEST_DOUBLE_LABEL = "TEST DOUBLE — not a real AI model; offline fixture only";

export const ORCHESTRATION_STATUS = Object.freeze({
  PROPOSED: "proposed",
  INCOMPLETE: "incomplete",
  BLOCKED: "blocked"
});

export const CONTRACT_LIMITS = Object.freeze({
  explanation: 2000,
  clarifying_questions: 8,
  dataset_observations: 8,
  proposed_steps: 6,
  required_inputs: 12,
  tool_recommendations: 6,
  limitations: 10,
  expected_outputs: 10,
  sources_evidence: 8,
  short_string: 500,
  observation_string: 400,
  rationale_string: 800,
  params_keys: 20,
  params_value: 500,
  params_key: 100,
  nested_items: 10
});

export const TOP_LEVEL_KEYS = Object.freeze([
  "explanation", "clarifying_questions", "dataset_observations", "proposed_steps",
  "required_inputs", "tool_recommendations", "limitations", "expected_outputs",
  "sources_evidence", "status"
]);

const STEP_KEYS = Object.freeze([
  "tool_id", "rationale", "data_required", "params", "expected_outputs",
  "scientific_assumptions", "missing_prerequisites", "limitations"
]);
const RECOMMENDATION_KEYS = Object.freeze(["tool_id", "why"]);
const SOURCE_KEYS = Object.freeze(["ref", "note"]);

// Handed to the existing adapter as `json_schema`. No URLs, credentials or
// executable instructions are present: this only asks for the distilled
// fields the platform is willing to read.
export const ORCHESTRATION_JSON_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: [...TOP_LEVEL_KEYS],
  properties: {
    explanation: { type: "string", maxLength: CONTRACT_LIMITS.explanation },
    clarifying_questions: { type: "array", maxItems: CONTRACT_LIMITS.clarifying_questions, items: { type: "string" } },
    dataset_observations: { type: "array", maxItems: CONTRACT_LIMITS.dataset_observations, items: { type: "string" } },
    proposed_steps: {
      type: "array", maxItems: CONTRACT_LIMITS.proposed_steps,
      items: {
        type: "object", additionalProperties: false,
        required: [...STEP_KEYS],
        properties: {
          tool_id: { type: "string" }, rationale: { type: "string" },
          data_required: { type: "string" }, params: { type: "object" },
          expected_outputs: { type: "array", items: { type: "string" } },
          scientific_assumptions: { type: "array", items: { type: "string" } },
          missing_prerequisites: { type: "array", items: { type: "string" } },
          limitations: { type: "array", items: { type: "string" } }
        }
      }
    },
    required_inputs: { type: "array", maxItems: CONTRACT_LIMITS.required_inputs, items: { type: "string" } },
    tool_recommendations: {
      type: "array", maxItems: CONTRACT_LIMITS.tool_recommendations,
      items: {
        type: "object", additionalProperties: false,
        required: [...RECOMMENDATION_KEYS],
        properties: { tool_id: { type: "string" }, why: { type: "string" } }
      }
    },
    limitations: { type: "array", maxItems: CONTRACT_LIMITS.limitations, items: { type: "string" } },
    expected_outputs: { type: "array", maxItems: CONTRACT_LIMITS.expected_outputs, items: { type: "string" } },
    sources_evidence: {
      type: "array", maxItems: CONTRACT_LIMITS.sources_evidence,
      items: {
        type: "object", additionalProperties: false,
        required: [...SOURCE_KEYS],
        properties: { ref: { type: "string" }, note: { type: "string" } }
      }
    },
    status: { type: "string", enum: ["proposed", "incomplete", "blocked", "ready"] }
  }
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readString(raw, path, errors, { max, required = true } = {}) {
  if (raw === undefined && !required) return "";
  if (typeof raw !== "string") {
    errors.push(`${path} must be a string.`);
    return null;
  }
  if (raw.length > max) {
    errors.push(`${path} exceeds the ${max} character limit.`);
    return null;
  }
  const text = raw.trim();
  if (!text && required) {
    errors.push(`${path} must be non-empty text.`);
    return null;
  }
  return text;
}

function readStringArray(raw, path, errors, { maxItems, maxChars, required = true } = {}) {
  if (raw === undefined && !required) return [];
  if (!Array.isArray(raw)) {
    errors.push(`${path} must be an array.`);
    return null;
  }
  if (raw.length > maxItems) {
    errors.push(`${path} exceeds the ${maxItems} item limit.`);
    return null;
  }
  const result = [];
  for (const [index, item] of raw.entries()) {
    const text = readString(item, `${path}[${index}]`, errors, { max: maxChars });
    if (text !== null) result.push(text);
  }
  return result;
}

function rejectUnknownKeys(raw, allowed, path, errors) {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) errors.push(`${path}.${key} is not an allowlisted field.`);
  }
}

function readObjectArray(raw, path, errors, { maxItems, keys, fields }) {
  if (!Array.isArray(raw)) {
    errors.push(`${path} must be an array.`);
    return null;
  }
  if (raw.length > maxItems) {
    errors.push(`${path} exceeds the ${maxItems} item limit.`);
    return null;
  }
  const result = [];
  for (const [index, entry] of raw.entries()) {
    const at = `${path}[${index}]`;
    if (!isPlainObject(entry)) {
      errors.push(`${at} must be a plain object.`);
      continue;
    }
    rejectUnknownKeys(entry, keys, at, errors);
    const item = {};
    for (const field of Object.keys(fields)) {
      const value = fields[field](entry[field], `${at}.${field}`, errors);
      if (value !== null) item[field] = value;
    }
    result.push(item);
  }
  return result;
}

function readParams(raw, path, errors) {
  if (!isPlainObject(raw)) {
    errors.push(`${path} must be a plain object of scalar values.`);
    return null;
  }
  const keys = Object.keys(raw);
  if (keys.length > CONTRACT_LIMITS.params_keys) {
    errors.push(`${path} exceeds the ${CONTRACT_LIMITS.params_keys} key limit.`);
    return null;
  }
  const params = {};
  for (const key of keys) {
    const at = `${path}.${key}`;
    if (key.length > CONTRACT_LIMITS.params_key) {
      errors.push(`${at} key is too long.`);
      continue;
    }
    const value = raw[key];
    if (value === null || typeof value === "boolean") {
      params[key] = value;
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) { errors.push(`${at} must be a finite number.`); continue; }
      params[key] = value;
    } else if (typeof value === "string") {
      if (value.length > CONTRACT_LIMITS.params_value) { errors.push(`${at} is too long.`); continue; }
      params[key] = value;
    } else {
      errors.push(`${at} must be a scalar (string, number, boolean or null).`);
    }
  }
  return params;
}

function readStatus(raw, errors) {
  if (typeof raw !== "string") {
    errors.push("status must be a string.");
    return null;
  }
  // A model can never declare executable readiness. Downgrade to incomplete.
  if (raw === "ready") return ORCHESTRATION_STATUS.INCOMPLETE;
  if (!Object.values(ORCHESTRATION_STATUS).includes(raw)) {
    errors.push("status must be proposed, incomplete or blocked.");
    return null;
  }
  return raw;
}

/**
 * Strict, pure validation of a provider-produced object.
 *
 * @returns {{valid: boolean, value: object|null, errors: string[]}}
 *   `value` is non-null only when `errors` is empty. Nothing is truncated or
 *   silently repaired: an over-cap or unknown field is an error.
 */
export function validateOrchestrationResponse(raw) {
  const errors = [];
  if (!isPlainObject(raw)) {
    return { valid: false, value: null, errors: ["Orchestration response must be a plain object, not an array or scalar."] };
  }
  rejectUnknownKeys(raw, TOP_LEVEL_KEYS, "response", errors);

  const explanation = readString(raw.explanation, "explanation", errors, { max: CONTRACT_LIMITS.explanation });
  const clarifying_questions = readStringArray(raw.clarifying_questions, "clarifying_questions", errors, {
    maxItems: CONTRACT_LIMITS.clarifying_questions, maxChars: CONTRACT_LIMITS.short_string
  });
  const dataset_observations = readStringArray(raw.dataset_observations, "dataset_observations", errors, {
    maxItems: CONTRACT_LIMITS.dataset_observations, maxChars: CONTRACT_LIMITS.observation_string
  });
  const proposed_steps = readObjectArray(raw.proposed_steps, "proposed_steps", errors, {
    maxItems: CONTRACT_LIMITS.proposed_steps, keys: STEP_KEYS,
    fields: {
      tool_id: (value, at, list) => readString(value, at, list, { max: 120 }),
      rationale: (value, at, list) => readString(value, at, list, { max: CONTRACT_LIMITS.rationale_string }),
      data_required: (value, at, list) => readString(value, at, list, { max: CONTRACT_LIMITS.rationale_string }),
      params: (value, at, list) => readParams(value, at, list),
      expected_outputs: (value, at, list) => readStringArray(value, at, list, {
        maxItems: CONTRACT_LIMITS.nested_items, maxChars: CONTRACT_LIMITS.short_string, required: false
      }),
      scientific_assumptions: (value, at, list) => readStringArray(value, at, list, {
        maxItems: CONTRACT_LIMITS.nested_items, maxChars: CONTRACT_LIMITS.short_string, required: false
      }),
      missing_prerequisites: (value, at, list) => readStringArray(value, at, list, {
        maxItems: CONTRACT_LIMITS.nested_items, maxChars: CONTRACT_LIMITS.short_string, required: false
      }),
      limitations: (value, at, list) => readStringArray(value, at, list, {
        maxItems: CONTRACT_LIMITS.nested_items, maxChars: CONTRACT_LIMITS.short_string, required: false
      })
    }
  });
  const required_inputs = readStringArray(raw.required_inputs, "required_inputs", errors, {
    maxItems: CONTRACT_LIMITS.required_inputs, maxChars: CONTRACT_LIMITS.short_string
  });
  const tool_recommendations = readObjectArray(raw.tool_recommendations, "tool_recommendations", errors, {
    maxItems: CONTRACT_LIMITS.tool_recommendations, keys: RECOMMENDATION_KEYS,
    fields: {
      tool_id: (value, at, list) => readString(value, at, list, { max: 120 }),
      why: (value, at, list) => readString(value, at, list, { max: CONTRACT_LIMITS.rationale_string })
    }
  });
  const limitations = readStringArray(raw.limitations, "limitations", errors, {
    maxItems: CONTRACT_LIMITS.limitations, maxChars: CONTRACT_LIMITS.short_string
  });
  const expected_outputs = readStringArray(raw.expected_outputs, "expected_outputs", errors, {
    maxItems: CONTRACT_LIMITS.expected_outputs, maxChars: CONTRACT_LIMITS.observation_string
  });
  const sources_evidence = readObjectArray(raw.sources_evidence, "sources_evidence", errors, {
    maxItems: CONTRACT_LIMITS.sources_evidence, keys: SOURCE_KEYS,
    fields: {
      ref: (value, at, list) => readString(value, at, list, { max: CONTRACT_LIMITS.short_string }),
      note: (value, at, list) => readString(value, at, list, { max: CONTRACT_LIMITS.rationale_string })
    }
  });
  const status = readStatus(raw.status, errors);

  if (errors.length) return { valid: false, value: null, errors };
  return {
    valid: true,
    errors: [],
    value: {
      explanation,
      clarifying_questions,
      dataset_observations,
      proposed_steps,
      required_inputs,
      tool_recommendations,
      limitations,
      expected_outputs,
      sources_evidence,
      status
    }
  };
}
