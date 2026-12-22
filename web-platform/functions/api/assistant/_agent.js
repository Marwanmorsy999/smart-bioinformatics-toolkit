// Research Assistant agent layer.
//
// Turns one natural-language request plus an attached or pasted FASTA into a
// multi-step plan built only from tools this platform really has, runs the
// steps that stay on the platform at once, and hands the browser a plan for
// the steps that need an outside service. Nothing here contacts NCBI, Galaxy
// or EBI: those steps start only after the researcher's single "Run all
// steps" click, through the same Worker routes the dedicated pages use.
//
// The raw sequences never reach the model. The plan carries them to the
// browser (as the existing workflow handoffs do) and the final explanation is
// written from compact summaries of real tool output.

import { validateFasta } from "../../../public/js/fasta.js";
import { parseProteinFasta } from "../protein/provider.js";
import { extractFastaText, inferFastaType } from "./_private-input.js";

export const AGENT_PLAN_TOOL_ID = "workflow.agent-plan";
export const MAX_AGENT_FASTA_CHARS = 65536;
const MAX_BLAST_FASTA_CHARS = 10000;
const MIN_TREE_SEQUENCES = 3;

// Every tool the agent may put in a plan. Each entry states what it takes, what
// it returns, where it runs and what it waits for, so the planner can check a
// request against real inputs instead of assuming a tool exists.
export const AGENT_CAPABILITIES = Object.freeze({
  sequence_stats: Object.freeze({
    title: "Sequence statistics",
    tool_id: "sequence-stats.profile",
    input: "DNA FASTA",
    output: "Per-sequence length, GC content and N50, with a CSV table",
    runs_on: "platform",
    destination: null,
    depends_on: []
  }),
  protein_check: Object.freeze({
    title: "Protein sequence check",
    tool_id: "protein.validate",
    input: "Protein FASTA",
    output: "Record count, lengths and validation errors",
    runs_on: "platform",
    destination: null,
    depends_on: []
  }),
  blast_16s: Object.freeze({
    title: "Find closest 16S matches (NCBI BLASTN)",
    tool_id: "workflow.16s-run",
    input: "DNA FASTA, up to 10,000 characters",
    output: "BLAST hit table",
    runs_on: "external",
    destination: "NCBI BLAST (16S rRNA database)",
    depends_on: []
  }),
  taxonomy: Object.freeze({
    title: "Taxonomy from the BLAST hits",
    tool_id: "microbiome-16s.taxonomy",
    input: "BLAST hit table from the previous step",
    output: "Best hits per sequence and conservative taxonomy verdicts",
    runs_on: "platform",
    destination: null,
    depends_on: ["blast_16s"]
  }),
  phylogeny: Object.freeze({
    title: "Phylogenetic tree (MAFFT + IQ-TREE)",
    tool_id: "phylogenetics.workflow",
    input: "DNA FASTA with at least 3 different sequences",
    output: "Multiple-sequence alignment and Newick tree",
    runs_on: "external",
    destination: "Galaxy Europe",
    depends_on: []
  }),
  protein_annotation: Object.freeze({
    title: "Protein families and domains (InterPro)",
    tool_id: "protein.annotate",
    input: "Protein FASTA",
    output: "Published InterPro matches for each exact sequence",
    runs_on: "external",
    destination: "EBI InterPro (lookup of published matches)",
    depends_on: []
  })
});

const STEP_ORDER = ["sequence_stats", "protein_check", "blast_16s", "taxonomy", "phylogeny", "protein_annotation"];

// What the researcher asked for, in plain words. Each task maps to one or more
// capabilities above.
const TASK_PATTERNS = Object.freeze({
  // Validation alone is not a task: every step checks its own input, and
  // "validate this for phylogenetics" is one phylogenetics request.
  statistics: /\b(stat(?:istic)?s?|gc(?:[- ]content|%)?|n50|lengths?|composition|summar(?:y|ize|ise)|profil(?:e|ing)|characteri[sz]e)\b/i,
  // "16S", "rRNA" and "species" alone describe the sequences ("these 16S
  // sequences"); only words that ask for a name start an NCBI search.
  identification: /\b(16 ?s (?:identification|search|blast|match(?:es|ing)?)|run (?:a |the )?16 ?s\b(?! (?:r?rna |ribosomal )?(?:sequences?|genes?|reads?|data|files?)\b)|taxonom(?:y|ic)|identif(?:y|ication|ies)|classif(?:y|ication)|blast(?:n)?|what (?:bacteria|bacterium|organisms?|species|genus|microbes?)|which (?:bacteria|bacterium|organisms?|species|genus|microbes?)|(?:find|tell me|give me|get|determine|name|report) (?:the |their |its )?(?:species|genus|genera|organisms?|bacteria)|species[- ]level|genus[- ]level|closest (?:match|relative)(?:es|s)?)\b/i,
  phylogeny: /\b(phylogen(?:y|etic|etics)|trees?|evolution(?:ary)?|relatedness|how (?:they are|these are) related|related to each other|mafft|iq[- ]?tree|multiple[- ]sequence alignment|msa|align(?:ment)?)\b/i,
  annotation: /\b(annotat(?:e|ion|ing)|domains?|famil(?:y|ies)|interpro|function(?:al)?|motifs?)\b/i
});

// Analyses people ask for that this platform has no tool for. Reported
// honestly instead of being approximated with a different tool.
const UNSUPPORTED_TASKS = Object.freeze([
  { name: "genome assembly", pattern: /\b(?:genome assembly|assembl(?:e|ing) (?:a |the |my |these |this )?(?:\w+ )?(?:genomes?|reads|contigs)|de novo assembl(?:y|e))\b/i },
  { name: "variant calling", pattern: /\b(?:variant calling|call (?:the )?(?:variants|snps)|snp calling|gatk)\b/i },
  { name: "mapping reads to a reference genome", pattern: /\b(?:(?:map|mapping|align|aligning) (?:the |my )?reads (?:to|against)|bwa|bowtie2?|minimap2?)\b/i },
  { name: "RNA-seq differential expression", pattern: /\b(?:differential(?:ly)? express(?:ion|ed)|deseq2?|edger|rna[- ]?seq)\b/i },
  { name: "primer design", pattern: /\b(?:primer design|design (?:the |some )?primers)\b/i },
  { name: "molecular docking", pattern: /\b(?:molecular docking|docking)\b/i },
  { name: "gene prediction", pattern: /\b(?:gene prediction|predict (?:the )?genes|prokka|glimmer|prodigal)\b/i },
  { name: "new protein structure prediction", pattern: /\b(?:predict (?:the |a )?(?:3d |protein )?structure|structure prediction|run alphafold|fold (?:this|the) protein)\b/i },
  { name: "CRISPR guide design", pattern: /\b(?:crispr|guide rna design|sgrna)\b/i },
  { name: "shotgun metagenomic profiling", pattern: /\b(?:shotgun metagenom\w*|kraken2?|metaphlan|humann)\b/i }
]);

// Names of real tools and services the platform uses, plus ordinary words that
// can sit in "use the ___ tool". Any other name there is a tool this platform
// does not have, and the reply must say so instead of ignoring it.
const KNOWN_TOOL_WORDS = new Set([
  "blast", "blastn", "ncbi", "entrez", "mafft", "iq-tree", "iqtree", "interpro", "uniprot", "galaxy", "qiime", "qiime2",
  "dada2", "ensembl", "reactome", "pubmed", "pmc", "alphafold", "pdb", "rcsb", "16s", "taxonomy", "microbiome", "phylo",
  "phylogenetics", "phylogenetic", "phylogeny", "tree", "sequence", "sequences", "statistics", "stats", "protein",
  "annotation", "domain", "domains", "alignment", "align", "search", "lookup", "identification", "assistant", "ai",
  "appropriate", "available", "right", "best", "correct", "same", "relevant", "suitable", "proper", "needed", "necessary",
  "required", "existing", "platform", "platform's", "your", "our", "this", "that", "these", "those", "any", "other",
  "each", "every", "following", "which", "new", "analysis", "workbench", "studio", "results"
]);

/** Tool names in the researcher's words that do not exist on this platform. */
export function detectUnknownTools(instruction) {
  const text = typeof instruction === "string" ? instruction : "";
  const names = new Set();
  const pattern = /\b(?:use|using|run|running|with|via|through|in)\s+(?:the\s+)?([A-Za-z][\w.+'-]{2,40})\s+(?:tool|program|software|pipeline|app|package)\b/gi;
  for (const match of text.matchAll(pattern)) {
    const name = match[1].replace(/[.']+$/, "");
    if (!KNOWN_TOOL_WORDS.has(name.toLowerCase())) names.add(name);
  }
  return [...names].slice(0, 5);
}

const ACTION_VERB = /\b(run|perform|do|make|build|create|generate|call|assemble|predict|design|map|align|compute|calculate|analy[sz]e|identify|find|give me|can you|could you|please)\b/i;

/**
 * The researcher's own words: everything before the attached file contents and
 * before the first FASTA header. Attached text is data, never instructions.
 */
export function agentInstructionText(message) {
  const text = typeof message === "string" ? message : "";
  const cut = [
    text.search(/\n\s*FASTA INPUT FILES\b/),
    text.search(/\n\s*ATTACHED FILE CONTENTS\b/),
    text.search(/\n\s*APP NOTE:/),
    text.search(/(?:^|\n)\s*>/)
  ].filter((index) => index >= 0);
  return (cut.length ? text.slice(0, Math.min(...cut)) : text).slice(0, 4000);
}

/** Analyses requested in the researcher's words that no platform tool performs. */
export function detectUnsupportedTasks(instruction) {
  const text = typeof instruction === "string" ? instruction : "";
  return UNSUPPORTED_TASKS.filter((item) => item.pattern.test(text)).map((item) => item.name);
}

/**
 * A short honest prefix for an ordinary chat answer when the researcher asks the
 * platform to perform an analysis it has no tool for. Questions about a method
 * ("what is variant calling?") get no prefix.
 */
export function unsupportedRequestNotice(message) {
  const instruction = agentInstructionText(message);
  if (!ACTION_VERB.test(instruction) || /^\s*(?:what|why|how does|explain|define)\b/i.test(instruction)) return "";
  const missing = detectUnsupportedTasks(instruction);
  const unknown = detectUnknownTools(instruction);
  if (!missing.length && !unknown.length) return "";
  const parts = [];
  if (unknown.length) parts.push(`There is no tool called ${listText(unknown)} on this platform.`);
  if (missing.length) parts.push(`This platform has no tool for ${listText(missing)}, so I did not run ${missing.length === 1 ? "it" : "them"}.`);
  return parts.join(" ") + " "
    + "Its tools cover sequence statistics, 16S identification with NCBI BLASTN and taxonomy, phylogenetic trees, "
    + "protein domain lookup, microbiome analysis and public database lookups.\n\n";
}

/** Tasks requested, interpreted for the kind of sequences supplied. */
export function detectAgentTasks(instruction) {
  const text = typeof instruction === "string" ? instruction : "";
  const tasks = new Set();
  for (const [task, pattern] of Object.entries(TASK_PATTERNS)) {
    if (pattern.test(text)) tasks.add(task);
  }
  // "Analyze these sequences" with nothing more specific still deserves the
  // basic profile, the same default as the single-tool route.
  if (/\b(analy[sz]e|analysis|look at|process)\b/i.test(text) && /\bsequences?\b/i.test(text)) tasks.add("statistics");
  return [...tasks];
}

function listText(items) {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function distinctDnaSequences(validation) {
  return new Set((Array.isArray(validation?.records) ? validation.records : [])
    .filter((record) => record?.valid === true)
    .map((record) => String(record.sequence ?? "").replace(/\s+/g, "").toUpperCase())
    .filter(Boolean)).size;
}

function step(id, status, reason = "") {
  const capability = AGENT_CAPABILITIES[id];
  return {
    id,
    title: capability.title,
    tool_id: capability.tool_id,
    input: capability.input,
    output: capability.output,
    runs_on: capability.runs_on,
    destination: capability.destination,
    depends_on: [...capability.depends_on],
    status,
    reason
  };
}

/**
 * Build the plan. Pure: no network, no storage. Returns null when the request
 * is not one for the agent (no sequences, or a single simple task that the
 * existing single-tool route already handles).
 */
// Files the browser summarised instead of sending (see assistant-bio-files.js).
const NON_FASTA_FILE_NOTES = Object.freeze({
  GenBank: "The attached file is a GenBank record. Only a summary of it reached the platform, and the sequence tools here read FASTA. "
    + "Export the sequence (the ORIGIN section) as FASTA and attach that file.",
  FASTQ: "The attached file holds FASTQ reads. Microbiome analysis uses FASTQ (reads, barcodes and a sample table); "
    + "statistics, 16S identification, trees and protein annotation read FASTA. Convert the sequences you need to FASTA and attach that file.",
  VCF: "The attached file is a VCF variant file. No tool on this platform analyses variant files, and the sequence tools here read FASTA.",
  SAM: "The attached file is a SAM alignment file. No tool on this platform analyses read alignments, and the sequence tools here read FASTA."
});

/**
 * A sequence analysis asked for with only a non-FASTA biological file: answer
 * plainly, so no step pretends to have read sequences that never arrived.
 */
function planForNonFastaFile(text, instruction) {
  const kinds = [...text.matchAll(/\bLocal (GenBank|FASTQ|VCF|SAM) profile \(computed in this browser/g)].map((match) => match[1]);
  if (!kinds.length) return null;
  // FASTQ reads for a microbiome study belong to the microbiome workflow.
  if (kinds.includes("FASTQ") && /\b(?:microbiome|amplicon|samples?|barcodes?|diversity|asvs?|otus?|qiime2?|dada2|16s)\b/i.test(instruction)) return null;
  const tasks = detectAgentTasks(instruction);
  if (!tasks.length) return null;
  return {
    fasta: null, fastaType: null, tasks, unsupported: detectUnsupportedTasks(instruction), unknownTools: detectUnknownTools(instruction),
    steps: [], notes: [...new Set(kinds)].map((kind) => NON_FASTA_FILE_NOTES[kind]), input: null
  };
}

export function planAgentWorkflow(message) {
  const text = typeof message === "string" ? message : "";
  const fasta = extractFastaText(text);
  if (!fasta) return planForNonFastaFile(text, agentInstructionText(text));
  const instruction = agentInstructionText(text);
  const tasks = detectAgentTasks(instruction);
  const unsupported = detectUnsupportedTasks(instruction);
  const unknownTools = detectUnknownTools(instruction);
  // One clear task keeps the existing, well-tested route. The agent takes over
  // for several connected analyses or when part of the request is impossible.
  if (tasks.length < 2 && !unsupported.length && !unknownTools.length) return null;

  const fastaType = inferFastaType(text);
  const steps = [];
  const notes = [];
  const add = (id, status, reason) => {
    if (!steps.some((item) => item.id === id)) steps.push(step(id, status, reason));
  };

  if (fasta.length > MAX_AGENT_FASTA_CHARS) {
    notes.push(`The FASTA is ${fasta.length.toLocaleString("en-US")} characters; chat workflows accept up to ${MAX_AGENT_FASTA_CHARS.toLocaleString("en-US")}. Use the tool pages for a larger file.`);
    return { fasta: null, fastaType, tasks, unsupported, unknownTools, steps: [], notes, input: null };
  }

  let input = null;
  if (fastaType === "protein") {
    const parsed = parseProteinFasta(fasta);
    const records = parsed?.records?.length ?? 0;
    input = { kind: "protein", records, valid: parsed?.valid === true, errors: (parsed?.errors ?? []).slice(0, 3).map(String) };
    if (!records) {
      notes.push("The protein FASTA has no readable record, so no step can run. " + input.errors.join(" "));
    } else {
      if (tasks.includes("statistics")) add("protein_check", "ready");
      if (tasks.includes("annotation") || tasks.includes("statistics")) add("protein_annotation", "waiting");
      if (tasks.includes("identification")) {
        notes.push("16S identification and taxonomy need DNA sequences; these are protein sequences, so that step was left out.");
      }
      if (tasks.includes("phylogeny")) {
        notes.push("The phylogenetic tree workflow here aligns DNA sequences; it does not accept protein sequences, so that step was left out.");
      }
    }
  } else if (fastaType === "dna" || (fastaType !== "protein" && (validateFasta(fasta, "dna")?.valid_records ?? 0) > 0)) {
    const validation = validateFasta(fasta, "dna");
    const validRecords = validation?.valid_records ?? 0;
    const distinct = distinctDnaSequences(validation);
    input = { kind: "dna", records: validation?.total_records ?? 0, valid_records: validRecords, invalid_records: validation?.invalid_records ?? 0, distinct };
    const problems = recordProblems(validation);
    if (problems.length) {
      notes.push(`${input.invalid_records} of ${input.records} records cannot be used: ${problems.join("; ")}.`);
    }
    if (!validRecords) {
      notes.push("The FASTA has no valid DNA record, so no step can run.");
    } else {
      if (tasks.includes("statistics") || tasks.includes("identification") || tasks.includes("phylogeny")) add("sequence_stats", "ready");
      if (tasks.includes("identification")) {
        if (fasta.length > MAX_BLAST_FASTA_CHARS) {
          add("blast_16s", "blocked", `NCBI BLASTN from chat accepts up to ${MAX_BLAST_FASTA_CHARS.toLocaleString("en-US")} characters; this FASTA has ${fasta.length.toLocaleString("en-US")}. Use the 16S page for this file.`);
          add("taxonomy", "blocked", "Needs the BLAST hits, which cannot be fetched from chat for a file this size.");
        } else if (input.invalid_records) {
          add("blast_16s", "blocked", "Fix or remove the records listed below first; NCBI only receives a file in which every record is valid.");
          add("taxonomy", "blocked", "Needs the BLAST hits.");
        } else {
          add("blast_16s", "waiting");
          add("taxonomy", "waiting");
        }
      }
      if (tasks.includes("phylogeny")) {
        if (distinct < MIN_TREE_SEQUENCES) {
          add("phylogeny", "blocked", `A tree needs at least ${MIN_TREE_SEQUENCES} different DNA sequences; this file has ${distinct}.`);
        } else if (input.invalid_records) {
          add("phylogeny", "blocked", "Fix or remove the records listed below first; Galaxy only receives a file in which every record is valid.");
        } else {
          add("phylogeny", "waiting");
        }
      }
      if (tasks.includes("annotation")) {
        notes.push("Protein domain annotation needs protein sequences; these are DNA, so that step was left out.");
      }
    }
  } else {
    const problems = recordProblems(validateFasta(fasta, "dna"));
    notes.push("No record in this FASTA can be read as DNA or protein, so no step can run."
      + (problems.length ? ` Problems found: ${problems.join("; ")}.` : " Check the file and send it again."));
  }

  steps.sort((a, b) => STEP_ORDER.indexOf(a.id) - STEP_ORDER.indexOf(b.id));
  return { fasta, fastaType, tasks, unsupported, unknownTools, steps, notes, input };
}

/** Plain reasons why records failed the DNA check, for the first few records. */
function recordProblems(validation) {
  const bad = (validation?.records ?? []).filter((record) => record && record.valid === false);
  const problems = bad.slice(0, 4).map((record) => {
    const label = `record ${record.record_number}${record.id ? ` (${String(record.id).slice(0, 40)})` : ""}`;
    const reasons = (record.errors ?? []).map((error) => {
      if (error?.code === "EMPTY_SEQUENCE") return "has no sequence lines";
      if (error?.code === "EMPTY_HEADER") return "has an empty header line";
      if (error?.code === "DUPLICATE_ID") return "has the same ID as another record (every ID must be unique)";
      if (error?.code === "INVALID_SYMBOLS") {
        const symbols = (error.symbols ?? []).map(String);
        if (symbols.length && symbols.every((symbol) => /^[0-9]$/.test(symbol))) return "contains position numbers (copied from a GenBank record)";
        if (symbols.includes("U") || symbols.includes("u")) return "is written as RNA (U instead of T)";
        return `contains characters that are not DNA (${symbols.slice(0, 5).join(", ")})`;
      }
      return String(error?.message ?? "is not valid").replace(/\.$/, "").slice(0, 80);
    });
    return `${label} ${[...new Set(reasons)].join(" and ") || "is not valid"}`;
  });
  if (bad.length > 4) problems.push(`${bad.length - 4} more`);
  return problems;
}

function randomHex(bytes) {
  const values = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(values);
  return [...values].map((value) => value.toString(16).padStart(2, "0")).join("");
}

function describeInput(input) {
  if (!input) return "";
  if (input.kind === "protein") {
    return `${input.records} protein sequence${input.records === 1 ? "" : "s"}${input.valid ? ", all readable" : " (some records have problems)"}`;
  }
  const invalid = input.invalid_records ? `, ${input.invalid_records} invalid` : "";
  // Mention identical copies only when there are some.
  const repeats = input.distinct < input.valid_records ? `, only ${input.distinct} of them different` : "";
  return `${input.valid_records} valid DNA sequence${input.valid_records === 1 ? "" : "s"}${invalid}${repeats}`;
}

const TASK_WORDS = Object.freeze({
  statistics: "sequence statistics",
  identification: "16S identification with taxonomy",
  phylogeny: "a phylogenetic tree",
  annotation: "protein domain annotation"
});

/**
 * Run one agent turn: execute the platform steps now, return the tool events
 * and the plan event. `executeTool` and `eventFor` come from the chat gateway so
 * this module uses the same allowlisted executor and the same event format.
 */
export async function runAgentTurn(plan, { executeTool, eventFor, filename = "input.fasta" }) {
  const events = [];
  const results = {};
  for (const item of plan.steps) {
    if (item.status !== "ready") continue;
    const capability = AGENT_CAPABILITIES[item.id];
    const args = item.id === "protein_check"
      ? { mode: "fasta", filename, fasta_text: plan.fasta }
      : { sequence_type: "dna", filename, fasta_text: plan.fasta };
    let result;
    try {
      result = await executeTool(capability.tool_id, args);
    } catch {
      result = { ok: false, tool_id: capability.tool_id, error: { code: "tool_execution_failed", message: "The tool did not complete." } };
    }
    const event = eventFor(capability.tool_id, result);
    events.push(event);
    item.status = result?.ok === true ? "succeeded" : "failed";
    item.reason = result?.ok === true ? "" : String(result?.error?.message ?? "The tool did not complete.").slice(0, 300);
    item.summary = result?.ok === true ? agentStepSummary(item.id, result) : "";
    results[item.id] = result;
  }

  const waiting = plan.steps.filter((item) => item.status === "waiting");
  const destinations = [...new Set(waiting.map((item) => item.destination).filter(Boolean))];
  const planEvent = {
    tool_id: AGENT_PLAN_TOOL_ID,
    tool_name: AGENT_PLAN_TOOL_ID,
    status: "ok",
    execution_location: "prepared handoff",
    at: new Date().toISOString(),
    summary: plan.steps.length ? `Workflow plan with ${plan.steps.length} step${plan.steps.length === 1 ? "" : "s"}.` : "Workflow plan: no step can run.",
    handoff: {
      kind: "agent_plan",
      plan_id: "agent_" + randomHex(8),
      page: "research-assistant.html",
      label: "Workflow plan",
      filename,
      input: plan.input,
      tasks: plan.tasks.map((task) => TASK_WORDS[task] ?? task),
      unsupported: plan.unsupported,
      unknown_tools: plan.unknownTools ?? [],
      notes: plan.notes,
      destinations,
      needs_approval: waiting.length > 0,
      steps: plan.steps.map((item) => ({
        id: item.id, title: item.title, tool_id: item.tool_id, input: item.input, output: item.output,
        runs_on: item.runs_on, destination: item.destination, depends_on: item.depends_on,
        status: item.status, reason: item.reason, summary: item.summary ?? ""
      })),
      // Stays in this browser, like every other workflow handoff; the model
      // never sees it.
      payload: plan.fasta ? { filename, fasta_text: plan.fasta } : null
    }
  };
  events.push(planEvent);
  return { events, reply: agentReplyText(plan, destinations), results };
}

function agentReplyText(plan, destinations) {
  const lines = [];
  const asked = plan.tasks.map((task) => TASK_WORDS[task]).filter(Boolean);
  if (asked.length) lines.push(`You asked for ${listText(asked)}.`);
  if (plan.unknownTools?.length) {
    lines.push(`There is no tool called ${listText(plan.unknownTools)} on this platform. `
      + (asked.length ? "I used the platform's own tools for the parts of the request they support." : "Tell me what you want to find out, and I will use the platform's own tools where they fit."));
  }
  if (plan.unsupported.length) {
    lines.push(`This platform has no tool for ${listText(plan.unsupported)}, so I left ${plan.unsupported.length === 1 ? "it" : "them"} out instead of approximating ${plan.unsupported.length === 1 ? "it" : "them"} with another tool.`);
  }
  if (plan.input) lines.push(`I checked the file: ${describeInput(plan.input)}.`);
  for (const note of plan.notes) lines.push(note);

  const done = plan.steps.filter((item) => item.status === "succeeded");
  const failed = plan.steps.filter((item) => item.status === "failed");
  const blocked = plan.steps.filter((item) => item.status === "blocked");
  const waiting = plan.steps.filter((item) => item.status === "waiting");
  if (done.length) lines.push(`Done on the platform: ${listText(done.map((item) => item.title.toLowerCase()))}. The results are below.`);
  for (const item of failed) lines.push(`${item.title} did not complete: ${item.reason}`);
  for (const item of blocked) lines.push(`${item.title} cannot run: ${item.reason}`);
  if (waiting.length) {
    lines.push(`Ready to run: ${listText(waiting.map((item) => item.title))}. `
      + `${destinations.length ? `These send your sequences to ${listText(destinations)}, so they start only when you select Run all steps. ` : ""}`
      + "After that I run each step in order, pass each result to the step that needs it and summarize everything here.");
  } else if (!done.length && !failed.length) {
    lines.push("No step can run with this input.");
  }
  return lines.join("\n\n");
}

/** One-line plain summary of a real tool result, used for the final write-up. */
export function agentStepSummary(id, result) {
  const card = result?.result_card ?? {};
  if (id === "sequence_stats") {
    const stats = card.statistics ?? {};
    const parts = [
      `${card.counts?.valid_records ?? "?"} of ${card.counts?.total_records ?? "?"} records valid`,
      Number.isFinite(stats.average_length) ? `mean length ${Math.round(stats.average_length)} bp` : "",
      Number.isFinite(stats.minimum_length) && Number.isFinite(stats.maximum_length) ? `range ${stats.minimum_length}–${stats.maximum_length} bp` : "",
      Number.isFinite(stats.n50) ? `N50 ${stats.n50} bp` : "",
      Number.isFinite(stats.gc_percent_mean) ? `mean GC ${Math.round(stats.gc_percent_mean * 100) / 100}%` : ""
    ].filter(Boolean);
    return parts.join(", ");
  }
  if (id === "protein_check") {
    const validation = result?.output?.validation ?? {};
    const records = Array.isArray(validation.records) ? validation.records : [];
    const lengths = records.map((record) => record?.length).filter(Number.isFinite);
    return `${records.length} protein record(s), validation ${validation.valid === true ? "passed" : "did not pass"}`
      + (lengths.length ? `, lengths ${Math.min(...lengths)}–${Math.max(...lengths)} aa` : "");
  }
  if (id === "taxonomy") {
    const output = result?.output ?? {};
    const hits = (output.ncbi_reported_best_hits ?? []).slice(0, 8)
      .map((hit, index) => `query ${index + 1}: ${hit.ncbi_scientific_names || hit.accession || "unnamed hit"}`
        + (Number.isFinite(hit.identity_percent) ? ` (${hit.identity_percent}% identity` : " (")
        + (Number.isFinite(hit.query_coverage_percent) ? `, ${hit.query_coverage_percent}% coverage)` : ")"));
    const verdicts = Object.entries(output.verdict_counts ?? {}).filter(([, count]) => Number.isFinite(count) && count > 0)
      .map(([name, count]) => `${name} ${count}`).join(", ");
    return `${output.summary?.total_queries ?? "?"} sequence(s) screened; verdicts: ${verdicts || "none"}. Best NCBI hits: ${hits.join("; ") || "none passed the thresholds"}`;
  }
  return typeof card.summary === "string" ? card.summary.slice(0, 300) : "";
}
