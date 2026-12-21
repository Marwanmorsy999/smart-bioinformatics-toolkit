// External scientific service adapter tests. Everything is offline: every HTTP
// call is an injected deterministic stub. No live service is contacted and no
// live result is claimed.
import test from "node:test";
import assert from "node:assert/strict";

import {
  createEuropePmcAdapter, createUniProtAdapter, createInterProAdapter,
  createAlphaFoldAdapter, createNcbiEntrezAdapter, createEbiMafftAdapter,
  createExternalRegistry, EXTERNAL_TOOL_IDS
} from "../providers/external/index.js";
import { requestExternal, ExternalServiceError } from "../providers/external/contract.js";

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json", ...headers }
  });
}
function textResponse(text, status = 200, headers = {}) {
  return new Response(text, { status, headers: { "Content-Type": "text/plain", ...headers } });
}
function stub(handler) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init, calls.length);
  };
  return { fetch, calls };
}

// ---------------------------------------------------------------- Europe PMC

test("europepmc.search retrieves and normalizes real record fields with provenance", async () => {
  const { fetch, calls } = stub(() => jsonResponse({
    hitCount: 42,
    resultList: {
      result: [{
        id: "12345678", source: "MED", pmid: "12345678", pmcid: "PMC123456", doi: "10.1000/abc.1",
        title: "16S rRNA amplicon analysis", authorString: "Doe J, Roe R",
        journalTitle: "Journal of Microbes", pubYear: "2025", citedByCount: 7,
        isOpenAccess: "Y", pubTypeList: { pubType: ["Research Article"] },
        abstractText: "A real abstract from the provider."
      }]
    }
  }));
  const adapter = createEuropePmcAdapter({});
  const result = await adapter.tools["literature.search"]({ query: "16S rRNA", limit: 5, sort: "date" }, { fetch });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^https:\/\/www\.ebi\.ac\.uk\/europepmc\/webservices\/rest\/search\?/);
  assert.match(calls[0].url, /resultType=core/);
  assert.match(calls[0].url, /pageSize=5/);
  assert.equal(result.total_matches, 42);
  assert.equal(result.returned, 1);
  assert.equal(result.results[0].pmid, "12345678");
  assert.equal(result.results[0].doi, "10.1000/abc.1");
  assert.equal(result.results[0].url, "https://pubmed.ncbi.nlm.nih.gov/12345678/");
  assert.equal(result.provenance.service, "europepmc");
  assert.ok(result.provenance.retrieved_at);
});

test("europepmc rejects invalid input before any network call", async () => {
  const { fetch, calls } = stub(() => jsonResponse({}));
  const adapter = createEuropePmcAdapter({});
  await assert.rejects(
    () => adapter.tools["literature.search"]({ query: "x" }, { fetch }),
    (error) => error instanceof ExternalServiceError && error.code === "invalid_arguments"
  );
  await assert.rejects(
    () => adapter.tools["literature.get"]({ id: "not a valid id !!" }, { fetch }),
    (error) => error.code === "invalid_arguments"
  );
  assert.equal(calls.length, 0);
});

test("europepmc.get returns an exact identifier match and reports not_found honestly", async () => {
  const found = stub(() => jsonResponse({
    resultList: { result: [
      { id: "999999", source: "MED", title: "Different record" },
      { id: "33333333", source: "MED", title: "Exact record", authorString: "A B", pubYear: "2024" }
    ] }
  }));
  const adapter = createEuropePmcAdapter({});
  const result = await adapter.tools["literature.get"]({ id: "33333333" }, { fetch: found.fetch });
  assert.equal(result.record.title, "Exact record");

  const missing = stub(() => jsonResponse({ resultList: { result: [] } }));
  await assert.rejects(
    () => adapter.tools["literature.get"]({ id: "33333333" }, { fetch: missing.fetch }),
    (error) => error.code === "not_found"
  );
});

test("external transport handles rate limits, provider errors, malformed JSON and auth failures honestly", async () => {
  const service = "europepmc";
  // 429 then success (Retry-After: 0 keeps the test fast)
  let attempt = 0;
  const rateLimited = await requestExternal({
    service, tool: "t", url: "https://example.test/a", attempts: 2,
    sleepFn: async () => {},
    fetcher: async () => {
      attempt += 1;
      if (attempt === 1) return textResponse("slow down", 429, { "Retry-After": "0" });
      return jsonResponse({ ok: true });
    }
  });
  assert.deepEqual(rateLimited.data, { ok: true });
  assert.equal(attempt, 2);

  // persistent 503 -> provider_error
  await assert.rejects(
    () => requestExternal({
      service, tool: "t", url: "https://example.test/b", attempts: 2, sleepFn: async () => {},
      fetcher: async () => textResponse("unavailable", 503)
    }),
    (error) => error.code === "provider_error" && error.retryable === true
  );

  // 401 -> auth_failed and no retry
  let authCalls = 0;
  await assert.rejects(
    () => requestExternal({
      service, tool: "t", url: "https://example.test/c", attempts: 2,
      fetcher: async () => { authCalls += 1; return textResponse("denied", 401); }
    }),
    (error) => error.code === "auth_failed" && error.retryable === false
  );
  assert.equal(authCalls, 1);

  // malformed JSON body -> malformed_response
  await assert.rejects(
    () => requestExternal({
      service, tool: "t", url: "https://example.test/d", attempts: 1,
      fetcher: async () => textResponse("<html>not json</html>", 200)
    }),
    (error) => error.code === "malformed_response"
  );

  // network failure -> network_error
  await assert.rejects(
    () => requestExternal({
      service, tool: "t", url: "https://example.test/e", attempts: 2, sleepFn: async () => {},
      fetcher: async () => { throw new TypeError("fetch failed"); }
    }),
    (error) => error.code === "network_error"
  );

  // oversized response -> response_too_large
  await assert.rejects(
    () => requestExternal({
      service, tool: "t", url: "https://example.test/f", attempts: 1, maxBytes: 10,
      fetcher: async () => textResponse("0123456789abcdef", 200)
    }),
    (error) => error.code === "response_too_large"
  );
});

test("external transport enforces a timeout and honours caller cancellation", async () => {
  const hanging = (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener("abort", () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      reject(error);
    });
  });
  await assert.rejects(
    () => requestExternal({
      service: "test", tool: "t", url: "https://example.test/hang",
      timeoutMs: 15, attempts: 1, fetcher: hanging
    }),
    (error) => error.code === "timeout"
  );

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => requestExternal({
      service: "test", tool: "t", url: "https://example.test/aborted",
      timeoutMs: 5000, attempts: 1, signal: controller.signal, fetcher: hanging
    }),
    (error) => error.code === "request_aborted"
  );
});

// ------------------------------------------------------------------- UniProt

test("uniprot retrieves and normalizes a genuine record shape", async () => {
  const { fetch, calls } = stub(() => jsonResponse({
    primaryAccession: "P69905", uniProtkbId: "HBA_HUMAN",
    proteinDescription: { recommendedName: { fullName: { value: "Hemoglobin subunit alpha" } } },
    organism: { scientificName: "Homo sapiens", taxonId: 9606 },
    genes: [{ geneName: { value: "HBA1" } }],
    sequence: { value: "MVLSPADKTNVKAAWGKVGAHAGEYGAEALERMFLSFPTTKTYFPHF", length: 47, molWeight: 5200 },
    comments: [{ commentType: "FUNCTION", texts: [{ value: "Oxygen transport." }] }],
    uniProtKBCrossReferences: [
      { database: "GO", id: "GO:0005344", name: "oxygen carrier activity", properties: { GoTerm: "oxygen carrier activity", GoEvidenceType: "IEA" } }
    ],
    features: [{ type: "Binding site", location: { start: { value: 10 }, end: { value: 10 } }, description: "Heme" }]
  }));
  const adapter = createUniProtAdapter({});
  const result = await adapter.tools["protein.uniprot"]({ accession: "p69905" }, { fetch });
  assert.equal(calls[0].url, "https://rest.uniprot.org/uniprotkb/P69905.json");
  assert.equal(result.accession, "P69905");
  assert.equal(result.protein_name, "Hemoglobin subunit alpha");
  assert.equal(result.organism, "Homo sapiens");
  assert.equal(result.genes[0].gene_name, "HBA1");
  assert.equal(result.length, 47);
  assert.equal(result.go_terms[0].id, "GO:0005344");
  assert.equal(result.features[0].type, "Binding site");
  assert.equal(result.provenance.service, "uniprot");
});

test("uniprot rejects malformed accessions without network access", async () => {
  const { fetch, calls } = stub(() => jsonResponse({}));
  const adapter = createUniProtAdapter({});
  await assert.rejects(
    () => adapter.tools["protein.uniprot"]({ accession: "not an accession" }, { fetch }),
    (error) => error.code === "invalid_arguments"
  );
  assert.equal(calls.length, 0);
});

// ------------------------------------------------------------------- InterPro

test("interpro retrieves precomputed protein matches and entry details", async () => {
  const { fetch, calls } = stub((url) => {
    if (url.includes("/entry/interpro/IPR000001/")) {
      return jsonResponse({
        metadata: {
          accession: "IPR000001", name: "Kringle", type: "Domain",
          description: ["A real entry description."],
          go_terms: [{ identifier: "GO:0005515", name: "protein binding" }],
          member_databases: [{ database: "profile" }, { database: "pfam" }]
        }
      });
    }
    return jsonResponse({
      metadata: { count: 2, next: null },
      results: [{
        metadata: {
          accession: "IPR000001", name: "Kringle", type: "Domain",
          source_database: "interpro", integrated: "IPR000001", member_database: "pfam"
        },
        proteins: [{
          protein_length: 200,
          entry_protein_locations: { fragments: [{ start: 10, end: 80, score: 42.5 }] }
        }]
      }]
    });
  });
  const adapter = createInterProAdapter({});
  const matches = await adapter.tools["protein.interpro"]({ accession: "P69905" }, { fetch });
  assert.equal(matches.accession, "P69905");
  assert.equal(matches.entries.length, 1);
  assert.equal(matches.truncated, false);
  assert.equal(matches.entries[0].matched_locations[0].start, 10);
  assert.match(matches.note, /not an executed InterProScan job/);
  assert.match(calls[0].url, /^https:\/\/www\.ebi\.ac\.uk\/interpro\/api\/entry\/interpro\/protein\/uniprot\/P69905\//);

  const entry = await adapter.tools["protein.interpro"]({ entry: "IPR000001" }, { fetch });
  assert.equal(entry.entry, "IPR000001");
  assert.equal(entry.description[0], "A real entry description.");
  assert.equal(entry.go_terms[0].id, "GO:0005515");
});

test("interpro requires exactly one of accession or entry", async () => {
  const { fetch, calls } = stub(() => jsonResponse({}));
  const adapter = createInterProAdapter({});
  await assert.rejects(
    () => adapter.tools["protein.interpro"]({}, { fetch }),
    (error) => error.code === "invalid_arguments"
  );
  await assert.rejects(
    () => adapter.tools["protein.interpro"]({ accession: "P69905", entry: "IPR000001" }, { fetch }),
    (error) => error.code === "invalid_arguments"
  );
  await assert.rejects(
    () => adapter.tools["protein.interpro"]({ entry: "NOPE" }, { fetch }),
    (error) => error.code === "invalid_arguments"
  );
  assert.equal(calls.length, 0);
});

// ----------------------------------------------------------------- AlphaFold

test("alphafold returns structure metadata and honest not_found", async () => {
  const { fetch } = stub(() => jsonResponse([{
    entryId: "AF-P69905-F1", uniProtAccession: "P69905",
    uniprotDescription: "Hemoglobin subunit alpha", organismScientificName: "Homo sapiens",
    gene: "HBA1", taxId: 9606, sequence: "MVLSPADKTNVKAAWGKVGAHAGEYGAEALERMFLSFPTTKTYFPHF",
    globalMetricValue: 96.4, modelCreatedDate: "2022-06-01T00:00:00Z", latestVersion: 4,
    pdbUrl: "https://alphafold.ebi.ac.uk/files/AF-P69905-F1-model_v4.pdb",
    cifUrl: "https://alphafold.ebi.ac.uk/files/AF-P69905-F1-model_v4.cif",
    bcifUrl: "https://alphafold.ebi.ac.uk/files/AF-P69905-F1-model_v4.bcif",
    paeImageUrl: "https://alphafold.ebi.ac.uk/files/AF-P69905-F1-predicted_aligned_error_v4.png"
  }]));
  const adapter = createAlphaFoldAdapter({});
  const result = await adapter.tools["structure.alphafold"]({ accession: "P69905" }, { fetch });
  assert.equal(result.entry_id, "AF-P69905-F1");
  assert.equal(result.sequence_length, 47);
  assert.equal(result.global_confidence_plddt, 96.4);
  assert.equal(result.pdb_url, "https://alphafold.ebi.ac.uk/files/AF-P69905-F1-model_v4.pdb");
  assert.equal(result.provenance.service, "alphafold");

  const missing = stub(() => textResponse("Not Found", 404));
  await assert.rejects(
    () => adapter.tools["structure.alphafold"]({ accession: "Q99999" }, { fetch: missing.fetch }),
    (error) => error.code === "not_found"
  );
});

// --------------------------------------------------------------- NCBI Entrez

test("ncbi.entrez performs esearch then esummary and rejects unsupported databases", async () => {
  const { fetch, calls } = stub((url) => {
    if (url.includes("/esearch.fcgi")) {
      return jsonResponse({ esearchresult: { count: "2", idlist: ["111", "222"] } });
    }
    return jsonResponse({
      result: {
        "111": { uid: "111", title: "Paper one", fulljournalname: "Journal", pubdate: "2024", authors: [{ name: "Doe J" }] },
        "222": { uid: "222", title: "Paper two", fulljournalname: "Journal", pubdate: "2023", authors: [] }
      }
    });
  });
  const adapter = createNcbiEntrezAdapter({ NCBI_TOOL_EMAIL: "contact@example.test" });
  const result = await adapter.tools["ncbi.entrez"]({ database: "pubmed", term: "16S rRNA", retmax: 2 }, { fetch });
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /esearch\.fcgi\?.*db=pubmed/);
  assert.match(calls[0].url, /email=contact%40example\.test/);
  assert.equal(result.total_matches, 2);
  assert.equal(result.summaries.length, 2);
  assert.equal(result.summaries[0].pmid, "111");
  assert.equal(result.summaries[0].url, "https://pubmed.ncbi.nlm.nih.gov/111/");

  await assert.rejects(
    () => adapter.tools["ncbi.entrez"]({ database: "not-a-db", term: "abc" }, { fetch }),
    (error) => error.code === "invalid_arguments"
  );
});

// --------------------------------------------------------- EMBL-EBI MAFFT

const MULTI_FASTA = ">a\nACGTACGTACGTACGT\n>b\nACGTACGTACGTACGA\n>c\nACGTACGTACGTACGG\n";

test("ebi mafft requires explicit confirmation before sending FASTA, then submits and polls", async () => {
  const { fetch, calls } = stub((url) => {
    if (url.endsWith("/run")) return textResponse("mafft-R20261221-0001");
    if (url.includes("/status/")) return textResponse("FINISHED");
    if (url.includes("/result/")) return textResponse(">a\nACGT\n>b\nACGT\n>c\nACGT\n");
    return textResponse("unexpected", 404);
  });
  const adapter = createEbiMafftAdapter({ EBI_TOOL_EMAIL: "operator@example.test" });

  // No confirmation: disclosure only, zero outbound requests.
  const disclosure = await adapter.tools["alignment.mafft"]({ fasta_text: MULTI_FASTA }, { fetch });
  assert.equal(disclosure.consent_required, true);
  assert.equal(disclosure.submitted, false);
  assert.match(disclosure.destination, /EMBL-EBI/);
  assert.equal(calls.length, 0);

  // Confirmed: real submission to the fixed EBI endpoint.
  const submitted = await adapter.tools["alignment.mafft"](
    { fasta_text: MULTI_FASTA, confirm_external_transfer: true }, { fetch });
  assert.equal(submitted.submitted, true);
  assert.equal(submitted.job_id, "mafft-R20261221-0001");
  assert.equal(calls[0].url, "https://www.ebi.ac.uk/Tools/services/rest/mafft/run");
  assert.equal(calls[0].init.method, "POST");
  assert.match(calls[0].init.body, /email=operator%40example\.test/);
  assert.match(calls[0].init.body, /sequence=/);

  const status = await adapter.tools["alignment.mafft_status"]({ job_id: submitted.job_id }, { fetch });
  assert.equal(status.status, "FINISHED");

  const result = await adapter.tools["alignment.mafft_result"]({ job_id: submitted.job_id }, { fetch });
  assert.equal(result.records, 3);
  assert.match(result.alignment, /^>a/);
});

test("ebi mafft fails closed without a contact email and validates job ids", async () => {
  const { fetch, calls } = stub(() => textResponse("mafft-job-1"));
  const adapter = createEbiMafftAdapter({});
  await assert.rejects(
    () => adapter.tools["alignment.mafft"]({ fasta_text: MULTI_FASTA, confirm_external_transfer: true }, { fetch }),
    (error) => error.code === "configuration_required"
  );
  await assert.rejects(
    () => adapter.tools["alignment.mafft_status"]({ job_id: "bad id !!" }, { fetch }),
    (error) => error.code === "invalid_arguments"
  );
  await assert.rejects(
    () => adapter.tools["alignment.mafft"]({ fasta_text: ">single\nACGT" }, { fetch }),
    (error) => error.code === "invalid_arguments"
  );
  assert.equal(calls.length, 0);
});

// ------------------------------------------------------------------ Registry

test("external registry manifest reports honest availability and configuration", async () => {
  const registry = createExternalRegistry({
    EBI_TOOL_EMAIL: "operator@example.test",
    EXTERNAL_UNIPROT_ENABLED: "false"
  });
  assert.equal(EXTERNAL_TOOL_IDS.includes("literature.search"), true);
  assert.equal(EXTERNAL_TOOL_IDS.includes("alignment.mafft"), true);
  assert.equal(registry.hasTool("protein.uniprot"), true);
  assert.equal(registry.hasTool("not.a.tool"), false);
  const manifest = registry.manifest();
  const byService = new Map(manifest.map((item) => [item.service, item]));
  assert.equal(byService.get("europepmc").availability.available, true);
  assert.equal(byService.get("uniprot").availability.available, false);
  assert.equal(byService.get("uniprot").availability.reason, "disabled_by_configuration");
  assert.equal(byService.get("ebi_mafft").availability.contact_email_configured, true);
  // Disabled service execution returns an honest typed error.
  const disabled = await createExternalRegistry({ EXTERNAL_UNIPROT_ENABLED: "false" })
    .execute("protein.uniprot", { accession: "P69905" });
  assert.equal(disabled.ok, false);
  assert.equal(disabled.error.code, "disabled_by_configuration");
  // Unknown tool is rejected.
  const unknown = await registry.execute("not.a.tool", {});
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, "unknown_external_tool");
});
