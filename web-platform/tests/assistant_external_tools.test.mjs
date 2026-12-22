// Assistant external-tool integration tests. Offline: all external HTTP is an
// injected stub; the model adapter is an explicit test double. No live model
// or live scientific service is contacted.
import test from "node:test";
import assert from "node:assert/strict";

import {
  EXTERNAL_ASSISTANT_TOOL_IDS, getExternalToolDefinitions,
  validateExternalToolArguments, executeExternalTool
} from "../functions/api/assistant/external-tools.js";
import {
  getAssistantToolDefinitions, getPublicAssistantToolDefinitions,
  PUBLIC_ASSISTANT_TOOL_IDS, executeTool
} from "../functions/api/assistant/tools.js";
import { onChat } from "../functions/api/assistant/index.js";
import { ZERO_COST_ENV } from "./helpers/zero-cost-env.mjs";
import { parseAssistantSsePayload } from "../public/js/assistant-sse.js";

const ORIGIN = "https://worker.example.test";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json" }
  });
}

test("external tools are registered in the authoritative assistant and public allowlists", () => {
  const definitionNames = getAssistantToolDefinitions().map((item) => item.function.name);
  for (const id of EXTERNAL_ASSISTANT_TOOL_IDS) {
    assert.ok(definitionNames.includes(id), `assistant definitions include ${id}`);
    assert.ok(PUBLIC_ASSISTANT_TOOL_IDS.includes(id), `public allowlist includes ${id}`);
  }
  const publicNames = getPublicAssistantToolDefinitions().map((item) => item.function.name);
  for (const id of ["literature.search", "protein.uniprot", "protein.interpro", "structure.alphafold"]) {
    assert.ok(publicNames.includes(id), `public definitions include ${id}`);
  }
  for (const definition of getExternalToolDefinitions()) {
    assert.equal(definition.function.parameters.additionalProperties, false);
  }
});

test("external tool argument validation rejects unknown fields, wrong types and malformed accessions", () => {
  assert.equal(validateExternalToolArguments("protein.uniprot", { accession: "P69905" }).valid, true);
  assert.equal(validateExternalToolArguments("protein.uniprot", { accession: "P69905", url: "https://evil.test" }).valid, false);
  assert.equal(validateExternalToolArguments("protein.uniprot", { accession: "bad accession" }).valid, false);
  assert.equal(validateExternalToolArguments("literature.search", { query: "16S", limit: 1000 }).valid, false);
  assert.equal(validateExternalToolArguments("literature.search", { query: "x" }).valid, false);
  assert.equal(validateExternalToolArguments("protein.interpro", {}).valid, true); // exactly-one enforced at execution
  assert.equal(validateExternalToolArguments("unknown.tool", {}).valid, false);
});

test("literature.search returns real service data with citations, provenance and a downloadable TSV", async () => {
  const fetch = async (url) => {
    assert.match(String(url), /^https:\/\/www\.ebi\.ac\.uk\/europepmc\//);
    return jsonResponse({
      hitCount: 3,
      resultList: { result: [{
        id: "12345678", source: "MED", pmid: "12345678", pmcid: "PMC999", doi: "10.1000/x",
        title: "A real paper", authorString: "Doe J", journalTitle: "Journal", pubYear: "2025"
      }] }
    });
  };
  const result = await executeTool("literature.search", { query: "16S rRNA", limit: 5 }, { env: {}, fetch });
  assert.equal(result.ok, true);
  assert.equal(result.execution_location, "external");
  assert.equal(result.service, "europepmc");
  assert.equal(result.result_card.kind, "literature");
  assert.equal(result.result_card.citations[0].pmid, "12345678");
  assert.equal(result.result_card.total_matches, 3);
  assert.equal(result.provenance.service, "europepmc");
  assert.equal(result.artifacts.length, 1);
  assert.match(result.artifacts[0].content, /A real paper/);
  assert.equal(result.output.external.total_matches, 3);
});

test("external tool failures are reported honestly and never turn into a success", async () => {
  const rateLimited = await executeTool("protein.uniprot", { accession: "P69905" }, {
    env: {}, fetch: async () => new Response("slow", { status: 429, headers: { "Retry-After": "0" } })
  });
  assert.equal(rateLimited.ok, false);
  assert.equal(rateLimited.error.code, "rate_limited");
  assert.equal(rateLimited.error.service, "uniprot");
  assert.equal(Object.hasOwn(rateLimited, "result_card"), false);

  const malformed = await executeTool("protein.uniprot", { accession: "P69905" }, {
    env: {}, fetch: async () => new Response("<html>oops</html>", { status: 200 })
  });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.error.code, "malformed_response");

  const disabled = await executeTool("protein.uniprot", { accession: "P69905" }, {
    env: { EXTERNAL_UNIPROT_ENABLED: "false" }, fetch: async () => { throw new Error("must not fetch"); }
  });
  assert.equal(disabled.ok, false);
  assert.equal(disabled.error.code, "disabled_by_configuration");

  const invalid = await executeTool("protein.uniprot", { accession: "not valid" }, {
    env: {}, fetch: async () => { throw new Error("must not fetch"); }
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, "invalid_arguments");
});

test("mafft submit discloses the external destination and requires confirmation before any transfer", async () => {
  let calls = 0;
  const fetch = async (url) => {
    calls += 1;
    if (String(url).endsWith("/run")) return new Response("mafft-R20261221-0042", { status: 200 });
    return new Response("unexpected", { status: 404 });
  };
  const fasta = ">a\nACGTACGTACGTACGT\n>b\nACGTACGTACGTACGA\n>";
  const disclosure = await executeTool("alignment.mafft", { fasta_text: fasta }, {
    env: { EBI_TOOL_EMAIL: "operator@example.test" }, fetch
  });
  assert.equal(disclosure.ok, true);
  assert.equal(disclosure.execution_state, "consent_required");
  assert.equal(disclosure.result_card.kind, "consent_disclosure");
  assert.match(disclosure.result_card.destination, /EMBL-EBI/);
  assert.equal(calls, 0);

  const submitted = await executeTool("alignment.mafft",
    { fasta_text: fasta, confirm_external_transfer: true },
    { env: { EBI_TOOL_EMAIL: "operator@example.test" }, fetch });
  assert.equal(submitted.ok, true);
  assert.equal(submitted.execution_state, "completed");
  assert.equal(submitted.result_card.kind, "alignment_job");
  assert.equal(submitted.output.external.job_id, "mafft-R20261221-0042");
  assert.equal(calls, 1);
});

test("MAFFT transfer disclosure blocks a same-turn model follow-up submission", async () => {
  let externalSubmissions = 0;
  const externalFetch = async (url) => {
    if (String(url).endsWith("/run")) externalSubmissions += 1;
    return new Response("mafft-R20261221-0043", { status: 200 });
  };
  const env = {
    ASSETS: { fetch() {} },
    BLAST_DB: {},
    NINEROUTER_ENABLED: "true",
    NINEROUTER_BASE_URL: "https://router.example.test/v1",
    NINEROUTER_API_KEY: "test-key-not-real",
    NINEROUTER_MODEL: "auto",
    EBI_TOOL_EMAIL: "operator@example.test",
    ...ZERO_COST_ENV,
    FETCH_IMPL: externalFetch
  };
  const fasta = ">seq_a\nACGTACGTACGTACGTACGT\n>seq_b\nACGTACGTACGTACGTACGA\n";
  let round = 0;
  let secondRequestTools;
  const adapterDouble = {
    config: () => ({ enabled: true, configured: true, selected_model: "auto" }),
    chat: async (request) => {
      round += 1;
      if (round === 1) {
        return {
          text: "", finish_reason: "tool_calls", model: "auto",
          tool_calls: [{
            id: "mafft-disclosure",
            function: { name: "alignment.mafft", arguments: JSON.stringify({ fasta_text: fasta }) }
          }]
        };
      }
      secondRequestTools = request.tools;
      return {
        text: "", finish_reason: "tool_calls", model: "auto",
        tool_calls: [{
          id: "mafft-premature-submit",
          function: {
            name: "alignment.mafft",
            arguments: JSON.stringify({ fasta_text: fasta, confirm_external_transfer: true })
          }
        }]
      };
    }
  };
  const request = new Request(ORIGIN + "/api/assistant/chat", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "Align these sequences with MAFFT and send them to EMBL-EBI: seq_a ACGTACGTACGTACGTACGT, seq_b ACGTACGTACGTACGTACGA." })
  });
  const response = await onChat({
    request, env, params: {}, next: () => Promise.resolve(),
    deps: { adapterFactory: () => adapterDouble }
  });
  assert.equal(response.status, 502);
  assert.equal(round, 2);
  assert.deepEqual(secondRequestTools, [], "the follow-up round must not advertise tools");
  assert.equal(externalSubmissions, 0, "no FASTA may be transferred in the same turn as the disclosure");
  const payload = await response.json();
  assert.match(payload.error, /external-transfer disclosure/i);
});

test("an assistant turn runs independent external tools in parallel and preserves call order", async () => {
  let active = 0;
  let maxActive = 0;
  const seenUrls = [];
  const externalFetch = async (url) => {
    const text = String(url);
    seenUrls.push(text);
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 25));
    active -= 1;
    if (text.includes("/uniprotkb/")) {
      return jsonResponse({
        primaryAccession: "P69905", uniProtkbId: "HBA_HUMAN",
        proteinDescription: { recommendedName: { fullName: { value: "Hemoglobin subunit alpha" } } },
        organism: { scientificName: "Homo sapiens", taxonId: 9606 },
        sequence: { value: "MVLSPADKTNVK", length: 12 }
      });
    }
    if (text.includes("alphafold.ebi.ac.uk")) {
      return jsonResponse([{
        entryId: "AF-P69905-F1", uniProtAccession: "P69905", sequence: "MVLSPADKTNVK",
        globalMetricValue: 95.1, latestVersion: 4,
        pdbUrl: "https://alphafold.ebi.ac.uk/files/AF-P69905-F1-model_v4.pdb"
      }]);
    }
    return jsonResponse({}, 404);
  };
  const env = {
    ASSETS: { fetch() {} },
    BLAST_DB: {},
    NINEROUTER_ENABLED: "true",
    NINEROUTER_BASE_URL: "https://router.example.test/v1",
    NINEROUTER_API_KEY: "test-key-not-real",
    NINEROUTER_MODEL: "auto",
    ...ZERO_COST_ENV,
    FETCH_IMPL: externalFetch
  };
  let round = 0;
  const adapterDouble = {
    config: () => ({ enabled: true, configured: true, selected_model: "auto" }),
    chat: async () => {
      round += 1;
      if (round === 1) {
        return {
          text: "", finish_reason: "tool_calls", model: "auto",
          tool_calls: [
            { id: "c1", function: { name: "protein.uniprot", arguments: JSON.stringify({ accession: "P69905" }) } },
            { id: "c2", function: { name: "structure.alphafold", arguments: JSON.stringify({ accession: "P69905" }) } }
          ]
        };
      }
      return { text: "Retrieved the UniProt record and AlphaFold metadata.", tool_calls: [], finish_reason: "stop", model: "auto" };
    }
  };
  const request = new Request(ORIGIN + "/api/assistant/chat", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "Retrieve UniProt P69905 and its AlphaFold structure." })
  });
  const response = await onChat({
    request, env, params: {}, next: () => Promise.resolve(),
    deps: { adapterFactory: () => adapterDouble }
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.tool_activity.length, 2);
  assert.equal(body.tool_activity[0].tool_id, "protein.uniprot");
  assert.equal(body.tool_activity[1].tool_id, "structure.alphafold");
  assert.equal(body.tool_activity.every((item) => item.status === "ok"), true);
  assert.equal(body.tool_activity[0].execution_location, "external");
  assert.equal(body.tool_activity[0].result_card.kind, "protein_record");
  assert.equal(body.tool_activity[1].result_card.kind, "structure");
  assert.equal(maxActive, 2, "both independent external calls were in flight together");
  assert.equal(seenUrls.length, 2);
  assert.equal(round, 2);
  assert.match(body.reply, /AlphaFold/);
});

test("unknown tools remain refused and external tools cannot receive private-result readers", async () => {
  const unknown = await getExternalToolDefinitions().some((item) => item.function.name === "protein.get_result");
  assert.equal(unknown, false);
  const refused = await executeExternalTool("protein.get_result", { run_id: "job_0000000000000000" }, {});
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "unknown_tool");
});

test("streamed tool events preserve safe external result cards and complete large alignment artifacts", () => {
  const alignment = "ACGT".repeat(50000);
  const event = {
    tool_id: "literature.search",
    status: "ok",
    execution_location: "external",
    summary: "Retrieved publication records.",
    result_card: {
      kind: "literature",
      tool_id: "literature.search",
      service: "europepmc",
      status: "ok",
      summary: "2 publication(s) returned.",
      total_matches: 2,
      citations: [
        {
          pmid: "12345678",
          doi: "10.1000/example",
          title: "A retrieved scientific paper",
          authors: "Doe J",
          journal: "Example Journal",
          year: 2025,
          url: "https://europepmc.org/article/MED/12345678"
        },
        {
          title: "Unsafe link is removed",
          url: "javascript:alert(1)"
        }
      ],
      provenance: {
        service: "europepmc",
        source: "Europe PMC",
        retrieved_at: "2026-12-21T15:00:00Z",
        url: "https://www.ebi.ac.uk/europepmc/"
      }
    },
    artifacts: [{
      name: "MAFFT alignment",
      filename: "alignment.fasta",
      mime_type: "text/plain",
      content: alignment
    }]
  };
  const parsed = parseAssistantSsePayload(JSON.stringify(event), "tool");
  assert.equal(parsed.type, "tool");
  assert.equal(parsed.tool.result_card.kind, "literature");
  assert.equal(parsed.tool.result_card.citations[0].pmid, "12345678");
  assert.equal(parsed.tool.result_card.citations[0].url, "https://europepmc.org/article/MED/12345678");
  assert.equal(parsed.tool.result_card.citations[1].url, undefined);
  assert.equal(parsed.tool.result_card.provenance.service, "europepmc");
  assert.equal(parsed.tool.artifacts.length, 1);
  assert.equal(parsed.tool.artifacts[0].content.length, alignment.length);
  assert.equal(parsed.tool.artifacts[0].content, alignment);
});

test("streamed tool result cards reject mismatched and unsupported external destinations", () => {
  const mismatched = parseAssistantSsePayload(JSON.stringify({
    tool_id: "literature.search",
    status: "ok",
    result_card: { kind: "literature", tool_id: "protein.uniprot", citations: [] }
  }), "tool");
  assert.equal(mismatched.type, "tool");
  assert.equal(mismatched.tool.result_card, undefined);

  const unsupported = parseAssistantSsePayload(JSON.stringify({
    tool_id: "literature.search",
    status: "ok",
    result_card: { kind: "html", tool_id: "literature.search", html: "<script>alert(1)</script>" }
  }), "tool");
  assert.equal(unsupported.tool.result_card, undefined);
});


test("anonymous assistant forwards a validated image as one multimodal user part", async () => {
  const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jcYoAAAAASUVORK5CYII=";
  const env = {
    NINEROUTER_ENABLED: "true",
    NINEROUTER_BASE_URL: "https://router.example.test/v1",
    NINEROUTER_API_KEY: "test-key-not-real",
    NINEROUTER_MODEL: "auto",
    ...ZERO_COST_ENV
  };
  let modelMessages = null;
  const adapterDouble = {
    config: () => ({ enabled: true, configured: true, selected_model: "auto" }),
    chat: async (request) => {
      modelMessages = request.messages;
      return { text: "The supplied image is ready for visual review.", tool_calls: [], finish_reason: "stop", model: "auto" };
    }
  };
  const request = new Request(ORIGIN + "/api/assistant/chat", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message: "Describe this microscopy image.",
      image_attachments: [{ name: "micrograph.png", mime_type: "image/png", data_url: png }]
    })
  });
  const response = await onChat({
    request, env, params: {}, next: () => Promise.resolve(),
    deps: { adapterFactory: () => adapterDouble }
  });
  assert.equal(response.status, 200);
  assert.match((await response.json()).reply, /visual review/);
  const user = modelMessages.find((item) => item.role === "user");
  assert.equal(Array.isArray(user.content), true);
  assert.equal(user.content[1].type, "image_url");
  assert.equal(user.content[1].image_url.url, png);
});

test("anonymous assistant rejects invalid and remote image attachment URLs before inference", async () => {
  const env = {
    NINEROUTER_ENABLED: "true",
    NINEROUTER_BASE_URL: "https://router.example.test/v1",
    NINEROUTER_API_KEY: "test-key-not-real",
    NINEROUTER_MODEL: "auto",
    ...ZERO_COST_ENV
  };
  let called = false;
  const adapterDouble = {
    config: () => ({ enabled: true, configured: true }),
    chat: async () => { called = true; return { text: "unexpected", tool_calls: [], model: "auto" }; }
  };
  const request = new Request(ORIGIN + "/api/assistant/chat", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message: "Describe this image.",
      image_attachments: [{ name: "remote.png", mime_type: "image/png", data_url: "https://example.test/image.png" }]
    })
  });
  const response = await onChat({
    request, env, params: {}, next: () => Promise.resolve(),
    deps: { adapterFactory: () => adapterDouble }
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).type, "assistant_provider_unavailable");
  assert.equal(called, false);
});
