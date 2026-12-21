// Runtime view of the real site capability registry. Callable ids are derived
// from the current Worker function definitions, never inferred from descriptions.
import { listCatalog, TOOL_CATALOG_VERSION } from "../../../providers/tools/registry.js";
import { createExternalRegistry } from "../../../providers/external/index.js";
import { getAssistantToolDefinitions } from "./tools.js";

const clean = (value, cap = 200) => typeof value === "string"
  ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, cap) : "";
const required = (schema) => Array.isArray(schema?.required)
  ? schema.required.slice(0, 8).map((value) => clean(value, 80)) : [];

function executionMode(entry, callable) {
  if (callable.has(entry.id)) return "worker_chat";
  if (entry.available !== true) return "unavailable";
  if (entry.availability === "partial" || entry.production_ready === false) return "partial";
  if (entry.kind === "workflow" || (entry.external_destinations ?? []).length > 0) return "approval_handoff";
  return "tool_page";
}

export function buildAssistantCatalogPayload({ catalog = listCatalog(), definitions = getAssistantToolDefinitions(), env = {} } = {}) {
  const callable = new Set(definitions.map((item) => item?.function?.name).filter((value) => typeof value === "string"));
  return {
    catalog_version: TOOL_CATALOG_VERSION,
    chat_tool_ids: [...callable].sort(),
    external_services: createExternalRegistry(env ?? {}).manifest(),
    tools: (Array.isArray(catalog) ? catalog : []).map((entry) => ({
      id: clean(entry?.id, 120),
      kind: entry?.kind === "workflow" ? "workflow" : "tool",
      scientific_purpose: clean(entry?.scientific_purpose ?? entry?.description, 240),
      availability: clean(entry?.availability, 40) || "unspecified",
      available: entry?.available === true,
      production_ready: typeof entry?.production_ready === "boolean" ? entry.production_ready : null,
      chat_execution: executionMode(entry ?? {}, callable),
      required_inputs: required(entry?.input_schema),
      required_parameters: required(entry?.params_schema),
      entry_point: {
        label: clean(entry?.entry_point?.label, 100),
        href: clean(entry?.entry_point?.href, 160)
      },
      limitation: clean(Array.isArray(entry?.limitations) ? entry.limitations[0] : "", 220)
    })).filter((entry) => entry.id)
  };
}

export function buildAssistantCapabilityContext(env = {}) {
  const payload = buildAssistantCatalogPayload({ env });
  return [
    "LIVE SITE CAPABILITY CATALOG — generated from the current Smart Bioinformatics AI registry.",
    "Only chat_tool_ids are callable in this request. worker_chat means the exact function is available; approval_handoff means use the existing workflow approval/consent flow; tool_page means use the dedicated page or local-agent flow; partial means not fully verified/production-ready; unavailable means do not offer execution. external_services lists public external scientific services and their honest availability; an external tool marked available=false must not be claimed to work.",
    "Never claim a workflow handoff, partial feature or external tool was executed in chat. The function definitions in this request, not this catalog, define callable functions.",
    "CATALOG JSON: " + JSON.stringify(payload)
  ].join("\n\n");
}
