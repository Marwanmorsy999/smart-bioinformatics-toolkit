/* Parse only user-visible assistant text and safe activity metadata from SSE.
 *
 * Upstream OpenAI-compatible chunks are relayed verbatim. Tool and provider
 * events are structured control-plane data: expose only bounded, allowlisted
 * fields so researchers can see what the Worker actually did without ever
 * rendering raw JSON, credentials, or arbitrary provider payloads.
 */

function safeText(value, max = 240) {
  if (typeof value !== "string") return "";
  return value.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, max);
}

function safeErrorMessage(value) {
  return safeText(value, 300) || "The model provider returned an error.";
}

function finiteNumber(value, limit = 1e15) {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= limit;
}

function safeLocalHref(value) {
  return typeof value === "string" && /^[a-z0-9][a-z0-9./#_-]{0,159}$/i.test(value)
    && !value.includes("..") && !value.includes(":") ? value : "";
}

function sanitizeArtifacts(input) {
  if (!Array.isArray(input)) return [];
  const textTypes = new Set(["text/csv", "text/tab-separated-values", "text/plain", "text/markdown", "text/xml", "application/json"]);
  const binaryTypes = new Set([
    "application/pdf", "application/zip", "application/octet-stream",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "image/png", "image/jpeg", "image/webp", "image/gif"
  ]);
  let remaining = 2 * 1024 * 1024;
  const output = [];
  for (const item of input.slice(0, 5)) {
    if (!item || typeof item !== "object" || typeof item.content !== "string" || !item.content
        || item.content.length > remaining || item.content.length > 2 * 1024 * 1024) continue;
    const encoding = item.encoding === "base64" ? "base64" : "utf8";
    const mime = typeof item.mime_type === "string" && (textTypes.has(item.mime_type) || binaryTypes.has(item.mime_type))
      ? item.mime_type : "text/plain";
    if (encoding === "base64"
        && (!binaryTypes.has(mime) || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(item.content))) continue;
    if (encoding === "utf8" && !textTypes.has(mime)) continue;
    const filename = safeText(item.filename, 100).replace(/[^A-Za-z0-9._-]+/g, "_") || "result.txt";
    output.push({
      name: safeText(item.name, 100) || "Analysis output",
      filename,
      mime_type: mime,
      encoding,
      size: Number.isSafeInteger(item.size) && item.size >= 0 ? item.size : item.content.length,
      content: item.content
    });
    remaining -= item.content.length;
  }
  return output;
}
function sanitizeLinks(input) {
  if (!Array.isArray(input)) return [];
  return input.slice(0, 4).flatMap((item) => {
    const href = safeLocalHref(item?.href);
    if (!href) return [];
    return [{ label: safeText(item.label, 100) || "Open tool page", href,
      kind: item.kind === "workflow_page" ? "workflow_page" : "tool_page" }];
  });
}

function safeExternalHref(value) {
  return typeof value === "string" && /^https:\/\/[^\s"'<>]+$/i.test(value) ? value.slice(0, 1000) : "";
}

function sanitizeExternalResultCard(input, eventToolId) {
  const kinds = new Set([
    "literature", "protein_record", "interpro_entries", "structure", "entrez",
    "consent_disclosure", "alignment_job", "alignment_status", "alignment_result", "external",
    "blast_parse", "taxonomy_verdicts"
  ]);
  if (!input || typeof input !== "object" || Array.isArray(input) || !kinds.has(input.kind)) return null;
  const toolId = safeText(input.tool_id, 120);
  if (toolId && toolId !== eventToolId) return null;
  const card = {
    kind: input.kind,
    title: safeText(input.title, 120),
    tool_id: toolId || eventToolId,
    service: safeText(input.service, 60),
    status: safeText(input.status, 40),
    summary: safeText(input.summary, 600)
  };
  if (finiteNumber(input.total_matches, 1e12)) card.total_matches = input.total_matches;
  if (Array.isArray(input.citations)) {
    card.citations = input.citations.slice(0, 20).flatMap((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const citation = {};
      for (const key of ["id", "source", "pmid", "pmcid", "doi", "title", "authors", "journal", "year"]) {
        if (typeof item[key] === "string" || typeof item[key] === "number") {
          citation[key] = safeText(String(item[key]), key === "title" ? 500 : key === "authors" ? 300 : 120);
        }
      }
      const url = safeExternalHref(item.url);
      if (url) citation.url = url;
      return Object.keys(citation).length ? [citation] : [];
    });
  }
  if (input.fields && typeof input.fields === "object" && !Array.isArray(input.fields)) {
    const fields = {};
    for (const [key, value] of Object.entries(input.fields).slice(0, 12)) {
      if (!/^[a-zA-Z0-9_ -]{1,80}$/.test(key)) continue;
      if (typeof value === "string") fields[key] = safeText(value, 500);
      else if (typeof value === "number" && Number.isFinite(value)) fields[key] = value;
      else if (typeof value === "boolean") fields[key] = value;
      else if (Array.isArray(value)) {
        fields[key] = value.slice(0, 20).filter((item) => ["string", "number"].includes(typeof item))
          .map((item) => typeof item === "string" ? safeText(item, 180) : item);
      }
    }
    if (Object.keys(fields).length) card.fields = fields;
  }
  if (Array.isArray(input.entries)) {
    card.entries = input.entries.slice(0, 30).flatMap((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const entry = {};
      for (const key of ["accession", "name", "type", "source_database"]) {
        if (typeof item[key] === "string") entry[key] = safeText(item[key], 180);
      }
      return Object.keys(entry).length ? [entry] : [];
    });
  }
  if (Array.isArray(input.summaries)) {
    const keys = ["title", "scientific_name", "accession", "uid", "journal", "organism", "rank", "pubdate", "year"];
    card.summaries = input.summaries.slice(0, 20).flatMap((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const summary = {};
      for (const key of keys) {
        if (typeof item[key] === "string" || typeof item[key] === "number") {
          summary[key] = safeText(String(item[key]), 240);
        }
      }
      return Object.keys(summary).length ? [summary] : [];
    });
  }
  if (Array.isArray(input.links)) {
    card.links = input.links.slice(0, 5).flatMap((value) => {
      const href = safeExternalHref(value);
      return href ? [href] : [];
    });
  }
  if (typeof input.note === "string") card.note = safeText(input.note, 500);
  if (typeof input.next_step === "string") card.next_step = safeText(input.next_step, 500);
  if (input.provenance && typeof input.provenance === "object" && !Array.isArray(input.provenance)) {
    const provenance = {};
    for (const key of ["service", "retrieved_at", "source"]) {
      if (typeof input.provenance[key] === "string") provenance[key] = safeText(input.provenance[key], 160);
    }
    const url = safeExternalHref(input.provenance.url);
    if (url) provenance.url = url;
    if (Object.keys(provenance).length) card.provenance = provenance;
  }
  return card;
}

function sanitizeHandoff(input, toolId) {
  const expected = {
    "workflow.16s-handoff": { page: "16s.html", key: "sbt-assistant-handoff-16s" },
    "workflow.phylo-handoff": { page: "phylo.html", key: "sbt-assistant-handoff-phylo" },
    "workflow.microbiome-handoff": { page: "microbiome.html", key: null },
    "workflow.protein-handoff": { page: "protein.html", key: "sbt-assistant-handoff-protein" }
  }[toolId];
  if (!expected || !input || input.page !== expected.page) return null;
  const handoff = { page: expected.page, label: safeText(input.label, 100) || "Continue workflow",
    storage_key: expected.key, destination: safeText(input.destination, 180),
    records: Number.isInteger(input.records) ? Math.max(0, Math.min(100, input.records)) : 0 };
  if (expected.key) {
    const payload = input.payload;
    if (!payload || typeof payload.fasta_text !== "string" || !payload.fasta_text.trim()
        || payload.fasta_text.length > 65536) return null;
    handoff.filename = safeText(payload.filename, 100).replace(/[^A-Za-z0-9._-]+/g, "_") || "input.fasta";
    handoff.payload = { filename: handoff.filename, fasta_text: payload.fasta_text };
  } else handoff.payload = null;
  return handoff;
}

const AGENT_STEP_IDS = new Set(["sequence_stats", "protein_check", "blast_16s", "taxonomy", "phylogeny", "protein_annotation"]);
const AGENT_STEP_STATES = new Set(["succeeded", "failed", "blocked", "waiting"]);
const textList = (value, count, limit) => (Array.isArray(value) ? value : [])
  .filter((item) => typeof item === "string" && item.trim()).slice(0, count).map((item) => safeText(item, limit));
const count = (value) => (Number.isInteger(value) && value >= 0 ? Math.min(value, 1000000) : 0);

// The agent's workflow plan. Only known steps, states and bounded text pass;
// the FASTA stays in this browser like every other workflow handoff.
function sanitizeAgentPlan(input) {
  if (!input || input.kind !== "agent_plan" || !/^agent_[0-9a-f]{16}$/.test(String(input.plan_id ?? ""))) return null;
  const steps = (Array.isArray(input.steps) ? input.steps : []).slice(0, 8)
    .filter((step) => step && AGENT_STEP_IDS.has(step.id) && AGENT_STEP_STATES.has(step.status))
    .map((step) => ({
      id: step.id, title: safeText(step.title, 120) || step.id, tool_id: safeText(step.tool_id, 80),
      input: safeText(step.input, 200), output: safeText(step.output, 200),
      runs_on: step.runs_on === "external" ? "external" : "platform",
      destination: safeText(step.destination, 120),
      depends_on: (Array.isArray(step.depends_on) ? step.depends_on : []).filter((id) => AGENT_STEP_IDS.has(id)).slice(0, 4),
      status: step.status, reason: safeText(step.reason, 400), summary: safeText(step.summary, 600)
    }));
  const source = input.input && typeof input.input === "object" ? input.input : null;
  const fasta = input.payload?.fasta_text;
  return {
    kind: "agent_plan", plan_id: input.plan_id, page: "research-assistant.html", label: "Workflow plan",
    filename: safeText(input.filename, 100).replace(/[^A-Za-z0-9._-]+/g, "_") || "input.fasta",
    input: source && ["dna", "protein"].includes(source.kind) ? {
      kind: source.kind, records: count(source.records), valid_records: count(source.valid_records),
      invalid_records: count(source.invalid_records), distinct: count(source.distinct), valid: source.valid === true
    } : null,
    tasks: textList(input.tasks, 6, 80),
    unsupported: textList(input.unsupported, 10, 80),
    unknown_tools: textList(input.unknown_tools, 5, 60),
    notes: textList(input.notes, 6, 400),
    destinations: textList(input.destinations, 4, 120),
    needs_approval: input.needs_approval === true,
    steps,
    payload: typeof fasta === "string" && fasta.trim() && fasta.length <= 65536
      ? { filename: safeText(input.payload.filename, 100) || "input.fasta", fasta_text: fasta } : null
  };
}

function sanitizeVisualization(input) {
  const kinds = ["sequence_profile", "protein_validation", "protein_annotation", "microbiome_result"];
  if (!input || typeof input !== "object" || !kinds.includes(input.kind)) return null;
  const metrics = (Array.isArray(input.metrics) ? input.metrics : []).slice(0, 4)
    .filter((item) => item && typeof item.label === "string" && finiteNumber(item.value))
    .map((item) => ({ label: safeText(item.label, 60), value: item.value, unit: safeText(item.unit, 18) }));
  const charts = [];
  for (const chart of (Array.isArray(input.charts) ? input.charts : []).slice(0, 4)) {
    if (!chart || typeof chart !== "object") continue;
    const title = safeText(chart.title, 100);
    if (!title) continue;
    if (chart.type === "bar" || chart.type === "donut") {
      const count = chart.type === "donut" ? 8 : 18;
      const data = (Array.isArray(chart.data) ? chart.data : []).slice(0, count)
        .filter((item) => item && typeof item.label === "string" && finiteNumber(item.value) && item.value >= 0)
        .map((item) => ({ label: safeText(item.label, 72), value: item.value }));
      if (data.length) charts.push({ type: chart.type, title, unit: safeText(chart.unit, 18), data });
    } else if (chart.type === "scatter") {
      const data = (Array.isArray(chart.data) ? chart.data : []).slice(0, 24)
        .filter((item) => item && typeof item.label === "string" && finiteNumber(item.x, 1e12) && finiteNumber(item.y, 1e12))
        .map((item) => ({ label: safeText(item.label, 72), x: item.x, y: item.y }));
      if (data.length) charts.push({ type: "scatter", title, x_label: safeText(chart.x_label, 100),
        y_label: safeText(chart.y_label, 100), data });
    } else if (chart.type === "heatmap") {
      const labels = (Array.isArray(chart.labels) ? chart.labels : []).slice(0, 12)
        .filter((value) => typeof value === "string").map((value) => safeText(value, 72));
      const matrix = (Array.isArray(chart.matrix) ? chart.matrix : []).slice(0, 12)
        .map((row) => Array.isArray(row) ? row.slice(0, 12) : []);
      const valid = labels.length > 1 && matrix.length === labels.length
        && matrix.every((row) => row.length === labels.length && row.every((value) => finiteNumber(value, 1) && value >= 0 && value <= 1));
      if (valid) charts.push({ type: "heatmap", title, labels, matrix, note: safeText(chart.note, 180) });
    }
  }
  if (!metrics.length && !charts.length) return null;
  return { version: 1, kind: input.kind, title: safeText(input.title, 100),
    subtitle: safeText(input.subtitle, 180), metrics, charts, note: safeText(input.note, 260) };
}

/**
 * @param {string} payload The joined SSE data field(s), excluding "data:".
 * @param {string} eventName The SSE event name ("message", "meta", "tool", "error").
 * @returns {{type:"ignore"|"done"|"text"|"error"|"meta"|"tool", text?:string, message?:string, meta?:object, tool?:object}}
 */
export function parseAssistantSsePayload(payload, eventName = "message") {
  const raw = typeof payload === "string" ? payload.trim() : "";
  if (!raw) return { type: "ignore" };
  if (raw === "[DONE]") return { type: "done" };

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    // The endpoint contract is JSON SSE. Malformed/raw payloads are not text.
    if (eventName === "error") return { type: "error", message: "The model provider returned an error." };
    return { type: "ignore" };
  }

  if (eventName === "error") {
    return {
      type: "error",
      message: safeErrorMessage(data?.error ?? data?.message)
    };
  }

  if (eventName === "meta") {
    return {
      type: "meta",
      meta: {
        provider: safeText(data?.provider, 40),
        model: safeText(data?.model, 120),
        evidence_status: data?.evidence_status === "unverified" ? "unverified" : "",
        generated: data?.generated === true
      }
    };
  }

  if (eventName === "tool") {
    const toolId = safeText(data?.tool_id, 120);
    if (!/^[a-z0-9][a-z0-9_.-]{0,119}$/i.test(toolId)) return { type: "ignore" };
    const status = data?.status === "ok" ? "ok" : data?.status === "error" ? "error" : "";
    if (!status) return { type: "ignore" };
    const tool = {
      tool_id: toolId,
      status,
      execution_location: safeText(data?.execution_location, 40) || "unreported",
      summary: safeText(data?.summary ?? data?.result_card?.summary, 240),
      error: status === "error" ? safeErrorMessage(data?.error?.message) : ""
    };
    const resultCard = sanitizeExternalResultCard(data?.result_card, toolId);
    if (resultCard) tool.result_card = resultCard;
    const visualization = sanitizeVisualization(data?.visualization ?? data?.result_card?.visualization);
    if (visualization) tool.visualization = visualization;
    const artifacts = sanitizeArtifacts(data?.artifacts);
    const links = sanitizeLinks(data?.links);
    const handoff = toolId === "workflow.agent-plan"
      ? sanitizeAgentPlan(data?.handoff) : sanitizeHandoff(data?.handoff, toolId);
    if (artifacts.length) tool.artifacts = artifacts;
    if (links.length) tool.links = links;
    if (handoff) tool.handoff = handoff;
    return { type: "tool", tool };
  }

  // OpenAI-compatible streaming response: this is the actual provider format.
  const content = data?.choices?.[0]?.delta?.content;
  if (typeof content === "string" && content.length > 0) {
    return { type: "text", text: content };
  }

  // Backward compatibility for the older app-specific stream envelope.
  if (typeof data?.delta === "string" && data.delta.length > 0) {
    return { type: "text", text: data.delta };
  }
  if (typeof data?.reply === "string" && data.reply.length > 0) {
    return { type: "text", text: data.reply };
  }

  // Role-only, empty-delta, finish_reason and usage-only chunks are protocol.
  return { type: "ignore" };
}
