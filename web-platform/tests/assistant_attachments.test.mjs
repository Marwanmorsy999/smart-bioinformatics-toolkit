import test from "node:test";
import assert from "node:assert/strict";
import { classifyAssistantFile, prepareAssistantAttachments, ASSISTANT_ATTACHMENT_LIMITS } from "../public/js/assistant-attachments.js";
import { extractPdfTextFromBuffer } from "../public/js/assistant-pdf.js";

function textPdfFixture(body = "PDF text extraction works.") {
  const stream = "BT /F1 12 Tf 72 720 Td (" + body + ") Tj ET";
  const objects = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj",
    "4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >> endobj",
    "5 0 obj << /Length " + stream.length + " >> stream\n" + stream + "\nendstream\nendobj"
  ];
  return new TextEncoder().encode("%PDF-1.4\n" + objects.join("\n") + "\ntrailer << /Root 1 0 R >>\n%%EOF");
}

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

test("extracts ordinary text and selectable PDF text while keeping raw FASTQ local", async () => {
  const files = [
    { name: "notes.txt", type: "text/plain", size: 22, text: async () => "A short research note." },
    { name: "reads.fastq", type: "application/octet-stream", size: 40, text: async () => "@read\nACGT\n+\n!!!!" },
    { name: "paper.pdf", type: "application/pdf", size: 100, arrayBuffer: async () => textPdfFixture().buffer }
  ];
  const result = await prepareAssistantAttachments(files);
  assert.match(result.promptText, /A short research note/);
  assert.doesNotMatch(result.promptText, /ACGT/);
  assert.match(result.promptText, /PDF text extraction works/);
  assert.deepEqual(result.metadata.map((item) => item.status), ["text_extracted", "local_private_data", "text_extracted"]);
  assert.equal(result.warnings.length, 1);
});


function unicodePdfFixture() {
  const stream = "BT /F1 12 Tf <0102> Tj ET";
  const cmap = [
    "begincmap",
    "1 begincodespacerange",
    "<00> <FF>",
    "endcodespacerange",
    "2 beginbfchar",
    "<01> <0041>",
    "<02> <03B2>",
    "endbfchar",
    "endcmap"
  ].join("\\n");
  const objects = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj",
    "4 0 obj << /Type /Font /Subtype /Type0 /BaseFont /Test /ToUnicode 6 0 R >> endobj",
    "5 0 obj << /Length " + stream.length + " >> stream\\n" + stream + "\\nendstream\\nendobj",
    "6 0 obj << /Length " + cmap.length + " >> stream\\n" + cmap + "\\nendstream\\nendobj"
  ];
  return new TextEncoder().encode("%PDF-1.4\\n" + objects.join("\\n") + "\\ntrailer << /Root 1 0 R >>\\n%%EOF");
}

async function compressedTextPdfFixture() {
  const content = new TextEncoder().encode("BT /F1 12 Tf (Compressed PDF text works.) Tj ET");
  const compressedStream = new Blob([content]).stream().pipeThrough(new CompressionStream("deflate"));
  const compressed = new Uint8Array(await new Response(compressedStream).arrayBuffer());
  const prefix = [
    "%PDF-1.4",
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj",
    "4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
    "5 0 obj << /Length " + compressed.length + " /Filter /FlateDecode >> stream"
  ].join("\n") + "\n";
  const suffix = "\nendstream\nendobj\ntrailer << /Root 1 0 R >>\n%%EOF";
  const before = new TextEncoder().encode(prefix);
  const after = new TextEncoder().encode(suffix);
  const pdf = new Uint8Array(before.length + compressed.length + after.length);
  pdf.set(before, 0);
  pdf.set(compressed, before.length);
  pdf.set(after, before.length + compressed.length);
  return pdf;
}

test("extracts selectable PDF text from the local file buffer", async () => {
  const text = await extractPdfTextFromBuffer(textPdfFixture());
  assert.equal(text, "PDF text extraction works.");
});

test("inflates Flate-compressed PDF content streams before extracting text", async () => {
  const text = await extractPdfTextFromBuffer(await compressedTextPdfFixture());
  assert.equal(text, "Compressed PDF text works.");
});

test("decodes PDF Type0 font text through its ToUnicode character map", async () => {
  const text = await extractPdfTextFromBuffer(unicodePdfFixture());
  assert.equal(text, "Aβ");
});

test("keeps scanned or unsupported PDFs local and explains why extraction was unavailable", async () => {
  const result = await prepareAssistantAttachments([{
    name: "scanned.pdf", type: "application/pdf", size: 20,
    arrayBuffer: async () => new TextEncoder().encode("%PDF-1.4\ntrailer << /Root 1 0 R >>\n%%EOF").buffer
  }]);
  assert.equal(result.metadata[0].status, "pdf_no_text");
  assert.match(result.warnings.join(" "), /No selectable text was found/);
  assert.match(result.promptText, /ATTACHMENT CONTENT NOT PROVIDED/);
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
