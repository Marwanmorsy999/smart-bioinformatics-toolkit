// M7.21 evidence generator. Real Chromium, file:// page, offline fetch stubs.
// The orchestration status payloads come from the REAL handlers; the disabled
// structured plan is assembled by the REAL deterministic builder/validator
// helpers. No model provider is enabled, contacted or simulated.

import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

import { validateOrchestrationResponse } from "../functions/api/assistant/_orchestration-contract.js";
import { validDoubleResponse, TEST_DOUBLE_LABEL, ALL_SENTINELS } from "./fixtures/m7_21_model_double.mjs";
import { onOrchestrationStatus } from "../functions/api/assistant/orchestration.js";
import {
  buildModelContext, assembleValidatedPlan, deterministicSteps
} from "../functions/api/assistant/orchestration.js";
import { listCatalog } from "../providers/tools/registry.js";
import { buildPlan, DETERMINISTIC_PROVIDER } from "../functions/api/ai/planner.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const PAGE = "file://" + resolve(HERE, "../public/research-assistant.html").replace(/\\/g, "/");
const SHOTS = resolve(HERE, "../../evidence-m7-21");
mkdirSync(SHOTS, { recursive: true });

const PROJECT_ID = "proj_a1b2c3d4e5f60718";
const DATASET_ID = "ds_0123456789abcdef";
const QUESTION = "Profile this FASTA with local statistics";

async function jsonOf(response) {
  return response.json();
}

const statusRequest = new Request("https://orchestration.local/api/assistant/orchestration/status");
const orchestrationStatus = await jsonOf(await onOrchestrationStatus({
  request: statusRequest, env: {}, params: {}, deps: {}
}));
assert.equal(orchestrationStatus.available, false);

const catalog = listCatalog();
const context = {
  project: {
    id: PROJECT_ID, name: "Associations and profiling", description: "Metadata-only project for the M7.21 evidence page.",
    scientific_objective: "Document which analyses are possible before any approval.",
    status: "active", dataset_count: 1, run_count: 1
  },
  datasets: [{
    id: DATASET_ID, filename: "samples.fasta", file_format: "fasta",
    validation_state: "validated", source: "owner-scoped workspace upload"
  }],
  runs: [{ id: "run_1234567890abcdef", state: "planned", workflow_id: "16s-rrna-identification" }]
};
const minimized = buildModelContext({ context, catalog });
const deterministic = buildPlan({ text: QUESTION, datasetId: DATASET_ID, provider: DETERMINISTIC_PROVIDER });
const emptyValidated = {
  explanation: "", clarifying_questions: [], dataset_observations: [], proposed_steps: [],
  required_inputs: [], tool_recommendations: [], limitations: [], expected_outputs: [],
  sources_evidence: [], status: "incomplete"
};
if (deterministic.plan) emptyValidated.proposed_steps = deterministicSteps(deterministic, catalog);
const assembly = assembleValidatedPlan({
  validated: emptyValidated, catalog, question: QUESTION, minimized, deterministic, datasetId: DATASET_ID
});

const payloads = {
  "/api/assistant/identity": {
    authenticated: true, account_scope: "scope_a1b2c3d4e5f6", mode: "human_session", notice: "Browser-local namespace only."
  },
  "/api/workspace/projects": {
    projects: [{ id: PROJECT_ID, name: context.project.name, description: context.project.description }]
  },
  [`/api/assistant/context?project=${PROJECT_ID}`]: {
    deterministic: true, access: "human_session", project: context.project,
    datasets: context.datasets, runs: context.runs, provider: { available: false, reason: "no_enabled_llm_provider" },
    generated_at: "2026-11-29T00:00:00.000Z"
  },
  "/api/assistant/status": {
    available: false, reason: "no_enabled_llm_provider", type: "assistant_provider_unavailable",
    notice: "AI chat is unavailable: no authorized model provider is configured for this deployment."
  },
  "/api/assistant/orchestration/status": orchestrationStatus,
  "/api/assistant/orchestration/reason": {
    available: false,
    error: "AI model unavailable: no authorized model provider is configured. Nothing was generated.",
    type: "assistant_provider_unavailable", reason: "no_enabled_llm_provider",
    generated: false, generated_section: null,
    app_state: {
      deterministic: true, context: minimized.context, context_sources: minimized.sources,
      context_chars: minimized.chars, context_truncated: minimized.truncated,
      catalog_version: assembly.plan.evidence_basis.catalog_version,
      validation: {
        valid: null, model_response_received: false, errors: [],
        rejected_tools: assembly.rejected_tools, rejected_params: assembly.rejected_params,
        rejected_sources: assembly.rejected_sources
      },
      plan: assembly.plan, execution: assembly.plan.execution
    },
    generated_at: "2026-11-29T00:00:00.000Z",
    notice: "Structured deterministic guidance only. No model was contacted and no text was generated."
  }
};

const initScript = `
  window.__m721FetchLog = [];
  window.__m721Payloads = ${JSON.stringify(payloads)};
  window.fetch = async (url, options = {}) => {
    const path = String(url);
    window.__m721FetchLog.push({ path, method: options.method || "GET" });
    const payload = window.__m721Payloads[path];
    if (payload === undefined) return new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
    const status = window.__m721StatusOverride ?? (path.includes("/orchestration/reason") ? 503 : 200);
    return new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
  };
`;

const browser = await chromium.launch({ headless: true, args: ["--allow-file-access-from-files"] });
const results = [];
for (const viewport of [{ width: 1440, height: 900, name: "1440x900" }, { width: 390, height: 844, name: "390x844" }]) {
  const contextBrowser = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
  await contextBrowser.addInitScript({ content: initScript });
  const page = await contextBrowser.newPage();
  await page.goto(`${PAGE}?project=${PROJECT_ID}`);
  await page.waitForSelector("#ra-orch[aria-labelledby='ra-orch-title']");
  await page.fill("#ra-orch-question", QUESTION);
  await page.click("#ra-orch-run");
  await page.waitForSelector("#ra-orch-output:not([hidden])", { timeout: 10_000 });
  await page.waitForFunction(() => document.querySelector("#ra-orch-app")?.textContent?.includes("Plan status:"));

  const observed = await page.evaluate(() => ({
    banner: document.querySelector("#ra-orch-banner-title")?.textContent || "",
    generatedHidden: document.querySelector("#ra-orch-generated")?.closest("article")?.hidden === true,
    appText: document.querySelector("#ra-orch-app")?.textContent || "",
    approvalHref: document.querySelector("#ra-orch-approval-link")?.getAttribute("href") || "",
    fetchLog: window.__m721FetchLog || []
  }));
  assert.equal(observed.banner.trim(), "AI model unavailable — no authorized provider configured. Structured deterministic guidance only.");
  assert.equal(observed.generatedHidden, true, "generated panel must be hidden while provider is disabled");
  assert.match(observed.appText, /Plan status:/);
  assert.match(observed.appText, /sequence-stats\.profile/);
  assert.match(observed.appText, /Nothing was submitted, approved or executed/);
  assert.equal(observed.approvalHref, "ai.html#plan-panel");
  assert.equal(observed.fetchLog.filter((item) => item.path.includes("/orchestration/reason")).length, 1);

  const path = resolve(SHOTS, `research-assistant-orchestration-${viewport.name}.png`);
  await page.screenshot({ path, fullPage: true, animations: "disabled" });
  results.push(path);
  await contextBrowser.close();
}

// Real-DOM provenance check with an explicitly labelled OFFLINE TEST DOUBLE.
// Model-only sentinels must render in the unverified card, never in the
// deterministic / server-verified card.
const checkedDouble = validateOrchestrationResponse(validDoubleResponse());
assert.equal(checkedDouble.valid, true);
const doubleAssembly = assembleValidatedPlan({
  validated: checkedDouble.value, catalog, question: QUESTION, minimized,
  deterministic, datasetId: DATASET_ID
});
const successPayload = {
  available: true,
  generated: {
    by: "model", provider: "ninerouter", model: "offline-test-model", source: "output.structured",
    generated_at: "2026-11-29T00:00:00.000Z", evidence_status: "unverified",
    test_double: true, label: TEST_DOUBLE_LABEL,
    notice: "AI-generated phrasing only. No scientific measurement or citation is asserted.",
    ...doubleAssembly.generated
  },
  app_state: {
    deterministic: true, context: minimized.context, context_sources: minimized.sources,
    context_chars: minimized.chars, catalog_version: doubleAssembly.plan.evidence_basis.catalog_version,
    validation: { valid: true, errors: [], rejected_tools: [], rejected_params: [], rejected_sources: [] },
    plan: doubleAssembly.plan, execution: doubleAssembly.plan.execution
  }
};
const provenanceContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await provenanceContext.addInitScript({ content: initScript });
await provenanceContext.addInitScript({
  content: `window.__m721StatusOverride = 200; window.__m721Payloads["/api/assistant/orchestration/reason"] = ${JSON.stringify(successPayload)};`
});
const provenancePage = await provenanceContext.newPage();
await provenancePage.goto(`${PAGE}?project=${PROJECT_ID}`);
await provenancePage.fill("#ra-orch-question", QUESTION);
await provenancePage.click("#ra-orch-run");
await provenancePage.waitForSelector("#ra-orch-output:not([hidden])", { timeout: 10_000 });
await provenancePage.waitForFunction(() => document.querySelector("#ra-orch-generated")?.textContent?.includes("MODEL_ONLY_SENTINEL"));
const domText = await provenancePage.evaluate(() => ({
  generated: document.querySelector("#ra-orch-generated")?.textContent || "",
  app: document.querySelector("#ra-orch-app")?.textContent || ""
}));
for (const sentinel of ALL_SENTINELS) {
  assert.equal(domText.generated.includes(sentinel), true, `${sentinel} not rendered in generated card`);
  assert.equal(domText.app.includes(sentinel), false, `${sentinel} rendered in deterministic card`);
}
await provenanceContext.close();

await browser.close();
for (const path of results) console.log(`M7.21 evidence: ${path}`);
console.log("No real provider was contacted. Screenshots show the truthful disabled state and a deterministic structured plan.");
