// M7.21 UI and routing tests. Static source assertions plus real Worker route
// dispatch with stubbed handlers. No browser network access and no provider.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { createFetch, handlers, ROUTES } from "../worker.js";
import { setup, makeContext } from "./helpers/m7_21.mjs";
import { onOrchestrationStatus } from "../functions/api/assistant/orchestration.js";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const html = read("../public/research-assistant.html");
const js = read("../public/js/research-assistant.js");
const css = read("../public/css/research-assistant.css");

test("routing: both orchestration handlers and explicit static routes are registered", () => {
  assert.equal(typeof handlers.orchestrationStatus, "function");
  assert.equal(typeof handlers.orchestrationReason, "function");
  const status = ROUTES.find((route) => route.key === "orchestrationStatus");
  const reason = ROUTES.find((route) => route.key === "orchestrationReason");
  assert.ok(status && reason);
  assert.equal(status.re.test("/api/assistant/orchestration/status"), true);
  assert.equal(reason.re.test("/api/assistant/orchestration/reason"), true);
  const indexStatus = ROUTES.indexOf(status);
  // Auth is intentionally first; the assistant and API catch-alls must follow.
  for (const key of ["workspace", "providers"]) {
    assert.ok(ROUTES.findIndex((route) => route.key === key) > indexStatus, `${key} precedes orchestration`);
  }
});

test("routing: stub handlers receive the two orchestration paths", async () => {
  const seen = [];
  const fetchImpl = createFetch({
    orchestrationStatus: (ctx) => { seen.push("status"); return new Response("status"); },
    orchestrationReason: (ctx) => { seen.push("reason"); return new Response("reason"); }
  });
  await fetchImpl(new Request("https://x.test/api/assistant/orchestration/status"), {}, {});
  await fetchImpl(new Request("https://x.test/api/assistant/orchestration/reason"), {}, {});
  assert.deepEqual(seen, ["status", "reason"]);
});

test("routing: real Worker serves the truthful disabled status without static fallback", async () => {
  const fixture = await setup();
  const fetchImpl = createFetch();
  const response = await fetchImpl(new Request("https://x.test/api/assistant/orchestration/status", {
    headers: { cookie: fixture.session.cookie }
  }), fixture.env, {});
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
  const body = await response.json();
  assert.equal(body.available, false);
  assert.equal(body.reason, "no_enabled_llm_provider");
  assert.equal(fixture.records.length, 0);
});

test("UI: orchestration panel exists on the research assistant page with honest banner", () => {
  for (const id of [
    "ra-orch", "ra-orch-title", "ra-orch-banner", "ra-orch-banner-title", "ra-orch-provider-chip",
    "ra-orch-form", "ra-orch-question", "ra-orch-run", "ra-orch-output",
    "ra-orch-generated", "ra-orch-app", "ra-orch-gen-badge"
  ]) {
    assert.ok(html.includes(`id="${id}"`), `missing orchestration element ${id}`);
  }
  assert.match(html, /AI model unavailable — no authorized provider configured\. Structured deterministic guidance only\./);
  assert.match(html, /AI-generated — unverified phrasing/);
  assert.match(html, /Deterministic \/ server-verified/);
  assert.match(html, /href="ai\.html#plan-panel"/);
});

test("UI: no fake thinking/progress/success indicators", () => {
  assert.doesNotMatch(html, /thinking\.\.\.|Analyzing\.\.\.|Generating\.\.\.|AI is working/i);
  assert.doesNotMatch(js, /setInterval/);
  assert.doesNotMatch(html, /aria-busy="true"/);
});

test("UI: model rationale renders only in the unverified generated card", () => {
  const generatedStart = js.indexOf("if (generated) {");
  const appStart = js.indexOf("const app = payload?.app_state");
  const runStart = js.indexOf("async function runOrchestration");
  assert.ok(generatedStart > 0 && appStart > generatedStart && runStart > appStart);
  const generatedBlock = js.slice(generatedStart, appStart);
  const appBlock = js.slice(appStart, runStart);
  assert.match(generatedBlock, /step\.rationale/);
  assert.match(generatedBlock, /step\.data_required/);
  assert.match(generatedBlock, /step\.scientific_assumptions/);
  assert.doesNotMatch(appBlock, /step\.rationale/);
  assert.doesNotMatch(appBlock, /step\.data_required/);
  assert.doesNotMatch(appBlock, /step\.scientific_assumptions/);
  assert.match(appBlock, /Server and catalog facts only/);
});

test("UI: generated and deterministic sections are rendered separately", () => {
  assert.match(js, /renderOrchestration\(payload\)/);
  assert.match(js, /payload\?\.generated/);
  assert.match(js, /generated\.evidence_status|generated\.explanation/);
  assert.match(js, /payload\?\.app_state/);
  assert.match(js, /const app = payload\?\.app_state/);
  assert.match(js, /const plan = app\.plan/);
  assert.match(js, /const execution = app\.execution/);
  assert.match(js, /generatedCard\.hidden = !generated/);
  assert.match(js, /ai\.html\?plan_id=/);
  assert.match(js, /encodeURIComponent\(planId\)/);
});

test("UI: browser-local conversation persistence is unchanged", () => {
  assert.match(js, /m718\.researchAssistant\.conversations\.v2\.scope_/);
  assert.match(js, /localStorage\.setItem\(key, JSON\.stringify\(state\.conversations\)\)/);
  // Orchestration never appends to the persisted conversation entries.
  assert.doesNotMatch(js, /appendEntry\([^)]*orchestration/);
});

test("UI: responsive orchestration layout uses existing tokens", () => {
  assert.match(css, /\.ra-orch-grid/);
  assert.match(css, /var\(--space-/);
  assert.match(css, /@media \(max-width: 980px\)[\s\S]*\.ra-orch-grid \{ grid-template-columns: 1fr; \}/);
  assert.match(css, /@media \(max-width: 390px\)[\s\S]*\.ra-orch \{ padding: var\(--space-3\); \}/);
});

test("UI: reason endpoint fetch never sends identity fields", () => {
  assert.match(js, /\/api\/assistant\/orchestration\/reason/);
  const call = js.slice(js.indexOf("async function runOrchestration"), js.indexOf("// -------------------------------------------------------- deterministic actions"));
  for (const field of ["owner:", "researcher_id:", "user_id:"]) {
    assert.equal(call.includes(field), false, `browser sent forbidden field ${field}`);
  }
});

test("status handler rejects non-GET via shared method gate", async () => {
  const fixture = await setup();
  const response = await onOrchestrationStatus(makeContext(fixture.env, { method: "POST" }));
  assert.equal(response.status, 405);
});

test("UI: approval handoff uses only an opaque canonical plan id and AI Workspace reads the existing owner-scoped route", () => {
  const workspace = read("../public/js/ai-workspace.js");
  assert.match(js, /savedApproval\?\.available === true/);
  assert.match(js, /\^plan_\[0-9a-f\]\{16\}\$/);
  assert.match(js, /ai\.html\?plan_id=\$\{encodeURIComponent\(planId\)\}#plan-panel/);
  assert.doesNotMatch(js, /approval\.href\s*=\s*[^;]*fasta/i);
  assert.match(workspace, /function restoreApprovalPlanFromUrl\(\)/);
  assert.match(workspace, /URLSearchParams\(window\.location\.search\)\.get\("plan_id"\)/);
  assert.match(workspace, /api\/ai\/plans\/\$\{encodeURIComponent\(planId\)\}/);
  assert.match(workspace, /renderPlan\(plan, plan\.fasta_preflight \?\? null\)/);
  assert.match(workspace, /restoreApprovalPlanFromUrl\(\)/);
});
