// M7.14 microbiome capabilities in the EXISTING assistant tool loop.
// No second chatbot and no replacement of 9Router. Chat may validate inputs,
// review the live-discovered plan and read stored results; an executed Galaxy
// workflow is submitted only from the Microbiome page approval gate.

import { getTool, validateParams } from "../ai/registry.js";
import { SQL, getDb, getRow, hashInput, parseJson } from "../ai/_lib.js";
import { handlePlan } from "../ai/workflows/microbiome/engine.js";
import { authorizeStoredResultAccess } from "./_tool-security.js";
import { sanitizeForModel, stripExportContent } from "./_model-minimize.js";
import { buildMicrobiomeResultVisualization } from "./_visualizations.js";

export const MICROBIOME_ASSISTANT_TOOL_IDS = Object.freeze([
  "microbiome.validate", "microbiome.annotate", "microbiome.run", "microbiome.get_result"
]);

const SOURCE = "registry:WORKER_TOOLS (implementation: functions/api/ai/workflows/microbiome/*)";

function message(value, fallback) {
  return typeof value === "string" && value ? value.slice(0, 500) : fallback;
}

/**
 * Compact model-facing projection for a stored microbiome result.
 *
 * The browser visualization is built separately from the minimized stored
 * result and remains chart-ready. The model receives only the fields needed
 * for a bounded explanation: observed counts, diversity sample summaries,
 * distance metric, PCoA axis variances, taxonomy assignment count and
 * integrity flags. Full coordinates, distance matrices, taxonomy maps,
 * per-feature observations and exports are not sent back to 9Router.
 */
export function buildMicrobiomeModelSummary(result) {
  if (!result || typeof result !== "object") return null;
  const alphaSamples = Array.isArray(result.alpha?.samples) ? result.alpha.samples : [];
  const betaSamples = Array.isArray(result.beta?.samples) ? result.beta.samples : [];
  const axes = Array.isArray(result.pcoa?.axes)
    ? result.pcoa.axes.filter((axis) => typeof axis === "string").slice(0, 3) : [];
  const storedVariance = result.pcoa?.variance_explained ?? {};
  const variance = Object.fromEntries(axes
    .filter((axis) => Number.isFinite(storedVariance[axis]))
    .map((axis) => [axis, storedVariance[axis]]));
  const byFeature = result.taxonomy?.by_feature;
  const taxonomyAssignments = byFeature && typeof byFeature === "object" && !Array.isArray(byFeature)
    ? Object.keys(byFeature).length : null;
  const alphaValues = alphaSamples.slice(0, 6).filter((sample) =>
    sample && typeof sample.sample_id === "string" && Number.isFinite(sample.shannon))
    .map((sample) => ({ sample_id: sample.sample_id.slice(0, 72), shannon: sample.shannon }));
  const integrity = result.integrity ?? {};
  return {
    run_id: typeof result.run_id === "string" ? result.run_id : null,
    status: typeof result.status === "string" ? result.status
      : (typeof result.state === "string" ? result.state : null),
    is_demo: result.is_demo === true,
    execution_mode: typeof result.execution_mode === "string" ? result.execution_mode : null,
    source: "stored_result",
    new_execution: false,
    asv: {
      feature_count: Number.isFinite(result.asv?.feature_count) ? result.asv.feature_count : null,
      sample_count: Number.isFinite(result.asv?.sample_count) ? result.asv.sample_count : null,
      total_assignable_reads: Number.isFinite(result.asv?.total_assignable_reads)
        ? result.asv.total_assignable_reads : null
    },
    alpha: { metric: "Shannon", sample_count: alphaSamples.length, sample_values: alphaValues },
    beta: {
      metric: typeof result.beta?.metric === "string" ? result.beta.metric : null,
      sample_count: betaSamples.length
    },
    pcoa: { axes, variance_explained: variance },
    taxonomy: { assignment_count: taxonomyAssignments },
    integrity: {
      valid: integrity.valid === true,
      error_count: Array.isArray(integrity.errors) ? integrity.errors.length : null,
      warning_count: Array.isArray(integrity.warnings) ? integrity.warnings.length : null
    },
    limitations: (Array.isArray(result.limitations) ? result.limitations : [])
      .filter((item) => typeof item === "string").slice(0, 6).map((item) => item.slice(0, 200))
  };
}

function parameters(tool) {
  return {
    type: "object", additionalProperties: false,
    required: [...new Set([...(tool.params_schema?.required ?? []), ...(tool.input_schema?.required ?? [])])],
    properties: { ...(tool.params_schema?.properties ?? {}), ...(tool.input_schema?.properties ?? {}) }
  };
}

export function getMicrobiomeToolDefinitions() {
  const definitions = [];
  for (const id of MICROBIOME_ASSISTANT_TOOL_IDS) {
    const tool = getTool(id);
    if (!tool) continue;
    definitions.push({ type: "function", function: { name: tool.id,
      description: tool.description, parameters: parameters(tool) } });
  }
  return definitions;
}

function refusal(name, code, text) {
  return { ok: false, tool_id: name, execution_state: "refused", error: { code, message: text } };
}

function validateArgs(tool, args) {
  const schema = parameters(tool);
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(schema.properties, key)) return { valid: false, error: `Unsupported argument: ${key}` };
  }
  for (const key of schema.required) {
    if (!Object.hasOwn(args, key)) return { valid: false, error: `Missing required argument: ${key}` };
  }
  for (const [key, value] of Object.entries(args)) {
    const rule = schema.properties[key] ?? {};
    if (rule.type === "string" && typeof value !== "string") return { valid: false, error: `${key} must be a string.` };
    if (typeof rule.maxLength === "number" && typeof value === "string" && value.length > rule.maxLength) {
      return { valid: false, error: `${key} exceeds the declared ${rule.maxLength} character limit.` };
    }
  }
  return { valid: true, error: null };
}

async function envelope(tool, output, details = {}) {
  return {
    ok: true, tool_id: tool.id, tool_version: tool.version,
    execution_location: "worker", execution_state: "completed",
    evidence: "actual tool output", limitations: [...(tool.limitations ?? [])],
    source: SOURCE, checksum: await hashInput(JSON.stringify(output)),
    provenance: { tool_id: tool.id, tool_version: tool.version, backend: tool.backend ?? "worker",
      basis: details.basis ?? "stored_or_reviewed_evidence", evidence_only: true },
    output,
    result_card: { title: tool.name, tool_id: tool.id, status: details.status ?? "ok",
      summary: details.summary ?? "Worker-reviewed microbiome evidence; no value was inferred by chat.",
      evidence: "actual tool output", execution_location: "worker",
      ...(details.visualization ? { visualization: details.visualization } : {}) }
  };
}

export async function executeMicrobiomeTool(name, args, deps = {}) {
  if (!MICROBIOME_ASSISTANT_TOOL_IDS.includes(name)) {
    return refusal(name, "unknown_tool", "Unknown microbiome tool. No function was executed.");
  }
  const tool = getTool(name);
  if (!tool) return refusal(name, "tool_unavailable", "The tool manifest is unavailable; nothing was executed.");
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return refusal(name, "invalid_arguments", "Tool arguments must be an object.");
  }
  const declared = Object.fromEntries(Object.entries(args)
    .filter(([key]) => Object.hasOwn(tool.params_schema?.properties ?? {}, key)));
  const paramsCheck = validateParams(name, declared);
  if (!paramsCheck.valid) return refusal(name, "invalid_arguments", paramsCheck.error);
  const argsCheck = validateArgs(tool, args);
  if (!argsCheck.valid) return refusal(name, "invalid_arguments", argsCheck.error);
  const env = deps.env ?? {};
  const ctx = { fetch: deps.fetch ?? env.FETCH_IMPL ?? globalThis.fetch };
  try {
    if (name === "microbiome.get_result") {
      if (!/^job_[0-9a-f]{16}$/.test(String(args.run_id ?? ""))) {
        return refusal(name, "invalid_arguments", "run_id must be a genuine job_ id.");
      }
      // Ownership is checked BEFORE any result-table read. The context comes
      // from the verified chat session, never from model-generated arguments.
      const access = await authorizeStoredResultAccess({
        context: deps.context, kind: "microbiome", runId: args.run_id
      });
      if (access.error) return refusal(name, access.error.code, access.error.message);
      // Use the SAME server-created env that authorized the read; a caller can
      // never swap in a different D1 binding at tool-invocation time.
      const db = getDb(deps.context?.env ?? env);
      if (!db) return refusal(name, "database_unavailable", "No stored result can be read without the AI database binding.");
      const row = await getRow(db, SQL.getMicrobiomeRunByPublicId, [args.run_id]);
      const result = parseJson(row?.result_json);
      // D5 model-facing minimization AFTER ownership is verified above. Strip
      // raw input.metadata_text/reads_text/barcodes_text + metadata_text/fasta,
      // Galaxy storage_ref + `galaxy:` refs, tokens, owner, raw uploaded bytes,
      // raw export content; cap size; keep run_id, status, bounded scalars,
      // taxonomy/diversity/ordination summaries, provenance ids, is_demo,
      // execution_mode. The stored row for human/export reads is unchanged.
      const reason = result ? null
        : (row ? "This run has no stored result yet; no values were reconstructed." : "No such microbiome run is stored.");
      let modelResult = null;
      if (result) {
        modelResult = sanitizeForModel({ ...result, state: row.state ?? null });
        if (Object.hasOwn(result, "exports")) modelResult.exports = stripExportContent(result.exports);
        // Never forward stored ownership/private/storage markers to the model.
        delete modelResult.owner;
        delete modelResult.private;
        delete modelResult.storage_ref;
        // `is_demo` is reported honestly from authorization + stored row.
        modelResult.is_demo = result.is_demo === true || access.demo === true;
        // `execution_mode` (real/mock) is preserved when stored; nothing invented.
      }
      const publicDemo = modelResult?.is_demo === true;
      const modelSummary = modelResult ? buildMicrobiomeModelSummary(modelResult) : null;
      return envelope(tool, { result: modelSummary, reason },
        { basis: publicDemo ? "allowlisted_public_demo_stored_microbiome_run" : "owner_authorized_stored_microbiome_run",
          status: result ? "ok" : "unavailable",
          summary: result
            ? (publicDemo
              ? `Allowlisted public demo result ${args.run_id} read from AI D1; stored output only, no new execution.`
              : `Owner-authorized stored microbiome result ${args.run_id} read from AI D1.`)
            : (reason ?? "No stored result."),
          visualization: modelResult ? buildMicrobiomeResultVisualization(modelResult) : null });
    }
    if ((name === "microbiome.annotate" || name === "microbiome.run") && args.action === "run") {
      return refusal(name, "submission_requires_approval_gate",
        "Chat never submits a Galaxy workflow. Review the plan here, then open the Microbiome page and approve it explicitly.");
    }
    const request = new Request("https://worker.internal/api/ai/workflows/microbiome/plan", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(args)
    });
    const response = await handlePlan(request, env, { fetchImpl: ctx.fetch });
    const body = await response.json();
    const output = name === "microbiome.validate"
      ? { validation: body.validation ?? null, input: body.input ?? null, qc: body.qc ?? null,
        params: body.params ?? null, error: body.error ?? null }
      : { result: { status: response.status, body } };
    return envelope(tool, output, {
      basis: name === "microbiome.validate" ? "local_and_live_schema_validator" : "live_discovered_workflow_plan",
      status: response.ok ? "ok" : "unavailable",
      summary: response.ok
        ? `Reviewed ${body.input?.sample_count ?? 0} sample(s); trim-left ${body.params?.trim_left ?? "?"}, ` +
          `trunc-len ${body.params?.trunc_len ?? "?"}. No workflow was submitted.`
        : `Plan unavailable: ${body?.error ?? `HTTP ${response.status}`}`
    });
  } catch (error) {
    return { ok: false, tool_id: name, execution_state: "error",
      error: { code: "tool_execution_failed", message: message(error?.message, "The microbiome tool could not complete.") } };
  }
}

export { getTool, validateParams };
