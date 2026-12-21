/* Homepage research activity — real browser-local M7.12 history only.
   No network, no invented runs, no cross-device claims. */
import { readIndex } from "./research-history.js";

const WORKFLOW_LABEL = { phylo: "Phylogenetics", "16s": "16S identification", protein: "Protein annotation", microbiome: "Microbiome", unknown: "Analysis" };
// The index stores these statuses (research-history.js STATUSES).
const STATUS_VIEW = { completed: ["Completed", "is-success"], running: ["Running", "is-info"], failed: ["Failed", "is-error"], awaiting_user_action: ["Needs action", "is-warning"], unknown: ["Status not recorded", ""] };

function el(tag, className, text) { const n = document.createElement(tag); if (className) n.className = className; if (text != null) n.textContent = String(text); return n; }

function render() {
  const list = document.getElementById("research-activity-list");
  const empty = document.getElementById("research-activity-empty");
  if (!list || !empty) return;
  let entries = [];
  try { entries = readIndex().entries; } catch { entries = []; }
  const recent = entries.slice().sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || ""))).slice(0, 6);
  list.replaceChildren();
  if (recent.length === 0) { empty.hidden = false; return; }
  empty.hidden = true;
  const table = el("ul", "research-activity-list");
  for (const entry of recent) {
    const li = el("li", "activity-item");
    const meta = el("div", "activity-meta");
    const label = WORKFLOW_LABEL[entry.workflow_type] || "Analysis";
    meta.append(el("span", "activity-workflow", label));
    const [statusLabel, statusClass] = STATUS_VIEW[entry.status] || STATUS_VIEW.unknown;
    meta.append(el("span", ("status-badge " + statusClass).trim(), statusLabel));
    const title = el("a", "activity-title", entry.title || `${label} ${entry.run_id}`);
    // Open this exact run, not an empty copy of the tool that produced it.
    title.href = `history.html?run=${encodeURIComponent(entry.run_id)}`;
    const when = el("time", "activity-time", entry.created_at ? new Date(entry.created_at).toLocaleString() : "time not recorded");
    const id = el("code", "activity-id", entry.run_id);
    li.append(title, meta, when, id);
    table.append(li);
  }
  list.append(table);
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", render); else render();
