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
import { buildMicrobiomeModelSummary } from "../functions/api/assistant/microbiome-tools.js";
import { getAssistantToolDefinitions } from "../functions/api/assistant/tools.js";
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

test("public demo microbiome visualizations are labelled as allowlisted public stored output",()=>{
  const visual=buildMicrobiomeResultVisualization({
    is_demo:true,
    asv:{feature_count:702,sample_count:34},
    alpha:{samples:[{sample_id:"S1",shannon:2.1}]}
  });
  assert.equal(visual.kind,"microbiome_result");
  assert.equal(visual.subtitle,"Allowlisted public demo · stored run output (no new execution)");
});

test("microbiome model summaries stay compact while preserving stored scientific facts",()=>{
  const alphaSamples=Array.from({length:34},(_,i)=>({sample_id:"sample_"+i,shannon:1.2+i/100}));
  const byFeature=Object.fromEntries(Array.from({length:702},(_,i)=>["ASV_"+i,{taxonomy:"public taxonomy "+i}]));
  const matrix=Array.from({length:34},(_,i)=>Array.from({length:34},(_,j)=>i===j?0:0.25));
  const coordinates=Array.from({length:34},(_,i)=>({sample_id:"sample_"+i,values:{PC1:i/100,PC2:-i/100,PC3:i/200}}));
  const summary=buildMicrobiomeModelSummary({
    run_id:"job_a8817e35d7534d98",status:"succeeded",state:"succeeded",is_demo:true,execution_mode:"real",
    asv:{feature_count:702,sample_count:34,total_assignable_reads:134820},
    alpha:{samples:alphaSamples},beta:{metric:"bray_curtis",samples:alphaSamples.map(x=>x.sample_id),matrix},
    pcoa:{axes:["PC1","PC2","PC3"],variance_explained:{PC1:0.506088,PC2:0.344931,PC3:0.148981},coordinates},
    taxonomy:{by_feature:byFeature},integrity:{valid:true,errors:[],warnings:[]},
    limitations:["Stored output; no new execution."],
    input:{reads_text:"PRIVATE_FASTQ_SENTINEL",barcodes_text:"PRIVATE_BARCODE_SENTINEL",metadata_text:"PRIVATE_METADATA_SENTINEL"},
    exports:[{filename:"feature-table.tsv",content:"PRIVATE_EXPORT_SENTINEL"}],
    owner:"PRIVATE_OWNER_SENTINEL"
  });
  assert.equal(summary.is_demo,true);
  assert.equal(summary.execution_mode,"real");
  assert.equal(summary.new_execution,false);
  assert.deepEqual(summary.asv,{feature_count:702,sample_count:34,total_assignable_reads:134820});
  assert.equal(summary.alpha.sample_count,34);
  assert.equal(summary.alpha.sample_values.length,6);
  assert.equal(summary.beta.metric,"bray_curtis");
  assert.equal(summary.beta.sample_count,34);
  assert.equal(summary.pcoa.axes.length,3);
  assert.equal(summary.pcoa.variance_explained.PC1,0.506088);
  assert.equal(summary.taxonomy.assignment_count,702);
  assert.equal(summary.integrity.valid,true);
  const serialized=JSON.stringify(summary);
  assert.ok(serialized.length<5000,"model summary unexpectedly large: "+serialized.length);
  for(const sentinel of ["PRIVATE_FASTQ_SENTINEL","PRIVATE_BARCODE_SENTINEL","PRIVATE_METADATA_SENTINEL","PRIVATE_EXPORT_SENTINEL","PRIVATE_OWNER_SENTINEL","matrix","coordinates","public taxonomy"]) {
    assert.equal(serialized.includes(sentinel),false,sentinel);
  }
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
  assert.equal(visual.subtitle,"Owner-authorized stored result · values read from stored output");
  assert.deepEqual(visual.charts.map(x=>x.type),["bar","scatter","heatmap"]);
  assert.equal(visual.charts[1].data.length,2);
  assert.equal(visual.charts[2].matrix[0][1],0.4);
});

test("SSE parser strictly sanitizes chart payloads and does not expose private fields",()=>{
  const parsed=parseAssistantSsePayload(JSON.stringify({
    tool_id:"microbiome.get_result",status:"ok",execution_location:"worker",
    result_card:{visualization:{kind:"microbiome_result",title:"PCoA",
      metrics:[{label:"Samples",value:2,unit:"samples"}],
      charts:[{type:"scatter",title:"PCoA",data:[{label:"S1",x:-0.2,y:0.3}]}],
      private_ref:"never expose"}},
    owner:"never expose"
  }),"tool");
  assert.equal(parsed.tool.visualization.kind,"microbiome_result");
  assert.equal(parsed.tool.visualization.charts[0].data[0].x,-0.2);
  assert.equal(JSON.stringify(parsed).includes("never expose"),false);
  const rejected=parseAssistantSsePayload(JSON.stringify({
    tool_id:"sequence-stats.profile",status:"ok",
    result_card:{visualization:{kind:"sequence_profile",charts:[
      {type:"bar",title:"bad",data:[{label:"x",value:"javascript:alert(1)"}]}
    ]}}
  }),"tool");
  assert.equal(rejected.tool.visualization,undefined);
});

test("Research Assistant loads the live catalogue and renders actual visual contracts",()=>{
  const controller=read("../public/js/research-assistant.js");
  const html=read("../public/research-assistant.html");
  const css=read("../public/css/research-assistant.css");
  assert.match(controller,/assistant-visualizations\.js\?v=ra-visuals-20261204-1/);
  assert.match(controller,/renderAssistantVisualization\(item\.visualization\)/);
  assert.match(controller,/\/api\/tools\/catalog/);
  assert.match(html,/ra-tool-library/);
  assert.match(css,/ra-visualization/);
});
