// M7.13 protein capabilities in the EXISTING assistant tool loop.
//
// These are Worker-side executors for the four registry tools. They are not a
// second chatbot and do not replace 9Router. Route B is never auto-submitted
// from chat: it requires the explicit protein page action and a configured
// server-side INTERPROSCAN_EMAIL.

import { getTool, validateParams } from "../ai/registry.js";
import { SQL, getDb, getRow, hashInput } from "../ai/_lib.js";
import {
  createProviderCache, normalizeAccession, parseProteinFasta, resolveAccession
} from "../protein/provider.js";
import { handleAnnotate, handleDomains, readStoredResultForModel } from "../protein/workflow.js";

import {
  authorizeStoredResultAccess, isTrustedToolContext
} from "./_tool-security.js";
import { sanitizeForModel } from "./_model-minimize.js";
import { buildProteinValidationVisualization, buildProteinAnnotationVisualization } from "./_visualizations.js";

export const PROTEIN_ASSISTANT_TOOL_IDS = Object.freeze([
  "protein.validate", "protein.annotate", "protein.get_result", "protein.get_domain_details"
]);

const PROTEIN_TOOL_SOURCE = "registry:WORKER_TOOLS (implementation: functions/api/protein/*)";

/**
 * Return genuine integrated InterPro entry accessions from a minimized stored
 * result. Member-signature accessions remain distinct and are not relabelled.
 */
export function getIntegratedEntryAccessions(result) {
  const proteins = Array.isArray(result?.proteins) ? result.proteins : [];
  const accessions = proteins.flatMap((protein) =>
    Array.isArray(protein?.annotation?.entries) ? protein.annotation.entries : []
  ).map((entry) => typeof entry?.accession === "string" ? entry.accession.trim().toUpperCase() : "")
    .filter((accession) => /^IPR\\d{6,8}$/.test(accession));
  return [...new Set(accessions)].sort().slice(0, 8);
}

function safeMessage(value, fallback) {
  return typeof value === "string" && value ? value.slice(0, 500) : fallback;
}

function mergedParameters(tool) {
  const params = tool.params_schema ?? {};
  const inputs = tool.input_schema ?? {};
  return {
    type: "object",
    additionalProperties: false,
    required: [...new Set([...(params.required ?? []), ...(inputs.required ?? [])])],
    properties: { ...(params.properties ?? {}), ...(inputs.properties ?? {}) }
  };
}

export function getProteinToolDefinitions() {
  const definitions = [];
  for (const id of PROTEIN_ASSISTANT_TOOL_IDS) {
    const tool = getTool(id);
    if (!tool) continue; // registry drift: never fabricate a definition
    definitions.push({
      type: "function",
      function: { name: tool.id, description: tool.description, parameters: mergedParameters(tool) }
    });
  }
  return definitions;
}

function validateArguments(tool, args) {
  const schema = mergedParameters(tool);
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

function refusal(name, code, message) {
  return {
    ok: false, tool_id: name, execution_state: "refused",
    error: { code, message }
  };
}

function requestFrom(payload, path) {
  return new Request(`https://worker.internal${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
}

async function envelope(tool, output, details = {}) {
  const serialized = JSON.stringify(output);
  return {
    ok: true,
    tool_id: tool.id,
    tool_version: tool.version,
    execution_location: "worker",
    execution_state: "completed",
    evidence: "actual tool output",
    limitations: [...(tool.limitations ?? [])],
    source: PROTEIN_TOOL_SOURCE,
    checksum: await hashInput(serialized),
    provenance: {
      tool_id: tool.id, tool_version: tool.version, backend: tool.backend ?? "worker",
      basis: details.basis ?? "stored_or_source_reported_evidence", route_label: details.route_label ?? null,
      evidence_only: true
    },
    output,
    result_card: {
      title: tool.name, tool_id: tool.id, status: details.status ?? "ok",
      summary: details.summary ?? "Worker-computed protein evidence; no value was inferred by chat.",
      evidence: "actual tool output", execution_location: "worker",
      ...(details.visualization ? { visualization: details.visualization } : {})
    }
  };
}

/**
 * Execute one allowlisted protein tool. `deps` is injectable for offline tests;
 * production supplies { env, fetch }.
 */
export async function executeProteinTool(name, args, deps = {}) {
  if (!PROTEIN_ASSISTANT_TOOL_IDS.includes(name)) {
    return refusal(name, "unknown_tool", "Unknown protein tool. No function was executed.");
  }
  const tool = getTool(name);
  if (!tool) return refusal(name, "tool_unavailable", "The tool manifest is unavailable; nothing was executed.");
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return refusal(name, "invalid_arguments", "Tool arguments must be an object.");
  }
  // validateParams checks params_schema only; input_schema fields (FASTA,
  // accession, objective) are checked by validateArguments below.
  const declaredParams = Object.fromEntries(Object.entries(args)
    .filter(([key]) => Object.hasOwn(tool.params_schema?.properties ?? {}, key)));
  const paramsCheck = validateParams(name, declaredParams);
  if (!paramsCheck.valid) return refusal(name, "invalid_arguments", paramsCheck.error);
  const argsCheck = validateArguments(tool, args);
  if (!argsCheck.valid) return refusal(name, "invalid_arguments", argsCheck.error);
  const env = deps.env ?? {};
  const ctx = { fetch: deps.fetch ?? env.FETCH_IMPL ?? globalThis.fetch };

  try {
    if (name === "protein.validate") {
      if (args.mode === "accession") {
        if (!normalizeAccession(args.accession)) return refusal(name, "invalid_arguments", "A valid accession is required.");
        const resolved = await resolveAccession(args.accession, { ctx, cache: createProviderCache() });
        return envelope(tool, { validation: { valid: true, mode: "accession", record: resolved.record,
          uniprot: resolved.uniprot, interpro_metadata_present: Boolean(resolved.interpro_metadata) } },
        { basis: "uniprot_rest_record", summary: `Validated ${resolved.accession}; length ${resolved.record.length}.`,
          visualization: buildProteinValidationVisualization([{ id: resolved.accession, length: resolved.record.length }]) });
      }
      const parsed = parseProteinFasta(args.fasta_text);
      return envelope(tool, { validation: { valid: parsed.valid, mode: parsed.mode,
        records: parsed.records.map((record) => ({ id: record.id, length: record.length,
          md5: record.md5, ambiguous: record.ambiguous })), errors: parsed.errors } },
      { basis: "local_protein_validator", status: parsed.valid ? "ok" : "invalid",
        summary: `${parsed.records.length} record(s); ${parsed.errors.length} error(s).`,
        visualization: buildProteinValidationVisualization(parsed.records) });
    }

    if (name === "protein.annotate") {
      // Chat may request READ-ONLY precomputed evidence only; executed jobs
      // always require the explicit UI action and a configured contact email.
      if (args.route === "iprscan6") {
        return refusal(name, "route_b_requires_explicit_ui_action",
          "Executed InterProScan 6 jobs are never submitted from chat. Use the Protein annotation page.");
      }
      // Owner comes ONLY from the server-created verified context, never from
      // model-generated arguments. It is persisted with the run so its genuine
      // result is later readable by that same verified researcher.
      const verifiedContext = isTrustedToolContext(deps.context)
        && deps.context.principalKind === "human" && /^usr_/.test(deps.context.owner)
        ? deps.context : null;
      const response = await handleAnnotate(requestFrom({ ...args, route: "precomputed" },
        "/api/ai/workflows/protein/annotate"), env, {
        fetchImpl: ctx.fetch,
        // A chat tool must NEVER receive a deduped stored result: that path
        // reads protein_runs.result_json by MD5 without an owner check.
        skipStoredDedupe: true,
        owner: verifiedContext?.owner ?? null,
        principalKind: verifiedContext?.principalKind ?? null
      });
      const body = await response.json();
      if (!response.ok) {
        // A workflow HTTP error is a failed tool, not a successful envelope
        // containing an unavailable/error result. Keep the status/code visible
        // to the caller so the model cannot mistake a rejected request for data.
        return {
          ok: false,
          tool_id: name,
          execution_location: "worker",
          execution_state: "error",
          error: {
            code: safeMessage(body?.error_code, "protein_annotation_unavailable"),
            message: safeMessage(body?.error, `Protein annotation was unavailable (HTTP ${response.status}).`)
          }
        };
      }
      const safeBody = sanitizeForModel(body);
      // D5 model-facing minimization: raw provider payloads, raw FASTA input,
      // storage refs, owner and tokens are never forwarded to the model.
      return envelope(tool, { result: { status: response.status, body: safeBody } }, {
        basis: "precomputed_matches_api", route_label: body?.route_label ?? null,
        status: response.ok ? "ok" : "error",
        summary: response.ok
          ? `Persisted a protein run record (write side-effect in AI D1): ${body?.run_id ?? "unknown"} ` +
            `with ${(body?.proteins ?? []).length} protein(s). No executed job was submitted.`
          : `Annotation unavailable: ${body?.error ?? `HTTP ${response.status}`}`,
        visualization: response.ok ? buildProteinAnnotationVisualization(safeBody) : null
      });
    }

    const runId = String(args.run_id ?? "");
    if (!/^job_[0-9a-f]{16}$/.test(runId)) return refusal(name, "invalid_arguments", "run_id must be a genuine job_ id.");
    // Independent tool-level gate: authoritative protein run ownership is
    // resolved from the stored job/plan/dataset relations, then compared with
    // the verified session owner. Only after `allowed` may a result be read.
    const access = await authorizeStoredResultAccess({
      context: deps.context, kind: "protein", runId
    });
    if (access.error) return refusal(name, access.error.code, access.error.message);
    // Read from the SAME server-created env that authorized the run; a caller
    // cannot swap in a different D1 binding at invocation time.
    const readEnv = deps.context?.env ?? env;
    const db = getDb(readEnv);
    if (!db) return refusal(name, "database_unavailable", "No stored protein run can be read without the AI database binding.");
    if (name === "protein.get_result") {
      const row = await getRow(db, SQL.getProteinRunByPublicId, [runId]);
      // D5 model-facing minimization AFTER ownership is verified above:
      // readStoredResultForModel wraps readStoredResult + sanitizeForModel;
      // strip input.fasta_text/fasta_text, raw_provider_response, storage_ref,
      // provider URLs with credentials, tokens, owner, private refs; cap size;
      // keep bounded scalars + provenance ids + route/status + annotation
      // summary. The stored row for human/export reads is unchanged.
      const result = readStoredResultForModel(row);
      const entryAccessions = getIntegratedEntryAccessions(result);
      const entrySummary = entryAccessions.length
        ? ` Integrated InterPro entry accessions from stored evidence: ${entryAccessions.join(", ")}.`
        : " No integrated InterPro entry accession was reported; member signatures remain separate.";
      return envelope(tool, { result: result ?? null,
        reason: result ? null : "No stored result is present; no values were reconstructed." },
      { basis: "stored_protein_run", route_label: result?.route_label ?? null,
        status: result ? "ok" : "unavailable",
        summary: result ? `Stored ${result.route_label} result read from run ${runId}.${entrySummary}` : "No stored result for this run.",
        visualization: result ? buildProteinAnnotationVisualization(result) : null });
    }
    const response = await handleDomains(new Request(
      `https://worker.internal/api/ai/workflows/protein/domains?run_id=${encodeURIComponent(runId)}&accession=${encodeURIComponent(args.accession)}`,
      { method: "GET" }), readEnv);
    const body = await response.json();
    return envelope(tool, { details: response.ok ? body : null,
      reason: response.ok ? null : (body?.error ?? `HTTP ${response.status}`) },
    { basis: "stored_protein_run", status: response.ok ? "ok" : "unavailable",
      summary: response.ok ? `Stored details for ${args.accession}.` : `No stored feature for ${args.accession}.` });
  } catch (error) {
    return {
      ok: false, tool_id: name, execution_state: "error",
      error: { code: "tool_execution_failed", message: safeMessage(error?.message, "The protein tool could not complete.") }
    };
  }
}

export { getTool, validateParams };
