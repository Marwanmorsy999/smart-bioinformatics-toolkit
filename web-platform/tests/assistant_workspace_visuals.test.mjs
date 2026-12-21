import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildSequenceProfileVisualization,
  buildProteinValidationVisualization,
  buildProteinAnnotationVisualization,
  buildMicrobiomeResultVisualization
} from "../functions/api/assistant/_visualizations.js";
import { buildAssistantCatalogPayload, buildAssistantCapabilityContext } from "../functions/api/assistant/_capabilities.js";
import { getAssistantToolDefinitions, executeTool } from "../functions/api/assistant/tools.js";
import { listCatalog } from "../providers/tools/registry.js";
import { parseAssistantSsePayload } from "../public/js/assistant-sse.js";

const read=(path)=>readFileSync(new URL(path,import.meta.url),"utf8");

test("assistant catalogue mirrors registry ids and labels chat, approval, page and partial capability",()=>{
  const payload=buildAssistantCatalogPayload();
  const ids=listCatalog().map(x=>x.id).sort();
  assert.deepEqual(payload.tools.map(x=>x.id).sort(),ids);
  assert.deepEqual(payload.chat_tool_ids,getAssistantToolDefinitions().map(x=>x.function.name).sort());
  assert.equal(payload.tools.find(x=>x.id==="sequence-stats.profile").chat_execution,"worker_chat");
  assert.equal(payload.tools.find(x=>x.id==="ncbi.blastn").chat_execution,"approval_handoff");
  assert.equal(payload.tools.find(x=>x.id==="msa-phylogenetics").chat_execution,"partial");
  assert.match(buildAssistantCapabilityContext(),/LIVE SITE CAPABILITY CATALOG/);
  assert.match(buildAssistantCapabilityContext(),/"protein.get_domain_details"/);
});

test("DNA sequence profile visualization uses Worker statistics and omits sequence bytes",()=>{
  const visual=buildSequenceProfileVisualization({
    summary:{analyzed_records:2,total_length:12,gc_percent_mean:50,n50:6,nucleotide_counts:{A:4,T:2,G:3,C:3}},
    records:[{id:"seq1",length:6,gc_percent:50},{id:"seq2",length:6,gc_percent:50}]
  });
  assert.equal(visual.kind,"sequence_profile");
  assert.deepEqual(visual.metrics.map(x=>x.value),[2,12,50,6]);
  assert.deepEqual(visual.charts.map(x=>x.type),["bar","bar","donut"]);
  assert.deepEqual(visual.charts[2].data.map(x=>x.value),[4,2,3,3]);
  assert.equal(JSON.stringify(visual).includes("ACGTACGT"),false);
});

test("protein input and precomputed InterPro results provide honest visual summaries",()=>{
  const validation=buildProteinValidationVisualization([
    {id:"protein1",length:100,ambiguous:2},{id:"protein2",length:80,ambiguous:0}
  ]);
  assert.equal(validation.kind,"protein_validation");
  assert.deepEqual(validation.charts[0].data.map(x=>x.value),[100,80]);
  const annotation=buildProteinAnnotationVisualization({proteins:[
    {accession:"P1",annotation:{features:[{feature_type:"domain"},{feature_type:"family"},{feature_type:"domain"}]}}
  ]});
  assert.equal(annotation.kind,"protein_annotation");
  assert.deepEqual(annotation.metrics.map(x=>x.value),[1,3]);
  assert.match(annotation.note,/not a newly submitted or executed InterProScan/);
});

test("stored microbiome evidence generates alpha diversity, PCoA and Bray-Curtis charts",()=>{
  const visual=buildMicrobiomeResultVisualization({
    asv:{feature_count:702,sample_count:2},
    alpha:{samples:[{sample_id:"S1",shannon:2.1},{sample_id:"S2",shannon:1.4}]},
    beta:{samples:["S1","S2"],matrix:[[0,0.4],[0.4,0]]},
    pcoa:{axes:["PC1","PC2"],variance_explained:{PC1:0.6,PC2:0.4},coordinates:[
      {sample_id:"S1",values:{PC1:-0.2,PC2:0.1}},{sample_id:"S2",values:{PC1:0.2,PC2:-0.1}}
    ]}
  });
  assert.equal(visual.kind,"microbiome_result");
  assert.deepEqual(visual.charts.map(x=>x.type),["bar","scatter","heatmap"]);
  assert.equal(visual.charts[1].data.length,2);
  assert.equal(visual.charts[2].matrix[0][1],0.4);
});

test("SSE parser strictly sanitizes chart payloads and does not expose private fields",()=>{
  const parsed=parseAssistantSsePayload(JSON.stringify({
    tool_id:"workflow.microbiome-handoff",status:"ok",execution_location:"prepared handoff",
    result_card:{visualization:{kind:"microbiome_result",title:"PCoA",
      metrics:[{label:"Samples",value:2,unit:"samples"}],
      charts:[{type:"scatter",title:"PCoA",data:[{label:"S1",x:-0.2,y:0.3}]}],
      private_ref:"never expose"}},
    artifacts:[{name:"Hits",filename:"hits.csv",mime_type:"text/csv",content:"q,s\\nq1,s1"}],
    links:[{label:"Open workflow",href:"microbiome.html",kind:"workflow_page"},
      {label:"External",href:"javascript:alert(1)"}],
    handoff:{page:"microbiome.html",label:"Open Microbiome",payload:null,destination:"Galaxy"},
    owner:"never expose"
  }),"tool");
  assert.equal(parsed.tool.visualization.kind,"microbiome_result");
  assert.equal(parsed.tool.visualization.charts[0].data[0].x,-0.2);
  assert.equal(parsed.tool.artifacts[0].filename,"hits.csv");
  assert.equal(parsed.tool.links.length,1);
  assert.equal(parsed.tool.handoff.page,"microbiome.html");
  assert.equal(JSON.stringify(parsed).includes("never expose"),false);
  const rejected=parseAssistantSsePayload(JSON.stringify({
    tool_id:"sequence-stats.profile",status:"ok",
    result_card:{visualization:{kind:"sequence_profile",charts:[
      {type:"bar",title:"bad",data:[{label:"x",value:"javascript:alert(1)"}]}
    ]}}
  }),"tool");
  assert.equal(rejected.tool.visualization,undefined);
  const badArtifact=parseAssistantSsePayload(JSON.stringify({
    tool_id:"sequence-stats.profile",status:"ok",
    artifacts:[{filename:"x.csv",mime_type:"text/csv",content:"x".repeat(2*1024*1024+1)}],
    links:[{label:"bad",href:"//evil.example"}]
  }),"tool");
  assert.equal(badArtifact.tool.artifacts,undefined);
  assert.equal(badArtifact.tool.links,undefined);
});

test("Research Assistant loads the live catalogue and renders actual visual contracts",()=>{
  const controller=read("../public/js/research-assistant.js");
  const html=read("../public/research-assistant.html");
  const css=read("../public/css/research-assistant.css");
  assert.match(controller,/assistant-visualizations\.js\?v=ra-visuals-20261204-1/);
  assert.match(controller,/renderAssistantVisualization\(item\.visualization\)/);
  assert.match(controller,/downloadAssistantArtifact/);
  assert.match(controller,/renderToolHandoff/);
  assert.match(controller,/\/api\/tools\/catalog/);
  assert.match(html,/ra-tool-library/);
  assert.match(css,/ra-visualization/);
});


test("protein FASTA handoff validates locally and never starts an annotation provider job", async () => {
  const fasta = read("./fixtures/m7_13_protein/P04637.fasta");
  const result = await executeTool("workflow.protein-handoff", { fasta_text: fasta, filename: "protein.fasta" });
  assert.equal(result.ok, true);
  assert.equal(result.tool_id, "workflow.protein-handoff");
  assert.equal(result.execution_location, "prepared handoff");
  assert.equal(result.handoff.page, "protein.html");
  assert.equal(result.handoff.storage_key, "sbt-assistant-handoff-protein");
  assert.equal(result.handoff.records, 1);
  assert.match(result.result_card.summary, /No byte has left the platform/);
  assert.deepEqual(result.links.map(item => item.href), ["protein.html"]);
});

test("assistant routes every available catalogue capability without executing remote work", async () => {
  const route = await executeTool("site.open_tool", { tool_id: "ncbi.blastn" });
  assert.equal(route.ok, true);
  assert.equal(route.execution_location, "prepared handoff");
  assert.equal(route.links[0].href, "16s.html");
  assert.match(route.result_card.summary, /navigation handoff only/);
  assert.match(route.result_card.summary, /approval/);
  const phylo = await executeTool("site.open_tool", { tool_id: "msa-phylogenetics" });
  assert.equal(phylo.ok, true);
  assert.equal(phylo.links[0].href, "phylo.html");
  assert.equal((await executeTool("site.open_tool", { tool_id: "not-a-real-tool" })).ok, false);
});


test("protein FASTA handoff validates locally and never starts an annotation provider job", async () => {
  const fasta = read("./fixtures/m7_13_protein/P04637.fasta");
  const result = await executeTool("workflow.protein-handoff", { fasta_text: fasta, filename: "protein.fasta" });
  assert.equal(result.ok, true);
  assert.equal(result.tool_id, "workflow.protein-handoff");
  assert.equal(result.execution_location, "prepared handoff");
  assert.equal(result.handoff.page, "protein.html");
  assert.equal(result.handoff.storage_key, "sbt-assistant-handoff-protein");
  assert.equal(result.handoff.records, 1);
  assert.match(result.result_card.summary, /No byte has left the platform/);
  assert.deepEqual(result.links.map(item => item.href), ["protein.html"]);
});


test("SSE supports safe binary result files such as images and PDFs", () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jcYoAAAAASUVORK5CYII=";
  const parsed = parseAssistantSsePayload(JSON.stringify({
    tool_id: "structure.alphafold",
    status: "ok",
    artifacts: [
      { name: "Predicted structure confidence", filename: "confidence.png", mime_type: "image/png", encoding: "base64", content: png },
      { name: "Supplementary report", filename: "report.pdf", mime_type: "application/pdf", encoding: "base64", content: "JVBERi0xLjQK" },
      { name: "Active SVG", filename: "unsafe.svg", mime_type: "image/svg+xml", encoding: "base64", content: "PHN2Zz4=" }
    ]
  }), "tool");
  assert.equal(parsed.tool.artifacts.length, 2);
  assert.equal(parsed.tool.artifacts[0].mime_type, "image/png");
  assert.equal(parsed.tool.artifacts[0].encoding, "base64");
  assert.equal(parsed.tool.artifacts[1].mime_type, "application/pdf");
});
