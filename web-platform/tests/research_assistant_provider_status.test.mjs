// Regression tests: provider-status rendering + refresh wiring in the
// research-assistant controller. node:test + assert + readFileSync source
// assertions (matching existing test style); no provider, no browser, no
// secrets. Server-side auth/authorization is NOT weakened.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { PROVIDER_STATUS, classifyProviderStatus } from "../public/js/provider-status.js";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const js = read("../public/js/research-assistant.js");
const html = read("../public/research-assistant.html");
const providerStatusSrc = read("../public/js/provider-status.js");
const assistantBackend = read("../functions/api/assistant/index.js");
const researchBackend = read("../functions/api/assistant/research.js");

// ----------------------------------------------------------------- imports

test("imports pure provider-status helpers from ./provider-status.js", () => {
  assert.match(js, /from "\.\/provider-status\.js\?v=ra-tools-20261221-1"/);
  assert.match(js, /PROVIDER_STATUS/);
  assert.match(js, /classifyProviderStatus/);
  assert.match(js, /providerHelpText/);
});

test("no provider/model selector added; no provider inference", () => {
  assert.doesNotMatch(js, /provider-select|model-select|providerSelector|modelSelector/i);
  // Provider availability is only set from a classified server payload.
  assert.match(js, /applyProviderStatus\(data\)/);
  assert.doesNotMatch(js, /providerAvailable\s*=\s*true/);
});

// ------------------------------------------------------------------- DOM

test("dom.composerHelp bound to ra-composer-help", () => {
  assert.match(js, /composerHelp:\s*byId\("ra-composer-help"\)/);
  assert.match(js, /dom\.composerHelp/);
});

test("ra-composer-help summarizes file support without model implementation details", () => {
  assert.match(html, /id="ra-composer-help"[^>]*>Attach up to eight files/);
  assert.match(html, /FASTA, FASTQ, VCF, SAM and GenBank have dedicated local parsing/);
  assert.match(html, /BAM, CRAM, BCF and scanned PDFs are not yet analyzed/);
  assert.match(html, /aria-describedby="ra-composer-help"/);
  assert.doesNotMatch(html, /sent as model context|configured model|AI model/);
});

test("assistant status does not overwrite the concise attachment guidance", () => {
  assert.match(js, /function renderProviderStatus\(\)/);
  assert.doesNotMatch(js, /dom\.composerHelp\.textContent = help/);
  assert.match(js, /dom\.bannerDetail\.textContent = help/);
  assert.match(js, /function applyProviderStatus\(data\)/);
  assert.match(js, /providerHelpText\(view\)/);
  // Available branch no longer carries the stale authorization warning.
  const render = js.slice(js.indexOf("function renderProviderStatus"), js.indexOf("async function loadProviderStatus"));
  assert.doesNotMatch(render, /Live model chat requires an authorized provider/);
  assert.doesNotMatch(render, /Live model chat requires a verified signed-in session/);
});

test("provider status never disables the public composer", () => {
  const render = js.slice(js.indexOf("function renderProviderStatus"), js.indexOf("async function loadProviderStatus"));
  assert.match(render, /dom\.chatState\.textContent/);
  assert.match(render, /dom\.banner/);
  assert.match(render, /dom\.bannerTitle\.textContent/);
  assert.match(render, /dom\.bannerDetail\.textContent/);
  assert.doesNotMatch(render, /dom\.modelInput\.disabled\s*=\s*true/);
  assert.match(render, /Getting the assistant ready/);
  assert.match(render, /recomputeSendModel\(\)/);
});

test("public provider status renders only loading, available, or unconfirmed", () => {
  assert.match(js, /PROVIDER_STATUS\.LOADING/);
  assert.match(js, /PROVIDER_STATUS\.AVAILABLE/);
  assert.match(providerStatusSrc, /UNAUTHORIZED:/); // reserved for private actions only
  assert.match(js, /PROVIDER_STATUS\.UNAVAILABLE/);
  assert.match(js, /dom\.bannerTitle\.textContent = "Assistant ready"/);
  assert.match(js, /dom\.bannerTitle\.textContent = "Assistant temporarily unavailable"/);
  assert.match(js, /dom\.chatState\.textContent = "Unavailable"/);
});

test("chat presentation hides model identity and keeps technical details collapsed", () => {
  assert.match(js, /chat: "Assistant"/);
  assert.doesNotMatch(js, /Model response · real provider/);
  assert.doesNotMatch(js, /chip\("Model · "/);
  assert.doesNotMatch(js, /chip\("AI phrasing · unverified"/);
  const activity = js.slice(js.indexOf("function renderToolActivity"), js.indexOf("function renderTimeline"));
  assert.match(activity, /el\("details", "ra-tool-activity"\)/);
  assert.match(activity, /section\.open = hasFailure/);
  assert.match(activity, /parent\.append\(resultSection\)/);
  assert.match(activity, /renderAssistantVisualization\(item\.visualization\)/);
  assert.match(activity, /downloadAssistantArtifact\(file, output\)/);
  assert.match(activity, /renderToolHandoff\(output/);
  assert.match(assistantBackend, /USER-FACING STYLE/);
  assert.match(assistantBackend, /Never mention the underlying model, model name/);
  assert.doesNotMatch(assistantBackend, /Say "AI-generated phrasing only/);
  assert.match(assistantBackend, /do not repeat a verbose tool log/);
  assert.match(assistantBackend, /Suggest a plan only when the researcher asks for one/);
  assert.doesNotMatch(assistantBackend, /output a plan proposal with clarifying questions and limitations/);
});

// ------------------------------------------------------------------ state

test("provider availability DISTINCT from user authorization; providerLoading added", () => {
  assert.match(js, /providerAvailable:\s*false/); // kept for other callers
  assert.match(js, /providerStatus:\s*PROVIDER_STATUS\.LOADING/);
  assert.match(js, /providerLoading:\s*true/);
  assert.match(js, /userAuthorized:\s*false/);
  // userAuthorized is never derived from providerAvailable/providerStatus.
  const scope = js.slice(js.indexOf("function applyScope"), js.indexOf("async function refreshIdentity"));
  assert.doesNotMatch(scope, /userAuthorized\s*=.*provider/);
});

test("state.userAuthorized set in applyScope / refreshIdentity, NOT inferred from provider", () => {
  const scope = js.slice(js.indexOf("function applyScope"), js.indexOf("async function refreshIdentity"));
  assert.match(scope, /state\.userAuthorized\s*=\s*nextAccount !== null && mode === "human_session"/);
  const identity = js.slice(js.indexOf("async function refreshIdentity"), js.indexOf("// A 401"));
  assert.match(identity, /state\.userAuthorized\s*=\s*accountScope !== null && data\?\.authenticated === true/);
  assert.doesNotMatch(identity, /userAuthorized\s*=\s*.*providerAvailable/);
});

test("providerAvailable still readable; providerStatus set too", () => {
  assert.match(js, /state\.providerAvailable\s*=\s*view\.available === true/);
  assert.match(js, /state\.providerStatus\s*=\s*view\.status/);
  assert.match(js, /state\.providerAvailable/);
});

// ----------------------------------------------------- loadProviderStatus

test("loadProviderStatus: public endpoint; in-flight dedupe; 60-second cache; error->UNAVAILABLE", () => {
  const fn = js.slice(js.indexOf("async function loadProviderStatus"), js.indexOf("// --------------------------------------------------------- M7.21 orchestration"));
  assert.match(fn, /state\.providerLoading = state\.providerStatusView === null/);
  assert.match(fn, /PROVIDER_STATUS\.LOADING/);
  assert.match(fn, /api\("\/api\/assistant\/status"\)/);
  assert.match(fn, /applyProviderStatus\(data\)/);
  assert.match(fn, /renderProviderStatus\(\)/);
  assert.match(fn, /recomputeSendModel\(\)/);
  // on error -> UNAVAILABLE, not unauthorized
  assert.match(fn, /applyProviderStatus\(null\)/);
  assert.doesNotMatch(fn, /UNAUTHORIZED/);
  // end loading
  assert.match(fn, /state\.providerLoading = providerStatusInFlight > 0 && state\.providerStatusView === null/);
});

test("no hardcode: availability not inferred from client state", () => {
  assert.doesNotMatch(js, /providerAvailable\s*=\s*true/);
  assert.doesNotMatch(providerStatusSrc, /available:\s*true/);
  assert.doesNotMatch(js, /state\.providerStatus\s*=\s*PROVIDER_STATUS\.AVAILABLE/);
});

// -------------------------------------------- refresh after auth changes

test("loadProviderStatus re-invoked on init", () => {
  const init = js.slice(js.indexOf("async function init()"));
  assert.match(init, /loadProviderStatus\(\)/);
});

test("loadProviderStatus re-invoked after refreshIdentity", () => {
  const identity = js.slice(js.indexOf("async function refreshIdentity"), js.indexOf("// A 401"));
  assert.match(identity, /await loadProviderStatus\(\)/);
});

test("loadProviderStatus re-invoked on m718:account-change login AND logout", () => {
  const block = js.slice(js.indexOf('window.addEventListener("m718:account-change"'), js.indexOf("// Provider-relevant settings changes"));
  assert.match(block, /detail\.reason === "logout"/);
  assert.match(block, /detail\.reason === "login"/);
  assert.match(block, /loadProviderStatus\(\)/);
  // logout clears authorization
  assert.match(block, /state\.userAuthorized = false/);
});

test("loadProviderStatus re-invoked after applyScope", () => {
  const scope = js.slice(js.indexOf("function applyScope"), js.indexOf("async function refreshIdentity"));
  assert.match(scope, /loadProviderStatus\(\)/);
});

test("loadProviderStatus re-invoked in handleUnauthorized after identity re-check", () => {
  const fn = js.slice(js.indexOf("async function handleUnauthorized"), js.indexOf('window.addEventListener("m718:account-change"'));
  assert.match(fn, /await refreshIdentity\(\)/);
  assert.match(fn, /await loadProviderStatus\(\)/);
});

test("loadProviderStatus re-invoked on loadContext", () => {
  const fn = js.slice(js.indexOf("async function loadContext"), js.indexOf("// Reload current context"));
  assert.match(fn, /await loadProviderStatus\(\)/);
});

test("loadProviderStatus re-invoked on reloadContext", () => {
  const fn = js.slice(js.indexOf("async function reloadContext"), js.indexOf("async function selectProject"));
  assert.match(fn, /await loadContext\(state\.projectId\)/);
  assert.match(fn, /await loadProviderStatus\(\)/);
  assert.match(js, /dom\.reloadContext\.addEventListener\("click", \(\) => \{ void reloadContext\(\); \}\)/);
});

test("m718:provider-change listener re-runs loadProviderStatus", () => {
  assert.match(js, /window\.addEventListener\("m718:provider-change", \(\) => \{ void loadProviderStatus\(\); \}\)/);
});

test("storage listener re-runs loadProviderStatus", () => {
  assert.match(js, /window\.addEventListener\("storage", \(\) => \{ void loadProviderStatus\(\); \}\)/);
});

// --------------------------------------------------------- sendToModel

test("sendToModel: refresh after chat success AND typed stream error AND network error", () => {
  const fn = js.slice(js.indexOf("async function sendToModel"), js.indexOf("// ------------------------------------------------- URL-referenced result panel"));
  assert.match(fn, /parseAssistantSsePayload\(raw, kind\)/);
  assert.match(fn, /parsed\.type === "error"/);
  assert.match(fn, /streamError/);
  assert.match(fn, /catch \(error\)/);
  assert.match(fn, /finally/);
  // awaited forced loadProviderStatus() in finally runs on success + typed stream error + network error
  assert.match(fn, /finally \{[\s\S]*await loadProviderStatus\(\{\s*force:\s*true\s*\}\)/);
  // no stale warning left
  assert.doesNotMatch(fn, /Live model chat requires an authorized provider/);
});

test("sendToModel: fail-closed No response... + nothing generated", () => {
  const fn = js.slice(js.indexOf("async function sendToModel"), js.indexOf("// ------------------------------------------------- URL-referenced result panel"));
  assert.match(fn, /The assistant could not complete that response/);
  assert.match(fn, /The assistant did not return a response/);
  // The dedicated SSE parser classifies event:error; the controller
  // turns that typed result into a fail-closed, non-generated response.
  assert.match(fn, /parseAssistantSsePayload\(raw, kind\)/);
  assert.match(fn, /parsed\.type === "error"/);
  assert.match(fn, /streamError/);
});

test("sendToModel: distinct loading; rely on server; no provider inference; no provider/model selector", () => {
  const fn = js.slice(js.indexOf("async function sendToModel"), js.indexOf("// ------------------------------------------------- URL-referenced result panel"));
  assert.match(fn, /setBusy\(true\)/);
  assert.match(fn, /setBusy\(false\)/);
  assert.match(fn, /recomputeSendModel\(\)/);
  // chat success does NOT itself mark providerAvailable
  assert.doesNotMatch(fn, /providerAvailable\s*=\s*true/);
});

// ------------------------------------------------------------ setBusy

test("setBusy re-derives sendModel; never forces permanently disabled", () => {
  const fn = js.slice(js.indexOf("function setBusy"), js.indexOf("// Send is enabled only when"));
  assert.match(fn, /recomputeSendModel\(\)/);
  assert.doesNotMatch(fn, /dom\.sendModel\.disabled = true/);
});

test("recomputeSendModel: public composer depends on message and busy state, not provider status", () => {
  const fn = js.slice(js.indexOf("function recomputeSendModel"), js.indexOf("function renderProjectOptions"));
  assert.doesNotMatch(fn, /providerAvailable|providerLoading/);
  assert.match(fn, /state\.busy !== true/);
  assert.match(fn, /value\.trim\(\)\.length > 0/);
  assert.match(fn, /dom\.sendModel\.disabled = !ready/);
  assert.doesNotMatch(fn, /dom\.sendModel\.disabled = true/);
});

// loadProviderStatus no longer force-disables sendModel permanently.
test("loadProviderStatus does not leave dom.sendModel.disabled=true", () => {
  const fn = js.slice(js.indexOf("async function loadProviderStatus"), js.indexOf("// --------------------------------------------------------- M7.21 orchestration"));
  assert.doesNotMatch(fn, /dom\.sendModel\.disabled = true/);
  assert.doesNotMatch(fn, /dom\.sendModel\.disabled\s*=\s*true\s*;?\s*$/);
});

// ------------------------------------------------- backend NOT weakened

test("public chat availability and private result tools keep separate authorization boundaries", () => {
  // Model availability is public service status, but still subject to server-only authorization.
  assert.match(assistantBackend, /import \{ inferenceAllowed, ZERO_COST_REASON, ZERO_COST_MESSAGE \}/);
  assert.match(assistantBackend, /export async function onStatus/);
  assert.match(assistantBackend, /inferenceAllowed\(env\)\.satisfied/);
  assert.doesNotMatch(assistantBackend, /human_session_required_for_live_status/);
  assert.match(assistantBackend, /UNAVAILABLE_REASON = "no_enabled_llm_provider"/);
  // Anonymous chat can ask ordinary questions, but cannot gain project/result tools.
  assert.match(assistantBackend, /export async function onChat/);
  assert.match(assistantBackend, /requireMethod\(context\.request, "POST", "POST"\)/);
  assert.match(assistantBackend, /createVerifiedToolContext\(request, env\)/);
  assert.match(assistantBackend, /toolMode: anonymous \? "public" : "full"/);
  assert.match(assistantBackend, /PUBLIC_ASSISTANT_TOOL_IDS/);
  assert.match(assistantBackend, /Project context is not available in public chat/);
  assert.match(assistantBackend, /!config\.enabled \|\| !config\.configured/);
  assert.match(assistantBackend, /inferenceAllowed\(env \?\? \{\}\)\.satisfied/);
  assert.match(assistantBackend, /Unsupported field: \$\{field\}\./);
  assert.doesNotMatch(assistantBackend, /NINEROUTER_API_KEY\s*=\s*payload/);
  // Private identity/context endpoints retain human-session and ownership checks.
  assert.match(researchBackend, /requireHumanPrincipal\(request, env\)/);
  assert.match(researchBackend, /isAuthUnconfigured\(principal\)/);
  assert.match(researchBackend, /principal\.kind !== "human"/);
  assert.match(researchBackend, /opaqueAccountScope/);
});

test("public assistant history has a separate browser-only bucket without account identity", () => {
  assert.match(js, /storageScope: null/);
  assert.match(js, /scope === "public"/);
  assert.match(js, /storageKeyFor\(state\.storageScope\)/);
  assert.match(js, /nextStorage = nextAccount \?\? \(\(mode === "anonymous" \|\| mode === "unconfigured"\) \? "public" : null\)/);
  assert.match(js, /Public chat · history stays in this browser/);
  assert.doesNotMatch(js, /state\.accountScope = "public"/);
});

test("Assistant page offers FASTA upload and no workspace or manual run-id setup", () => {
  assert.match(html, /id="ra-sequence-file"/);
  assert.match(html, /Attach files/);
  assert.match(html, /No account or workspace (?:is )?required/i);
  assert.doesNotMatch(html, /href="workspace\.html"/);
  assert.doesNotMatch(html, /href="workbench\.html"/);
  assert.doesNotMatch(html, /href="history\.html"/);
  assert.match(html, /id="ra-model-input"[^>]*maxlength="262144"/);
  assert.equal((html.match(/id="ra-referenced-id"/g) ?? []).length, 1,
    "the referenced run ID has exactly one DOM target");
});
test("no secrets printed; no provider added; no model routing changed", () => {
  assert.doesNotMatch(js, /NINEROUTER_API_KEY/);
  assert.doesNotMatch(js, /authorization\s*:/i);
  assert.doesNotMatch(js, /Bearer\s/);
  assert.doesNotMatch(js, /console\.(log|info|debug|warn|error)/);
  // No new provider/model selector elements.
  assert.doesNotMatch(html, /provider-select|model-select/i);
});

// ----------------------------------------------------- pure classify used

test("chat submission is independent of provider discovery and human sign-in", () => {
  const send = js.slice(js.indexOf("async function sendToModel"), js.indexOf("// ------------------------------------------------- URL-referenced result panel"));
  const composer = js.slice(js.indexOf('dom.composer.addEventListener("submit"'), js.indexOf('dom.modelInput.addEventListener("input"'));
  assert.doesNotMatch(send, /!state\.providerAvailable/);
  assert.doesNotMatch(composer, /!state\.providerAvailable/);
  assert.match(js, /PROVIDER_STATUS_TTL_MS = 60 \* 1000/);
  assert.match(js, /if \(providerStatusPromise\) return providerStatusPromise/);
  assert.match(send, /ra-typing-indicator|typingNode/);
});

test("applyProviderStatus classifies via pure classifyProviderStatus", () => {
  assert.match(js, /classifyProviderStatus\(data\)/);
  // Sanity on the pure mapping used by the controller.
  assert.equal(classifyProviderStatus({ available: true, auth_ok: true }).status, PROVIDER_STATUS.AVAILABLE);
  assert.equal(classifyProviderStatus({ available: false, reason: "human_session_required" }).status, PROVIDER_STATUS.UNAVAILABLE);
  assert.equal(classifyProviderStatus({ available: false, reason: "feature_flag_disabled" }).status, PROVIDER_STATUS.UNAVAILABLE);
});
