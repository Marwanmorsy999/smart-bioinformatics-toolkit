// M7.17 Microbiome Results Studio controller.
//
// This module is a READ-ONLY view of a completed, genuine analysis. It fetches
// the stored result from the existing result endpoint and renders every
// scientific value from that response. It never fabricates samples, taxa,
// metrics, distances, coordinates, confidence scores or analysis status, and
// it never submits a scientific job. If the result cannot be retrieved, an
// honest unavailable state is shown and no offline values are substituted.

const DEFAULT_RUN = "job_a8817e35d7534d98";
const RESULT_URL = "/api/ai/workflows/microbiome/result";
const RUN_RE = /^job_[0-9a-f]{16}$/;
const MAX_COMPARE = 4;
const MAX_TABLE_ROWS = 500;
const SVG_NS = "http://www.w3.org/2000/svg";

const state = {
  result: null,
  runId: DEFAULT_RUN,
  selectedSample: null,
  compare: new Set(),
  alphaMetric: "shannon",
  axes: "PC1:PC2",
  metaBySample: new Map(),
  alphaBySample: new Map(),
  compBySample: new Map(),
  denoiseBySample: new Map(),
  taxonomy: [],
  tooltip: null
};

// ---------------------------------------------------------------------------
// Tiny DOM helpers (no innerHTML with data: all values inserted as text)
// ---------------------------------------------------------------------------
function h(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2).toLowerCase(), value);
    else node.setAttribute(key, value);
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined) continue;
    node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return node;
}

function s(tag, props = {}, ...kids) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined) continue;
    if (key === "text") node.textContent = value;
    else node.setAttribute(key, value);
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined) continue;
    node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return node;
}

const $ = (id) => document.getElementById(id);

function setStatus(message, kind = "info") {
  const node = $("studio-status");
  if (!node) return;
  node.textContent = message ?? "";
  if (kind === "error") node.dataset.kind = "error";
  else delete node.dataset.kind;
}

function setNode(id, content) {
  const node = $(id);
  if (!node) return;
  if (typeof content === "string") node.textContent = content;
  else node.replaceChildren(content);
  return node;
}

function unavailable(id, message) { setNode(id, message ?? "Not available in this result."); }

function fmt(value, digits = 6) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
  return Number(value).toFixed(digits);
}

function shortId(id) { return String(id ?? "").slice(0, 12); }

function truncate(value, size = 18) {
  const text = String(value ?? "");
  return text.length > size ? `${text.slice(0, size)}…` : text;
}

// ---------------------------------------------------------------------------
// Genuine metadata parsing (sample-id → fields) from the stored TSV text
// ---------------------------------------------------------------------------
function parseMetadata(text) {
  const map = new Map();
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n").filter((line) => line.trim());
  if (!lines.length) return map;
  const header = lines[0].split("\t").map((cell) => cell.trim().replace(/^#/, ""));
  for (const line of lines.slice(1)) {
    if (line.startsWith("#")) continue; // QIIME 2 type annotation row
    const cells = line.split("\t");
    const id = cells[0]?.trim();
    if (!id) continue;
    const row = {};
    header.forEach((key, index) => { row[key] = cells[index]?.trim() ?? null; });
    map.set(id, row);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Tooltip (native SVG <title> also added where charts are drawn)
// ---------------------------------------------------------------------------
function ensureTooltip() {
  if (state.tooltip) return state.tooltip;
  const tip = h("div", { class: "studio-tooltip", role: "tooltip", "aria-hidden": "true" });
  document.body.append(tip);
  state.tooltip = tip;
  return tip;
}

function placeTooltip(event) {
  const tip = state.tooltip;
  if (!tip) return;
  const x = (event.clientX ?? 0) + 14;
  const y = (event.clientY ?? 0) + 14;
  const maxX = window.innerWidth - tip.offsetWidth - 8;
  const maxY = window.innerHeight - tip.offsetHeight - 8;
  tip.style.left = `${Math.max(8, Math.min(x, maxX))}px`;
  tip.style.top = `${Math.max(8, Math.min(y, maxY))}px`;
}

function attachTooltip(node, getText) {
  const tip = ensureTooltip();
  const show = (event) => {
    const text = getText();
    if (!text) return;
    tip.textContent = text;
    placeTooltip(event);
    tip.classList.add("is-visible");
    tip.setAttribute("aria-hidden", "false");
  };
  const hide = () => {
    tip.classList.remove("is-visible");
    tip.setAttribute("aria-hidden", "true");
  };
  node.addEventListener("mouseenter", show);
  node.addEventListener("mousemove", placeTooltip);
  node.addEventListener("mouseleave", hide);
  node.addEventListener("focus", () => {
    tip.textContent = getText() ?? "";
    const rect = node.getBoundingClientRect();
    placeTooltip({ clientX: rect.left, clientY: rect.bottom });
    tip.classList.add("is-visible");
  });
  node.addEventListener("blur", hide);
}

// ---------------------------------------------------------------------------
// Generic table builder
// ---------------------------------------------------------------------------
function drawTable(container, columns, rows, { empty = "No data available." } = {}) {
  if (!container) return;
  if (!rows.length) {
    container.replaceChildren(h("p", { class: "muted" }, empty));
    return;
  }
  const thead = h("thead", {}, h("tr", {}, ...columns.map((c) => h("th", { scope: "col" }, c.label))));
  const tbody = h("tbody");
  for (const row of rows) {
    const tr = h("tr", row.rowAttrs ?? {});
    for (const col of columns) {
      const value = row[col.key];
      const cell = h("td", {
        class: col.numeric ? "num" : (col.mono ? "mono" : ""),
        title: col.title ? String(row[col.title] ?? "") : null
      }, value === null || value === undefined || value === "" ? "—" : String(value));
      tr.append(cell);
    }
    tbody.append(tr);
  }
  container.replaceChildren(h("table", {}, thead, tbody));
}

// ---------------------------------------------------------------------------
// Load the genuine result
// ---------------------------------------------------------------------------
async function load() {
  setStatus("Loading the genuine stored result from the read-only result endpoint…");
  try {
    const response = await fetch(`${RESULT_URL}?run_id=${encodeURIComponent(state.runId)}`, {
      headers: { Accept: "application/json" }
    });
    let body = null;
    try { body = await response.json(); } catch { /* non-JSON body */ }
    if (!response.ok) {
      const reason = body?.error ?? body?.reason ?? `HTTP ${response.status}`;
      renderUnavailable(`The stored result could not be retrieved: ${reason}. No scientific values are shown because none were verified.`);
      return;
    }
    if (!body || body.status !== "succeeded" || body.asv?.available !== true) {
      renderUnavailable(body?.reason ?? "No succeeded result is stored for this run. Nothing is fabricated in its place.");
      return;
    }
    state.result = body;
    prepareIndexes(body);
    renderAll(body);
    setStatus(`Loaded genuine result ${body.run_id}. All values below are read from the stored artifact.`);
  } catch (error) {
    renderUnavailable(`Could not reach the result endpoint: ${error?.message ?? error}. No offline values are substituted.`);
  }
}

function renderUnavailable(message) {
  const errorBox = $("studio-error");
  if (errorBox) { errorBox.hidden = false; errorBox.textContent = message; }
  const layout = document.querySelector(".studio-layout");
  if (layout) layout.hidden = true;
  const runline = $("ov-runline");
  if (runline) runline.textContent = "Result unavailable — nothing to display.";
  setStatus("Result unavailable.", "error");
}

function prepareIndexes(result) {
  state.metaBySample = parseMetadata(result.input?.metadata_text);
  state.alphaBySample = new Map((result.alpha?.samples ?? []).map((row) => [row.sample_id, row]));
  state.compBySample = new Map((result.composition?.samples ?? []).map((row) => [row.sample_id, row]));
  const denoise = (result.asv?.denoising_stats?.samples ?? []).filter(
    (row) => row.sample_id && row.sample_id !== "#q2:types"
  );
  state.denoiseBySample = new Map(denoise.map((row) => [row.sample_id, row]));
  state.taxonomy = Object.values(result.taxonomy?.by_feature ?? {});
}

function renderAll(result) {
  renderOverview(result);
  renderSamples(result);
  renderDiversity(result);
  renderTaxonomy(result);
  renderComposition(result);
  renderOrdination(result);
  renderMethods(result);
  renderExports(result);
  const meta = $("toc-meta");
  if (meta) {
    meta.textContent = `${result.run_id} · ${result.asv?.feature_count ?? "?"} ASVs · ${result.asv?.sample_count ?? "?"} samples · status ${result.status}`;
  }
  initSectionNav();
}

// ---------------------------------------------------------------------------
// A. Research overview
// ---------------------------------------------------------------------------
function chip(value, label, href, unavailableFlag) {
  const valueNode = h("span", { class: "chip-value" }, String(value));
  const inner = href ? h("a", { href }, valueNode) : valueNode;
  return h("div", { class: "result-chip", dataset: { unavailable: String(Boolean(unavailableFlag)) } },
    inner, h("span", { class: "chip-label" }, label));
}

function renderOverview(result) {
  const runline = $("ov-runline");
  if (runline) {
    runline.textContent = `${result.run_id} · status ${result.status} · ${result.input?.mode ?? "unknown"} dataset · ` +
      `${result.asv?.sample_count ?? "?"} samples · execution ${result.execution_mode ?? "unknown"}`;
  }

  const input = result.input ?? {};
  const source = input.source ?? {};
  const contextHolder = $("ov-context");
  if (contextHolder) {
    contextHolder.replaceChildren(
      h("dt", {}, "Dataset"), h("dd", {}, input.mode === "public" ? "Moving Pictures 16S tutorial dataset (public)" : String(input.mode ?? "—")),
      h("dt", {}, "Samples"), h("dd", {}, String(input.sample_count ?? result.asv?.sample_count ?? "—")),
      h("dt", {}, "Input files"), h("dd", {}, Object.values(input.filenames ?? {}).join(", ") || "—"),
      h("dt", {}, "Metadata SHA-256"), h("dd", {}, truncate(result.metadata_sha256 ?? source.checksums?.metadata_sha256, 32) || "—"),
      h("dt", {}, "Reads SHA-256"), h("dd", {}, truncate(source.checksums?.reads_sha256, 32) || "—"),
      h("dt", {}, "Objective"), h("dd", {}, input.objective || "Not recorded")
    );
  }

  const taxonomyCount = Object.keys(result.taxonomy?.by_feature ?? {}).length;
  const resultsHolder = $("ov-results");
  if (resultsHolder) {
    resultsHolder.replaceChildren(
      chip(result.asv?.feature_count ?? "—", "ASVs / features", "#taxonomy"),
      chip(taxonomyCount, "taxonomy assignments", "#taxonomy"),
      chip(result.alpha?.samples?.length ?? "—", "alpha-diversity samples", "#diversity"),
      chip(result.beta?.samples?.length ?? "—", "Bray–Curtis samples", "#ordination"),
      chip(result.pcoa?.axes?.length ?? "—", "PCoA axes", "#ordination"),
      chip(result.exports?.length ?? "—", "result exports", "#exports"),
      chip("unavailable", "per-sample QC result", null, true)
    );
  }

  const tools = result.tools ?? {};
  const methodItems = Object.entries(tools).map(([step, info]) =>
    h("li", {}, `${step}: ${info?.name ?? info?.id ?? "—"}${info?.version ? ` (${info.version})` : ""}`));
  const params = result.params ?? {};
  methodItems.push(h("li", {}, `Parameters: trim-left ${params.trim_left ?? "—"}, trunc-len ${params.trunc_len ?? "—"}, rarefaction depth ${params.rarefaction_depth ?? "—"}.`));
  setNode("ov-methods", h("ul", { class: "method-list" }, ...methodItems));

  const succeeded = (result.provenance ?? []).filter((step) => step.status === "succeeded").length;
  const provenance = h("ul", { class: "simple-list" },
    h("li", {}, `Plan: ${result.plan_id ?? "—"}`),
    h("li", {}, `Execution mode: ${result.execution_mode ?? "—"}`),
    h("li", {}, `${succeeded} of ${(result.provenance ?? []).length} recorded steps succeeded`),
    h("li", {}, `${result.artifacts?.length ?? 0} tool artifacts retrieved`),
    h("li", {}, `Integrity: ${result.integrity?.valid ? "passed" : "not passed"}`)
  );
  setNode("ov-provenance", provenance);
}

// ---------------------------------------------------------------------------
// B. Sample explorer
// ---------------------------------------------------------------------------
function sampleRows(result) {
  const ids = result.input?.sample_ids ?? result.beta?.samples ?? [];
  return ids.map((id) => ({
    id,
    bodySite: state.metaBySample.get(id)?.["body-site"] ?? null,
    subject: state.metaBySample.get(id)?.subject ?? null,
    reads: state.denoiseBySample.get(id)?.["non-chimeric"] ?? null,
    observed: state.alphaBySample.get(id)?.observed_features ?? null,
    shannon: state.alphaBySample.get(id)?.shannon ?? null
  }));
}

function renderSamples(result) {
  const siteSelect = $("sb-site-filter");
  if (siteSelect) {
    const sites = [...new Set(sampleRows(result).map((row) => row.bodySite).filter(Boolean))].sort();
    siteSelect.replaceChildren(h("option", { value: "" }, "All body sites"), ...sites.map((site) => h("option", { value: site }, site)));
    siteSelect.addEventListener("change", drawSampleTable);
  }
  const search = $("sb-search");
  if (search) search.addEventListener("input", drawSampleTable);
  drawSampleTable();
}

function drawSampleTable() {
  const result = state.result;
  if (!result) return;
  const term = ($("sb-search")?.value ?? "").trim().toLowerCase();
  const site = $("sb-site-filter")?.value ?? "";
  const rows = sampleRows(result).filter((row) =>
    (!term || row.id.toLowerCase().includes(term)) && (!site || row.bodySite === site));

  const countNode = $("sb-count");
  if (countNode) countNode.textContent = `Showing ${rows.length} of ${(result.input?.sample_ids ?? []).length} samples.`;

  const body = h("tbody");
  for (const row of rows) {
    const cb = h("input", { type: "checkbox", "aria-label": `Compare sample ${row.id}` });
    cb.checked = state.compare.has(row.id);
    if (!cb.checked && state.compare.size >= MAX_COMPARE) cb.disabled = true;
    cb.addEventListener("click", (event) => event.stopPropagation());
    cb.addEventListener("change", () => {
      if (cb.checked) state.compare.add(row.id); else state.compare.delete(row.id);
      drawSampleTable();
      renderComparison();
    });
    const tr = h("tr", {
      class: `is-clickable${state.selectedSample === row.id ? " is-selected" : ""}`,
      tabindex: "0",
      role: "button",
      "aria-label": `Inspect sample ${row.id}`,
      onclick: () => selectSample(row.id),
      onkeydown: (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); selectSample(row.id); } }
    },
      h("td", { class: "mono" }, row.id),
      h("td", {}, row.bodySite ?? "—"),
      h("td", { class: "num" }, row.reads ?? "—"),
      h("td", { class: "num" }, row.observed ?? "—"),
      h("td", { class: "num" }, row.shannon === null ? "—" : fmt(row.shannon)),
      h("td", {}, cb)
    );
    body.append(tr);
  }
  const table = h("table", {},
    h("thead", {}, h("tr", {},
      h("th", { scope: "col" }, "Sample"),
      h("th", { scope: "col" }, "Body site"),
      h("th", { scope: "col" }, "Non-chimeric reads"),
      h("th", { scope: "col" }, "Observed features"),
      h("th", { scope: "col" }, "Shannon"),
      h("th", { scope: "col" }, "Compare"))),
    body);
  setNode("sb-table", table);
}

function selectSample(id) {
  state.selectedSample = id;
  drawSampleTable();
  renderSampleDetail(id);
}

function renderSampleDetail(id) {
  const holder = $("sb-detail");
  if (!holder) return;
  if (!id) { holder.replaceChildren(h("p", { class: "muted" }, "Select a sample above to inspect its available measurements.")); return; }
  const denoise = state.denoiseBySample.get(id) ?? {};
  const alpha = state.alphaBySample.get(id) ?? {};
  const comp = state.compBySample.get(id);
  const meta = state.metaBySample.get(id) ?? {};
  const readCount = denoise.read_count;
  const filtered = denoise.filtered;
  const nonChimeric = denoise["non-chimeric"];
  const rows = [
    ["Body site", meta["body-site"] ?? "—"],
    ["Subject", meta.subject ?? "—"],
    ["Input reads", readCount ?? "—"],
    ["Reads passing filter", filtered ?? "—"],
    ["Non-chimeric reads", nonChimeric ?? "—"],
    ["Observed features", alpha.observed_features ?? "—"],
    ["Shannon diversity", alpha.shannon === undefined || alpha.shannon === null ? "—" : fmt(alpha.shannon)],
    ["Faith's PD", "— (requires a valid rooted tree)"]
  ];
  const list = h("dl", { class: "kv-list" });
  for (const [key, value] of rows) list.append(h("dt", {}, key), h("dd", {}, String(value)));
  const parts = [h("p", { class: "inspect-title" }, id), list];
  if (comp?.taxa?.length) {
    const top = [...comp.taxa].sort((a, b) => b.count - a.count).slice(0, 5)
      .map((taxon) => `${taxon.taxon}: ${(taxon.fraction * 100).toFixed(1)}%`).join(" · ");
    parts.push(h("p", {}, `Top ${comp.rank ?? "taxa"} in this sample (sample-level, not the dataset aggregate): ${top}`));
  } else {
    parts.push(h("p", { class: "muted" }, "No per-sample composition was reported for this sample."));
  }
  parts.push(h("p", { class: "muted" }, "Taxonomy assignments are per feature, not per sample; no dataset-wide taxonomy claim is made."));
  holder.replaceChildren(...parts);
}

function renderComparison() {
  const holder = $("sb-compare");
  if (!holder) return;
  if (!state.compare.size) {
    holder.replaceChildren(h("p", { class: "muted" }, "Tick “Compare” on sample rows to compare them side by side."));
    return;
  }
  const cards = [];
  for (const id of state.compare) {
    const alpha = state.alphaBySample.get(id) ?? {};
    const denoise = state.denoiseBySample.get(id) ?? {};
    const shannon = alpha.shannon;
    const scale = Number.isFinite(shannon) ? Math.min(100, (shannon / 10) * 100) : 0;
    cards.push(h("div", { class: "compare-card" },
      h("h4", {}, id),
      h("p", {}, `Reads: `, h("span", { class: "cmp-value" }, String(denoise["non-chimeric"] ?? "—"))),
      h("p", {}, `Observed: `, h("span", { class: "cmp-value" }, String(alpha.observed_features ?? "—"))),
      h("p", {}, `Shannon: `, h("span", { class: "cmp-value" }, Number.isFinite(shannon) ? fmt(shannon) : "—")),
      h("p", {}, `Faith's PD: —`),
      h("div", { class: "mini-bar" }, (() => {
        const fill = h("span");
        fill.style.width = `${scale}%`; // CSSOM, allowed under style-src 'self'
        return fill;
      })())
    ));
  }
  holder.replaceChildren(h("div", { class: "compare-grid" }, ...cards),
    h("p", { class: "muted" }, "Only genuine per-sample measurements are compared. Faith's PD requires a rooted tree and is unavailable."));
}

// ---------------------------------------------------------------------------
// C. Alpha diversity
// ---------------------------------------------------------------------------
function renderDiversity(result) {
  const select = $("dv-metric");
  if (select) select.addEventListener("change", () => {
    state.alphaMetric = select.value;
    drawAlphaChart();
    drawAlphaTable();
  });
  const defs = $("dv-defs");
  if (defs) {
    defs.replaceChildren(
      h("div", { class: "def-card" }, h("h4", {}, "Shannon diversity"),
        h("p", {}, "Entropy-based within-sample diversity computed from the retrieved feature-table counts. Higher values indicate more even, richer communities within one sample.")),
      h("div", { class: "def-card" }, h("h4", {}, "Observed features (ASVs)"),
        h("p", {}, "The count of distinct amplicon sequence variants observed in a single sample, taken from the retrieved feature table.")),
      h("div", { class: "def-card", dataset: { unavailable: "true" } }, h("h4", {}, "Faith's PD — not available"),
        h("p", {}, "Faith's phylogenetic diversity requires a valid rooted tree. No rooted tree was retrieved, so no value is reported or inferred."))
    );
  }
  const note = $("dv-note");
  if (note) {
    note.textContent = `These are observed values from ${result.alpha?.samples?.length ?? 0} samples (basis: ${result.alpha?.basis ?? "retrieved feature table"}). ` +
      "No statistical significance, grouping or conclusion is inferred. " +
      (result.alpha?.reason ? ` ${result.alpha.reason}` : "");
  }
  drawAlphaChart();
  drawAlphaTable();
}

function drawAlphaChart() {
  const holder = $("dv-chart");
  if (!holder) return;
  const result = state.result;
  const samples = (result?.alpha?.samples ?? []).filter((row) => Number.isFinite(row[state.alphaMetric]));
  if (!samples.length) { holder.replaceChildren(h("p", { class: "muted" }, "No alpha-diversity values are available to chart.")); return; }
  const sorted = [...samples].sort((a, b) => b[state.alphaMetric] - a[state.alphaMetric]);
  const metric = state.alphaMetric;
  const label = metric === "shannon" ? "Shannon diversity (from retrieved feature counts)"
    : "Observed features / ASVs (from retrieved feature table)";
  const max = Math.max(...sorted.map((row) => row[metric])) || 1;
  const rowH = 19, padL = 92, padR = 70, padT = 24;
  const width = 760, height = padT + sorted.length * rowH + 26;
  const plotW = width - padL - padR;
  const svg = s("svg", { viewBox: `0 0 ${width} ${height}`, role: "img", "aria-label": `Alpha diversity (${label}) for ${sorted.length} samples` });
  svg.append(s("text", { x: padL, y: 14, class: "axis-label" }, label));
  // baseline and gridlines
  for (let tick = 0; tick <= 4; tick += 1) {
    const x = padL + (tick / 4) * plotW;
    svg.append(s("line", { x1: x, y1: padT, x2: x, y2: height - 22, class: "grid-line" }));
    svg.append(s("text", { x, y: height - 6, class: "axis-label", "text-anchor": "middle" }, String(Math.round((tick / 4) * max * 100) / 100)));
  }
  sorted.forEach((row, index) => {
    const y = padT + index * rowH;
    const value = row[metric];
    const barW = (value / max) * plotW;
    svg.append(s("text", { x: padL - 6, y: y + 12, class: "axis-label", "text-anchor": "end" }, row.sample_id));
    const rect = s("rect", { x: padL, y: y + 2, width: Math.max(1, barW), height: rowH - 5, rx: 2, class: "bar-rect", tabindex: "0", role: "img" });
    rect.append(s("title", {}, `${row.sample_id} · ${metric} ${fmt(value)}`));
    attachTooltip(rect, () => `${row.sample_id}\n${label}: ${fmt(value)}\n${metric === "shannon" ? "Observed features" : "Shannon"}: ` +
      (metric === "shannon" ? (row.observed_features ?? "—") : (row.shannon != null ? fmt(row.shannon) : "—")));
    rect.addEventListener("click", () => {
      if (row.sample_id) { selectSample(row.sample_id); document.getElementById("samples")?.scrollIntoView({ behavior: "smooth", block: "start" }); }
    });
    svg.append(rect);
    svg.append(s("text", { x: padL + barW + 6, y: y + 12, class: "axis-label" }, fmt(value, 3)));
  });
  holder.replaceChildren(svg);
}

function drawAlphaTable() {
  const result = state.result;
  const rows = (result?.alpha?.samples ?? []).map((row) => ({
    sample: row.sample_id,
    observed: row.observed_features ?? "—",
    shannon: row.shannon === null || row.shannon === undefined ? "—" : fmt(row.shannon),
    faith: "—",
    faithTitle: row.faith_reason ?? "Not reported",
    rowAttrs: row.sample_id === state.selectedSample ? { class: "is-selected" } : {}
  }));
  drawTable($("dv-table"), [
    { key: "sample", label: "Sample" },
    { key: "observed", label: "Observed features", numeric: true },
    { key: "shannon", label: "Shannon", numeric: true },
    { key: "faith", label: "Faith's PD", numeric: true, title: "faithTitle" }
  ], rows, { empty: "No alpha-diversity values are available." });
}

// ---------------------------------------------------------------------------
// D. Taxonomy explorer
// ---------------------------------------------------------------------------
function renderTaxonomy(result) {
  const search = $("tx-search");
  if (search) search.addEventListener("input", drawTaxonomyTable);
  drawTaxonomyTable();
  const note = $("tx-detail");
  if (note) note.replaceChildren(h("p", { class: "muted" }, "Select an assignment to inspect its lineage and confidence."));
}

function drawTaxonomyTable() {
  const term = ($("tx-search")?.value ?? "").trim().toLowerCase();
  let rows = state.taxonomy.filter((entry) =>
    !term || String(entry.taxon ?? "").toLowerCase().includes(term) || String(entry.feature_id ?? "").toLowerCase().includes(term));
  const total = rows.length;
  rows = rows.slice(0, MAX_TABLE_ROWS);
  const countNode = $("tx-count");
  if (countNode) countNode.textContent = `${total} assignment(s) found${total > MAX_TABLE_ROWS ? `; showing first ${MAX_TABLE_ROWS}` : ""}.`;
  const body = h("tbody");
  for (const entry of rows) {
    const ranks = entry.ranks ?? {};
    const genus = ranks.genus ?? "—";
    const confidence = Number.isFinite(entry.confidence) ? fmt(entry.confidence, 4) : "—";
    const tr = h("tr", {
      class: "is-clickable", tabindex: "0", role: "button",
      "aria-label": `Inspect taxonomy for ${entry.feature_id}`,
      onclick: () => showTaxonDetail(entry),
      onkeydown: (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); showTaxonDetail(entry); } }
    },
      h("td", { class: "mono", title: entry.feature_id }, shortId(entry.feature_id)),
      h("td", {}, entry.taxon ?? "—"),
      h("td", { class: "num" }, confidence),
      h("td", {}, genus),
      h("td", {}, entry.unclassified ? "yes" : "no")
    );
    body.append(tr);
  }
  const table = h("table", {},
    h("thead", {}, h("tr", {},
      h("th", { scope: "col" }, "Feature"),
      h("th", { scope: "col" }, "Taxon lineage"),
      h("th", { scope: "col" }, "Confidence"),
      h("th", { scope: "col" }, "Genus"),
      h("th", { scope: "col" }, "Unclassified"))),
    body);
  setNode("tx-table", table);
}

function showTaxonDetail(entry) {
  const holder = $("tx-detail");
  if (!holder) return;
  const ranks = entry.ranks ?? {};
  const list = h("dl", { class: "kv-list" });
  for (const rank of ["domain", "phylum", "class", "order", "family", "genus", "species"]) {
    list.append(h("dt", {}, rank), h("dd", {}, ranks[rank] ?? "—"));
  }
  const parts = [
    h("p", { class: "inspect-title" }, entry.feature_id),
    h("p", {}, `Lineage: ${entry.taxon ?? "—"}`),
    h("p", {}, `Classifier confidence: ${Number.isFinite(entry.confidence) ? fmt(entry.confidence, 6) : "not reported"}`),
    h("p", {}, `Unclassified flag: ${entry.unclassified ? "yes" : "no"}`),
    list,
    h("p", { class: "muted" }, "Confidence is shown only when actually supplied by the classifier. Ranks shown are those present in the stored assignment; absent ranks are marked “—” and are not invented.")
  ];
  holder.replaceChildren(...parts);
}

// ---------------------------------------------------------------------------
// E. Community composition
// ---------------------------------------------------------------------------
function renderComposition(result) {
  const composition = result.composition;
  const sampleSelect = $("cp-sample");
  const rankSelect = $("cp-rank");
  const samples = composition?.samples ?? [];
  if (!composition?.available || !samples.length) {
    unavailable("cp-chart", composition?.reason ?? "No composition data is available.");
    unavailable("cp-note", "No per-sample composition was retrieved.");
    if (sampleSelect) sampleSelect.replaceChildren(h("option", {}, "—"));
    if (rankSelect) rankSelect.replaceChildren(h("option", {}, "—"));
    return;
  }
  if (sampleSelect) {
    sampleSelect.replaceChildren(...samples.map((row) => h("option", { value: row.sample_id }, row.sample_id)));
    sampleSelect.addEventListener("change", drawCompositionChart);
  }
  const ranks = [...new Set(samples.map((row) => row.rank).filter(Boolean))];
  if (rankSelect) {
    rankSelect.replaceChildren(...(ranks.length ? ranks : [composition.rank ?? "phylum"]).map((rank) => h("option", { value: rank }, rank)));
    rankSelect.addEventListener("change", drawCompositionChart);
  }
  const note = $("cp-note");
  if (note) {
    note.textContent = `Composition is computed from real feature-table counts and genuine exported taxonomy text (basis: ${composition.basis ?? "retrieved artifacts"}). ` +
      "Bars show one selected sample only; no cross-sample aggregate or statistical conclusion is implied.";
  }
  drawCompositionChart();
}

function drawCompositionChart() {
  const composition = state.result?.composition;
  const samples = composition?.samples ?? [];
  const id = $("cp-sample")?.value ?? samples[0]?.sample_id;
  const chosen = samples.find((row) => row.sample_id === id) ?? samples[0];
  const holder = $("cp-chart");
  if (!holder) return;
  if (!chosen?.taxa?.length) { holder.replaceChildren(h("p", { class: "muted" }, "No taxa were reported for this sample.")); return; }
  const heading = h("p", { class: "chart-title" }, `Sample ${chosen.sample_id} · ${chosen.total ?? "—"} assigned reads · rank ${chosen.rank ?? composition.rank ?? "—"}`);
  const rows = [];
  for (const taxon of [...chosen.taxa].sort((a, b) => b.count - a.count)) {
    const fraction = Number.isFinite(taxon.fraction) ? taxon.fraction : 0;
    const fill = h("span", { class: "bar-fill" });
    fill.style.width = `${Math.max(0, Math.min(100, fraction * 100))}%`; // CSSOM, CSP-safe
    const track = h("span", { class: "bar-track" }, fill);
    const row = h("div", { class: "bar-row", tabindex: "0" },
      h("span", { class: "bar-label" }, taxon.taxon),
      track,
      h("span", { class: "bar-value" }, `${(fraction * 100).toFixed(2)}%`));
    attachTooltip(row, () => `${taxon.taxon}\nSample ${chosen.sample_id}: ${taxon.count} reads (${(fraction * 100).toFixed(2)}% of sample)`);
    rows.push(row);
  }
  const unclassified = chosen.unclassified_count ?? 0;
  const footer = h("p", { class: "muted" }, `Unclassified reads in this sample: ${unclassified}.`);
  holder.replaceChildren(heading, ...rows, footer);
}

// ---------------------------------------------------------------------------
// F. Beta diversity and ordination
// ---------------------------------------------------------------------------
function renderOrdination(result) {
  const beta = result.beta ?? {};
  const pcoa = result.pcoa ?? {};
  const ids = beta.samples ?? [];

  const pairA = $("bd-pair-a");
  const pairB = $("bd-pair-b");
  if (pairA && pairB) {
    const options = ids.map((id) => h("option", { value: id }, id));
    pairA.replaceChildren(...options.map((option) => option.cloneNode(true)));
    pairB.replaceChildren(...options.map((option) => option.cloneNode(true)));
    if (ids.includes("L1S105")) pairA.value = "L1S105";
    if (ids.includes("L1S140")) pairB.value = "L1S140";
    pairA.addEventListener("change", drawPairReadout);
    pairB.addEventListener("change", drawPairReadout);
  }
  drawPairReadout();

  const axesSelect = $("bd-axes");
  if (axesSelect) axesSelect.addEventListener("change", () => { state.axes = axesSelect.value; drawPcoaChart(); });
  const note = $("bd-note");
  if (note) {
    const ve = pcoa.variance_explained ?? {};
    const varianceText = Object.entries(ve).map(([axis, fraction]) => `${axis} ${Number.isFinite(fraction) ? (fraction * 100).toFixed(2) : "—"}%`).join(" · ");
    note.textContent = `PCoA is a deterministic projection of the real Bray–Curtis distance matrix (source: ${pcoa.source_kind ?? "computed from retrieved feature table"}). ` +
      `Variance explained: ${varianceText || "not reported"}. ` +
      `Principal coordinates are axes that preserve pairwise distances; they are not groups or clusters, and no separation or significance is claimed. ` +
      (pcoa.basis_detail ? ` Basis: ${pcoa.basis_detail}.` : "");
  }
  drawPcoaChart();
  drawDistanceMatrix();
}

function drawPairReadout() {
  const holder = $("bd-pair-value");
  if (!holder) return;
  const beta = state.result?.beta ?? {};
  const ids = beta.samples ?? [];
  const a = $("bd-pair-a")?.value;
  const b = $("bd-pair-b")?.value;
  const i = ids.indexOf(a);
  const j = ids.indexOf(b);
  const value = i >= 0 && j >= 0 ? beta.matrix?.[i]?.[j] : null;
  holder.replaceChildren(
    h("span", {}, `Bray–Curtis distance, ${a || "—"} ↔ ${b || "—"}: `),
    h("span", { class: "pair-value" }, Number.isFinite(value) ? fmt(value) : "—"),
    h("span", {}, value === 0 ? " (identical in this matrix)" : "")
  );
}

function drawPcoaChart() {
  const holder = $("bd-chart");
  if (!holder) return;
  const pcoa = state.result?.pcoa ?? {};
  const [xAxis, yAxis] = state.axes.split(":");
  const coords = (pcoa.coordinates ?? []).filter((entry) =>
    Number.isFinite(entry.values?.[xAxis]) && Number.isFinite(entry.values?.[yAxis]));
  if (!coords.length) { holder.replaceChildren(h("p", { class: "muted" }, "No PCoA coordinates are available for these axes.")); return; }

  const xs = coords.map((entry) => entry.values[xAxis]);
  const ys = coords.map((entry) => entry.values[yAxis]);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const width = 760, height = 480, pad = 62;
  const spanX = maxX - minX || 1, spanY = maxY - minY || 1;
  const sx = (value) => pad + ((value - minX) / spanX) * (width - 2 * pad);
  const sy = (value) => height - pad - ((value - minY) / spanY) * (height - 2 * pad);
  const ve = pcoa.variance_explained ?? {};
  const axisLabel = (axis) => Number.isFinite(ve[axis])
    ? `${axis} (${(ve[axis] * 100).toFixed(2)}% of variance)` : `${axis} (variance not reported)`;

  const svg = s("svg", { viewBox: `0 0 ${width} ${height}`, role: "img", "aria-label": `PCoA ${xAxis} versus ${yAxis} from ${coords.length} samples` });
  for (let tick = 0; tick <= 4; tick += 1) {
    const gx = pad + (tick / 4) * (width - 2 * pad);
    const gy = height - pad - (tick / 4) * (height - 2 * pad);
    svg.append(s("line", { x1: gx, y1: pad, x2: gx, y2: height - pad, class: "grid-line" }));
    svg.append(s("line", { x1: pad, y1: gy, x2: width - pad, y2: gy, class: "grid-line" }));
    svg.append(s("text", { x: gx, y: height - pad + 16, class: "axis-label", "text-anchor": "middle" }, fmt(minX + (tick / 4) * spanX, 2)));
    svg.append(s("text", { x: pad - 8, y: gy + 4, class: "axis-label", "text-anchor": "end" }, fmt(minY + (tick / 4) * spanY, 2)));
  }
  svg.append(s("line", { x1: pad, y1: height - pad, x2: width - pad, y2: height - pad, class: "axis-line" }));
  svg.append(s("line", { x1: pad, y1: pad, x2: pad, y2: height - pad, class: "axis-line" }));
  svg.append(s("text", { x: width / 2, y: height - 12, class: "axis-label", "text-anchor": "middle" }, axisLabel(xAxis)));
  const yLabel = s("text", { x: 14, y: height / 2, class: "axis-label", "text-anchor": "middle", transform: `rotate(-90 14 ${height / 2})` }, axisLabel(yAxis));
  svg.append(yLabel);

  const pairA = $("bd-pair-a")?.value;
  const pairB = $("bd-pair-b")?.value;
  for (const entry of coords) {
    const cx = sx(entry.values[xAxis]);
    const cy = sy(entry.values[yAxis]);
    const isPair = entry.sample_id === pairA || entry.sample_id === pairB;
    const circle = s("circle", {
      cx, cy, r: isPair ? 7 : 5, class: `plot-point${isPair ? " is-selected" : ""}`,
      fill: isPair ? "#102B31" : "#176b6e", tabindex: "0", role: "img"
    });
    circle.append(s("title", {}, `${entry.sample_id} · ${xAxis} ${fmt(entry.values[xAxis])} · ${yAxis} ${fmt(entry.values[yAxis])}`));
    attachTooltip(circle, () => `${entry.sample_id}\n${xAxis}: ${fmt(entry.values[xAxis])}\n${yAxis}: ${fmt(entry.values[yAxis])}`);
    circle.addEventListener("click", () => selectOrdinatedSample(entry.sample_id));
    svg.append(circle);
    if (isPair || coords.length <= 16) {
      svg.append(s("text", { x: cx + 8, y: cy - 6, class: "plot-label" }, entry.sample_id));
    }
  }
  holder.replaceChildren(svg);
}

function selectOrdinatedSample(id) {
  if (!id) return;
  selectSample(id);
  document.getElementById("samples")?.scrollIntoView({ behavior: "smooth", block: "start" });
}

function drawDistanceMatrix() {
  const holder = $("bd-matrix");
  if (!holder) return;
  const beta = state.result?.beta ?? {};
  if (!beta.available || !beta.samples?.length) { holder.replaceChildren(h("p", { class: "muted" }, beta.reason ?? "No distance matrix is available.")); return; }
  const ids = beta.samples.slice(0, 12);
  const header = h("tr", {}, h("th", { scope: "col" }, ""), ...ids.map((id) => h("th", { scope: "col" }, id)));
  const body = h("tbody");
  ids.forEach((rowId, i) => {
    const tr = h("tr", {}, h("th", { scope: "row", class: "matrix-axis" }, rowId));
    ids.forEach((colId, j) => {
      const value = beta.matrix?.[i]?.[j];
      const cell = h("td", {
        class: "matrix-cell", tabindex: "0", role: "button",
        title: `${rowId} ↔ ${colId}: ${Number.isFinite(value) ? fmt(value) : "—"}`,
        "aria-label": `Bray–Curtis distance ${rowId} to ${colId}`
      }, Number.isFinite(value) ? fmt(value, 3) : "—");
      attachTooltip(cell, () => `Bray–Curtis distance\n${rowId} ↔ ${colId}: ${Number.isFinite(value) ? fmt(value) : "—"}`);
      const choose = () => {
        const a = $("bd-pair-a"), b = $("bd-pair-b");
        if (a && beta.samples.includes(rowId)) a.value = rowId;
        if (b && beta.samples.includes(colId)) b.value = colId;
        drawPairReadout();
        drawPcoaChart();
      };
      cell.addEventListener("click", choose);
      cell.addEventListener("keydown", (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); choose(); } });
      tr.append(cell);
    });
    body.append(tr);
  });
  holder.replaceChildren(h("table", {}, h("thead", {}, header), body));
}

// ---------------------------------------------------------------------------
// G. Methods and provenance
// ---------------------------------------------------------------------------
function renderMethods(result) {
  const input = result.input ?? {};
  const source = input.source ?? {};
  const urls = Object.entries(source.urls ?? {}).map(([key, value]) =>
    h("li", {}, `${key}: ${value}`));
  setNode("mp-input", h("ul", { class: "simple-list" },
    h("li", {}, `Input mode: ${input.mode ?? "—"}`),
    h("li", {}, `Files: ${Object.values(input.filenames ?? {}).join(", ") || "—"}`),
    h("li", {}, `Samples: ${input.sample_count ?? "—"}`),
    h("li", {}, `Input SHA-256: ${result.input_sha256 ?? "—"}`),
    h("li", {}, `Metadata SHA-256: ${result.metadata_sha256 ?? "—"}`),
    ...urls
  ));

  const toolRows = Object.entries(result.tools ?? {}).map(([step, info]) => ({
    step, tool: info?.name ?? info?.id ?? "—", version: info?.version ?? "—"
  }));
  drawTable($("mp-tools"), [
    { key: "step", label: "Step" }, { key: "tool", label: "Tool" }, { key: "version", label: "Version" }
  ], toolRows, { empty: "No tool metadata was recorded." });

  const params = result.params ?? {};
  setNode("mp-params", h("ul", { class: "simple-list" },
    h("li", {}, `trim-left: ${params.trim_left ?? "—"}`),
    h("li", {}, `trunc-len: ${params.trunc_len ?? "—"}`),
    h("li", {}, `rarefaction depth: ${params.rarefaction_depth ?? "—"}`),
    h("li", {}, params.trunc_rationale ?? "")
  ));

  const prep = result.classifier_prep ?? {};
  const classifier = result.classifier ?? {};
  setNode("mp-taxref", h("div", {},
    h("ul", { class: "simple-list" },
      h("li", {}, `Reference identity (as recorded): ${prep.identity ?? "—"}`),
      h("li", {}, `Compatible QIIME 2: ${prep.compatible_qiime2 ?? "—"}`),
      h("li", {}, `Verification basis: ${prep.verification_basis ?? "—"}`),
      h("li", {}, `Live classifier option: ${classifier.available ? (classifier.option_label ?? "available") : `not exposed (${classifier.reason ?? "unknown"})`}`)
    ),
    h("p", { class: "muted" }, "A provider-reported MD5 fallback is not treated as source-file integrity verification; identity rests on the recorded local SHA-256, size and verified URL-import provenance only when actually reported. Species-level calls and primer-region mismatch caveats are retained from the stored limitations.")
  ));

  const provRows = (result.provenance ?? []).map((step) => ({
    step: step.step_id, status: step.status, job: step.provider_job_id ?? "—",
    tool: step.tool_id ?? "—", version: step.tool_version ?? "—"
  }));
  drawTable($("mp-exec"), [
    { key: "step", label: "Step" }, { key: "status", label: "Status" },
    { key: "job", label: "Provider job" }, { key: "tool", label: "Tool" }, { key: "version", label: "Version" }
  ], provRows, { empty: "No execution metadata was recorded." });

  const coverage = result.integrity?.coverage ?? {};
  const unavailable = result.unavailable_reasons ?? [];
  const errors = result.errors ?? [];
  const contentUnavailable = errors.filter((entry) => entry.reason === "content_unavailable");
  setNode("mp-availability", h("div", {},
    h("ul", { class: "simple-list" },
      h("li", {}, `Integrity: ${result.integrity?.valid ? "passed" : "not passed"}`),
      h("li", {}, `Feature coverage: ${coverage.features ?? "—"} features; ${coverage.rep_seqs ?? "—"} representative sequences; ${coverage.samples ?? "—"} samples`),
      h("li", {}, `Assignable reads: ${coverage.total_assignable_reads ?? result.asv?.total_assignable_reads ?? "—"}`),
      h("li", {}, `QIIME 2 artifact availability: per-sample QC is ${result.qc?.available ? "available" : `unavailable (${result.qc?.reason ?? "no artifact"})`}`),
      h("li", {}, `Binary .qza/.qzv artifacts not parsed: ${contentUnavailable.length} (reported honestly, not represented as parsed)`)
    ),
    unavailable.length ? h("ul", { class: "simple-list" }, ...unavailable.map((reason) => h("li", {}, reason))) : null
  ));

  setNode("mp-limits", h("ul", { class: "simple-list" },
    ...(result.limitations ?? []).map((limit) => h("li", {}, limit))
  ));
}

// ---------------------------------------------------------------------------
// H. Exports — genuine files with in-browser SHA-256 verification
// ---------------------------------------------------------------------------
async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function renderExports(result) {
  const holder = $("ex-list");
  if (!holder) return;
  const exports = (result.exports ?? []).filter((entry) => typeof entry.content === "string");
  if (!exports.length) {
    holder.replaceChildren(h("p", { class: "muted" }, "No retrievable exports were recorded; nothing is fabricated."));
  } else {
    const items = exports.map((entry) => {
      const button = h("button", { type: "button", class: "secondary-button" }, "Download & verify");
      button.addEventListener("click", () => downloadExport(entry));
      return h("div", { class: "export-item" },
        h("div", { class: "export-info" },
          h("div", { class: "export-name" }, entry.name),
          h("div", { class: "export-meta" },
            `${entry.bytes ?? entry.content.length} bytes · ${entry.tool_version ?? "tool version not recorded"} · stored SHA-256 ${truncate(entry.checksum, 24) || "none"}`)),
        button);
    });
    holder.replaceChildren(...items);
  }
  const status = $("ex-status");
  if (status) status.textContent = "No file has been downloaded yet.";

  const recovery = $("ex-recovery");
  if (recovery) {
    const href = result.recovery_url ?? `/api/ai/runs/${encodeURIComponent(result.run_id)}/recovery`;
    recovery.replaceChildren(h("p", { class: "muted" },
      "Original tool artifacts and recomputed checksums are available through the ",
      h("a", { href }, "server recovery view"),
      ". Only files actually present in this result are listed above."));
  }
}

async function downloadExport(entry) {
  const status = $("ex-status");
  const setExportStatus = (message, kind) => {
    if (!status) return;
    status.textContent = message;
    if (kind === "error") status.dataset.kind = "error"; else delete status.dataset.kind;
  };
  try {
    setExportStatus(`Verifying ${entry.name}…`);
    const computed = await sha256Hex(entry.content);
    const stored = entry.checksum ?? null;
    const matches = stored ? computed === stored : null;
    const verdict = stored
      ? (matches ? "MATCHES the stored artifact checksum." : "DOES NOT MATCH the stored checksum — do not trust this file.")
      : "no stored checksum was supplied for comparison.";
    setExportStatus(`${entry.name}: SHA-256 ${computed} ${verdict}`, matches === false ? "error" : "info");
    const blob = new Blob([entry.content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = h("a", { href: url, download: entry.name });
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch (error) {
    setExportStatus(`Download failed for ${entry.name}: ${error?.message ?? error}`, "error");
  }
}

// ---------------------------------------------------------------------------
// Section navigation highlight (progressive enhancement)
// ---------------------------------------------------------------------------
function initSectionNav() {
  const links = [...document.querySelectorAll(".studio-toc nav a")];
  const sections = links.map((link) => document.querySelector(link.getAttribute("href"))).filter(Boolean);
  if (!sections.length || typeof IntersectionObserver !== "function") return;
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const id = entry.target.id;
      links.forEach((link) => link.classList.toggle("is-active", link.getAttribute("href") === `#${id}`));
    }
  }, { rootMargin: "-15% 0px -70% 0px", threshold: 0 });
  sections.forEach((section) => observer.observe(section));
}

// ---------------------------------------------------------------------------
// Initialise
// ---------------------------------------------------------------------------
function init() {
  const fromUrl = new URL(window.location.href).searchParams.get("run_id");
  if (fromUrl && RUN_RE.test(fromUrl)) state.runId = fromUrl;
  load();
}

if (typeof document !== "undefined") init();

// Read-only test hook (no scientific logic is exposed for mutation).
if (typeof window !== "undefined") {
  window.__microbiomeStudio = { state, load, runId: () => state.runId };
}
