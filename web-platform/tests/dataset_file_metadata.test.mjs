import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { MAX_LOCAL_METADATA_HASH_BYTES, datasetFormatFromFilename, describeLocalDatasetFile } from "../public/js/dataset-file-metadata.js";
function file(name, bytes) {
  const value = Buffer.from(bytes);
  return { name, size: value.byteLength, async arrayBuffer() { return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength); } };
}
test("local metadata helper computes genuine SHA-256 from local file bytes", async () => {
  assert.deepEqual(await describeLocalDatasetFile(file("sample.fasta", "abc"), { cryptoObject: webcrypto }), {
    filename: "sample.fasta", size_bytes: 3,
    sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", file_format: "fasta"
  });
});
test("file format recognizes common bioinformatics extensions including gzip", () => {
  assert.equal(datasetFormatFromFilename("reads.fastq.gz"), "fastq.gz");
  assert.equal(datasetFormatFromFilename("assembly.fna"), "fasta");
  assert.equal(datasetFormatFromFilename("alignments.sam"), "sam");
  assert.equal(datasetFormatFromFilename("variants.vcf.gz"), "vcf");
  assert.equal(datasetFormatFromFilename("metadata.tsv"), "tsv");
  assert.equal(datasetFormatFromFilename("notes.unknown"), "unknown");
  assert.equal(datasetFormatFromFilename("dataset"), "unknown");
});
test("large files are rejected before browser memory is allocated", async () => {
  let read = false;
  const input = { name: "large.fastq", size: MAX_LOCAL_METADATA_HASH_BYTES + 1, async arrayBuffer() { read = true; return new ArrayBuffer(0); } };
  await assert.rejects(() => describeLocalDatasetFile(input, { cryptoObject: webcrypto }), /in-browser hashing limit/i);
  assert.equal(read, false);
});
test("empty, unsafe and unsupported file inputs fail closed", async () => {
  await assert.rejects(() => describeLocalDatasetFile(file("empty.fasta", ""), { cryptoObject: webcrypto }), /at least one byte/);
  await assert.rejects(() => describeLocalDatasetFile(file("../reads.fasta", "x"), { cryptoObject: webcrypto }), /path separators/);
  await assert.rejects(() => describeLocalDatasetFile(file("reads.fasta", "x"), { cryptoObject: null }), /Web Crypto SHA-256 is unavailable/);
  await assert.rejects(() => describeLocalDatasetFile(null), /Choose a local file/);
});
