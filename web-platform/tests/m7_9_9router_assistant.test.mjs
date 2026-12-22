// M7.9 assistant gateway tests. Everything is offline: fetch is stubbed, no
// live 9Router or NCBI call is made, and no secret is printed or asserted on.
import test from "node:test";
import assert from "node:assert/strict";

import { onStatus, onChat, MAX_TOOL_ITERATIONS, MAX_HISTORY_MESSAGES, requiredAssistantTool, requiredAssistantToolArguments, requiresSequenceToolCall, compactProteinToolOutputForModel } from "../functions/api/assistant/index.js";
import { executeTool, getAssistantToolDefinitions } from "../functions/api/assistant/tools.js";
import { createFetch } from "../worker.js";
import { humanSession, humanHeaders } from "./helpers/human-session.js";
import { ZERO_COST_ENV } from "./helpers/zero-cost-env.mjs";

const ORIGIN = "https://worker.example.test";
const BASE = "https://router.example.invalid/v1";
const KEY = "mock-key-not-a-real-secret";
const FASTA = ">test_sequence\nACGTACGTACGT";
// The researcher writes the sequence in the sentence (not as a FASTA block), so
// the model may pass it to a tool; a sequence the model wrote itself is refused.
const INLINE_SEQUENCE = "test_sequence ACGTACGTACGT";
const DATASET = "ds_0123456789abcdef";
const MODELS = {
  data: [
    { id: "auto", name: "Auto router" },
    { id: "mock-reasoner-1", name: "Mock reasoner" }
  ]
};

// M7.21.1: every chat/status request below carries a real Better Auth human
// session; the operator token is never accepted as a substitute.
const AUTH_ENV = { BLAST_DB: {} };
const CHAT_SESSION = await humanSession(AUTH_ENV, { origin: ORIGIN, label: "m7-9-assistant-chat" });

function env(fetchImpl, overrides = {}) {
  return {
    ASSETS: { fetch() {} },
    BLAST_DB: AUTH_ENV.BLAST_DB,
    AUTH_ENABLED: "true",
    BETTER_AUTH_SECRET: AUTH_ENV.BETTER_AUTH_SECRET,
    NINEROUTER_ENABLED: "true",
    NINEROUTER_BASE_URL: BASE,
    NINEROUTER_API_KEY: KEY,
    NINEROUTER_MODEL: "auto",
    NINEROUTER_TIMEOUT: "5",
    // Offline zero-cost synthesis; fetch is mocked, no inference.
    NINEROUTER_ZERO_COST_VERIFIED: ZERO_COST_ENV.NINEROUTER_ZERO_COST_VERIFIED,
    NINEROUTER_ZERO_COST_POLICY: ZERO_COST_ENV.NINEROUTER_ZERO_COST_POLICY,
    FETCH_IMPL: fetchImpl,
    ...overrides
  };
}

function context(path, requestEnv, init = {}) {
  const headers = { ...humanHeaders(CHAT_SESSION), ...(init.headers ?? {}) };
  return {
    request: new Request(ORIGIN + path, { ...init, headers }),
    env: requestEnv,
    ...(init.deps ? { deps: init.deps } : {}),
    params: {},
    next: () => Promise.resolve()
  };
}

function post(body, requestEnv, init = {}) {
  return context("/api/assistant/chat", requestEnv, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(init.headers ?? {}) },
    body,
    ...(init.signal ? { signal: init.signal } : {}),
    ...(init.deps ? { deps: init.deps } : {})
  });
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function sse(lines) {
  return new Response(lines.join("\n\n") + "\n\n", { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function completion({ text = "", toolCalls = [], usage, model = "auto", finishReason } = {}) {
  const message = { role: "assistant", content: text };
  if (toolCalls.length) {
    message.tool_calls = toolCalls.map((call, index) => ({
      id: call.id ?? `call_${index}`,
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.args) }
    }));
  }
  const body = {
    id: "chatcmpl_mock",
    model,
    choices: [{ index: 0, message, finish_reason: finishReason ?? (toolCalls.length ? "tool_calls" : "stop") }]
  };
  if (usage) body.usage = usage;
  return json(body);
}

function stub(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init, calls.length);
  };
  return { calls, fetchImpl };
}

function modelFetch(replies) {
  const list = Array.isArray(replies) ? replies : [replies];
  return stub((url, init, index) => {
    if (url.endsWith("/models")) return json(MODELS);
    const reply = typeof replies === "function" ? replies(JSON.parse(init.body), index) : list[index - 1];
    return reply ?? completion({ text: "Mock final answer." });
  });
}

function chatModelFetch(replies) {
  const list = Array.isArray(replies) ? replies : [replies];
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const requestUrl = String(url);
    calls.push({ url: requestUrl, init });
    if (requestUrl.endsWith("/models")) return json(MODELS);
    if (!requestUrl.endsWith("/chat/completions")) return json({});
    const completionIndex = calls.filter((call) => call.url.endsWith("/chat/completions")).length - 1;
    return list[completionIndex] ?? completion({ text: "Mock final answer." });
  };
  return { calls, fetchImpl };
}

function toolArgs(name = "sequence-stats.validate", fastaText = FASTA) {
  return {
    name,
    args: { sequence_type: "dna", dataset_id: DATASET, filename: "test.fasta", fasta_text: fastaText }
  };
}

function noLeaks(text, label) {
  for (const secret of [KEY, BASE, "router.example.invalid", "Authorization"]) {
    assert.equal(text.includes(secret), false, `${label} leaked ${secret}`);
  }
}

async function readSse(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let raw = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    raw += decoder.decode(value, { stream: true });
  }
  await reader.cancel();
  return raw;
}

// Upstream stream whose second content frame is gated. `pull()` (not `start()`)
// is used so the first frame is readable before the gate is released.
function gatedSse(firstFrame, secondFrame) {
  const encoder = new TextEncoder();
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });
  let step = 0;
  const body = new ReadableStream({
    pull(controller) {
      step += 1;
      if (step === 1) {
        controller.enqueue(encoder.encode(`data: ${firstFrame}\n\n`));
      } else if (step === 2) {
        return gate.then(() => {
          controller.enqueue(encoder.encode(`data: ${secondFrame}\n\n`));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        });
      } else {
        controller.close();
      }
    }
  });
  return {
    response: new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
    release: () => release()
  };
}

async function readWithTimeout(reader, timeoutMs = 3000) {
  return Promise.race([
    reader.read(),
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ done: true, timedOut: true }), timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
    })
  ]);
}

// ------------------------------------------------------------------ status

test("status reports reachable 9Router, live models, auth and tool calling", async () => {
  const { calls, fetchImpl } = modelFetch(completion());
  const response = await onStatus(context("/api/assistant/status", env(fetchImpl)));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.available, true);
  assert.equal(body.provider, "ninerouter");
  assert.equal(body.reachable, true);
  assert.equal(body.auth_ok, true);
  assert.equal(body.model_count, 2);
  assert.equal(body.selected_model, "auto");
  assert.equal(body.tool_calling, true);
  assert.deepEqual(body.model, {
    id: "auto", name: "Auto router", source: "ninerouter:/v1/models", discovery_mode: "live"
  });
  assert.equal(typeof body.generated_at, "string");
  assert.equal(body.stages.length, 8);
  assert.equal(calls[0].url, `${BASE}/models`);
  assert.equal(calls.length, 1, "status must reuse one models() result, not discover twice");
  assert.equal(calls.every((call) => !call.url.includes("/v1/v1")), true);
  noLeaks(JSON.stringify(body) + JSON.stringify([...response.headers]), "status");
});

test("status classifies an auth failure without echoing credentials or URLs", async () => {
  const { fetchImpl } = stub((url) => url.endsWith("/models")
    ? json({ error: { code: "invalid_api_key", message: "bad key" } }, 401)
    : completion());
  const response = await onStatus(context("/api/assistant/status", env(fetchImpl)));
  const body = await response.json();
  assert.equal(body.available, false);
  assert.equal(body.reachable, false);
  assert.equal(body.auth_ok, false);
  assert.equal(body.reason, "auth_failed");
  noLeaks(JSON.stringify(body), "auth status");
});

// ----------------------------------------------------------- non-stream chat

test("non-stream chat returns the real upstream reply and reported usage only", async () => {
  const usage = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 };
  const { calls, fetchImpl } = modelFetch(completion({ text: "Use FASTA validation first.", usage }));
  const response = await onChat(post(JSON.stringify({ message: "How do I check a FASTA?" }), env(fetchImpl)));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.reply, "Use FASTA validation first.");
  assert.equal(body.provider, "ninerouter");
  assert.equal(body.model, "auto");
  assert.deepEqual(body.usage, { input_tokens: 11, output_tokens: 7, total_tokens: 18, model: "auto" });
  assert.equal(body.usage_source, "response.usage");
  assert.equal(body.finish_reason, "stop");
  assert.equal(body.evidence_status, "unverified");
  assert.equal(body.validated, false);
  assert.equal(body.generated, true);
  assert.equal(calls.length, 1);
  noLeaks(JSON.stringify(body) + JSON.stringify([...response.headers]), "chat");
});

test("outgoing request uses the exact /v1 URL, env-only bearer key and server tools", async () => {
  const { calls, fetchImpl } = modelFetch(completion({ text: "Real answer." }));
  const response = await onChat(post(JSON.stringify({ message: "Plan a QC step" }), env(fetchImpl)));
  assert.equal(response.status, 200);
  const call = calls[0];
  assert.equal(call.url, `${BASE}/chat/completions`);
  assert.equal(call.url.includes("/v1/v1"), false);
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(call.init.headers.Accept, "application/json");
  const outgoing = JSON.parse(call.init.body);
  assert.equal(outgoing.model, "auto");
  assert.match(outgoing.messages[0].content, /MUST NOT generate/);
  assert.match(outgoing.messages.find((item) => item.role === "system" && item !== outgoing.messages[0]).content, /TOOL USE/);
  assert.equal(outgoing.messages.at(-1).role, "user");
  assert.equal(outgoing.messages.at(-1).content, "Plan a QC step");
  assert.deepEqual(outgoing.tools.map((tool) => tool.function.name), [
  "sequence-stats.validate", "sequence-stats.profile",
  "microbiome-16s.blast-parse", "microbiome-16s.taxonomy", "phylogenetics.validate",
  "protein.validate", "protein.annotate", "protein.get_result", "protein.get_domain_details",
  "microbiome.validate", "microbiome.annotate", "microbiome.run", "microbiome.get_result",
  "workflow.16s-handoff", "workflow.phylo-handoff", "workflow.microbiome-handoff", "workflow.protein-handoff",
  "site.open_tool",
  "literature.search", "literature.get", "protein.uniprot", "protein.interpro", "structure.alphafold",
  "structure.pdb", "pathway.reactome", "gene.ensembl", "variant.ensembl", "target.open_targets", "drug.open_targets", "ncbi.entrez",
  "alignment.mafft", "alignment.mafft_status", "alignment.mafft_result"
]);
  assert.equal(outgoing.tool_choice, "auto");
  assert.equal(Object.hasOwn(outgoing, "api_key"), false);
  noLeaks(await response.text(), "chat wire");
});

test("browser history is accepted and bounded; browser-supplied model/messages are rejected", async () => {
  const history = [
    { role: "user", content: "Earlier question" },
    { role: "assistant", content: "Earlier answer" }
  ];
  const { calls, fetchImpl } = modelFetch(completion({ text: "Follow-up answer." }));
  const response = await onChat(post(JSON.stringify({ message: "And now?", history }), env(fetchImpl)));
  assert.equal(response.status, 200);
  const outgoing = JSON.parse(calls[0].init.body);
  const conversation = outgoing.messages.filter((item) => item.role === "user" || item.role === "assistant");
  assert.deepEqual(conversation.map((item) => item.role), ["user", "assistant", "user"]);
  assert.equal(conversation[0].content, "Earlier question");
  assert.equal(conversation[1].content, "Earlier answer");
  assert.ok(outgoing.messages.some((item) => item.role === "system" && item.content.includes("LIVE SITE CAPABILITY CATALOG")));

  for (const field of ["model", "messages", "system", "provider"]) {
    const bad = await onChat(post(JSON.stringify({ message: "hi", [field]: field === "messages" ? [] : "x" }), env(fetchImpl)));
    assert.equal(bad.status, 400, field);
  }
  const tooLong = await onChat(post(JSON.stringify({ message: "hi", history: Array.from({ length: MAX_HISTORY_MESSAGES + 1 }, () => ({ role: "user", content: "x" })) }), env(fetchImpl)));
  assert.equal(tooLong.status, 400);
  const badRole = await onChat(post(JSON.stringify({ message: "hi", history: [{ role: "system", content: "x" }] }), env(fetchImpl)));
  assert.equal(badRole.status, 400);
});

// ------------------------------------------------------------- tool loop

test("real tool_calls are executed locally and fed back as tool messages", async () => {
  const tool = toolArgs();
  const { calls, fetchImpl } = modelFetch([
    completion({ toolCalls: [tool] }),
    completion({ text: "The validator reported one record." })
  ]);
  const response = await onChat(post(JSON.stringify({ message: `Validate my FASTA (${INLINE_SEQUENCE})`, project_context: DATASET }), env(fetchImpl)));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.reply, "The validator reported one record.");
  assert.equal(body.iterations, 2);
  assert.equal(body.tool_activity.length, 1);
  assert.equal(body.tool_activity[0].tool_id, "sequence-stats.validate");
  assert.equal(body.tool_activity[0].status, "ok");
  assert.equal(body.tool_activity[0].evidence, "actual tool output");
  assert.equal(body.result_card.counts.total_records, 1);
  assert.equal(body.result_card.counts.valid_records, 1);
  assert.equal(body.stages.some((stage) => stage.state === "completed"), true);

  const second = JSON.parse(calls[1].init.body);
  assert.equal(second.messages.at(-2).role, "assistant");
  assert.deepEqual(second.messages.at(-2).tool_calls[0].function, { name: tool.name, arguments: JSON.stringify(tool.args) });
  assert.equal(second.messages.at(-1).role, "tool");
  const toolResult = JSON.parse(second.messages.at(-1).content);
  assert.equal(toolResult.ok, true);
  assert.equal(toolResult.output.validation.records[0].length, 12);
  assert.equal(Object.hasOwn(toolResult, "statistics"), false); // validate tool only
});

test("deterministic protein annotation runs on the Worker before a tool-free model explanation", async () => {
  const prompt = "Please annotate UniProt accession P04637 using precomputed InterPro Matches only. Do not submit InterProScan.";
  const runId = "job_0123456789abcdef";
  const toolResult = {
    ok: true,
    tool_id: "protein.annotate",
    evidence: "actual tool output",
    limitations: ["Precomputed InterPro Matches only; no executed job is submitted."],
    output: {
      result: {
        body: {
          run_id: runId,
          status: "succeeded",
          route_label: "precomputed_reference_annotation",
          proteins: [{
            id: "P04637",
            status: "annotated",
            length: 393,
            annotation: {
              protein_length: 393,
              features: [{}, {}, {}],
              counts: { domains: 2, families: 1 },
              coverage: { protein_length: 393, covered_residues: 100, fraction: 0.25, basis: "reported_matches" },
              entries: [{ accession: "IPR000001", name: "Example protein domain", type: "domain" }],
              go: { terms: [{ identifier: "GO:0005634" }] },
              pathways: { items: [] }
            }
          }]
        }
      }
    },
    result_card: {
      title: "Protein functional annotation (InterPro evidence)",
      tool_id: "protein.annotate",
      status: "ok",
      summary: "Persisted a protein run record: " + runId + " with 1 protein(s). No executed job was submitted.",
      visualization: { kind: "protein-annotation" }
    }
  };
  let executed = null;
  const { calls, fetchImpl } = chatModelFetch([
    completion({ text: "The Worker returned its authoritative precomputed InterPro result." })
  ]);
  const response = await onChat(post(JSON.stringify({ message: prompt }), env(fetchImpl), {
    deps: {
      executeTool: async (name, args, options) => {
        executed = { name, args, principalKind: options.context?.principalKind };
        return toolResult;
      }
    }
  }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.reply, "The Worker returned its authoritative precomputed InterPro result.");
  assert.equal(body.iterations, 1);
  assert.equal(body.tool_activity.length, 1);
  assert.equal(body.tool_activity[0].tool_id, "protein.annotate");
  assert.equal(body.tool_activity[0].status, "ok");
  assert.match(body.tool_activity[0].summary, new RegExp(runId));
  assert.equal(body.result_card.tool_id, "protein.annotate");
  assert.deepEqual(executed, {
    name: "protein.annotate",
    args: { route: "precomputed", mode: "accession", accession: "P04637" },
    principalKind: "human"
  });

  const requests = calls.filter((call) => call.url.endsWith("/chat/completions"))
    .map((call) => JSON.parse(call.init.body));
  assert.equal(requests.length, 1, "the provider must not be asked to select or replay the Worker tool");
  assert.equal(requests[0].tools?.length ?? 0, 0);
  assert.equal(requests[0].tool_choice, undefined);
  assert.equal(requests[0].messages.some((item) => item.role === "system"
    && item.content.includes("LIVE SITE CAPABILITY CATALOG")), false,
    "the provider must not be told that callable tools exist when this turn exposes none");
  assert.equal(requests[0].messages.some((item) => item.role === "tool"), false);
  assert.equal(requests[0].messages.some((item) => item.role === "assistant" && Array.isArray(item.tool_calls)), false);
  const researcherMessage = requests[0].messages.find((item) => item.role === "user");
  assert.match(researcherMessage.content, /AUTHORITATIVE WORKER TOOL RESULT/);
  assert.ok(researcherMessage.content.includes("\n\nAUTHORITATIVE WORKER TOOL RESULT"));
  assert.match(researcherMessage.content, new RegExp(runId));
  assert.match(researcherMessage.content, /precomputed_reference_annotation/);
});

test("pre-executed protein explanations use a real buffered completion and relay its text through SSE", async () => {
  const runId = "job_0123456789abcdef";
  const prompt = "Please annotate UniProt accession P04637 using precomputed InterPro Matches only. Do not submit InterProScan.";
  const toolResult = {
    ok: true,
    tool_id: "protein.annotate",
    evidence: "actual tool output",
    output: {
      result: {
        body: {
          run_id: runId,
          status: "succeeded",
          route_label: "precomputed_reference_annotation",
          proteins: [{
            id: "P04637", status: "annotated", length: 393,
            annotation: {
              protein_length: 393, features: [], counts: { domains: 1 },
              entries: [{ accession: "IPR000001", name: "Example", type: "domain" }],
              go: { terms: [] }, pathways: { items: [] }
            }
          }]
        }
      }
    },
    result_card: {
      title: "Protein functional annotation (InterPro evidence)",
      tool_id: "protein.annotate",
      status: "ok",
      summary: "Persisted a genuine protein run record: " + runId + ". No executed job was submitted.",
      visualization: { kind: "protein-annotation" }
    }
  };
  const providerText = "The Worker retrieved genuine precomputed InterPro evidence for P04637.";
  let executed = false;
  const { calls, fetchImpl } = chatModelFetch([
    completion({ text: providerText })
  ]);
  const response = await onChat(post(JSON.stringify({ message: prompt, stream: true }), env(fetchImpl), {
    deps: {
      executeTool: async (name, args) => {
        executed = true;
        assert.equal(name, "protein.annotate");
        assert.deepEqual(args, { route: "precomputed", mode: "accession", accession: "P04637" });
        return toolResult;
      }
    }
  }));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/i);
  const raw = await readSse(response);
  assert.equal(executed, true);
  assert.match(raw, /event: tool/);
  assert.match(raw, /protein.annotate/);
  assert.match(raw, /event: meta/);
  assert.match(raw, /\[DONE\]/);

  const frames = raw.split(/\r?\n\r?\n/).filter((frame) => frame.startsWith("data: "));
  const modelFrames = frames
    .map((frame) => frame.slice(6).trim())
    .filter((data) => data !== "[DONE]")
    .map((data) => JSON.parse(data));
  const streamedText = modelFrames
    .flatMap((frame) => frame.choices ?? [])
    .map((choice) => choice.delta?.content ?? "")
    .join("");
  assert.equal(streamedText, providerText);

  const completionCalls = calls.filter((call) => call.url.endsWith("/chat/completions"));
  assert.equal(completionCalls.length, 1);
  const body = JSON.parse(completionCalls[0].init.body);
  assert.equal(body.stream, false, "protein evidence explanations use the buffered completion endpoint");
  assert.equal(body.tools?.length ?? 0, 0);
  assert.equal(body.tool_choice, undefined);
  assert.equal(body.messages.some((item) => item.role === "system"
    && item.content.includes("LIVE SITE CAPABILITY CATALOG")), false);
});

test("stored protein domain details run on the Worker before a tool-free explanation", async () => {
  const prompt = "Inspect the stored protein domain feature IPR002117 in job_0123456789abcdef and report its coordinates and evidence.";
  const runId = "job_0123456789abcdef";
  let executed = null;
  const { calls, fetchImpl } = chatModelFetch([
    completion({ text: "The stored IPR002117 feature spans the returned coordinates in the protein run." })
  ]);
  const response = await onChat(post(JSON.stringify({ message: prompt }), env(fetchImpl), {
    deps: {
      executeTool: async (name, args, options) => {
        executed = { name, args, principalKind: options.context?.principalKind };
        return {
          ok: true,
          tool_id: "protein.get_domain_details",
          evidence: "actual tool output",
          output: {
            details: {
              run_id: runId,
              accession: "IPR002117",
              entry: { accession: "IPR002117", name: "p53-like DNA-binding domain", type: "domain" },
              signature: { accession: "PF00870", name: "p53 DNA-binding domain", source: "Pfam" },
              locations: [{
                protein_id: "P04637",
                category: "domain",
                feature_type: "domain",
                source: "InterPro",
                score: 4.5,
                evalue: 1e-20,
                locations: [{ start: 102, end: 292 }]
              }],
              provenance: { basis: "stored_protein_run_result", evidence_only: true }
            }
          },
          result_card: {
            title: "Stored protein domain details",
            tool_id: "protein.get_domain_details",
            status: "ok",
            summary: "Stored details for IPR002117."
          }
        };
      }
    }
  }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.reply, "The stored IPR002117 feature spans the returned coordinates in the protein run.");
  assert.equal(body.tool_activity.length, 1);
  assert.equal(body.tool_activity[0].tool_id, "protein.get_domain_details");
  assert.equal(body.tool_activity[0].status, "ok");
  assert.match(body.tool_activity[0].summary, /IPR002117/);
  assert.deepEqual(executed, {
    name: "protein.get_domain_details",
    args: { run_id: runId, accession: "IPR002117" },
    principalKind: "human"
  });

  const requests = calls.filter((call) => call.url.endsWith("/chat/completions"))
    .map((call) => JSON.parse(call.init.body));
  assert.equal(requests.length, 1, "the model explains the Worker result without a second tool round");
  assert.equal(requests[0].tools?.length ?? 0, 0);
  assert.equal(requests[0].tool_choice, undefined);
  assert.equal(requests[0].messages.some((item) => item.role === "tool"), false);
  const researcherMessage = requests[0].messages.find((item) => item.role === "user");
  assert.match(researcherMessage.content, /AUTHORITATIVE WORKER TOOL RESULT/);
  assert.match(researcherMessage.content, /IPR002117/);
  assert.match(researcherMessage.content, /p53-like DNA-binding domain/);
  assert.match(researcherMessage.content, /102/);
  assert.match(researcherMessage.content, /292/);
  assert.match(researcherMessage.content, /stored_protein_run_result/);
});

test("invalid tool arguments fail closed as tool data, never as invented output", async () => {
  const tool = toolArgs();
  tool.args.sequence_type = "rna";
  const { calls, fetchImpl } = modelFetch([
    completion({ toolCalls: [tool] }),
    completion({ text: "The requested sequence type is unsupported." })
  ]);
  const response = await onChat(post(JSON.stringify({ message: `Validate as RNA: ${INLINE_SEQUENCE}` }), env(fetchImpl)));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.reply, "The requested sequence type is unsupported.");
  assert.equal(body.tool_activity[0].status, "error");
  assert.equal(body.tool_activity[0].error.code, "invalid_arguments");
  assert.equal(body.result_card, null);
  const second = JSON.parse(calls[1].init.body);
  const toolResult = JSON.parse(second.messages.at(-1).content);
  assert.equal(toolResult.ok, false);
  assert.equal(Object.hasOwn(toolResult, "output"), false);
});

test("ncbi.blastn is never executable from chat and needs the approval path", async () => {
  const { calls, fetchImpl } = modelFetch([
    completion({ toolCalls: [{ name: "ncbi.blastn", args: { database: "16S", program: "BLASTN" } }] }),
    completion({ text: "BLASTN requires approval; I did not run it." })
  ]);
  const response = await onChat(post(JSON.stringify({ message: "Run BLASTN for me" }), env(fetchImpl)));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.tool_activity[0].status, "error");
  assert.equal(body.tool_activity[0].error.code, "tool_not_executable_from_chat");
  assert.match(body.tool_activity[0].error.message, /approval|consent|public analysis page|not available in this chat/i);
  assert.equal(calls.length, 2); // only the two 9Router chat calls
  assert.equal(calls.some((call) => /ncbi|blast/i.test(call.url)), false);
  const direct = await executeTool("ncbi.blastn", { database: "16S", program: "BLASTN" });
  assert.equal(direct.ok, false);
  assert.equal(direct.error.code, "tool_not_executable_from_chat");
});

test("multiple tool calls in one round all execute with real statistics", async () => {
  const { calls, fetchImpl } = modelFetch([
    completion({ toolCalls: [toolArgs("sequence-stats.validate"), toolArgs("sequence-stats.profile")] }),
    completion({ text: "Both tools returned reports." })
  ]);
  const response = await onChat(post(JSON.stringify({ message: `Validate and profile ${INLINE_SEQUENCE}` }), env(fetchImpl)));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.tool_activity.length, 2);
  assert.equal(body.tool_activity.every((item) => item.status === "ok"), true);
  assert.equal(body.result_card.records[0].gc_percent, 50);
  const second = JSON.parse(calls[1].init.body);
  const toolMessages = second.messages.filter((item) => item.role === "tool");
  assert.equal(toolMessages.length, 2);
  assert.equal(JSON.parse(toolMessages[1].content).output.statistics.summary.total_length, 12);
});

test("the tool loop stops at the iteration limit without fabricating a reply", async () => {
  const { calls, fetchImpl } = modelFetch(() => completion({ toolCalls: [toolArgs()] }));
  const response = await onChat(post(JSON.stringify({ message: "Keep calling tools" }), env(fetchImpl)));
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.reason, "tool_loop_limit");
  assert.equal(body.generated, false);
  assert.equal(Object.hasOwn(body, "reply"), false);
  assert.equal(calls.length, MAX_TOOL_ITERATIONS);
  assert.match(body.error, /more tool rounds than permitted/i);
});

test("sequential tool rounds execute in order across multiple iterations", async () => {
  const { calls, fetchImpl } = modelFetch([
    completion({ toolCalls: [toolArgs("sequence-stats.validate")] }),
    completion({ toolCalls: [toolArgs("sequence-stats.profile")] }),
    completion({ text: "Validation and profiling both completed." })
  ]);
  const response = await onChat(post(JSON.stringify({ message: `Validate then profile ${INLINE_SEQUENCE}` }), env(fetchImpl)));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.iterations, 3);
  assert.deepEqual(body.tool_activity.map((item) => item.tool_id), [
    "sequence-stats.validate", "sequence-stats.profile"
  ]);
  assert.equal(body.result_card.statistics.total_length, 12);
  assert.equal(calls.length, 3);
  for (let index = 1; index < calls.length; index += 1) {
    const outgoing = JSON.parse(calls[index].init.body);
    assert.equal(outgoing.messages.filter((item) => item.role === "tool").length, index);
  }
});

test("reported usage is never invented when the provider omits it", async () => {
  const { fetchImpl } = modelFetch(completion({ text: "A real answer with no counters." }));
  const response = await onChat(post(JSON.stringify({ message: "hello" }), env(fetchImpl)));
  const body = await response.json();
  assert.equal(body.usage, null);
  assert.equal(body.usage_source, "not_reported");
  assert.equal(Object.hasOwn(body, "input_tokens"), false);
  assert.equal(Object.hasOwn(body, "total_tokens"), false);
});

test("tool definitions expose the allowlist and permit transient inline FASTA", async () => {
  const definitions = getAssistantToolDefinitions();
  assert.deepEqual(definitions.map((item) => item.function.name), [
  "sequence-stats.validate", "sequence-stats.profile",
  "microbiome-16s.blast-parse", "microbiome-16s.taxonomy", "phylogenetics.validate",
  "protein.validate", "protein.annotate", "protein.get_result", "protein.get_domain_details",
  "microbiome.validate", "microbiome.annotate", "microbiome.run", "microbiome.get_result",
  "workflow.16s-handoff", "workflow.phylo-handoff", "workflow.microbiome-handoff", "workflow.protein-handoff",
  "site.open_tool",
  "literature.search", "literature.get", "protein.uniprot", "protein.interpro", "structure.alphafold",
  "structure.pdb", "pathway.reactome", "gene.ensembl", "variant.ensembl", "target.open_targets", "drug.open_targets", "ncbi.entrez",
  "alignment.mafft", "alignment.mafft_status", "alignment.mafft_result"
]);
  for (const id of ["sequence-stats.validate", "sequence-stats.profile"]) {
    const definition = definitions.find((item) => item.function.name === id);
    assert.equal(definition.function.parameters.required.includes("dataset_id"), false);
    assert.equal(definition.function.parameters.properties.dataset_id.type, "string");
    assert.equal(definition.function.parameters.required.includes("filename"), true);
    assert.equal(definition.function.parameters.required.includes("fasta_text"), true);
  }
  for (const name of ["unknown.tool", "phylogenetics.tree", "microbiome-16s.taxonomy", "ncbi.blastn"]) {
    assert.equal((await executeTool(name, {})).ok, false, name);
  }
});

test("a pasted FASTA is profiled by the real Worker function without a fabricated dataset id", async () => {
  const result = await executeTool("sequence-stats.profile", {
    sequence_type: "dna", filename: "inline.fasta", fasta_text: FASTA
  });
  assert.equal(result.ok, true);
  assert.equal(result.execution_location, "worker");
  assert.equal(result.evidence, "actual tool output");
  assert.equal(result.result_card.counts.total_records, 1);
  assert.equal(result.result_card.counts.valid_records, 1);
  assert.ok(result.output.statistics);
  assert.equal(Object.hasOwn(result, "dataset_id"), false);
});

test("InterPro tool context is compact but preserves genuine scientific evidence", () => {
  const annotation = {
    route_label: "precomputed_reference_annotation",
    protein_length: 393,
    features: Array.from({ length: 32 }, (_, index) => ({
      category: index % 2 ? "domain" : "family",
      feature_type: "Homologous_superfamily",
      source: "Pfam",
      signature: { accession: `PF${String(index).padStart(5, "0")}`, name: `signature ${index}` },
      entry: { accession: `IPR${String(index).padStart(6, "0")}` },
      locations: [{ start: index + 1, end: index + 12 }]
    })),
    entries: Array.from({ length: 9 }, (_, index) => ({
      accession: `IPR${String(index).padStart(6, "0")}`,
      name: `Integrated entry ${index}`,
      type: "Domain",
      member_signatures: [`PF${String(index).padStart(5, "0")}`]
    })),
    counts: { family: 16, domain: 16 },
    coverage: { protein_length: 393, covered_residues: 211, fraction: 0.5369, basis: "union_of_reported_location_intervals" },
    go: { terms: [{ identifier: "GO:0005515", name: "protein binding", category: { code: "F" } }] },
    pathways: { items: [{ source: "Reactome", identifier: "R-HSA-123", name: "Example pathway" }] },
    releases: { member_databases: { Pfam: "37.0" }, interpro_release: null },
    missing_field_reasons: ["A source did not report an optional field."]
  };
  const annotateOutput = {
    result: {
      status: 200,
      body: {
        workflow_type: "protein",
        run_id: "job_0123456789abcdef",
        status: "succeeded",
        requested_route: "precomputed",
        route_label: "precomputed_reference_annotation",
        input: { mode: "accession", accession: "P04637", fasta_text: "SHOULD_NOT_BE_FORWARDED" },
        proteins: [{
          id: "P04637", status: "annotated", length: 393,
          annotation,
          raw_provider_response: { SHOULD_NOT_BE_FORWARDED: true }
        }]
      }
    }
  };
  const compact = compactProteinToolOutputForModel("protein.annotate", annotateOutput);
  const protein = compact.result.proteins[0];
  assert.equal(compact.result.run_id, "job_0123456789abcdef");
  assert.equal(compact.result.route_label, "precomputed_reference_annotation");
  assert.equal(protein.annotation.feature_count, 32);
  assert.deepEqual(protein.annotation.counts, { family: 16, domain: 16 });
  assert.equal(protein.annotation.integrated_entries.length, 9);
  assert.equal(protein.annotation.representative_features.length, 4);
  assert.equal(protein.annotation.go_terms[0].identifier, "GO:0005515");
  assert.equal(protein.annotation.pathways[0].identifier, "R-HSA-123");
  assert.equal(protein.annotation.coverage.covered_residues, 211);
  const wire = JSON.stringify(compact);
  assert.ok(wire.length < 12000, `compact protein context should be bounded (got ${wire.length} chars)`);
  assert.equal(wire.includes("SHOULD_NOT_BE_FORWARDED"), false);
  assert.equal(wire.includes("fasta_text"), false);
  assert.equal(wire.includes("raw_provider_response"), false);

  const retrieved = compactProteinToolOutputForModel("protein.get_result", {
    result: { ...annotateOutput.result.body, proteins: [{ id: "P04637", status: "annotated", length: 393, annotation }] }
  });
  assert.equal(retrieved.result.run_id, "job_0123456789abcdef");
  assert.equal(retrieved.result.proteins[0].annotation.feature_count, 32);
  assert.ok(JSON.stringify(retrieved).length < 12000);
});

test("stored protein retrieval runs with the server-derived run id and preserves the owner denial", async () => {
  const runId = "job_0123456789abcdef";
  const prompt = `Explain this stored protein result ${runId}.`;
  const pseudoToolReply = JSON.stringify([{
    tool: "protein.annotate",
    arguments: { route: "precomputed", mode: "accession", accession: "P04637" }
  }]);
  let executed = null;
  const { calls, fetchImpl } = chatModelFetch([
    completion({ text: "The stored result is not accessible to this session." })
  ]);
  const response = await onChat(post(JSON.stringify({
    history: [
      { role: "user", content: "Please annotate P04637 using precomputed InterPro matches." },
      { role: "assistant", content: pseudoToolReply }
    ],
    message: prompt
  }), env(fetchImpl), {
    deps: {
      executeTool: async (name, args) => {
        executed = { name, args };
        return {
          ok: false,
          tool_id: name,
          error: {
            code: "result_access_denied",
            message: "This stored protein result is not accessible to the verified researcher."
          }
        };
      }
    }
  }));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.reply, "The stored result is not accessible to this session.");
  assert.equal(body.tool_activity[0].tool_id, "protein.get_result");
  assert.equal(body.tool_activity[0].status, "error");
  assert.equal(body.tool_activity[0].error.code, "result_access_denied");
  assert.deepEqual(executed, {
    name: "protein.get_result",
    args: { run_id: runId }
  });

  const requests = calls.filter((call) => call.url.endsWith("/chat/completions"))
    .map((call) => JSON.parse(call.init.body));
  assert.equal(requests.length, 1);
  const first = requests[0];
  assert.equal(first.tools?.length ?? 0, 0);
  assert.equal(first.tool_choice, undefined);
  assert.equal(first.messages.some((item) => item.role === "assistant"
    && item.content === pseudoToolReply), false,
    "a serialized pseudo-tool directive from history must not be replayed");
  const researcherMessage = first.messages.find((item) =>
    item.role === "user" && item.content.startsWith(prompt)
  );
  assert.ok(researcherMessage);
  const evidence = researcherMessage.content.split("AUTHORITATIVE WORKER TOOL RESULT")[1] ?? "";
  assert.match(evidence, /protein.get_result/);
  assert.match(evidence, /result_access_denied/);
  assert.equal(evidence.includes(runId), false,
    "the Worker denial summary must not echo the private run identifier");
});

test("supported chat requests select one exact, registered Worker tool", () => {
  const dna = "Profile this DNA FASTA and report its real statistics:\n" + FASTA;
  const validateDna = "Validate this DNA FASTA format:\n" + FASTA;
  const protein = "Validate this protein FASTA:\n>P04637\nMEEPQSDPSVEPPLSQETFSDLWKLLPENNVLSPLPSQAMDDLMLSPDDIEQWFTEDPGP";
  assert.equal(requiredAssistantTool(dna), "sequence-stats.profile");
  assert.equal(requiredAssistantTool(validateDna), "sequence-stats.validate");
  assert.equal(requiredAssistantTool(protein), "protein.validate");
  assert.equal(requiredAssistantTool("Annotate this UniProt accession P04637 using precomputed InterPro evidence."), "protein.annotate");
  const interproPrompt =
    "Please annotate UniProt accession P04637 using precomputed InterPro Matches only. Do not submit InterProScan.";
  assert.equal(requiredAssistantTool(interproPrompt), "protein.annotate",
    "a negated InterProScan mention must not suppress the read-only precomputed tool");
  assert.deepEqual(requiredAssistantToolArguments(interproPrompt, "protein.annotate"), {
    route: "precomputed", mode: "accession", accession: "P04637"
  }, "the Worker restores the user's explicit public accession when the provider omits it");
  assert.deepEqual(
    requiredAssistantToolArguments("Explain this stored protein result job_0123456789abcdef.", "protein.get_result"),
    { run_id: "job_0123456789abcdef" }
  );
  assert.equal(requiredAssistantTool(
    "Run InterProScan 6 for UniProt accession P04637."
  ), null, "an explicit executed InterProScan request stays outside chat");
  assert.equal(requiredAssistantTool("Explain this stored protein result job_0123456789abcdef."), "protein.get_result");
  assert.equal(requiredAssistantTool("Summarize this 16S microbiome result job_0123456789abcdef."), "microbiome.get_result");
  const small16s = "Validate this 16S input:\nReads:\n@sample\nACGT\n+\n!!!!\nBarcodes:\n#SampleID\tBarcodeSequence\nsample\tAAAA\nMetadata:\n#SampleID\tGroup\nsample\tcase";
  assert.equal(requiredAssistantTool(small16s), "microbiome.validate");
  assert.equal(requiredAssistantTool("Review the 16S plan for public dataset: moving-pictures."), "microbiome.annotate");
  assert.equal(requiredAssistantTool("Run BLASTN for this sequence."), null, "external BLAST stays on its approval page");
  assert.equal(requiredAssistantTool("Build a phylogenetic tree."), null, "phylogenetics stays on its workflow page");
  assert.equal(requiredAssistantTool("Hi, explain FASTA format."), null);
});

test("InterPro tool evidence sent to the follow-up model round stays below the 8 KB budget", () => {
  const long = "evidence-detail-".repeat(420);
  const annotation = {
    protein_length: 393,
    features: Array.from({ length: 32 }, (_, index) => ({
      category: long, feature_type: long, source: long,
      signature: { accession: long, name: long },
      entry: { accession: "IPR011615", name: long },
      locations: [{ start: index + 1, end: index + 20 }]
    })),
    entries: Array.from({ length: 24 }, (_, index) => ({
      accession: "IPR" + String(index).padStart(6, "0"),
      name: long, type: long, member_signatures: Array.from({ length: 20 }, () => ({}))
    })),
    go: { terms: Array.from({ length: 40 }, (_, index) => ({
      identifier: "GO:" + String(index).padStart(7, "0"), name: long, category: { code: "P" }
    })) },
    pathways: { items: Array.from({ length: 25 }, () => ({ source: long, identifier: long, name: long })) },
    counts: Object.fromEntries(Array.from({ length: 24 }, (_, index) => [long + index, index])),
    coverage: { protein_length: 393, covered_residues: 350, fraction: 0.89, basis: long },
    releases: {
      interpro_release: long, interpro_release_reason: long,
      member_databases: Object.fromEntries(Array.from({ length: 30 }, (_, index) => [long + index, long])),
      tool_version: long, tool_version_reason: long
    },
    missing_field_reasons: Array.from({ length: 30 }, () => long)
  };
  const output = {
    result: { body: {
      run_id: "job_0123456789abcdef", status: "succeeded",
      route_label: "precomputed_reference_annotation",
      proteins: [{ id: "P04637", status: "annotated", length: 393, annotation }]
    } }
  };
  const original = JSON.stringify(output);
  const compact = compactProteinToolOutputForModel("protein.annotate", output);
  const serialized = JSON.stringify(compact);
  assert.ok(serialized.length <= 8000, `compact protein context was ${serialized.length} characters`);
  assert.equal(JSON.stringify(output), original, "model minimization must not mutate the researcher-facing result");
  assert.equal(compact.result.run_id, "job_0123456789abcdef");
  assert.equal(compact.result.proteins[0].annotation.feature_count, 32);
  assert.equal(compact.result.proteins[0].annotation.integrated_entries[0].accession, "IPR000000");
  assert.match(compact.context_note, /full sanitized annotation and chart remain available/i);
});

test("stored InterPro domain-detail requests select the exact Worker feature lookup", () => {
  assert.equal(requiredAssistantTool(
    "Explain the stored protein result job_0123456789abcdef and show domain coordinates for IPR000001"
  ), "protein.get_domain_details");
});

test("every chat request receives the live site capability catalogue", async () => {
  const { calls, fetchImpl } = modelFetch(completion({ text: "I can explain the registered tools and workflows." }));
  const response = await onChat(post(JSON.stringify({ message: "What bioinformatics tools are connected to this site?" }), env(fetchImpl)));
  assert.equal(response.status, 200);
  const chatCall = calls.find((item) => item.url.endsWith("/chat/completions"));
  assert.ok(chatCall, "the mocked provider chat call should be made");
  const requestBody = JSON.parse(chatCall.init.body);
  const catalogMessage = requestBody.messages.find((item) =>
    item.role === "system" && item.content.includes("LIVE SITE CAPABILITY CATALOG"));
  assert.ok(catalogMessage);
  assert.match(catalogMessage.content, /sequence-stats.profile/);
  assert.match(catalogMessage.content, /msa-phylogenetics/);
  assert.match(catalogMessage.content, /approval_handoff/);
});

test("pasted DNA FASTA is profiled on the Worker and never sent to 9Router", async () => {
  const request = "Profile this DNA FASTA and report its real statistics:\n" + FASTA;
  const { calls, fetchImpl } = modelFetch(completion({ text: "The Worker profile is ready." }));
  const response = await onChat(post(JSON.stringify({ message: request }), env(fetchImpl)));
  assert.equal(response.status, 200);
  const firstRequest = JSON.parse(calls[0].init.body);
  assert.equal(firstRequest.tools?.length ?? 0, 0, "private-input turns must not expose provider-callable functions");
  assert.equal(firstRequest.tool_choice, undefined);
  const providerMessages = JSON.stringify(firstRequest.messages);
  assert.equal(providerMessages.includes(FASTA), false);
  assert.equal(providerMessages.includes("test_sequence"), false);
  assert.match(providerMessages, /payload withheld from 9Router/);
  const body = await response.json();
  assert.equal(body.reply, "The Worker profile is ready.");
  assert.equal(body.tool_activity.length, 1);
  assert.equal(body.tool_activity[0].tool_id, "sequence-stats.profile");
  assert.equal(body.tool_activity[0].status, "ok");
  assert.equal(body.result_card.counts.total_records, 1);
  assert.equal(body.result_card.statistics.total_length, 12);
  assert.equal(body.iterations, 1);
  const safeEvidence = JSON.stringify(body.result_card);
  assert.doesNotMatch(safeEvidence, /ACGTACGTACGT/);
  assert.ok(body.result_card.visualization, "the real Worker profile should retain its scientific chart for the researcher");
});

test("pasted protein FASTA validation stays local and returns only bounded facts", async () => {
  const proteinFasta = ">P04637\nMEEPQSDPSVEPPLSQETFSDLWKLLPENNVLSPLPSQAMDDLMLSPDDIEQWFTEDPGP";
  const { calls, fetchImpl } = modelFetch(completion({ text: "The Worker validated the protein FASTA." }));
  const response = await onChat(post(JSON.stringify({
    message: "Validate this protein FASTA:\n" + proteinFasta
  }), env(fetchImpl)));
  assert.equal(response.status, 200);
  const firstRequest = JSON.parse(calls[0].init.body);
  assert.equal(firstRequest.tools?.length ?? 0, 0, "private-input turns must not expose provider-callable functions");
  assert.equal(firstRequest.tool_choice, undefined);
  const providerMessages = JSON.stringify(firstRequest.messages);
  assert.equal(providerMessages.includes(proteinFasta), false);
  assert.equal(providerMessages.includes("P04637"), false);
  assert.match(providerMessages, /payload withheld from 9Router/);
  const body = await response.json();
  assert.equal(body.tool_activity.length, 1);
  assert.equal(body.tool_activity[0].tool_id, "protein.validate");
  assert.equal(body.tool_activity[0].status, "ok");
  const safeEvidence = JSON.stringify(body.result_card);
  assert.doesNotMatch(safeEvidence, /MEEPQSDPSVEPPLSQETFSDLWKLLPENNVLSPLPSQAMDDLMLSPDDIEQWFTEDPGP/);
});
test("explicitly typed inline FASTA analysis is classified as requiring a Worker tool", () => {
  const request = "Profile this DNA FASTA and report its real statistics:\n" + FASTA;
  assert.equal(requiresSequenceToolCall(request), true);
  assert.equal(requiresSequenceToolCall("Hi, explain FASTA format."), false);
});

test("conversation history FASTA is redacted without disabling safe tools for the new turn", async () => {
  const priorFasta = ">history_private_sample\nGGCCTTAAGGCCTTAA";
  const { calls, fetchImpl } = modelFetch(completion({ text: "I can help interpret the previous result if its verified measurements are available." }));
  const response = await onChat(post(JSON.stringify({
    message: "Can you explain what I provided earlier?",
    history: [{ role: "user", content: "Please keep this sequence in mind:\n" + priorFasta }]
  }), env(fetchImpl)));
  assert.equal(response.status, 200);
  const firstRequest = JSON.parse(calls[0].init.body);
  assert.ok(firstRequest.tools?.length > 0, "safe tools must remain available to this new request");
  const providerMessages = JSON.stringify(firstRequest.messages);
  assert.equal(providerMessages.includes(priorFasta), false);
  assert.equal(providerMessages.includes("history_private_sample"), false);
  assert.match(providerMessages, /payload withheld from 9Router/);
  const body = await response.json();
  assert.equal(body.tool_activity.length, 0);
});

// ------------------------------------------------------------------ SSE

test("SSE request relays genuine upstream frames, meta model and [DONE]", async () => {
  const frames = [
    'data: {"choices":[{"delta":{"content":"Real "}}]}',
    'data: {"choices":[{"delta":{"content":"streamed answer."}}]}',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
    "data: [DONE]"
  ];
  const { calls, fetchImpl } = modelFetch([sse(frames)]);
  const response = await onChat(post(JSON.stringify({ message: "Stream it", stream: true }), env(fetchImpl), {
    headers: { Accept: "text/event-stream" }
  }));
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Type"), /text\/event-stream/);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
  const raw = await readSse(response);
  assert.match(raw, /event: meta/);
  assert.match(raw, /"model":"auto"/);
  assert.match(raw, /"provider":"ninerouter"/);
  assert.match(raw, /data: \[DONE\]/);
  for (const frame of frames) assert.equal(raw.includes(frame), true, frame);
  assert.equal(raw.includes("event: tool"), false);
  assert.equal(calls[0].url, `${BASE}/chat/completions`);
  noLeaks(raw, "SSE");
});

test("SSE tool rounds emit tool events before the final data frames", async () => {
  const tool = toolArgs("sequence-stats.profile");
  const toolFrame = `data: ${JSON.stringify({
    choices: [{ delta: { tool_calls: [{ index: 0, id: "call_0", type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] } }]
  })}`;
  const finalFrames = [
    'data: {"choices":[{"delta":{"content":"Profile complete."}}]}',
    "data: [DONE]"
  ];
  const { fetchImpl } = modelFetch([sse([toolFrame, "data: [DONE]"]), sse(finalFrames)]);
  const response = await onChat(post(JSON.stringify({ message: `Profile it: ${INLINE_SEQUENCE}` }), env(fetchImpl), {
    headers: { Accept: "text/event-stream" }
  }));
  const raw = await readSse(response);
  assert.equal(raw.indexOf("event: tool"), 0);
  assert.match(raw, /"tool_id":"sequence-stats.profile"/);
  assert.match(raw, /"status":"ok"/);
  const toolEventLine = raw.split(/\r?\n/).find((line) => line.startsWith("data:"));
  const toolEvent = JSON.parse(toolEventLine.slice(5).trim());
  assert.match(toolEvent.summary, /1 of 1 record\(s\) valid/);
  assert.ok(toolEvent.visualization, "a completed Worker event keeps its genuine visualization available if the final model round fails");
  assert.ok(raw.indexOf("event: tool") < raw.indexOf("data: {\"choices\":[{\"delta\":{\"content\":\"Profile complete.\""));
  assert.match(raw, /Profile complete\./);
  assert.match(raw, /data: \[DONE\]/);
  noLeaks(raw, "tool SSE");
});

test("SSE tolerates malformed frames and reports upstream error frames", async () => {
  const malformed = modelFetch([sse([
    "data: {not valid json}",
    'data: {"choices":[{"delta":{"content":"Still real."}}]}',
    "data: [DONE]"
  ])]);
  const okResponse = await onChat(post(JSON.stringify({ message: "x", stream: true }), env(malformed.fetchImpl)));
  const okRaw = await readSse(okResponse);
  assert.match(okRaw, /Still real\./);
  assert.match(okRaw, /data: \[DONE\]/);

  const failing = modelFetch([sse(['data: {"error":{"code":"upstream_error","message":"nope"}}'])]);
  const errorResponse = await onChat(post(JSON.stringify({ message: "x", stream: true }), env(failing.fetchImpl)));
  const errorRaw = await readSse(errorResponse);
  assert.match(errorRaw, /event: error/);
  assert.match(errorRaw, /"reason":"provider_stream_error"|"reason":"provider_http_error"|"reason":"connection_failed"|"reason":"auth_failed"/);
  assert.match(errorRaw, /data: \[DONE\]/);
  assert.equal(errorRaw.includes("Real answer"), false);
});

test("SSE preserves safe upstream HTTP status and Cloudflare code after provider failure", async () => {
  const failing = stub((url) => {
    if (url.endsWith("/models")) return json(MODELS);
    return new Response("Cloudflare Error 1033 origin unavailable; private host and body are not exposed.",
      { status: 530, headers: {
        "Content-Type": "text/html",
        "Server": "cloudflare",
        "cf-error-type": "1033",
        "cf-ray": "safe-ray-id"
      } });
  });
  const response = await onChat(post(JSON.stringify({ message: "x", stream: true }), env(failing.fetchImpl)));
  const raw = await readSse(response);
  const frame = raw.split(/\r?\n/).find((line) => line.startsWith("data:"));
  const payload = JSON.parse(frame.slice(5).trim());
  assert.equal(payload.reason, "provider_http_error");
  assert.equal(payload.upstream_status, 530);
  assert.equal(payload.upstream_code, "cloudflare_1033");
  assert.match(payload.error, /HTTP 530/);
  assert.match(payload.error, /cloudflare_1033/);
  assert.equal(raw.includes("origin unavailable"), false, "raw upstream body must not reach the browser");
  assert.equal(raw.includes("private host"), false, "private host text must not reach the browser");
  assert.equal(raw.includes("safe-ray-id"), false, "upstream diagnostics remain server-side");
  assert.equal(failing.calls.filter((call) => call.url.endsWith("/chat/completions")).length, 2,
    "the existing bounded provider retry policy remains in force");
});

test("SSE responses close on client abort instead of loading forever", async () => {
  const controller = new AbortController();
  const timeout = new Promise((resolve) => {
    const timer = setTimeout(() => resolve("hung"), 2000);
    if (typeof timer.unref === "function") timer.unref();
  });
  const { fetchImpl } = modelFetch([new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n')); }
    // Never closes; the client abort is the only way out.
  }), { status: 200, headers: { "Content-Type": "text/event-stream" } })]);
  const response = await onChat(post(JSON.stringify({ message: "x", stream: true }), env(fetchImpl), {
    headers: { Accept: "text/event-stream" }, signal: controller.signal
  }));
  assert.equal(response.status, 200);
  controller.abort();
  const raw = await Promise.race([readSse(response), timeout]);
  assert.notEqual(raw, "hung");
  assert.equal(typeof raw, "string");
});

test("SSE deltas reach the browser live, before later upstream frames are emitted", async () => {
  const first = JSON.stringify({ choices: [{ delta: { content: "FIRST_DELTA" } }] });
  const second = JSON.stringify({ choices: [{ delta: { content: "SECOND_DELTA" } }] });
  const upstream = gatedSse(first, second);
  const { fetchImpl } = modelFetch([upstream.response]);
  const response = await onChat(post(JSON.stringify({ message: "stream live", stream: true }), env(fetchImpl), {
    headers: { Accept: "text/event-stream" }
  }));
  assert.equal(response.headers.get("Content-Type"), "text/event-stream; charset=utf-8");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  let prefix = "";
  while (!prefix.includes("FIRST_DELTA")) {
    const chunk = await readWithTimeout(reader);
    assert.notEqual(chunk.timedOut, true, "first upstream delta was batched");
    assert.equal(chunk.done, false);
    prefix += decoder.decode(chunk.value, { stream: true });
  }
  assert.equal(prefix.includes("SECOND_DELTA"), false, "second frame arrived before it was emitted upstream");

  upstream.release();
  let rest = "";
  for (;;) {
    const chunk = await readWithTimeout(reader);
    assert.notEqual(chunk.timedOut, true, "stream hung after the gate was released");
    if (chunk.done) break;
    rest += decoder.decode(chunk.value, { stream: true });
  }
  const wire = prefix + rest;
  assert.match(wire, /SECOND_DELTA/);
  assert.match(wire, /data: \[DONE\]/);
  const frames = [...wire.matchAll(/data: (\{.*\})\n\n/g)]
    .map((match) => JSON.parse(match[1]))
    .filter((frame) => Array.isArray(frame.choices));
  assert.deepEqual(
    frames.map((frame) => frame.choices[0]?.delta?.content).filter(Boolean),
    ["FIRST_DELTA", "SECOND_DELTA"]
  );
  noLeaks(wire, "live SSE");
});

test("a tool round is followed by a live final round with immediate deltas", async () => {
  const tool = toolArgs("sequence-stats.profile");
  const toolFrame = `data: ${JSON.stringify({
    choices: [{ delta: { tool_calls: [{ index: 0, id: "call_0", type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] } }]
  })}`;
  const first = JSON.stringify({ choices: [{ delta: { content: "LIVE_FIRST" } }] });
  const second = JSON.stringify({ choices: [{ delta: { content: "LIVE_SECOND" } }] });
  const upstream = gatedSse(first, second);
  const { fetchImpl } = modelFetch([sse([toolFrame, "data: [DONE]"]), upstream.response]);

  const response = await onChat(post(JSON.stringify({ message: "profile live", stream: true }), env(fetchImpl), {
    headers: { Accept: "text/event-stream" }
  }));
  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  let prefix = "";
  while (!prefix.includes("LIVE_FIRST")) {
    const chunk = await readWithTimeout(reader);
    assert.notEqual(chunk.timedOut, true, "final-round delta was batched");
    assert.equal(chunk.done, false);
    prefix += decoder.decode(chunk.value, { stream: true });
  }
  assert.match(prefix, /event: tool/);
  assert.match(prefix, /"tool_id":"sequence-stats.profile"/);
  assert.ok(prefix.indexOf("event: tool") < prefix.indexOf("LIVE_FIRST"));
  assert.equal(prefix.includes("LIVE_SECOND"), false);

  upstream.release();
  let rest = "";
  for (;;) {
    const chunk = await readWithTimeout(reader);
    assert.notEqual(chunk.timedOut, true, "stream hung after the gate was released");
    if (chunk.done) break;
    rest += decoder.decode(chunk.value, { stream: true });
  }
  const wire = prefix + rest;
  assert.match(wire, /LIVE_SECOND/);
  assert.match(wire, /data: \[DONE\]/);
  assert.equal(wire.lastIndexOf("event: tool") < wire.indexOf("LIVE_SECOND"), true);
  noLeaks(wire, "tool-then-live SSE");
});

// -------------------------------------------------------------- routes

test("assistant routes stay registered on the Worker with the real handlers", async () => {
  const { fetchImpl } = modelFetch(completion({ text: "Real answer." }));
  const requestEnv = env(fetchImpl);
  const workerFetch = createFetch();
  for (const path of ["/api/assistant/status", "/api/assistant/chat"]) {
    const response = await workerFetch(new Request(ORIGIN + path, {
      method: path.endsWith("chat") ? "POST" : "GET",
      headers: { "Content-Type": "application/json", ...humanHeaders(CHAT_SESSION) },
      body: path.endsWith("chat") ? JSON.stringify({ message: "hello" }) : undefined
    }), requestEnv, {});
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
    assert.doesNotMatch(await response.clone().text(), /<!doctype/i);
  }
});
