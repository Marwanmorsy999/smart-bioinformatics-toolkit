import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright";

const BASE = String(process.env.STAGING_BASE_URL || "").replace(/\/+$/, "");
if (BASE !== "https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev") {
  throw new Error("Refusing to run against anything except the approved staging Worker.");
}

const ACCESSION = "P04637"; // Public UniProt accession; no private sequence is supplied.
const email = "sba-orch-" + randomBytes(10).toString("hex") + "@example.com";
const password = randomBytes(24).toString("base64url") + "Aa1!";
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const prohibitedSubmissions = [];

page.on("request", (request) => {
  if (request.method() !== "POST") return;
  let path = "";
  try { path = new URL(request.url()).pathname; } catch { return; }
  if (
    /\/api\/providers\/jobs\/?$/.test(path)
    || /\/api\/ai\/workflows\/protein\/run\/?$/.test(path)
    || /\/api\/ai\/workflows\/protein\/iprscan6\/?$/.test(path)
  ) prohibitedSubmissions.push(path);
});

async function sendChat(message, expectedTool) {
  await page.waitForFunction(() => {
    const input = document.getElementById("ra-model-input");
    return input && !input.disabled;
  }, null, { timeout: 60000 });

  const messageCountBefore = await page.locator("#ra-message-list li.ra-message").count();
  const responsePromise = page.waitForResponse((response) => {
    try {
      return new URL(response.url()).pathname === "/api/assistant/chat"
        && response.request().method() === "POST";
    } catch { return false; }
  }, { timeout: 180000 });

  await page.fill("#ra-model-input", message);
  await page.click("#ra-send-model");
  const response = await responsePromise;
  assert.equal(response.status(), 200, "Authenticated Research Assistant chat must return HTTP 200.");
  assert.match(response.headers()["content-type"] || "", /text\/event-stream/i);

  // A terminal provider error can replace the in-flight chat node with an
  // error entry that retains the genuine Worker tool event. Search only nodes
  // created by this turn and stop on either the expected tool event or a
  // terminal error; never wait a full three minutes for a success-only node.
  const waitArgs = { toolId: expectedTool, startIndex: messageCountBefore };
  try {
    await page.waitForFunction(({ toolId, startIndex }) => {
      const messages = [...document.querySelectorAll("#ra-message-list li.ra-message")].slice(startIndex);
      const hasToolEvent = messages.some((message) => {
        const nodes = [
          ...message.querySelectorAll(".ra-tool-success strong"),
          ...message.querySelectorAll(".ra-tool-error strong")
        ];
        return nodes.some((node) => node.textContent.trim() === toolId);
      });
      return hasToolEvent || messages.at(-1)?.classList.contains("error");
    }, waitArgs, { timeout: 180000 });
  } catch (error) {
    const diagnostic = await page.evaluate(({ toolId, startIndex }) => {
      const messages = [...document.querySelectorAll("#ra-message-list li.ra-message")].slice(startIndex);
      const latest = messages.at(-1);
      const eventNodes = messages.flatMap((message) => [
        ...message.querySelectorAll(".ra-tool-success, .ra-tool-error")
      ]);
      const node = eventNodes.find((item) => item.querySelector("strong")?.textContent.trim() === toolId);
      return {
        expected_tool: toolId,
        latest_message_kind: [...(latest?.classList ?? [])].find((name) => ["chat", "error"].includes(name)) ?? null,
        observed_tool: node?.querySelector("strong")?.textContent.trim() ?? null,
        observed_tool_status: node?.classList.contains("ra-tool-success") ? "ok"
          : (node?.classList.contains("ra-tool-error") ? "error" : "missing"),
        visible_tool_detail: [...(node?.querySelectorAll("p") ?? [])].map((p) => p.textContent).join(" · "),
        visible_error: latest?.querySelector(".ra-message-body")?.textContent?.slice(0, 500) ?? "",
        input_disabled: document.getElementById("ra-model-input")?.disabled ?? null
      };
    }, waitArgs);
    console.log("LIVE_STAGING_ASSISTANT_TOOL_WAIT_FAILED " + JSON.stringify(diagnostic));
    throw error;
  }

  // Tool completion and the final provider explanation are separate outcomes.
  // Wait for a genuine final chat delta OR the terminal error entry.
  await page.waitForFunction(({ startIndex }) => {
    const messages = [...document.querySelectorAll("#ra-message-list li.ra-message")].slice(startIndex);
    const latest = messages.at(-1);
    if (latest?.classList.contains("error")) return true;
    if (latest?.classList.contains("chat")) {
      return (latest.querySelector(".ra-message-body")?.textContent ?? "").trim().length > 0;
    }
    return false;
  }, { startIndex: messageCountBefore }, { timeout: 90000 });

  const activity = await page.evaluate(({ toolId, startIndex }) => {
    const messages = [...document.querySelectorAll("#ra-message-list li.ra-message")].slice(startIndex);
    const candidates = messages.map((message) => ({
      message,
      nodes: [...message.querySelectorAll(".ra-tool-success, .ra-tool-error")]
    })).filter((item) => item.nodes.some((node) =>
      node.querySelector("strong")?.textContent.trim() === toolId
    ));
    const candidate = candidates.at(-1);
    const node = candidate?.nodes.find((item) =>
      item.querySelector("strong")?.textContent.trim() === toolId
    ) ?? null;
    const latest = messages.at(-1);
    const latestKind = latest?.classList.contains("error") ? "error"
      : (latest?.classList.contains("chat") ? "chat" : "unknown");
    const finalMessage = latest?.querySelector(".ra-message-body")?.textContent ?? "";
    return {
      assistant_label: candidate?.message?.querySelector(".ra-message-label")?.textContent ?? "",
      tool_id: node?.querySelector("strong")?.textContent.trim() ?? "",
      tool_status: node?.classList.contains("ra-tool-success") ? "ok"
        : (node?.classList.contains("ra-tool-error") ? "error" : "missing"),
      tool_detail: [...(node?.querySelectorAll("p") ?? [])].map((item) => item.textContent ?? "").join(" · "),
      execution_location: node?.querySelector("span")?.textContent ?? "",
      visualization_present: Boolean(node?.querySelector(".ra-visualization, svg, canvas")),
      final_status: latestKind === "error" ? "error"
        : (latestKind === "chat" && finalMessage.trim() ? "ok" : "pending"),
      final_message: finalMessage.slice(0, 500),
      reply_present: latestKind === "chat" && finalMessage.trim().length > 0
    };
  }, waitArgs);
  console.log("LIVE_STAGING_ASSISTANT_TOOL_EVENT " + JSON.stringify(activity));
  assert.equal(activity.tool_id, expectedTool, "The expected Worker tool event must be present.");
  assert.equal(activity.tool_status, "ok",
    `${expectedTool} must complete in the Worker: ${activity.tool_detail || "no error detail was rendered"}`);
  if (!activity.reply_present) {
    console.log("LIVE_STAGING_ASSISTANT_FINAL_PROVIDER_ERROR " + JSON.stringify({
      tool_id: activity.tool_id,
      tool_status: activity.tool_status,
      tool_summary: activity.tool_detail,
      message: activity.final_message
    }));
  }
  return activity;
}

try {
  // Existing first-party Better Auth flow. Temporary identity only; password and cookie never logged.
  await page.goto(BASE + "/workbench.html", { waitUntil: "domcontentloaded" });
  await page.locator("#wb-access").evaluate((element) => { element.open = true; });
  await page.waitForSelector("#wb-auth-email", { timeout: 30000 });
  await page.fill("#wb-auth-email", email);
  await page.fill("#wb-auth-name", "Staging Protein Orchestration QA");
  await page.fill("#wb-auth-password", password);
  await page.click("#wb-auth-signup");
  await page.waitForFunction(() => /Signed in as .*server-verified/.test(
    document.getElementById("wb-session-identity")?.textContent || ""
  ), null, { timeout: 30000 });

  const auth = await page.evaluate(async () => {
    const [sessionResponse, identityResponse] = await Promise.all([
      fetch("/api/auth/get-session", { credentials: "same-origin" }),
      fetch("/api/assistant/identity", { credentials: "same-origin" })
    ]);
    const session = await sessionResponse.json();
    const identity = await identityResponse.json();
    return {
      session_http: sessionResponse.status,
      session_verified: typeof session?.user?.id === "string",
      identity_http: identityResponse.status,
      authenticated: identity?.authenticated === true
    };
  });
  assert.equal(auth.session_http, 200);
  assert.equal(auth.session_verified, true);
  assert.equal(auth.identity_http, 200);
  assert.equal(auth.authenticated, true);

  const provider = await page.evaluate(async () => {
    const response = await fetch("/api/assistant/status", { credentials: "same-origin" });
    const body = await response.json();
    return {
      http_status: response.status,
      available: body?.available === true,
      reason: body?.reason ?? null,
      detail: body?.detail ?? null,
      enabled: body?.enabled ?? null,
      configured: body?.configured ?? null,
      reachable: body?.reachable ?? null,
      auth_ok: body?.auth_ok ?? null,
      selected_model: body?.selected_model ?? null,
      model_count: body?.model_count ?? null,
      provider: body?.provider ?? body?.candidate_provider ?? null,
      source: body?.source ?? null
    };
  });
  // Emit only non-secret readiness metadata so an unavailable staging router
  // can be diagnosed from CI without exposing endpoint URLs, API keys or tokens.
  console.log("LIVE_STAGING_ASSISTANT_PROVIDER_STATUS " + JSON.stringify(provider));
  assert.equal(provider.http_status, 200, JSON.stringify(provider));
  assert.equal(provider.available, true, JSON.stringify(provider));
  assert.equal(provider.selected_model, "auto", JSON.stringify(provider));
  assert.ok(provider.model_count > 0, JSON.stringify(provider));

  await page.goto(BASE + "/research-assistant.html", { waitUntil: "domcontentloaded" });
  const annotation = await sendChat(
    "Please annotate UniProt accession " + ACCESSION
      + " using precomputed InterPro Matches only. Do not submit InterProScan.",
    "protein.annotate"
  );
  assert.equal(annotation.tool_id, "protein.annotate");
  assert.match(annotation.execution_location, /Completed in Worker/i);
  assert.match(annotation.tool_detail, /Persisted a protein run record/i);
  assert.match(annotation.tool_detail, /No executed job was submitted/i);
  const runId = annotation.tool_detail.match(/job_[0-9a-f]{16}/)?.[0] ?? null;
  assert.ok(runId, "The Worker must return the genuine persisted protein run id.");

  // The result id is now supplied back through chat. The Worker performs the
  // independent human-owner gate before it reads the stored protein_runs row.
  const retrievalPrompt = "Retrieve and summarize the stored InterPro protein annotation result for " + runId
    + ". Use the existing stored result only; do not launch another annotation.";
  let retrieval = await sendChat(retrievalPrompt, "protein.get_result");
  assert.equal(retrieval.tool_id, "protein.get_result");
  assert.match(retrieval.execution_location, /Completed in Worker/i);
  assert.match(retrieval.tool_detail, new RegExp(runId));
  assert.match(retrieval.tool_detail, /Stored .* result read from run/i);

  if (!annotation.reply_present || !retrieval.reply_present) {
    console.log("LIVE_STAGING_ASSISTANT_FINAL_PROVIDER_DIAGNOSTIC " + JSON.stringify({
      annotation: { status: annotation.final_status, message: annotation.final_message },
      retrieval: { status: retrieval.final_status, message: retrieval.final_message }
    }));
  }
  if (!retrieval.reply_present) {
    // Retry only the read-only owner-authorized retrieval; never rerun
    // annotation or submit an InterProScan job.
    retrieval = await sendChat(retrievalPrompt, "protein.get_result");
    assert.equal(retrieval.tool_status, "ok");
    assert.match(retrieval.tool_detail, new RegExp(runId));
  }
  assert.ok(annotation.reply_present || retrieval.reply_present,
    "At least one final model explanation must be returned after the genuine Worker result. "
      + "Annotation final: " + annotation.final_message + "; retrieval final: " + retrieval.final_message);

  // Entry IDs are sourced from the Worker result card, which is built from
  // genuine integrated entries in the owner-authorized stored annotation.
  // Do not make this workflow depend on the model repeating an ID in prose.
  const domainAccession = retrieval.tool_detail.match(/\bIPR\d{6,8}\b/i)?.[0] ?? null;
  assert.ok(domainAccession,
    "The Worker result card must expose an actual integrated InterPro entry accession for inspection.");
  const domainPrompt = "Inspect the stored protein domain feature " + domainAccession
    + " in protein run " + runId
    + ". Report its actual coordinates and evidence source using the stored result only; do not run another annotation.";
  const domain = await sendChat(domainPrompt, "protein.get_domain_details");
  assert.equal(domain.tool_id, "protein.get_domain_details");
  assert.equal(domain.tool_status, "ok");
  assert.match(domain.execution_location, /Completed in Worker/i);
  assert.match(domain.tool_detail, new RegExp(domainAccession));
  assert.equal(domain.reply_present, true,
    "Domain details must be followed by an actual model explanation, not a blank completion.");

  // The same authenticated owner must be able to recover the real artifacts
  // and report created by this exact stored run. Verify the persisted bytes
  // against their server-recorded SHA-256 values; never print biological data.
  const storedExports = await page.evaluate(async (id) => {
    const runResponse = await fetch(`/api/ai/runs/${encodeURIComponent(id)}`, {
      credentials: "same-origin", headers: { Accept: "application/json" }
    });
    const run = await runResponse.json().catch(() => ({}));
    const artifacts = Array.isArray(run?.artifacts) ? run.artifacts : [];
    const verified = [];
    for (const artifact of artifacts) {
      if (typeof artifact.content !== "string" || typeof artifact.sha256 !== "string") {
        verified.push({ name: artifact.name, content_present: false, checksum_matches: false });
        continue;
      }
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(artifact.content));
      const actual = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
      verified.push({
        name: artifact.name,
        content_present: true,
        checksum_matches: actual === artifact.sha256.toLowerCase()
      });
    }
    const reportResponse = await fetch(`/api/ai/runs/${encodeURIComponent(id)}/report`, {
      credentials: "same-origin"
    });
    const reportHtml = await reportResponse.text();
    return {
      http_status: runResponse.status,
      run_id: run?.run_id ?? null,
      artifacts: verified,
      report: {
        http_status: reportResponse.status,
        html: (reportResponse.headers.get("content-type") || "").toLowerCase().includes("text/html"),
        title_present: reportHtml.includes("Protein annotation report"),
        nonempty: reportHtml.length > 100
      }
    };
  }, runId);
  assert.equal(storedExports.http_status, 200, "The verified owner must recover the persisted protein run.");
  assert.equal(storedExports.run_id, runId);
  const expectedArtifacts = [
    "input.fasta", "annotation.json", "provider.json", "annotations.tsv",
    "annotations.gff3", "report.txt", "summary.json"
  ];
  assert.deepEqual(storedExports.artifacts.map((item) => item.name).sort(), [...expectedArtifacts].sort(),
    "The stored protein result must expose all seven documented export artifacts.");
  assert.ok(storedExports.artifacts.every((item) => item.content_present && item.checksum_matches),
    "Every returned protein artifact must match its persisted SHA-256.");
  assert.equal(storedExports.report.http_status, 200);
  assert.equal(storedExports.report.html, true);
  assert.equal(storedExports.report.title_present, true);
  assert.equal(storedExports.report.nonempty, true);

  assert.deepEqual(prohibitedSubmissions, [],
    "Stored domain inspection must not submit an InterProScan job or any provider scientific job.");

  console.log("LIVE_STAGING_ASSISTANT_TOOL_LOOP " + JSON.stringify({
    auth: { session_http: auth.session_http, session_verified: auth.session_verified,
      identity_http: auth.identity_http, authenticated: auth.authenticated },
    provider,
    annotation: {
      http_status: 200,
      tool_id: annotation.tool_id,
      execution_location: "Worker",
      status: annotation.tool_status,
      route_policy: "precomputed InterPro Matches only",
      stored_run_id: runId,
      summary: annotation.tool_detail,
      final_reply_status: annotation.final_status,
      final_reply_present: annotation.reply_present,
      visualization_present: annotation.visualization_present
    },
    retrieval: {
      http_status: 200,
      tool_id: retrieval.tool_id,
      execution_location: "Worker",
      status: retrieval.tool_status,
      summary: retrieval.tool_detail,
      final_reply_status: retrieval.final_status,
      final_reply_present: retrieval.reply_present
    },
    domain_details: {
      tool_id: domain.tool_id,
      accession: domainAccession,
      accession_source: "owner-authorized Worker result card",
      execution_location: "Worker",
      status: domain.tool_status,
      summary: domain.tool_detail,
      final_reply_present: domain.reply_present
    },
    prohibited_job_submissions: prohibitedSubmissions.length
  }));
} finally {
  await context.close();
  await browser.close();
}
