import test from "node:test";
import assert from "node:assert/strict";
import { classifyAssistantFile, prepareAssistantAttachments, ASSISTANT_ATTACHMENT_LIMITS } from "../public/js/assistant-attachments.js";

test("classifies supported scientific text, office, image and local-only file formats", () => {
  assert.equal(classifyAssistantFile({ name: "reads.fasta", type: "text/plain" }), "text");
  assert.equal(classifyAssistantFile({ name: "results.xlsx", type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), "office");
  assert.equal(classifyAssistantFile({ name: "micrograph.png", type: "image/png" }), "image");
  assert.equal(classifyAssistantFile({ name: "reads.fastq", type: "application/octet-stream" }), "private-bio");
  assert.equal(classifyAssistantFile({ name: "report.pdf", type: "application/pdf" }), "pdf");
  assert.equal(classifyAssistantFile({ name: "archive.exe", type: "application/octet-stream" }), "local-only");
  assert.equal(classifyAssistantFile({ name: "analysis.py", type: "application/octet-stream" }), "text");
  assert.equal(classifyAssistantFile({ name: "notebook.ipynb", type: "application/json" }), "text");
  assert.equal(classifyAssistantFile({ name: "Dockerfile", type: "application/octet-stream" }), "text");
  assert.equal(ASSISTANT_ATTACHMENT_LIMITS.maxFiles, 8);
  assert.equal(ASSISTANT_ATTACHMENT_LIMITS.maxImageFiles, 4);
});

test("extracts ordinary text but keeps FASTQ and PDFs local with visible explanations", async () => {
  const files = [
    { name: "notes.txt", type: "text/plain", size: 22, text: async () => "A short research note." },
    { name: "reads.fastq", type: "application/octet-stream", size: 40, text: async () => "@read\nACGT\n+\n!!!!" },
    { name: "paper.pdf", type: "application/pdf", size: 100, text: async () => "binary" }
  ];
  const result = await prepareAssistantAttachments(files);
  assert.match(result.promptText, /A short research note/);
  assert.doesNotMatch(result.promptText, /ACGT/);
  assert.deepEqual(result.metadata.map((item) => item.status), ["text_extracted", "local_private_data", "local_only"]);
  assert.equal(result.warnings.length, 2);
});


test("FASTA attachments are sent as private Worker input without a trailing attachment marker", async () => {
  const fasta = ">sample_1\nACGTACGTACGT\n";
  const result = await prepareAssistantAttachments([{
    name: "sample.fasta", type: "text/plain", size: fasta.length, text: async () => fasta
  }]);
  assert.equal(result.hasFasta, true);
  assert.equal(result.fastaType, "dna");
  assert.equal(result.metadata[0].status, "fasta_private_input");
  assert.match(result.promptText, /FASTA INPUT FILES/);
  assert.equal(result.promptText.trim().endsWith(fasta.trim()), true);
  assert.doesNotMatch(result.promptText, /END ATTACHMENT/);
});


test("FASTA protein records are classified separately so the Worker uses protein validation", async () => {
  const fasta = ">protein_1\nMKWVTFISLLFLFSSAYS\n";
  const result = await prepareAssistantAttachments([{
    name: "sequence.faa", type: "text/plain", size: fasta.length, text: async () => fasta
  }]);
  assert.equal(result.fastaType, "protein");
  assert.equal(result.hasFasta, true);
});


test("FASTA above the existing private Worker validation limit remains local", async () => {
  const fasta = ">sample_1\n" + "A".repeat(70000);
  const result = await prepareAssistantAttachments([{
    name: "large.fasta", type: "text/plain", size: fasta.length, text: async () => fasta
  }]);
  assert.equal(result.hasFasta, false);
  assert.equal(result.metadata[0].status, "fasta_too_large_local");
  assert.doesNotMatch(result.promptText, /A{100}/);
  assert.match(result.promptText, /ATTACHMENT CONTENT NOT PROVIDED/);
  assert.match(result.warnings.join(" "), /65,536 characters/);
});
