import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC = resolve(HERE, "../public");
const read = (relative) => readFileSync(resolve(PUBLIC, relative), "utf8");
const count = (text, pattern) => (text.match(pattern) || []).length;

const indexHtml = read("index.html");
const assistantHtml = read("research-assistant.html");
const toolsHtml = read("tools.html");
const aiHtml = read("ai.html");
const navJs = read("js/nav.js");
const css = read("css/main.css") + read("css/components.css");

test("public homepage is a product landing page, separate from the chat", () => {
  assert.match(indexHtml, /id="hero"/);
  assert.match(indexHtml, /href="research-assistant\.html"/);
  assert.match(indexHtml, /href="tools\.html#tools"/);
  assert.doesNotMatch(indexHtml, /class="preview-grid"|id="previews"/, "the interface preview screenshots were removed from the homepage");
  assert.doesNotMatch(indexHtml, /id="ra-model-input"/, "the chat composer must not live on the homepage");
  const navMarkup = indexHtml.slice(indexHtml.indexOf('<nav id="primary-nav"'), indexHtml.indexOf("</nav>", indexHtml.indexOf('<nav id="primary-nav"')));
  assert.ok(navMarkup.includes("tools.html#tools"));
  // The assistant is reached through the header's Open AI Assistant button, not a menu item.
  assert.ok(!navMarkup.includes("research-assistant.html"));
  assert.match(indexHtml, /<a class="nav-start-action" href="research-assistant\.html">Open AI Assistant<\/a>/);
  assert.doesNotMatch(navMarkup, /workspace|workbench|projects/i);
});

test("AI assistant keeps its own dedicated page", () => {
  for (const id of ["main-content", "ra-message-list", "ra-model-input", "ra-sequence-file", "ra-composer", "ra-send-model"]) {
    assert.match(assistantHtml, new RegExp(`id="${id}"`), `assistant page is missing #${id}`);
  }
  assert.match(assistantHtml, /Public chat/);
  assert.match(assistantHtml, /no account required/i);
  assert.match(assistantHtml, /Connected bioinformatics toolkit/);
  assert.ok(assistantHtml.includes("js/research-assistant.js"));
  assert.match(assistantHtml, /class="ra-project-bar"[^>]*hidden/);
  const assistantNav = assistantHtml.slice(
    assistantHtml.indexOf('<nav id="primary-nav"'),
    assistantHtml.indexOf("</nav>", assistantHtml.indexOf('<nav id="primary-nav"'))
  );
  assert.match(assistantNav, /<a href="index\.html">Home<\/a>/, "assistant navigation must label index.html as Home");
  assert.doesNotMatch(assistantNav, /research-assistant\.html/, "the assistant is not repeated as a menu item");
});

test("global navigation offers Analyze tools without workspace destinations", () => {
  assert.ok(navJs.includes('makeGroup("Analyze", analysisItems)'));
  assert.ok(navJs.includes('["index.html", "Home", "index.html"]'));
  assert.ok(!navJs.includes('"AI Assistant"'), "the header button, not the menu, links to the assistant");
  assert.ok(navJs.includes('["index.html#capabilities", "All tools", null]'), "All tools opens the homepage tool cards");
  assert.ok(navJs.includes('["tools.html#tools", "Sequence tools", "tools.html"]'));
  assert.doesNotMatch(navJs, /if \(name === "research-assistant\.html"\) name = "index\.html"/);
  assert.doesNotMatch(navJs, /workspace\.html|workbench\.html|Research workbench|Projects/);
});

test("standalone Evidence & limitations page is removed from the public site", () => {
  assert.equal(readdirSync(PUBLIC).includes("research-use.html"), false);
  const publicHtml = readdirSync(PUBLIC)
    .filter((name) => name.endsWith(".html"))
    .map((name) => read(name))
    .join("\n");
  assert.doesNotMatch(publicHtml, /research-use\.html|Evidence &amp; limitations|Evidence & limitations|Where your data goes|Full research-use statement/);
  assert.doesNotMatch(navJs, /research-use\.html|Evidence & limitations/);
});


test("tools page opens on the browser-local sequence tools", () => {
  // The catalogue tables were removed; the homepage lists every tool.
  assert.doesNotMatch(toolsHtml, /id="analyze"|class="tool-index/);
  assert.match(toolsHtml, /<h1 id="tools-title">Sequence check &amp; statistics<\/h1>/);
  assert.match(toolsHtml, /<dl class="tool-spec" data-runs="local">/);
  assert.match(toolsHtml, /data-tool="validator"/);
  assert.match(toolsHtml, /data-tool="statistics"/);
  assert.ok(toolsHtml.includes('href="index.html"'));
  assert.doesNotMatch(toolsHtml, /href="workspace\.html"|href="workbench\.html"/);
  // External resource origins are also checked across every static page above.
});

test("AI page keeps every id consumed by ai-workspace.js", () => {
  for (const id of ["question", "fasta-text", "build-plan", "execution-route", "backend-status", "phylo-example"]) {
    assert.match(aiHtml, new RegExp(`id="${id}"`), `missing #${id}`);
  }
  assert.match(aiHtml, /id="artifacts-box"/);
  assert.match(aiHtml, /id="consent-label-text"/);
  assert.match(aiHtml, /Browser \(local\)/);
});

test("static pages have no inline handlers or external resource loads", () => {
  for (const file of readdirSync(PUBLIC).filter((name) => name.endsWith(".html"))) {
    const html = read(file);
    assert.doesNotMatch(html, /onclick\s*=/i, `${file} contains onclick`);
    assert.doesNotMatch(html, /\b(?:src|href)\s*=\s*["']https?:\/\//i, `${file} loads an external resource`);
  }
});

test("CSS provides reduced-motion support and styled card/timeline blocks", () => {
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  for (const selector of [".capability-card", ".workflow-stage", ".info-card", ".footer-disclaimer"]) {
    assert.match(css, new RegExp(`\\${selector}\\b`), `missing styles for ${selector}`);
  }
});

test("HTML keeps all element ids referenced by the page scripts", () => {
  for (const [script, page] of [["js/app.js", "tools.html"], ["js/ai-workspace.js", "ai.html"]]) {
    const js = read(script);
    const html = read(page);
    const ids = new Set([...js.matchAll(/querySelector\(\s*["']#([\w-]+)["']\s*\)/g)].map((match) => match[1]));
    assert.ok(ids.size > 0, `${script} should query ids`);
    for (const id of ids) assert.match(html, new RegExp(`id="${id}"`), `${page} missing #${id}`);
  }
  assert.match(toolsHtml, /data-tool="validator"/);
  assert.match(toolsHtml, /data-tool="statistics"/);
});

test("keyboard focus stays contrast-safe on light surfaces", () => {
  const mainCss = read("css/main.css");
  const componentsCss = read("css/components.css");
  assert.match(mainCss, /:where\([^)]*\):focus-visible \{\s*outline: 3px solid var\(--focus\);/);
  // The old override set --focus-on-dark on navy buttons/links and the skip
  // link, giving ~1.25-1.33:1 on a light page (WCAG 1.4.11 / 2.4.7 failure).
  assert.doesNotMatch(mainCss, /\.primary-button,\s*\.primary-link,\s*\.skip-link/);
  assert.doesNotMatch(mainCss, /var\(--focus-on-dark\)/);
  // --focus-on-dark is reserved for links on the dark footer only.
  assert.match(componentsCss, /\.site-footer a, \.footer-links a\):focus-visible \{ outline-color: var\(--focus-on-dark\);/);
  assert.equal(count(css, /var\(--focus-on-dark\)/g), 1, "only the dark footer may use --focus-on-dark");
});

test("artifact download links look and behave like links", () => {
  assert.match(css, /\.artifact-link\s*\{[^}]*color:\s*var\(--teal-deep\)/);
  assert.match(css, /\.artifact-link\s*\{[^}]*text-decoration:\s*underline/);
  assert.match(css, /\.artifact-link:hover\s*\{/);
  assert.match(css, /\.artifact-link:focus-visible\s*\{/);
});

test("AI page has ordered headings, described help text and one backend live region", () => {
  assert.ok(aiHtml.indexOf("<h2") > 0 && aiHtml.indexOf("<h2") < aiHtml.indexOf("<h3"),
    "an h2 must precede the first h3 on the AI page");
  assert.match(aiHtml, /<select id="sequence-type" aria-describedby="sequence-type-help">/);
  assert.match(aiHtml, /<small id="sequence-type-help">/);
  const liveRegionIds = ["backend-badge", "backend-status"].filter((id) => {
    const tag = aiHtml.match(new RegExp(`<[^>]*id="${id}"[^>]*>`))?.[0] || "";
    return /aria-live|role="status"/.test(tag);
  });
  assert.deepEqual(liveRegionIds, ["backend-status"], "backend status must announce once, not twice");
});

test("AI examples offer a working browser-local prompt and route-aware presets", () => {
  const workspaceJs = read("js/ai-workspace.js");
  assert.match(aiHtml, /id="fasta-example"/);
  assert.match(aiHtml, /data-question="Validate and profile my FASTA/);
  assert.match(aiHtml, /id="phylo-example"/);
  assert.match(workspaceJs, /elements\.fastaExample\.addEventListener/);
  assert.match(workspaceJs, /applyExampleRoute\(ROUTE_AGENT/);
  assert.match(workspaceJs, /agentOption\.disabled = !backendDescription\.connected/);
});

test("AI result view surfaces per-run education and locality data without markup injection", () => {
  const workspaceJs = read("js/ai-workspace.js");
  assert.match(aiHtml, /id="education-box"/);
  assert.match(aiHtml, /id="locality-box"/);
  assert.doesNotMatch(workspaceJs, /innerHTML/, "untrusted run data must never be parsed as HTML");
  assert.match(workspaceJs, /renderTransparencySections\(run\)/);
  assert.match(workspaceJs, /renderTransparencySections\(null\)/);
  assert.match(workspaceJs, /educationBox\.replaceChildren/);
  assert.match(workspaceJs, /localityBox\.replaceChildren/);
  for (const field of [
    "rule_or_threshold", "why_insufficient", "what_would_help", "verified_reference",
    "local_operations", "external_transmissions", "consent_records", "receipt.mode"
  ]) {
    assert.ok(workspaceJs.includes(field), `result view is missing ${field}`);
  }
  assert.equal(count(workspaceJs, /setTimeout\(\(\) => URL\.revokeObjectURL\(url\), 0\)/g), 2,
    "both download helpers must defer object URL revocation until after the click");
});

test("mock Worker mode is labelled in the badge and chip and styled as a warning", () => {
  const workspaceJs = read("js/ai-workspace.js");
  assert.match(workspaceJs, /backendBadge\.textContent = backendDescription\.badge/);
  assert.match(workspaceJs, /elements\.mode\.textContent = executionBadge\(currentRoute\(\), backendDescription\)/);
  assert.match(workspaceJs, /classList\.toggle\("mock", backendDescription\.mode === "mock"\)/);
  assert.match(css, /\.badge-mode\.mock/);
  assert.match(css, /\.local-badge\.mock/);
});


test("tools page links back to the assistant and explains local sequence use", () => {
  assert.match(toolsHtml, /<a class="nav-start-action" href="research-assistant\.html">Open AI Assistant<\/a>/);
  const spec = toolsHtml.match(/<dl class="tool-spec"[\s\S]*?<\/dl>/)?.[0] ?? "";
  assert.match(spec, /DNA or protein FASTA/);
  assert.match(spec, /This browser\. Nothing is uploaded/);
});

test("scientific tools explain their inputs and exact workflow before the forms", () => {
  // Each tool page states input, method, output and where it runs in one
  // shared spec panel that sits above the form (css/tool-page.css).
  const pages = [
    ["tools.html", "DNA or protein FASTA", "local"],
    ["16s.html", "16S rRNA", "external"],
    ["protein.html", "UniProt", "external"],
    ["phylo.html", "at least 3 homologous DNA sequences", "external"],
    ["microbiome.html", "barcode FASTQ", "external"],
    ["blast.html", "BLAST tabular output", "local"],
    ["taxonomy.html", "BLAST tabular output", "local"]
  ];
  for (const [file, phrase, runs] of pages) {
    const html = read(file);
    assert.match(html, /<body class="tool-page">/, `${file} must use the shared tool-page layout`);
    const at = html.search(/<dl class="tool-spec"/);
    assert.ok(at > -1, `${file} needs the tool spec panel`);
    const spec = html.slice(at, html.indexOf("</dl>", at));
    for (const term of ["Input", "Method", "Output", "Runs on"]) {
      assert.ok(spec.includes(`<dt>${term}</dt>`), `${file} spec must state ${term}`);
    }
    assert.ok(spec.includes(phrase), `${file} must explain its specific input`);
    assert.ok(spec.includes(`data-runs="${runs}"`) || html.slice(at, at + 60).includes(`data-runs="${runs}"`), `${file} must say where it runs`);
    const firstControl = html.search(/<(textarea|select|input)\b/);
    assert.ok(firstControl === -1 || at < firstControl, `${file} must explain the tool before the form`);
    assert.doesNotMatch(html, /class="tool-guide/, `${file} should not repeat the spec in a long guide`);
  }
});

test("research assistant is organized as a dashboard with advanced controls tucked away", () => {
  const html = read("research-assistant.html");
  const js = read("js/research-assistant.js");
  assert.match(html, /class="ra-shell ra-dashboard-shell"/);
  assert.match(html, /class="ra-advanced-tools"/);
  assert.match(html, /class="ra-advanced-planner"/);
  assert.match(html, /id="ra-suggested-title">Quick actions/);
  assert.ok(js.includes('const disclosure = dom.ask.closest("details");'));
  assert.ok(js.includes("dom.runId.focus();"));
});


test("research assistant uses one conversation canvas with compact context controls", () => {
  const html = read("research-assistant.html");
  const systemCss = read("css/research-system.css");
  assert.match(html, /class="ra-workspace-toolbar"/);
  assert.match(html, /class="ra-shell ra-dashboard-shell"/);
  assert.match(html, /id="ra-project-picker"/);
  assert.match(html, /id="ra-provider-title"/);
  assert.match(html, /id="ra-message-list"/);
  assert.match(html, /id="ra-model-input"/);
  assert.match(html, /id="ra-suggested-title">Quick actions/);
  assert.doesNotMatch(html, /class="ra-storage-note"/);
  assert.match(html, /class="ra-visually-hidden"/);
  assert.match(systemCss, /\.ra-page \.ra-sidebar\s*\{[^}]*border-right/);
  assert.match(systemCss, /\.ra-page \.ra-sidebar,\s*\.ra-page \.ra-panel\s*\{[^}]*background: transparent/);
  assert.match(systemCss, /\.ra-page \.ra-timeline-note\s*\{[^}]*text-align: center/);
});

test("research assistant uses plain-language availability without disabling public chat", () => {
  const js = read("js/research-assistant.js");
  // Loading, ready and unavailable are separate user-facing states.
  assert.match(js, /dom\.bannerTitle\.textContent = "Assistant ready"/);
  assert.match(js, /dom\.bannerTitle\.textContent = "Assistant temporarily unavailable"/);
  assert.match(js, /dom\.chatState\.textContent = "Unavailable"/);
  assert.match(js, /chatState: byId\("ra-chat-state"\)/);
  // Provider status never disables the account-free composer; the textarea
  // stays usable and send-gating happens elsewhere (recomputeSendModel).
  const render = js.slice(
    js.indexOf("function renderProviderStatus"),
    js.indexOf("async function loadProviderStatus")
  );
  assert.doesNotMatch(render, /dom\.modelInput\.disabled\s*=\s*true/);
  // After a chat request the composer chip must leave "Sending…" by forcing a
  // fresh status render; the cached status path returns without re-rendering.
  assert.equal(count(js, /loadProviderStatus\(\{\s*force:\s*true\s*\}\)/g), 1,
    "sendToModel finally must force a provider status render");
  assert.match(js, /setBusy\(false\);\s*\/\/ Force a fresh status render[\s\S]*?loadProviderStatus\(\{\s*force:\s*true\s*\}\);\s*recomputeSendModel\(\);/);
});

const workbenchHtml = read("workbench.html");
const workbenchJs = read("js/workbench.js");
const workbenchCss = read("css/workbench.css");
const researchAssistantJs = read("js/research-assistant.js");
const researchSystemCss = read("css/research-system.css");

test("brand lockups match the light header and dark footer surfaces", () => {
  for (const file of readdirSync(PUBLIC).filter((name) => name.endsWith(".html"))) {
    const html = read(file);
    const header = html.slice(0, html.indexOf("</header>") + "</header>".length);
    const footerStart = html.lastIndexOf("<footer");
    const footer = footerStart >= 0 ? html.slice(footerStart) : "";
    if (header.includes("class=\"brand-logo\"")) {
      assert.match(header, /src="\/?brand\/sbio-logo-dark\.svg"/, `${file} header needs the dark wordmark on its light surface`);
    }
    if (footer.includes("sbio-logo-")) {
      assert.match(footer, /src="\/?brand\/sbio-logo-primary\.svg"/, `${file} footer needs the light wordmark on its dark surface`);
    }
  }
  assert.match(researchSystemCss, /\.topbar \.top-nav > a[\s\S]*?color: var\(--ink-2\)/);
});

test("assistant starter actions prepare a visible editable message", () => {
  assert.match(researchAssistantJs, /dom\.modelInput\.value = question/);
  assert.match(researchAssistantJs, /dom\.modelInput\.dispatchEvent\(new Event\("input", \{ bubbles: true \}\)\)/);
  assert.match(researchAssistantJs, /dom\.modelInput\.focus\(\)/);
  assert.doesNotMatch(researchAssistantJs, /if \(question\) sendToModel\(question\)/);
});

test("workbench project reads preserve stored objectives and timestamps", () => {
  assert.match(workbenchJs, /api\("\/api\/workspace\/projects"\)/);
  assert.match(workbenchJs, /scientific_objective: project\.scientific_objective \?\? known\?\.scientific_objective/);
  assert.match(workbenchJs, /created_at: project\.created_at \?\? known\?\.created_at/);
  assert.match(workbenchJs, /updated_at: project\.updated_at \?\? known\?\.updated_at/);
});

test("topbar access button opens and focuses the sign-in panel", () => {
  assert.match(workbenchHtml, /<button id="wb-access-badge"[^>]*aria-controls="wb-access"/);
  assert.match(workbenchJs, /accessBadge\.addEventListener\("click"/);
  assert.match(workbenchJs, /accessDisclosure\.open = true/);
  assert.match(workbenchJs, /\$\("wb-auth-email"\)\.focus\(\{ preventScroll: true \}\)/);
});

test("workbench disclosure chevrons use CSS unicode escapes", () => {
  assert.match(workbenchCss, /\.wb-app \.wb-access > summary::before \{ content: "\\25B8";/);
  assert.match(workbenchCss, /\.wb-app \.wb-access\[open\] > summary::before \{ content: "\\25BE";/);
  assert.doesNotMatch(workbenchCss, /content: "\\\\25B[8E]"/);
});

test("phylogenetics explains an emergency-stop refusal without implying Galaxy is offline", () => {
  const phyloJs = read("js/phylo.js");
  assert.match(phyloJs, /Galaxy is reachable, but workflow submission is paused by its emergency stop/);
  assert.match(phyloJs, /No job was submitted/);
});

test("the Assistant says beside the message box that messages leave the site", () => {
  const source = read("research-assistant.html");
  assert.match(source, /<\/form>\s*<p class="ra-help ra-privacy-note">Messages are sent to an external AI provider\. Do not enter confidential data\.<\/p>/);
});

test("removing the evidence page left no sentence without its subject", () => {
  for (const name of readdirSync(PUBLIC).filter((file) => file.endsWith(".html"))) {
    assert.doesNotMatch(read(name), /<p>\s*covers permitted use/, name);
  }
});
