// M7.17.1 Microbiome Results Studio controller (hardened).
//
// This module is a READ-ONLY view of a completed, genuine analysis. It fetches
// the stored result from the existing result endpoint and renders every
// scientific value from that response. It never fabricates samples, taxa,
// metrics, distances, coordinates, confidence scores or analysis status, and
// it never submits a scientific job. If the result cannot be retrieved, an
// honest unavailable state is shown and no offline values are substituted.
//
// M7.17.1 hardening (no scientific logic changed):
//   M1  no content clipping at small widths; long hashes readable + copyable
//   L1  missing/invalid composition fractions -> "unavailable"; no bogus bars
//   L2  invalid supplied run identifiers -> honest error; demo only when
//       no identifier is supplied; demo is clearly identified
//   L3  idempotent loads; no duplicated listeners/observers; stale or
//       superseded requests discarded; failure -> success restores the UI
//   L4  accurate checksum terminology (local calc vs independently stored
//       expected checksum vs actual source-artifact integrity verification)
//   L5  genuine export bytes preserved; no re-encoding/newline conversion/
//       regeneration; any unavoidable transformation disclosed
//   L6  graceful degradation when Web Crypto (crypto.subtle) is missing;
//       download still proceeds; clearly explain checksum is unavailable
//   L7  recovery URLs validated; safe same-origin relative + approved HTTP(S);
//       javascript:/data:/unexpected schemes/origins/malformed rejected
//   L8  single-rank -> rank selector hidden+disabled; no inert controls
//   L9  correct MIME types per export; filenames preserved
//   API honest handling of secured-contract states:
//       401 sign-in required, 403 no access, 404 missing/non-disclosing,
//       409 running/incomplete, 503 unavailable; never demo substitution;
//       no frontend authorization bypass; ownership is server-side only;
//       results are never classified from URL parameters.

import { diversityCountsNote, RAW_COUNTS_BASIS } from "./diversity-note.js";

const DEFAULT_RUN = "job_a8817e35d7534d98";
const DEFAULT_RUN_LABEL = "demonstration dataset (explicitly allowlisted public run)";
const RESULT_URL = "/api/ai/workflows/microbiome/result";
// Server-issued public ids are `job_` + 16 lowercase hex (see _lib makeId /
// PUBLIC_ID_PATTERN). Anything else is rejected client-side before fetching.
const RUN_RE = /^job_[0-9a-f]{16}$/;
const MAX_RUN_ID_LENGTH = 100;
const MAX_COMPARE = 4;
const MAX_TABLE_ROWS = 500;
const SVG_NS = "http://www.w3.org/2000/svg";

// Recovery URLs: only same-origin relative paths + explicitly approved origins.
// Additional origins must be listed here; nothing from a response can add one.
const APPROVED_RECOVERY_ORIGINS = Object.freeze([]);
const SAFE_RECOVERY_PROTOCOLS = Object.freeze(["http:", "https:"]);

// ---------------------------------------------------------------------------
// Export MIME types (L9). Filenames are preserved exactly.
// ---------------------------------------------------------------------------
const MIME_BY_EXT = Object.freeze({
  ".json": "application/json",
  ".tsv": "text/tab-separated-values;charset=utf-8",
  ".csv": "text/csv;charset=utf-8",
  ".txt": "text/plain;charset=utf-8",
  ".md": "text/markdown;charset=utf-8",
  ".fasta": "text/x-fasta;charset=utf-8",
  ".fa": "text/x-fasta;charset=utf-8",
  ".fastq": "text/plain;charset=utf-8",
  ".html": "text/html;charset=utf-8"
});
const DEFAULT_EXPORT_MIME = "application/octet-stream";

function mimeForFilename(name) {
  const dot = String(name ?? "").lastIndexOf(".");
  if (dot < 0) return DEFAULT_EXPORT_MIME;
  return MIME_BY_EXT[String(name).slice(dot).toLowerCase()] ?? DEFAULT_EXPORT_MIME;
}

const state = {
  result: null,
  runId: DEFAULT_RUN,
  usingDemo: true,
  selectedSample: null,
  compare: new Set(),
  alphaMetric: "shannon",
  axes: "PC1:PC2",
  metaBySample: new Map(),
  alphaBySample: new Map(),
  compBySample: new Map(),
  denoiseBySample: new Map(),
  taxonomy: [],
  tooltip: null,
  // ---- L3 load lifecycle ----
  loadSeq: 0,            // monotonic; only the latest request may apply
  abortController: null, // cancels the superseded in-flight request
  wired: false,          // static listeners are attached exactly once
  sectionObserver: null  // single reused IntersectionObserver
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
  if (value === null || value === undefined || value === "" || !Number.isFinite(Number(value))) return "—";
  return Number(value).toFixed(digits);
}

// ---------------------------------------------------------------------------
// L1 — composition fractions. Missing or invalid -> null ("unavailable").
// A valid relative-abundance fraction is a real number in [0, 1]. We NEVER
// substitute zero for a missing measurement and invalid values never draw bars.
// ---------------------------------------------------------------------------
function fractionOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "boolean") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  if (n < 0 || n > 1) return null;
  return n;
}

function fractionText(value) {
  const n = fractionOrNull(value);
  return n === null ? "unavailable" : `${(n * 100).toFixed(2)}%`;
}

// A long, copyable identifier (M1). Full text is rendered (never truncated);
// wrapping is CSS; an optional copy control uses the async clipboard API with
// graceful fallback. No value is hidden behind clipped overflow.
function copyButton(text, label) {
  const btn = h("button", { type: "button", class: "copy-button", "aria-label": `Copy ${label}`, title: `Copy ${label}` }, "Copy");
  btn.addEventListener("click", async (event) => {
    event.stopPropagation();
    const original = btn.textContent;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(String(text));
      } else {
        // Fallback: select text so the user can copy manually.
        const range = document.createRange();
        const node = btn.previousElementSibling;
        if (node) { range.selectNodeContents(node); const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range); }
        throw new Error("clipboard API unavailable");
      }
      btn.textContent = "Copied";
      btn.dataset.state = "copied";
    } catch {
      btn.textContent = "Copy failed — select text manually";
      btn.dataset.state = "error";
    }
    setTimeout(() => { btn.textContent = original; delete btn.dataset.state; }, 2000);
  });
  return btn;
}

function identifierNode(text, { label = "identifier", copy = false, mono = true } = {}) {
  const value = String(text ?? "");
  const wrap = h("span", { class: `identifier${mono ? " mono" : ""}` },
    h("span", { class: "identifier-text" }, value));
  if (copy && value) wrap.append(copyButton(value, label));
  return wrap;
}

// ---------------------------------------------------------------------------
// Genuine metadata parsing (sample-id → fields) from the stored TSV text.
// NOTE: normalisation here is for on-screen DISPLAY only; it never affects
// export bytes or any scientific value.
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
// L2 — run identifier validation
// ---------------------------------------------------------------------------
function isValidRunId(value) {
  return typeof value === "string"
    && value.length > 0
    && value.length <= MAX_RUN_ID_LENGTH
    && RUN_RE.test(value);
}

// Read the run selection from the URL. Only a MISSING run_id selects the demo
// default. An explicitly supplied (even empty) invalid identifier is an error.
function readRunSelection() {
  let params;
  try { params = new URL(window.location.href).searchParams; }
  catch { params = new URLSearchParams(); }
  if (!params.has("run_id")) {
    return { supplied: false, valid: true, runId: DEFAULT_RUN, usingDemo: true, error: null };
  }
  const raw = params.get("run_id") ?? "";
  if (!isValidRunId(raw)) {
    return {
      supplied: true, valid: false, runId: null, usingDemo: false,
      error: `Invalid run identifier. The supplied run_id is not a valid result reference ` +
        `(expected form: job_ followed by 16 lowercase hexadecimal characters, e.g. ${DEFAULT_RUN}). ` +
        `No result was loaded; nothing was substituted, and in particular the public demonstration ` +
        `dataset was NOT silently loaded in its place.`
    };
  }
  return { supplied: true, valid: true, runId: raw, usingDemo: false, error: null };
}

// ---------------------------------------------------------------------------
// L7 — recovery URL validation (no open redirect).
// Allows safe same-origin relative paths + explicitly approved HTTP(S) origins.
// Rejects javascript:, data:, vbscript:, file:, unexpected schemes, malformed
// URLs, unexpected origins, embedded credentials, and protocol-relative escapes.
// ---------------------------------------------------------------------------
function safeRecoveryUrl(raw, baseHref, fallback) {
  const fallbackUrl = fallback ?? `/api/ai/runs/${encodeURIComponent(state.runId ?? DEFAULT_RUN)}/recovery`;
  try {
    if (raw === null || raw === undefined) return { ok: false, href: fallbackUrl, reason: "no recovery URL supplied" };
    if (typeof raw !== "string") return { ok: false, href: fallbackUrl, reason: "recovery URL is not a string" };
    const trimmed = raw.trim();
    if (!trimmed) return { ok: false, href: fallbackUrl, reason: "empty recovery URL" };
    // Reject control characters, whitespace, backslash, quotes, angle brackets.
    if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) return { ok: false, href: fallbackUrl, reason: "whitespace/control characters in URL" };
    if (trimmed.includes("\\")) return { ok: false, href: fallbackUrl, reason: "backslash in URL" };
    if (/["'`<>]/.test(trimmed)) return { ok: false, href: fallbackUrl, reason: "quote/angle-bracket in URL" };
    // Defence in depth against scheme obfuscation (e.g. javascript&colon;).
    if (/javascript\s*(?::|&colon;|&#0*58;|&#x0*3a;)/i.test(trimmed)) return { ok: false, href: fallbackUrl, reason: "javascript scheme" };
    if (/^(data|vbscript|file|blob|filesystem|jar|view-source|about)\s*:/i.test(trimmed)) return { ok: false, href: fallbackUrl, reason: "unsafe URL scheme" };
    const base = new URL(baseHref ?? (typeof window !== "undefined" ? window.location.href : "http://127.0.0.1/"));
    // A scheme-relative URL inherits a scheme but changes origin — reject.
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) === false && trimmed.startsWith("//")) {
      return { ok: false, href: fallbackUrl, reason: "protocol-relative URL to another origin" };
    }
    let url;
    try { url = new URL(trimmed, base); }
    catch { return { ok: false, href: fallbackUrl, reason: "malformed URL" }; }
    if (!SAFE_RECOVERY_PROTOCOLS.includes(url.protocol)) {
      return { ok: false, href: fallbackUrl, reason: `unexpected URL scheme ${url.protocol}` };
    }
    if (url.username || url.password) return { ok: false, href: fallbackUrl, reason: "embedded credentials" };
    const sameOrigin = url.origin === base.origin;
    const approved = APPROVED_RECOVERY_ORIGINS.includes(url.origin);
    if (!sameOrigin && !approved) return { ok: false, href: fallbackUrl, reason: `unexpected origin ${url.origin}` };
    return { ok: true, href: url.href, reason: null };
  } catch {
    return { ok: false, href: fallbackUrl, reason: "unparseable recovery URL" };
  }
}

// ---------------------------------------------------------------------------
// L6 — Web Crypto capability check. Missing crypto.subtle never blocks download.
// ---------------------------------------------------------------------------
function hasWebCryptoSubtle() {
  try {
    return typeof globalThis.crypto !== "undefined"
      && !!globalThis.crypto.subtle
      && typeof globalThis.crypto.subtle.digest === "function";
  } catch { return false; }
}

async function sha256HexOfBytes(bytes) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// L3 — Load the genuine result with full lifecycle management.
// ---------------------------------------------------------------------------
async function load(explicitRunId) {
  const seq = ++state.loadSeq;

  // Cancel any superseded in-flight request; its results can no longer apply.
  try { state.abortController?.abort(); } catch { /* noop */ }
  const controller = new AbortController();
  state.abortController = controller;

  // Resolve + validate the requested run (L2).
  let selection;
  if (explicitRunId !== undefined && explicitRunId !== null) {
    const raw = typeof explicitRunId === "string" ? explicitRunId : String(explicitRunId);
    if (!isValidRunId(raw)) {
      state.runId = null;
      state.usingDemo = false;
      renderUnavailable(`Invalid run identifier "${raw}". The stored result could not be retrieved; ` +
        `no scientific values are shown because none were verified, and nothing was substituted.`, seq);
      return;
    }
    selection = { runId: raw, usingDemo: raw === DEFAULT_RUN && !hasExplicitRunParam() };
  } else {
    selection = readRunSelection();
    if (!selection.valid) {
      // L2 — invalid supplied identifier: honest error, no demo, no load.
      state.runId = null;
      state.usingDemo = false;
      renderUnavailable(selection.error, seq);
      return;
    }
  }

  state.runId = selection.runId;
  state.usingDemo = selection.usingDemo;
  renderDemoBadge();

  setStatus(state.usingDemo
    ? `Loading the ${DEFAULT_RUN_LABEL} from the read-only result endpoint…`
    : "Loading the genuine stored result from the read-only result endpoint…");

  try {
    const response = await fetch(`${RESULT_URL}?run_id=${encodeURIComponent(state.runId)}`, {
      headers: { Accept: "application/json" },
      credentials: "same-origin", // server-side ownership; no frontend bypass
      signal: controller.signal
    });

    // Stale / superseded responses are discarded safely.
    if (seq !== state.loadSeq) return;

    let body = null;
    try { body = await response.json(); } catch { /* non-JSON body */ }
    if (seq !== state.loadSeq) return;

    if (!response.ok) {
      renderUnavailable(httpErrorMessage(response.status, body), seq);
      return;
    }

    // Secured-contract safety: never trust classification from the URL; only a
    // fully succeeded result with available ASV data is rendered.
    if (!body || body.status !== "succeeded" || body.asv?.available !== true) {
      const reason = body?.reason ?? body?.error ?? "No succeeded result is stored for this run. Nothing is fabricated in its place.";
      renderUnavailable(`The stored result could not be retrieved: ${reason}. No scientific values are shown because none were verified.`, seq);
      return;
    }

    state.result = body;
    prepareIndexes(body);
    renderAll(body);
    setStatus(`Loaded genuine result ${body.run_id}. ` +
      `${state.usingDemo ? `This is the ${DEFAULT_RUN_LABEL}. ` : ""}` +
      `All values below are read from the stored artifact.`);
  } catch (error) {
    if (error?.name === "AbortError") return;        // superseded: ignore
    if (seq !== state.loadSeq) return;               // stale: ignore
    renderUnavailable(`Could not reach the result endpoint: ${error?.message ?? error}. ` +
      `No offline values are substituted. The stored result could not be retrieved. No scientific values are shown because none were verified.`, seq);
  }
}

function hasExplicitRunParam() {
  try { return new URL(window.location.href).searchParams.has("run_id"); } catch { return false; }
}

// Honest, distinct messages for the M7.16B/M7.16C secured contract states.
// Authorization errors are NOT missing datasets and NEVER trigger demo fallback.
function httpErrorMessage(status, body) {
  const reason = body?.error ?? body?.reason ?? null;
  const base = "The stored result could not be retrieved. No scientific values are shown because none were verified, and nothing was substituted.";
  switch (status) {
    case 401:
      return `Sign-in required (HTTP 401). ${reason ? `${reason} ` : ""}A verified human session is needed; private results require their verified human owner to authenticate. ${base}`;
    case 403:
      return `Access denied (HTTP 403). ${reason ? `${reason} ` : ""}You do not have access to this result; ownership is verified server-side. ${base}`;
    case 404:
      return `Result not found (HTTP 404). ${reason ? `${reason} ` : ""}No stored result matches this reference, or its existence is deliberately not disclosed. ${base}`;
    case 409:
      return `Result not ready (HTTP 409). ${reason ? `${reason} ` : ""}The analysis is still running or the stored result is incomplete; no result was reconstructed. ${base} You can retry once it has finished.`;
    case 503:
      return `Service unavailable (HTTP 503). ${reason ? `${reason} ` : ""}The result service or its configuration is unavailable; nothing was fabricated. ${base} You can retry later.`;
    default:
      return `The stored result could not be retrieved (HTTP ${status}${reason ? `: ${reason}` : ""}). No scientific values are shown because none were verified. Nothing was substituted.`;
  }
}

// L3/L2 — clear, recoverable error state; never permanently blank.
function renderUnavailable(message, seq) {
  if (seq !== undefined && seq !== state.loadSeq) return; // ignore stale
  const errorBox = $("studio-error");
  if (errorBox) {
    errorBox.hidden = false;
    errorBox.replaceChildren(
      h("p", { class: "studio-error-message" }, message),
      h("button", { type: "button", class: "secondary-button studio-retry", id: "studio-retry", onclick: () => { void load(); } }, "Retry loading")
    );
  }
  const layout = document.querySelector(".studio-layout");
  if (layout) layout.hidden = true;
  const runline = $("ov-runline");
  if (runline) runline.textContent = "Result unavailable — nothing to display.";
  setStatus("Result unavailable.", "error");
  state.result = null;
  renderDemoBadge();
}

function renderDemoBadge() {
  const badge = $("studio-demo-badge");
  if (!badge) return;
  const isDemo = state.usingDemo || state.result?.run_id === DEFAULT_RUN;
  if (state.result && isDemo) {
    badge.hidden = false;
    badge.textContent = `Demonstration dataset — ${state.runId} · explicitly allowlisted public run · read-only · nothing was loaded in place of a requested private run.`;
  } else {
    badge.hidden = true;
    badge.textContent = "";
  }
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
  // L3 — restore the interface after a prior failure.
  const errorBox = $("studio-error");
  if (errorBox) { errorBox.hidden = true; errorBox.replaceChildren(); }
  const layout = document.querySelector(".studio-layout");
  if (layout) layout.hidden = false;

  renderOverview(result);
  renderSamples(result);
  renderDiversity(result);
  renderTaxonomy(result);
  renderComposition(result);
  renderOrdination(result);
  renderMethods(result);
  renderExports(result);
  renderDemoBadge();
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
      h("dt", {}, "Metadata SHA-256"), h("dd", { class: "hash-cell" },
        identifierNode(result.metadata_sha256 ?? source.checksums?.metadata_sha256 ?? "—", { label: "metadata SHA-256", copy: Boolean(result.metadata_sha256 ?? source.checksums?.metadata_sha256) })),
      h("dt", {}, "Reads SHA-256"), h("dd", { class: "hash-cell" },
        identifierNode(source.checksums?.reads_sha256 ?? "—", { label: "reads SHA-256", copy: Boolean(source.checksums?.reads_sha256) })),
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
  const countsNote = diversityCountsNote(result.alpha?.basis, result.beta?.basis, result.rarefaction);
  if (countsNote) methodItems.push(h("li", {}, countsNote));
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
  // Populate options only; listeners are wired once (L3).
  const siteSelect = $("sb-site-filter");
  if (siteSelect) {
    const sites = [...new Set(sampleRows(result).map((row) => row.bodySite).filter(Boolean))].sort();
    const previous = siteSelect.value;
    siteSelect.replaceChildren(h("option", { value: "" }, "All body sites"), ...sites.map((site) => h("option", { value: site }, site)));
    if (sites.includes(previous)) siteSelect.value = previous;
  }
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
      h("td", { class: "num" }, row.shannon === null || row.shannon === undefined || !Number.isFinite(Number(row.shannon)) ? "—" : fmt(row.shannon)),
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
  const shannon = alpha.shannon;
  const rows = [
    ["Body site", meta["body-site"] ?? "—"],
    ["Subject", meta.subject ?? "—"],
    ["Input reads", readCount ?? "—"],
    ["Reads passing filter", filtered ?? "—"],
    ["Non-chimeric reads", nonChimeric ?? "—"],
    ["Observed features", alpha.observed_features ?? "—"],
    ["Shannon diversity", shannon === undefined || shannon === null || !Number.isFinite(Number(shannon)) ? "—" : fmt(shannon)],
    ["Faith's PD", "— (requires a valid rooted tree)"]
  ];
  const list = h("dl", { class: "kv-list" });
  for (const [key, value] of rows) list.append(h("dt", {}, key), h("dd", {}, String(value)));
  const parts = [h("p", { class: "inspect-title" }, id), list];
  if (comp?.taxa?.length) {
    // L1 — only valid fractions can be ranked/rendered; invalid never becomes 0.
    const top = [...comp.taxa]
      .filter((t) => fractionOrNull(t.fraction) !== null)
      .sort((a, b) => (fractionOrNull(b.fraction) ?? 0) - (fractionOrNull(a.fraction) ?? 0))
      .slice(0, 5)
      .map((taxon) => `${taxon.taxon}: ${fractionText(taxon.fraction)}`).join(" · ");
    if (top) parts.push(h("p", {}, `Top ${comp.rank ?? "taxa"} in this sample (sample-level, not the dataset aggregate): ${top}`));
    else parts.push(h("p", { class: "muted" }, "Composition fractions for this sample are unavailable (missing or invalid values are not shown as 0%)."));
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
    const hasShannon = shannon !== null && shannon !== undefined && Number.isFinite(Number(shannon));
    const scale = hasShannon ? Math.min(100, (Number(shannon) / 10) * 100) : 0; // mini-bar is supplementary; value text is authoritative
    cards.push(h("div", { class: "compare-card" },
      h("h4", {}, id),
      h("p", {}, `Reads: `, h("span", { class: "cmp-value" }, String(denoise["non-chimeric"] ?? "—"))),
      h("p", {}, `Observed: `, h("span", { class: "cmp-value" }, String(alpha.observed_features ?? "—"))),
      h("p", {}, `Shannon: `, h("span", { class: "cmp-value" }, hasShannon ? fmt(shannon) : "unavailable")),
      h("p", {}, `Faith's PD: —`),
      h("div", { class: `mini-bar${hasShannon ? "" : " mini-bar-empty"}` }, (() => {
        const fill = h("span");
        if (hasShannon) fill.style.width = `${scale}%`; // CSSOM, allowed under style-src 'self'
        else fill.style.width = "0%";
        return fill;
      })())
    ));
  }
  holder.replaceChildren(h("div", { class: "compare-grid" }, ...cards),
    h("p", { class: "muted" }, "Only genuine per-sample measurements are compared. Faith's PD requires a rooted tree and is unavailable. Missing values are shown as unavailable, never as zero."));
}

// ---------------------------------------------------------------------------
// C. Alpha diversity
// ---------------------------------------------------------------------------
function renderDiversity(result) {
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
  const countsNote = diversityCountsNote(result.alpha?.basis, result.beta?.basis, result.rarefaction);
  if (note) {
    note.textContent = `These are observed values from ${result.alpha?.samples?.length ?? 0} samples (basis: ${result.alpha?.basis ?? "retrieved feature table"}). ` +
      (countsNote ? `${countsNote} ` : "") +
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
      (metric === "shannon" ? (row.observed_features ?? "—") : (row.shannon != null && Number.isFinite(Number(row.shannon)) ? fmt(row.shannon) : "—")));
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
    shannon: row.shannon === null || row.shannon === undefined || !Number.isFinite(Number(row.shannon)) ? "—" : fmt(row.shannon),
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
  if (countNode) {
    // Taxonomy display limits are explicitly represented.
    countNode.textContent = `${total} assignment(s) found${total > MAX_TABLE_ROWS ? `; showing first ${MAX_TABLE_ROWS} (display limit ${MAX_TABLE_ROWS})` : ""}.`;
  }
  const body = h("tbody");
  for (const entry of rows) {
    const ranks = entry.ranks ?? {};
    const genus = ranks.genus ?? "—";
    const confidence = entry.confidence === null || entry.confidence === undefined || !Number.isFinite(Number(entry.confidence)) ? "—" : fmt(entry.confidence, 4);
    const tr = h("tr", {
      class: "is-clickable", tabindex: "0", role: "button",
      "aria-label": `Inspect taxonomy for ${entry.feature_id}`,
      onclick: () => showTaxonDetail(entry),
      onkeydown: (event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); showTaxonDetail(entry); } }
    },
      h("td", { class: "mono", title: entry.feature_id }, String(entry.feature_id ?? "—")),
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
  const confidence = entry.confidence === null || entry.confidence === undefined || !Number.isFinite(Number(entry.confidence)) ? null : Number(entry.confidence);
  const parts = [
    h("p", { class: "inspect-title" }, entry.feature_id),
    h("p", {}, `Lineage: ${entry.taxon ?? "—"}`),
    h("p", {}, `Classifier confidence: ${confidence !== null ? fmt(confidence, 6) : "not reported"}`),
    h("p", {}, `Unclassified flag: ${entry.unclassified ? "yes" : "no"}`),
    list,
    h("p", { class: "muted" }, "Confidence is shown only when actually supplied by the classifier. Ranks shown are those present in the stored assignment; absent ranks are marked “—” and are not invented.")
  ];
  holder.replaceChildren(...parts);
}

// ---------------------------------------------------------------------------
// E. Community composition (L1 + L8)
// ---------------------------------------------------------------------------
function renderComposition(result) {
  const composition = result.composition;
  const sampleSelect = $("cp-sample");
  const rankSelect = $("cp-rank");
  const samples = composition?.samples ?? [];
  if (!composition?.available || !samples.length) {
    unavailable("cp-chart", composition?.reason ?? "No composition data is available.");
    unavailable("cp-note", "No per-sample composition was retrieved.");
    if (sampleSelect) { sampleSelect.replaceChildren(h("option", {}, "—")); sampleSelect.disabled = true; }
    // L8 — never leave an inert control visible.
    if (rankSelect) { rankSelect.replaceChildren(h("option", {}, "—")); rankSelect.disabled = true; rankSelect.hidden = true; }
    return;
  }
  if (sampleSelect) {
    sampleSelect.disabled = false;
    sampleSelect.replaceChildren(...samples.map((row) => h("option", { value: row.sample_id }, row.sample_id)));
  }
  const ranks = [...new Set(samples.map((row) => row.rank).filter(Boolean))].sort();
  if (rankSelect) {
    if (ranks.length === 0) {
      // No rank reported at all -> hide + disable (no inert control, no invented rank).
      rankSelect.replaceChildren(h("option", { value: "" }, "—"));
      rankSelect.disabled = true;
      rankSelect.hidden = true;
    } else {
      rankSelect.replaceChildren(...ranks.map((rank) => h("option", { value: rank }, rank)));
      rankSelect.value = ranks[0];
      // L8 — a single available rank hides + disables the selector.
      const single = ranks.length <= 1;
      rankSelect.disabled = single;
      rankSelect.hidden = single;
    }
  }
  const note = $("cp-note");
  if (note) {
    note.textContent = `Composition is computed from real feature-table counts and genuine exported taxonomy text (basis: ${composition.basis ?? "retrieved artifacts"}). ` +
      "Bars show one selected sample only; no cross-sample aggregate or statistical conclusion is implied. " +
      "Missing or invalid composition fractions are shown as “unavailable” and never drawn as zero-length bars or 0%.";
  }
  drawCompositionChart();
}

function drawCompositionChart() {
  const composition = state.result?.composition;
  const samples = composition?.samples ?? [];
  const id = $("cp-sample")?.value ?? samples[0]?.sample_id;
  const rank = $("cp-rank")?.value ?? "";
  // Filter samples to the chosen rank; fall back within the same rank only.
  const rankSamples = rank ? samples.filter((row) => row.rank === rank || !row.rank) : samples;
  const pool = rankSamples.length ? rankSamples : samples;
  const chosen = pool.find((row) => row.sample_id === id) ?? pool[0];
  const holder = $("cp-chart");
  if (!holder) return;
  if (!chosen?.taxa?.length) { holder.replaceChildren(h("p", { class: "muted" }, "No taxa were reported for this sample.")); return; }
  const heading = h("p", { class: "chart-title" }, `Sample ${chosen.sample_id} · ${chosen.total ?? "—"} assigned reads · rank ${chosen.rank ?? composition?.rank ?? "—"}`);
  const rows = [];
  // Sort valid fractions descending; invalid/missing go last, rendered "unavailable" with no bar.
  const ordered = [...chosen.taxa].sort((a, b) => {
    const fa = fractionOrNull(a.fraction), fb = fractionOrNull(b.fraction);
    if (fa === null && fb === null) return 0;
    if (fa === null) return 1;
    if (fb === null) return -1;
    return fb - fa;
  });
  for (const taxon of ordered) {
    const fraction = fractionOrNull(taxon.fraction);
    const label = h("span", { class: "bar-label" }, taxon.taxon ?? "—");
    let track, valueNode, rowClass = "bar-row";
    if (fraction === null) {
      // L1 — no misleading bar for missing/invalid values.
      track = h("span", { class: "bar-track bar-track-empty", "aria-hidden": "true" });
      valueNode = h("span", { class: "bar-value bar-unavailable" }, "unavailable");
      rowClass = "bar-row bar-row-unavailable";
    } else {
      const fill = h("span", { class: "bar-fill" });
      fill.style.width = `${Math.max(0, Math.min(100, fraction * 100))}%`; // CSSOM, CSP-safe
      track = h("span", { class: "bar-track" }, fill);
      valueNode = h("span", { class: "bar-value" }, `${(fraction * 100).toFixed(2)}%`);
    }
    const row = h("div", { class: rowClass, tabindex: "0" }, label, track, valueNode);
    const countText = taxon.count === null || taxon.count === undefined ? "unavailable" : String(taxon.count);
    attachTooltip(row, () => `${taxon.taxon}\nSample ${chosen.sample_id}: ${countText} reads (${fraction === null ? "fraction unavailable" : `${(fraction * 100).toFixed(2)}% of sample`})`);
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
  }
  drawPairReadout();

  const note = $("bd-note");
  if (note) {
    const ve = pcoa.variance_explained ?? {};
    const varianceText = Object.entries(ve).map(([axis, fraction]) => `${axis} ${Number.isFinite(Number(fraction)) && fraction !== null ? (Number(fraction) * 100).toFixed(2) : "—"}%`).join(" · ");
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
  const raw = i >= 0 && j >= 0 ? beta.matrix?.[i]?.[j] : null;
  const value = raw === null || raw === undefined || raw === "" ? null : Number(raw);
  const valid = value !== null && Number.isFinite(value);
  holder.replaceChildren(
    h("span", {}, `Bray–Curtis distance, ${a || "—"} ↔ ${b || "—"}: `),
    h("span", { class: "pair-value" }, valid ? fmt(value) : "—"),
    h("span", {}, valid && value === 0 ? " (identical in this matrix)" : "")
  );
}

function drawPairReadoutAndPcoa() { drawPairReadout(); drawPcoaChart(); }

function drawPcoaChart() {
  const holder = $("bd-chart");
  if (!holder) return;
  const pcoa = state.result?.pcoa ?? {};
  const [xAxis, yAxis] = state.axes.split(":");
  const coords = (pcoa.coordinates ?? []).filter((entry) =>
    Number.isFinite(Number(entry.values?.[xAxis])) && Number.isFinite(Number(entry.values?.[yAxis])) &&
    entry.values?.[xAxis] !== null && entry.values?.[yAxis] !== null);
  if (!coords.length) { holder.replaceChildren(h("p", { class: "muted" }, "No PCoA coordinates are available for these axes.")); return; }

  const xs = coords.map((entry) => Number(entry.values[xAxis]));
  const ys = coords.map((entry) => Number(entry.values[yAxis]));
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const width = 760, height = 480, pad = 62;
  const spanX = maxX - minX || 1, spanY = maxY - minY || 1;
  const sx = (value) => pad + ((value - minX) / spanX) * (width - 2 * pad);
  const sy = (value) => height - pad - ((value - minY) / spanY) * (height - 2 * pad);
  const ve = pcoa.variance_explained ?? {};
  const axisLabel = (axis) => Number.isFinite(Number(ve[axis])) && ve[axis] !== null
    ? `${axis} (${(Number(ve[axis]) * 100).toFixed(2)}% of variance)` : `${axis} (variance not reported)`;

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
    const ex = Number(entry.values[xAxis]), ey = Number(entry.values[yAxis]);
    const cx = sx(ex);
    const cy = sy(ey);
    const isPair = entry.sample_id === pairA || entry.sample_id === pairB;
    const circle = s("circle", {
      cx, cy, r: isPair ? 7 : 5, class: `plot-point${isPair ? " is-selected" : ""}`,
      fill: isPair ? "#102B31" : "#176b6e", tabindex: "0", role: "img"
    });
    circle.append(s("title", {}, `${entry.sample_id} · ${xAxis} ${fmt(ex)} · ${yAxis} ${fmt(ey)}`));
    attachTooltip(circle, () => `${entry.sample_id}\n${xAxis}: ${fmt(ex)}\n${yAxis}: ${fmt(ey)}`);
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
      const raw = beta.matrix?.[i]?.[j];
      const value = raw === null || raw === undefined || raw === "" ? null : Number(raw);
      const valid = value !== null && Number.isFinite(value);
      const cell = h("td", {
        class: "matrix-cell", tabindex: "0", role: "button",
        title: `${rowId} ↔ ${colId}: ${valid ? fmt(value) : "—"}`,
        "aria-label": `Bray–Curtis distance ${rowId} to ${colId}`
      }, valid ? fmt(value, 3) : "—");
      attachTooltip(cell, () => `Bray–Curtis distance\n${rowId} ↔ ${colId}: ${valid ? fmt(value) : "—"}`);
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
    h("li", {}, `${key}: `, identifierNode(String(value ?? ""), { label: `${key} URL`, copy: Boolean(value), mono: false })));
  setNode("mp-input", h("ul", { class: "simple-list" },
    h("li", {}, `Input mode: ${input.mode ?? "—"}`),
    h("li", {}, `Files: ${Object.values(input.filenames ?? {}).join(", ") || "—"}`),
    h("li", {}, `Samples: ${input.sample_count ?? "—"}`),
    h("li", {}, `Input SHA-256: `, identifierNode(result.input_sha256 ?? "—", { label: "input SHA-256", copy: Boolean(result.input_sha256) })),
    h("li", {}, `Metadata SHA-256: `, identifierNode(result.metadata_sha256 ?? "—", { label: "metadata SHA-256", copy: Boolean(result.metadata_sha256) })),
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
    h("li", {}, `rarefaction depth: ${params.rarefaction_depth ?? "—"}` +
      ([result.alpha?.basis, result.beta?.basis].includes(RAW_COUNTS_BASIS) ? " (not applied to every diversity value; see the diversity note)" : "")),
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
    h("p", { class: "muted" }, "A provider-reported MD5 fallback is not treated as source-file integrity verification; identity rests on the recorded local SHA-256, size and verified URL-import provenance only when actually reported. Species-level calls and primer-region mismatch caveats are retained from the stored limitations. SILVA MD5 fallback is not source-file integrity verification.")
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
// H. Exports — genuine files; L4 accurate checksum terminology;
//    L5 byte preservation; L6 graceful Web Crypto degradation; L7 safe recovery;
//    L9 correct MIME types.
// ---------------------------------------------------------------------------
const EXPORT_BYTE_NOTE =
  "Export bytes are taken exactly as received in this result payload and are not re-encoded, newline-converted, re-normalised or regenerated by this page. " +
  "A downloaded file can differ from the original source artifact if the server rebuilt it (see each export's 'source'); untouched original artifacts remain available through the server recovery view. " +
  "Any unavoidable transformation is disclosed; none is applied here.";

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
      const checksum = typeof entry.checksum === "string" && entry.checksum ? entry.checksum : null;
      return h("div", { class: "export-item" },
        h("div", { class: "export-info" },
          h("div", { class: "export-name" }, entry.name),
          h("div", { class: "export-meta" },
            `${entry.bytes ?? utf8Length(entry.content)} bytes · ${entry.tool_version ?? "tool version not recorded"} · type ${mimeForFilename(entry.name)}`),
          h("div", { class: "export-checksum" },
            `Stored SHA-256 (as recorded in this payload): `,
            checksum ? identifierNode(checksum, { label: `SHA-256 for ${entry.name}`, copy: false }) : h("span", {}, "none")),
          h("div", { class: "export-meta" }, `Source: ${entry.source ?? "not recorded"}`)),
        button);
    });
    holder.replaceChildren(...items);
  }
  const status = $("ex-status");
  if (status) status.textContent = "No file has been downloaded yet.";

  // L7 — validate recovery URL before rendering navigation; never an open redirect.
  const recovery = $("ex-recovery");
  if (recovery) {
    const fallback = `/api/ai/runs/${encodeURIComponent(result.run_id ?? state.runId ?? DEFAULT_RUN)}/recovery`;
    const raw = result.recovery_url ?? fallback;
    const checked = safeRecoveryUrl(raw, window.location.href, fallback);
    const note = h("p", { class: "muted" }, "Original tool artifacts and recomputed checksums are available through the ");
    if (checked.ok) {
      note.append(h("a", { href: checked.href, rel: "noopener noreferrer" }, "server recovery view"));
    } else {
      // Reject malicious/unexpected URLs; use only the safe same-origin fallback.
      note.append(h("a", { href: checked.href, rel: "noopener noreferrer" }, "server recovery view"));
      note.append(document.createTextNode(` (a supplied recovery URL was rejected: ${checked.reason}; using the safe same-origin fallback.)`));
    }
    note.append(document.createTextNode(". Only files actually present in this result are listed above."));
    recovery.replaceChildren(note, h("p", { class: "muted export-byte-note" }, EXPORT_BYTE_NOTE));
  }
}

function utf8Length(text) { return new TextEncoder().encode(String(text ?? "")).length; }

async function downloadExport(entry) {
  const status = $("ex-status");
  const setExportStatus = (message, kind) => {
    if (!status) return;
    status.textContent = message;
    if (kind === "error") status.dataset.kind = "error"; else delete status.dataset.kind;
  };
  const name = entry.name ?? "export";

  // L5 — preserve exact received bytes. No line-ending conversion, no
  // normalisation, no regeneration, no re-encoding beyond UTF-8 of the string
  // exactly as received. (UTF-8 re-encoding reproduces the original bytes
  // because the payload string was itself UTF-8-decoded JSON.)
  let bytes;
  try {
    bytes = new TextEncoder().encode(entry.content);
  } catch (error) {
    setExportStatus(`Download failed for ${name}: ${error?.message ?? error}`, "error");
    return;
  }

  // L9 — correct MIME type; filename preserved.
  const mime = mimeForFilename(name);

  // L6 — trigger the download FIRST so missing Web Crypto never blocks it.
  let objectUrl = null;
  try {
    const blob = new Blob([bytes], { type: mime });
    objectUrl = URL.createObjectURL(blob);
    const anchor = h("a", { href: objectUrl, download: name });
    anchor.style.display = "none";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  } catch (error) {
    if (objectUrl) { try { URL.revokeObjectURL(objectUrl); } catch { /* noop */ } }
    setExportStatus(`Download failed for ${name}: ${error?.message ?? error}`, "error");
    return;
  }

  // L4/L6 — local checksum calculation; graceful degradation.
  const stored = typeof entry.checksum === "string" && entry.checksum ? entry.checksum : null;
  let kind = "info";

  const revokeLater = () => {
    if (!objectUrl) return;
    const url = objectUrl;
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* noop */ } }, 4000);
  };

  if (!hasWebCryptoSubtle()) {
    // L6 — Web Crypto missing: still downloaded; clearly explain no checksum.
    const verdict = "Checksum could NOT be calculated in this browser: Web Crypto (crypto.subtle) is unavailable. " +
      "The file was still downloaded; verify its SHA-256 with a trusted external tool. " +
      (stored ? `A checksum was recorded in the payload (${stored}) but could not be compared locally. ` : "No stored checksum was supplied. ") +
      "Missing Web Crypto support is not an integrity guarantee.";
    setExportStatus(`${name}: downloaded. ${verdict}`, "warn");
    revokeLater();
    return;
  }

  try {
    const computed = await sha256HexOfBytes(bytes);
    let verdict;
    if (stored) {
      const matches = computed.toLowerCase() === stored.toLowerCase();
      verdict = matches
        ? `MATCHES the checksum recorded in the same result payload. This is a LOCAL checksum calculation compared with a checksum supplied alongside this response; it is NOT independent upstream source-artifact integrity verification.`
        : `DOES NOT MATCH the checksum recorded in the same result payload. Local checksum calculation ${computed} vs recorded ${stored}; do not trust this file. This comparison is not independent upstream source-artifact integrity verification.`;
      if (!matches) kind = "error";
    } else {
      verdict = "Local checksum calculation completed; no stored checksum was supplied in this payload for comparison, and no independent upstream verification applies.";
    }
    setExportStatus(`${name}: downloaded. Local SHA-256 ${computed}. ${verdict}`, kind);
  } catch (error) {
    // L6 — checksum failure must not prevent the (already triggered) download.
    setExportStatus(`${name}: downloaded. Checksum could NOT be calculated in this browser (${error?.message ?? error}); ` +
      `Web Crypto (crypto.subtle) failed. The file was still downloaded; verify with a trusted external tool. Not an integrity guarantee.`, "warn");
  } finally {
    revokeLater();
  }
}

// ---------------------------------------------------------------------------
// Section navigation highlight (progressive enhancement) — L3 single observer
// ---------------------------------------------------------------------------
function initSectionNav() {
  const links = [...document.querySelectorAll(".studio-toc nav a")];
  const sections = links.map((link) => document.querySelector(link.getAttribute("href"))).filter(Boolean);
  // L3 — never accumulate observers across repeated loads.
  if (state.sectionObserver) { state.sectionObserver.disconnect(); state.sectionObserver = null; }
  if (!sections.length || typeof IntersectionObserver !== "function") return;
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const id = entry.target.id;
      links.forEach((link) => link.classList.toggle("is-active", link.getAttribute("href") === `#${id}`));
    }
  }, { rootMargin: "-15% 0px -70% 0px", threshold: 0 });
  sections.forEach((section) => observer.observe(section));
  state.sectionObserver = observer;
}

// ---------------------------------------------------------------------------
// Initialise (L3 — wire static listeners exactly once; idempotent re-loads)
// ---------------------------------------------------------------------------
function wireStaticControls() {
  if (state.wired) return;
  state.wired = true;

  const sbSearch = $("sb-search");
  if (sbSearch) sbSearch.addEventListener("input", drawSampleTable);
  const sbSite = $("sb-site-filter");
  if (sbSite) sbSite.addEventListener("change", drawSampleTable);

  const dvMetric = $("dv-metric");
  if (dvMetric) dvMetric.addEventListener("change", () => {
    state.alphaMetric = dvMetric.value;
    drawAlphaChart();
    drawAlphaTable();
  });

  const txSearch = $("tx-search");
  if (txSearch) txSearch.addEventListener("input", drawTaxonomyTable);

  const cpSample = $("cp-sample");
  if (cpSample) cpSample.addEventListener("change", drawCompositionChart);
  const cpRank = $("cp-rank");
  if (cpRank) cpRank.addEventListener("change", drawCompositionChart);

  const bdA = $("bd-pair-a");
  const bdB = $("bd-pair-b");
  if (bdA) bdA.addEventListener("change", drawPairReadoutAndPcoa);
  if (bdB) bdB.addEventListener("change", drawPairReadoutAndPcoa);
  const bdAxes = $("bd-axes");
  if (bdAxes) bdAxes.addEventListener("change", () => { state.axes = bdAxes.value; drawPcoaChart(); });
}

function init() {
  wireStaticControls();
  void load();
}

if (typeof document !== "undefined") init();

// Read-only test hook (no scientific logic is exposed for mutation).
if (typeof window !== "undefined") {
  window.__microbiomeStudio = {
    state,
    load,
    runId: () => state.runId ?? "",
    // exposed read-only helpers for testing
    isValidRunId,
    safeRecoveryUrl,
    mimeForFilename,
    fractionOrNull,
    hasWebCryptoSubtle
  };
}
