// One-time, same-tab handoff from Workbench to AI Workspace.
// Only bounded metadata and advisory text are transferred: never sequence bytes,
// credentials, approval state or executable authority.
export const WORKBENCH_AI_HANDOFF_KEY = "smartbio.workbench-ai-handoff.v1";
export const WORKBENCH_AI_HANDOFF_TTL_MS = 10 * 60 * 1000;
const PROJECT_RE = /^proj_[0-9a-f]{16}$/;
const DATASET_RE = /^ds_[0-9a-f]{16}$/;

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const textValue = (value, max) => typeof value === "string" ? value.trim().slice(0, max) : "";
function textList(value, count = 8, max = 240) {
  return Array.isArray(value) ? value.slice(0, count).map((item) => textValue(item, max)).filter(Boolean) : [];
}
function scalarMap(value) {
  if (!isObject(value)) return {};
  const result = {};
  for (const [key, item] of Object.entries(value).slice(0, 12)) {
    if (!/^[A-Za-z0-9_.-]{1,80}$/.test(key)) continue;
    if (item === null || typeof item === "boolean") result[key] = item;
    else if (typeof item === "string" && item.length <= 240) result[key] = item;
    else if (typeof item === "number" && Number.isFinite(item)) result[key] = item;
  }
  return result;
}
function generatedSteps(value) {
  return Array.isArray(value) ? value.slice(0, 6).filter(isObject).map((step) => ({
    toolId: textValue(step.tool_id, 120),
    rationale: textValue(step.rationale, 600),
    dataRequired: textValue(step.data_required, 600),
    params: scalarMap(step.params),
    expectedOutputs: textList(step.expected_outputs, 6),
    missingPrerequisites: textList(step.missing_prerequisites, 6),
    limitations: textList(step.limitations, 6)
  })).filter((step) => step.toolId || step.rationale || step.dataRequired) : [];
}
function appSteps(value) {
  return Array.isArray(value) ? value.slice(0, 6).filter(isObject).map((step) => ({
    toolId: textValue(step.tool_id, 120),
    status: textValue(step.status, 80),
    catalogAvailability: textValue(step.catalog_availability, 80),
    available: step.available === true,
    externalEgress: step.external_egress === true,
    consentRequired: step.consent_required === true,
    params: scalarMap(step.params),
    missingPrerequisites: textList(step.missing_prerequisites, 6)
  })).filter((step) => step.toolId) : [];
}
function sanitizeEnvelope(value) {
  if (!isObject(value) || value.kind !== "sbio-workbench-ai-handoff" || value.version !== 1) return null;
  if (!PROJECT_RE.test(String(value.projectId ?? ""))) return null;
  const datasetId = value.datasetId == null ? null : String(value.datasetId);
  if (datasetId !== null && !DATASET_RE.test(datasetId)) return null;
  const question = textValue(value.question, 2000);
  const createdAt = Number(value.createdAt);
  const expiresAt = Number(value.expiresAt);
  if (!question || !Number.isSafeInteger(createdAt) || !Number.isSafeInteger(expiresAt)
      || expiresAt <= createdAt || expiresAt - createdAt > WORKBENCH_AI_HANDOFF_TTL_MS) return null;
  const provenance = isObject(value.provenance) ? value.provenance : {};
  const recommendation = isObject(value.recommendation) ? value.recommendation : {};
  const catalog = isObject(value.catalog) ? value.catalog : {};
  const dataset = isObject(value.dataset) ? value.dataset : {};
  const tools = Array.isArray(recommendation.toolRecommendations)
    ? recommendation.toolRecommendations.slice(0, 6).filter(isObject).map((item) => ({
      toolId: textValue(item.toolId, 120), why: textValue(item.why, 600)
    })).filter((item) => item.toolId || item.why) : [];
  return {
    kind: "sbio-workbench-ai-handoff", version: 1, createdAt, expiresAt,
    projectId: value.projectId, datasetId, question,
    dataset: datasetId ? {
      filename: textValue(dataset.filename, 180),
      sizeBytes: Number.isSafeInteger(Number(dataset.sizeBytes)) && Number(dataset.sizeBytes) > 0
        ? Number(dataset.sizeBytes) : null,
      fileFormat: textValue(dataset.fileFormat, 24).toLowerCase()
    } : null,
    provenance: {
      provider: textValue(provenance.provider, 100),
      model: textValue(provenance.model, 120),
      generatedAt: textValue(provenance.generatedAt, 60),
      evidenceStatus: "unverified"
    },
    recommendation: {
      explanation: textValue(recommendation.explanation, 2000),
      proposedSteps: generatedSteps(recommendation.proposedSteps),
      toolRecommendations: tools,
      requiredInputs: textList(recommendation.requiredInputs, 8),
      expectedOutputs: textList(recommendation.expectedOutputs, 8),
      limitations: textList(recommendation.limitations, 8)
    },
    catalog: {
      version: textValue(catalog.version, 80),
      status: textValue(catalog.status, 80),
      objective: textValue(catalog.objective, 400),
      steps: appSteps(catalog.steps)
    }
  };
}

export function createWorkbenchAiHandoff({
  projectId, datasetId = null, dataset = null, question, body, createdAt = Date.now()
} = {}) {
  if (!PROJECT_RE.test(String(projectId ?? ""))) return null;
  if (datasetId !== null && !DATASET_RE.test(String(datasetId ?? ""))) return null;
  if (!Number.isSafeInteger(createdAt)) return null;
  const cleanQuestion = textValue(question, 2000);
  const generated = body?.generated;
  const app = body?.app_state;
  if (!cleanQuestion || body?.available !== true || !isObject(generated)
      || generated.by !== "model" || generated.test_double !== false
      || app?.validation?.valid !== true || app?.execution?.submitted !== false
      || !isObject(app?.plan)) return null;
  return sanitizeEnvelope({
    kind: "sbio-workbench-ai-handoff", version: 1, createdAt,
    expiresAt: createdAt + WORKBENCH_AI_HANDOFF_TTL_MS,
    projectId, datasetId, question: cleanQuestion,
    dataset: dataset && isObject(dataset) ? dataset : null,
    provenance: {
      provider: generated.provider, model: generated.model, generatedAt: generated.generated_at
    },
    recommendation: {
      explanation: generated.explanation,
      proposedSteps: generated.proposed_steps,
      toolRecommendations: generated.tool_recommendations,
      requiredInputs: generated.required_inputs,
      expectedOutputs: generated.expected_outputs,
      limitations: generated.limitations
    },
    catalog: {
      version: app.catalog_version, status: app.plan.status,
      objective: app.plan.objective, steps: app.plan.steps
    }
  });
}

/** Consume once, only on a matching project/dataset destination URL. */
export function consumeWorkbenchAiHandoff({
  storage = globalThis.sessionStorage,
  search = globalThis.location?.search ?? "",
  now = Date.now()
} = {}) {
  let raw;
  try {
    raw = storage?.getItem(WORKBENCH_AI_HANDOFF_KEY) ?? null;
    if (raw !== null) storage.removeItem(WORKBENCH_AI_HANDOFF_KEY);
  } catch { return null; }
  if (typeof raw !== "string" || !raw || !Number.isSafeInteger(now)) return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  const handoff = sanitizeEnvelope(parsed);
  if (!handoff || handoff.createdAt > now + 30000 || handoff.expiresAt < now) return null;
  let params;
  try { params = new URLSearchParams(search); } catch { return null; }
  if (params.get("project") !== handoff.projectId) return null;
  if (handoff.datasetId) {
    if (params.get("dataset") !== handoff.datasetId) return null;
  } else if (params.has("dataset")) return null;
  return handoff;
}
