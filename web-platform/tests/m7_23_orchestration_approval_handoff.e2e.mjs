// Public-first Research Assistant browser acceptance journey.
// The historical filename is retained so the existing CI step remains wired;
// this test now proves the intended account-free entry path instead of requiring
// a project/workspace bootstrap. All API responses are TEST DOUBLES only.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "public");
const TEST_REPLY = "TEST DOUBLE: public chat works without account or workspace.";
const calls = [];
const chatRequests = [];
const externalRequests = [];
const errors = [];

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png",
  ".json": "application/json"
};

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, "http://127.0.0.1");
    const path = decodeURIComponent(url.pathname);
    const safe = normalize(path).replace(/^(\.\.[/\\])+/, "");
    const file = join(ROOT, safe === "/" ? "index.html" : safe);
    if (!file.startsWith(ROOT)) throw new Error("path escape");
    const body = await readFile(file);
    response.writeHead(200, { "Content-Type": MIME[extname(file)] ?? "application/octet-stream" });
    response.end(body);
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("not found");
  }
});

await new Promise((done) => server.listen(0, "127.0.0.1", done));
const base = "http://127.0.0.1:" + server.address().port;
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
page.on("pageerror", (error) => errors.push(error.message));
page.on("console", (message) => {
  if (message.type() === "error" && !/favicon\.ico/.test(message.text())) errors.push(message.text());
});
page.on("request", (request) => {
  const host = new URL(request.url()).hostname;
  if (!["127.0.0.1", "localhost"].includes(host)) externalRequests.push(request.url());
});

function json(body, status = 200) {
  return { status, contentType: "application/json", body: JSON.stringify(body) };
}

try {
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    calls.push({ method, path });

    if (path === "/api/assistant/identity" && method === "GET") {
      return route.fulfill(json({
        authenticated: false,
        account_scope: null,
        mode: "anonymous",
        notice: "TEST DOUBLE: public visitor; no account required"
      }));
    }

    if (path === "/api/assistant/status" && method === "GET") {
      return route.fulfill(json({
        available: true,
        provider: "test-double",
        reason: null,
        auth_ok: true,
        enabled: true,
        configured: true,
        model_count: 1,
        selected_model: "public-chat-fixture",
        model: { id: "public-chat-fixture", name: "Public chat fixture" },
        notice: "TEST DOUBLE: chat provider available"
      }));
    }

    if (path === "/api/tools/catalog" && method === "GET") {
      return route.fulfill(json({ catalog_version: "TEST", version: "TEST", tools: [], count: 0 }));
    }

    if (path === "/api/assistant/chat" && method === "POST") {
      const body = request.postDataJSON();
      chatRequests.push(body);
      assert.equal(typeof body.message, "string");
      assert.equal(body.project_context, undefined, "anonymous chat must not attach private project context");
      assert.equal(body.model, undefined, "the browser cannot select a provider/model");

      const stream = [
        "event: meta",
        "data: " + JSON.stringify({
          provider: "test-double",
          model: "public-chat-fixture",
          evidence_status: "unverified"
        }),
        "",
        "data: " + JSON.stringify({ choices: [{ delta: { content: TEST_REPLY } }] }),
        "",
        "data: [DONE]",
        "",
        ""
      ].join("\n");
      return route.fulfill({
        status: 200,
        contentType: "text/event-stream; charset=utf-8",
        body: stream
      });
    }

    // These routes are intentionally unexpected on the public landing path.
    if (path.startsWith("/api/workspace/") || path === "/api/assistant/context") {
      return route.fulfill(json({
        error: "TEST DOUBLE: public assistant must not bootstrap workspace context"
      }, 409));
    }

    return route.fulfill(json({ error: "TEST DOUBLE: unexpected API request " + method + " " + path }, 404));
  });

  await page.goto(base + "/research-assistant.html");
  try {
    await page.waitForFunction(() =>
      document.getElementById("ra-identity-note")?.textContent?.toLowerCase().includes("no account or workspace required")
      && document.getElementById("ra-model-input")?.disabled === false,
      null, { timeout: 8000 }
    );
  } catch (cause) {
    const browserState = await page.evaluate(() => ({
      url: location.href,
      title: document.title,
      identityNote: document.getElementById("ra-identity-note")?.textContent ?? null,
      modelInput: {
        present: Boolean(document.getElementById("ra-model-input")),
        disabled: document.getElementById("ra-model-input")?.disabled ?? null
      },
      sendButtonDisabled: document.getElementById("ra-send-model")?.disabled ?? null,
      projectBarHidden: document.querySelector(".ra-project-bar")?.hidden ?? null,
      advancedPlannerHidden: document.querySelector("details.ra-advanced-planner")?.hidden ?? null
    }));
    throw new Error(`Public assistant did not initialize: ${JSON.stringify({ browserState, apiCalls: calls, pageErrors: errors, cause: String(cause) })}`);
  }

  assert.match(await page.locator("#ra-identity-note").innerText(), /public chat[\s\S]*no account or workspace required/i);
  assert.equal(await page.locator("#ra-model-input").isDisabled(), false);
  assert.equal(await page.locator("#ra-send-model").isDisabled(), true, "Send waits for a question");
  assert.equal(await page.locator(".ra-project-bar").isHidden(), true, "project context remains out of the public path");
  assert.equal(await page.locator("details.ra-advanced-planner").isHidden(), true,
    "workspace orchestration is optional and not part of first-run chat");
  assert.equal(await page.locator('#primary-nav a[href="workspace.html"], #primary-nav a[href="workbench.html"]').count(), 0);
  assert.equal(new URL(page.url()).searchParams.size, 0, "no project, run, account or workspace URL setup");

  const workspaceCallsBeforeChat = calls.filter((call) =>
    call.path.startsWith("/api/workspace/") || call.path === "/api/assistant/context");
  assert.deepEqual(workspaceCallsBeforeChat, [], "the public assistant does not request project/workspace data");

  const prompt = "Explain what a FASTA file contains.";
  await page.locator("#ra-model-input").fill(prompt);
  assert.equal(await page.locator("#ra-send-model").isDisabled(), false);
  await page.locator("#ra-send-model").click();

  await page.waitForFunction((reply) =>
    [...document.querySelectorAll("#ra-message-list .ra-message.chat")]
      .some((entry) => entry.textContent.includes(reply)),
    TEST_REPLY
  );

  assert.equal(chatRequests.length, 1);
  assert.equal(chatRequests[0].message, prompt);
  assert.equal(chatRequests[0].project_context, undefined);
  assert.deepEqual(calls.filter((call) =>
    call.path.startsWith("/api/workspace/") || call.path === "/api/assistant/context"
  ), [], "no workspace/context calls occur before or after public chat");
  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
  console.log("PUBLIC ASSISTANT: anonymous landing -> available chat -> test-double reply; no workspace bootstrap: PASS");
} finally {
  await context.close();
  await browser.close();
  await new Promise((done) => server.close(done));
}
