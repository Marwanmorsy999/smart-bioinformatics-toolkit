// M7.16A deterministic regression tests for the researcher-session defect,
// operator-token separation, the Faith's PD reason display, and the local-only
// config guard. No network, no provider and no secret is used.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

import {
  AUTH_UNCONFIGURED_MESSAGE, chooseAccessMode, getSession, normalizeSession,
  signIn, signOut, signUp
} from "../public/js/auth-session.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(HERE, "..");
const PUBLIC_ROOT = resolve(HERE, "../public");
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };

function jsonResponse(body, status = 200) {
  return { status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(body) };
}
function recorder(handlers) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    const handler = handlers[String(url)] ?? handlers.default;
    if (!handler) throw new Error(`unexpected fetch: ${url}`);
    return handler(options);
  };
  return { calls, fetchImpl };
}
const SESSION_BODY = {
  session: { id: "sess_1", expiresAt: "2027-01-01T00:00:00.000Z", token: "MUST_NOT_BE_COPIED" },
  user: { id: "usr_1", email: "unit@example.test", name: "Unit Researcher" }
};

test("chooseAccessMode: a verified human session always outranks an operator token", () => {
  assert.equal(chooseAccessMode({ session: { userId: "u" }, operatorToken: "op", localOnly: true }), "session");
  assert.equal(chooseAccessMode({ session: null, operatorToken: "op", localOnly: false }), "operator");
  assert.equal(chooseAccessMode({ session: null, operatorToken: "op", localOnly: true }), "local");
  assert.equal(chooseAccessMode(), "local");
});

test("normalizeSession keeps identity fields and discards the raw token", () => {
  const normalized = normalizeSession(SESSION_BODY);
  assert.deepEqual(normalized, {
    userId: "usr_1", email: "unit@example.test", name: "Unit Researcher",
    expiresAt: "2027-01-01T00:00:00.000Z"
  });
  assert.equal(Object.values(normalized).includes("MUST_NOT_BE_COPIED"), false);
  assert.equal(normalizeSession(null), null);
  assert.equal(normalizeSession({ user: { id: "u" } }), null); // no server session object
});

test("getSession: verified, signed-out, unconfigured and error states are distinct", async () => {
  const verified = recorder({ "/api/auth/get-session": () => jsonResponse(SESSION_BODY) });
  assert.deepEqual(await getSession(verified.fetchImpl), {
    state: "signed-in",
    session: normalizeSession(SESSION_BODY)
  });
  assert.equal(verified.calls[0].options.credentials, "same-origin");
  assert.equal(verified.calls[0].options.headers["X-Agent-Token"], undefined);

  const anonymous = recorder({ "/api/auth/get-session": () => jsonResponse(null) });
  assert.deepEqual(await getSession(anonymous.fetchImpl), { state: "signed-out" });

  const unconfigured = recorder({ "/api/auth/get-session": () => jsonResponse({ message: AUTH_UNCONFIGURED_MESSAGE }, 503) });
  assert.deepEqual(await getSession(unconfigured.fetchImpl), {
    state: "unconfigured", message: AUTH_UNCONFIGURED_MESSAGE
  });

  const failed = recorder({ "/api/auth/get-session": () => jsonResponse({ error: "bad_cookie" }, 401) });
  assert.equal((await getSession(failed.fetchImpl)).state, "error");
});

test("getSession: a non-unconfigured 503 stays fail-closed but is not labelled unconfigured", async () => {
  const failed = recorder({ "/api/auth/get-session": () => jsonResponse({ message: "handler fault" }, 503) });
  assert.deepEqual(await getSession(failed.fetchImpl), {
    state: "error", status: 503, message: "Authentication is unavailable; try again"
  });
  const coded = recorder({ "/api/auth/get-session": () => jsonResponse({ code: "auth_unconfigured" }, 503) });
  assert.equal((await getSession(coded.fetchImpl)).state, "unconfigured");
});

test("signUp posts a name, uses cookies only, and re-reads the verified session", async () => {
  const r = recorder({
    "/api/auth/sign-up/email": () => jsonResponse({ token: "again-not-copied", user: SESSION_BODY.user }),
    "/api/auth/get-session": () => jsonResponse(SESSION_BODY)
  });
  const result = await signUp({ email: "unit@example.test", password: "long-enough-password", name: "" }, r.fetchImpl);
  assert.equal(result.state, "signed-in");
  assert.equal(result.session.email, "unit@example.test");
  assert.equal(JSON.stringify(result).includes("again-not-copied"), false);
  const signup = r.calls[0];
  assert.equal(signup.options.method, "POST");
  assert.equal(signup.options.credentials, "same-origin");
  assert.equal(signup.options.headers["X-Agent-Token"], undefined);
  assert.equal(JSON.parse(signup.options.body).name, "unit"); // email local-part fallback
  assert.equal(r.calls[1].url, "/api/auth/get-session");
});

test("signIn and signOut never accept an operator token and confirm with the server", async () => {
  const inRecorder = recorder({
    "/api/auth/sign-in/email": () => jsonResponse({ user: SESSION_BODY.user }),
    "/api/auth/get-session": () => jsonResponse(SESSION_BODY)
  });
  assert.equal((await signIn({ email: "unit@example.test", password: "pw" }, inRecorder.fetchImpl)).state, "signed-in");
  assert.ok(inRecorder.calls.every((call) => call.options.headers["X-Agent-Token"] === undefined));

  const outRecorder = recorder({
    "/api/auth/sign-out": () => jsonResponse({ success: true }),
    "/api/auth/get-session": () => jsonResponse(null)
  });
  assert.equal((await signOut(outRecorder.fetchImpl)).state, "signed-out");
  assert.equal(outRecorder.calls[0].options.method, "POST");
  assert.ok(outRecorder.calls.every((call) => call.options.credentials === "same-origin"));
});

test("local config template carries no hosted ids or remote instruction", () => {
  const example = readFileSync(resolve(WEB_ROOT, "wrangler.local.example.toml"), "utf8");
  const setup = readFileSync(resolve(WEB_ROOT, "scripts", "m716-local-setup.mjs"), "utf8");
  const qa = readFileSync(resolve(WEB_ROOT, "scripts", "m716-qa-server.mjs"), "utf8");
  // Constructed so this guard itself never contains the forbidden instruction.
  const forbiddenFlag = "--" + "remote";
  for (const [label, text] of [["example", example], ["setup", setup], ["qa", qa]]) {
    assert.equal(text.includes(forbiddenFlag), false, `${label} must contain no ${forbiddenFlag} instruction`);
  }
  assert.match(example, /database_id = "00000000-0000-4000-8000-000000000000"/);
  assert.equal(/account_id\s*=/.test(example), false);
  assert.equal(/api_token\s*=/.test(example), false);
  assert.equal(example.includes("api.cloudflare.com"), false);
  assert.match(setup, /--local/);
  assert.match(setup, /--persist-to/);
  assert.match(qa, /127\.0\.0\.1:8787/);
  assert.match(qa, /X-M7-16-Evidence/);
});

test("renderAlpha shows the stored Faith's PD reason instead of an unexplained dash", async () => {
  // Minimal DOM shim: the renderer only creates elements and appends text.
  class Element {
    constructor(tag) { this.tagName = tag; this.children = []; this.className = ""; this.textContent = ""; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
  }
  const previous = globalThis.document;
  globalThis.document = { createElement: (tag) => new Element(tag) };
  try {
    const { renderAlpha } = await import("../public/js/microbiome-viewer.js");
    const container = new Element("div");
    renderAlpha(container, {
      samples: [{ sample_id: "L1S105", observed_features: 60, shannon: 2.63, faith_pd: null,
        faith_reason: "Faith's PD is not computed by the worker: it requires a valid rooted tree." }]
    });
    const note = container.children.find((child) => child.className.includes("faith-unavailable"));
    assert.ok(note, "a labelled note must be rendered");
    assert.match(note.textContent, /requires a valid rooted tree/);
  } finally {
    globalThis.document = previous;
  }
});

// ------------------------------------------- real DOM state, stubbed fetch
// A tiny same-origin static server makes window.location.protocol === "http:",
// so the real startup path calls get-session. All API fetches are stubbed below.
let browser;
let staticServer;
let pageOrigin;
before(async () => {
  browser = await chromium.launch({ headless: true });
  staticServer = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname);
    const file = resolve(PUBLIC_ROOT, "." + pathname);
    if (!file.startsWith(PUBLIC_ROOT) || pathname === "/") {
      res.writeHead(404); res.end(); return;
    }
    try {
      const body = readFileSync(file);
      res.writeHead(200, { "Content-Type": MIME[extname(file)] ?? "application/octet-stream" });
      res.end(body);
    } catch {
      res.writeHead(404); res.end();
    }
  });
  await new Promise((done) => staticServer.listen(0, "127.0.0.1", done));
  pageOrigin = `http://127.0.0.1:${staticServer.address().port}`;
});
after(async () => {
  await browser?.close();
  await new Promise((done) => staticServer?.close(done));
});

async function openWorkspace(mode) {
  const page = await browser.newPage();
  await page.addInitScript(({ initialMode, authMessage }) => {
    window.__calls = [];
    window.__sessionActive = initialMode === "verified" || initialMode === "sticky";
    window.fetch = async (url, init = {}) => {
      window.__calls.push({ url: String(url), method: String(init.method ?? "GET"),
        credentials: init.credentials ?? null, headers: init.headers ?? {} });
      const json = (body, status = 200) => new Response(JSON.stringify(body), { status,
        headers: { "Content-Type": "application/json" } });
      const path = String(url);
      if (path.includes("/api/auth/get-session")) {
        if (initialMode === "unconfigured") return json({ message: authMessage }, 503);
        if (initialMode === "unavailable") return json({ message: "handler temporarily faulted" }, 503);
        if (window.__sessionActive) return json({
          session: { id: "sess_1", expiresAt: "2027-01-01T00:00:00.000Z" },
          user: { id: "usr_1", email: "unit@example.test", name: "Unit" }
        });
        return json(null);
      }
      if (path.includes("/api/auth/sign-out")) {
        if (initialMode !== "sticky") window.__sessionActive = false;
        return json({ success: true });
      }
      if (path.includes("/api/workspace/projects")) return json({ projects: [] });
      return json({});
    };
  }, { initialMode: mode, authMessage: AUTH_UNCONFIGURED_MESSAGE });
  await page.goto(`${pageOrigin}/workspace.html`);
  await page.waitForFunction((mode) => {
    const status = document.getElementById("ws-status").textContent;
    const identity = document.getElementById("ws-session-identity").textContent;
    if (mode === "unconfigured") return status.includes("Authentication is not configured");
    if (mode === "unavailable") return status.includes("Authentication is unavailable");
    if (mode === "verified" || mode === "sticky") return identity.includes("unit@example.test");
    return status.includes("No server session");
  }, mode);
  return page;
}

test("workspace UI: 503 auth_unconfigured keeps an honest local fallback", async () => {
  const page = await openWorkspace("unconfigured");
  const status = await page.locator("#ws-status").innerText();
  assert.match(status, /Authentication is not configured for this deployment/);
  assert.match(status, /local browser session/);
  assert.equal(await page.locator("#ws-auth-note").isVisible(), true);
  assert.match(await page.locator("#ws-session-identity").innerText(), /Not signed in/);
  assert.match(await page.locator("#ws-mode-label").innerText(), /local browser session/);
  await page.close();
});

test("workspace UI: verified session uses cookies and never sends an operator token", async () => {
  const page = await openWorkspace("verified");
  assert.match(await page.locator("#ws-session-identity").innerText(), /unit@example.test/);
  assert.match(await page.locator("#ws-mode-label").innerText(), /server-verified researcher session/);
  assert.equal(await page.locator("#ws-auth-signout").isVisible(), true);
  assert.equal(await page.locator("#ws-operator-enable").isDisabled(), true);
  const calls = await page.evaluate(() => window.__calls);
  const projectCalls = calls.filter((call) => call.url.includes("/api/workspace/"));
  assert.ok(projectCalls.length > 0);
  assert.ok(projectCalls.every((call) => call.credentials === "same-origin"));
  assert.ok(projectCalls.every((call) => call.headers["X-Agent-Token"] === undefined));
  await page.close();
});

test("workspace UI: operator return control really signs out in session mode (P1)", async () => {
  const page = await openWorkspace("verified");
  const control = page.locator("#ws-operator-disable");
  assert.match(await control.textContent(), /Sign out and return to local session/);
  await page.locator("#ws-operator").evaluate((el) => { el.open = true; });
  await control.click();
  await page.waitForFunction(() =>
    document.getElementById("ws-session-identity").textContent.includes("Not signed in"));
  assert.match(await page.locator("#ws-mode-label").innerText(), /local browser session/);
  assert.match(await page.locator("#ws-status").innerText(), /Signed out through the access panel/);
  const calls = await page.evaluate(() => window.__calls);
  assert.ok(calls.some((call) => call.url === "/api/auth/sign-out" && call.method === "POST"));
  await page.close();
});

test("workspace UI: failed sign-out keeps the verified session, never a false local label (P1)", async () => {
  const page = await openWorkspace("sticky");
  const control = page.locator("#ws-operator-disable");
  await page.locator("#ws-operator").evaluate((el) => { el.open = true; });
  await control.click();
  await page.waitForFunction(() =>
    document.getElementById("ws-status").textContent.includes("Sign out did not complete"));
  assert.match(await page.locator("#ws-session-identity").innerText(), /unit@example.test/);
  assert.match(await page.locator("#ws-mode-label").innerText(), /server-verified researcher session/);
  assert.equal(await page.locator("#ws-auth-signout").isVisible(), true);
  await page.close();
});

test("workspace UI: a non-unconfigured 503 reports unavailability, not a fake local mode", async () => {
  const page = await openWorkspace("unavailable");
  assert.match(await page.locator("#ws-status").innerText(), /Authentication is unavailable; try again/);
  assert.match(await page.locator("#ws-session-identity").innerText(), /Not signed in/);
  assert.equal(await page.locator("#ws-auth-note").isVisible(), false);
  await page.close();
});
