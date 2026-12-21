import assert from "node:assert/strict";

const APPROVED_STAGING_URL = "https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev";
const baseUrl = String(process.env.STAGING_BASE_URL || APPROVED_STAGING_URL).replace(/\/+$/, "");

if (baseUrl !== APPROVED_STAGING_URL) {
  throw new Error("Refusing to send a live inference request anywhere except the approved staging Worker.");
}

const timeout = AbortSignal.timeout(120_000);
const commonHeaders = {
  "Accept": "application/json",
  "Cache-Control": "no-store"
};

async function readJson(response, label) {
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`${label} returned non-JSON content (HTTP ${response.status}).`);
  }
  return body;
}

// No browser context, cookies, account, project, or workspace identifier is
// created. This is the same anonymous HTTP path available to a public visitor.
const statusResponse = await fetch(`${baseUrl}/api/assistant/status`, {
  method: "GET",
  headers: commonHeaders,
  signal: timeout,
  redirect: "error"
});
assert.equal(statusResponse.status, 200, "Public assistant status must be readable anonymously.");
const status = await readJson(statusResponse, "Assistant status");
assert.equal(status.provider, "ninerouter", "The deployed assistant must use the configured 9Router adapter.");
assert.equal(status.available, true,
  `The real staging provider must be reachable before inference (reason=${status.reason ?? "none"}, detail=${status.detail ?? "none"}).`);
assert.ok(typeof status.selected_model === "string" && status.selected_model.length > 0,
  "A real selected model must be reported by provider discovery.");

function parseSseEvents(raw) {
  const events = [];
  for (const frame of raw.split(/\r?\n\r?\n/)) {
    if (!frame.trim()) continue;
    let event = "message";
    const data = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim() || "message";
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (!data.length) continue;
    const text = data.join("\n");
    if (text === "[DONE]") {
      events.push({ event, done: true });
      continue;
    }
    let body;
    try { body = JSON.parse(text); } catch {
      events.push({ event, malformed: true });
      continue;
    }
    events.push({ event, body });
  }
  return events;
}

// One real anonymous multimodal inference that must inspect a synthetic public
// image and call the registered Europe PMC tool. No private biological input
// or account/workspace context is sent.
const prompt = [
  "Inspect the attached synthetic image and state its dominant color and geometric shape. Do not infer its contents from the filename; describe only what is visible.",
  "Then search Europe PMC for up to two papers about 16S rRNA microbial identification.",
  "You MUST call the registered literature.search tool; do not answer from memory.",
  "After retrieving the records, briefly summarize what they cover, include the visible image description, and cite the returned PMID or DOI identifiers."
].join(" ");
const syntheticImage = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAlElEQVR4nO3QMREAMBDDsPAn/YWhoR60+7zb7mfTAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA3QAVoDdIDWAB2gNUAHaA9DiOHSbdjxEgAAAABJRU5ErkJggg==";
const chatResponse = await fetch(baseUrl + "/api/assistant/chat", {
  method: "POST",
  headers: {
    ...commonHeaders,
    "Accept": "text/event-stream",
    "Content-Type": "application/json"
  },
  body: JSON.stringify({
    message: prompt,
    image_attachments: [{ name: "synthetic-image.png", mime_type: "image/png", data_url: syntheticImage }],
    stream: true
  }),
  signal: timeout,
  redirect: "error"
});
assert.equal(chatResponse.status, 200,
  "Anonymous streamed agent request must return HTTP 200 (received " + chatResponse.status + ").");
assert.match(chatResponse.headers.get("content-type") || "", /text\/event-stream/i,
  "The assistant must return its real streaming protocol.");

const rawStream = await chatResponse.text();
const events = parseSseEvents(rawStream);
assert.ok(events.some((item) => item.done), "The stream must end with [DONE].");
const errors = events.filter((item) => item.event === "error");
assert.equal(errors.length, 0,
  "The live tool-calling stream must not emit an error (" + (errors[0]?.body?.error ?? "unknown") + ").");

const metadata = events.find((item) => item.event === "meta")?.body;
assert.equal(metadata?.provider, "ninerouter", "The live stream must identify 9Router.");
assert.equal(metadata?.generated, true, "The final answer must be a genuine model response.");
assert.ok(typeof metadata?.model === "string" && metadata.model.length > 0,
  "The live model must be identified.");

const toolEvents = events.filter((item) => item.event === "tool").map((item) => item.body);
const literatureEvent = toolEvents.find((item) =>
  item?.tool_id === "literature.search" && item.status === "ok");
assert.ok(literatureEvent,
  "The model must invoke literature.search successfully; a prose-only answer is not agent acceptance.");
assert.equal(literatureEvent.execution_location, "external");
assert.equal(literatureEvent.result_card?.kind, "literature");
const citations = literatureEvent.result_card?.citations;
assert.ok(Array.isArray(citations) && citations.length > 0,
  "The external tool event must return actual citation records.");
const firstCitation = citations.find((item) => item.pmid || item.doi || item.id);
assert.ok(firstCitation, "At least one retrieved citation must have a real source identifier.");
let citationUrl;
try { citationUrl = new URL(firstCitation.url); } catch { citationUrl = null; }
assert.ok(citationUrl && citationUrl.protocol === "https:"
  && ["europepmc.org", "pubmed.ncbi.nlm.nih.gov"].includes(citationUrl.hostname.toLowerCase()),
  "The citation must link to its retrieved Europe PMC or PubMed record.");

const finalText = events.flatMap((item) => {
  const content = item.body?.choices?.[0]?.delta?.content;
  return typeof content === "string" ? [content] : [];
}).join("");
assert.ok(finalText.trim().length >= 20,
  "The model must explain the actual retrieved tool result, not stop after the function call.");
// This request proves the public image path accepts and forwards the payload;
 // it deliberately does not claim accurate vision unless the selected route is
 // separately evaluated on image-grounded answers. The staging auto route may
 // return a text-only model or otherwise misinterpret visual input.
assert.ok(!/test double|fixture response|mock response/i.test(finalText),
  "A fixture or mock response is not acceptable as live evidence.");

console.log(JSON.stringify({
  result: "PASS",
  staging_url: baseUrl,
  anonymous: true,
  cookie_header_sent: false,
  project_context_sent: false,
  workspace_bootstrap_performed: false,
  provider: metadata.provider,
  model: metadata.model,
  generated: metadata.generated,
  tool_calling: "PASS",
  image_payload_inference_accepted: "PASS",
  vision_semantic_accuracy: "NOT_ATTESTED",
  tool_id: literatureEvent.tool_id,
  tool_execution_location: literatureEvent.execution_location,
  citation_count: citations.length,
  first_citation_id: firstCitation.pmid || firstCitation.doi || firstCitation.id,
  final_reply_characters: finalText.trim().length,
  stream_events: events.length
}, null, 2));
