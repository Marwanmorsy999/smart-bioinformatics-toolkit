// Offline: files above the JSON limit travel as gzip bytes, are checked from
// their first part, and reach Galaxy byte for byte.
import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync, gunzipSync } from "node:zlib";
import {
  MAX_UPLOAD_BYTES, microbiomeRequest, microbiomeUpload, prepareFastq, readMicrobiomeUpload
} from "../public/js/microbiome-upload.js";
import { inspectInputs, readMicrobiomeBody, resolveInputs, validationOf } from "../functions/api/ai/workflows/microbiome/engine.js";
import { buildMicrobiomeConsentCanonical } from "../functions/api/ai/workflows/microbiome/microbiome-consent.js";

const URL_RUN = "https://worker.test/run";
const BARCODES = ["AGCTGACTAGTC", "ACACACTATGGC"];
const metadata = { name: "meta.tsv", text: `sample-id\tbarcode-sequence\nS1\t${BARCODES[0]}\nS2\t${BARCODES[1]}\n` };
let seed = 7;
const base = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return "ACGT"[(seed >> 16) & 3]; };
const readsText = (count) => Array.from({ length: count }, (_, i) => `@r${i}\n${Array.from({ length: 120 }, base).join("")}\n+\n${"I".repeat(120)}\n`).join("");
const barcodesText = (count) => Array.from({ length: count }, (_, i) => `@r${i}\n${BARCODES[i % 2]}\n+\n${"I".repeat(12)}\n`).join("");

test("small files stay JSON, large ones become gzip bytes, and the bytes arrive unchanged", async () => {
  const small = await microbiomeUpload({ reads: await prepareFastq("r.fastq", new TextEncoder().encode(readsText(4))),
    barcodes: await prepareFastq("b.fastq.gz", gzipSync(barcodesText(4))), metadata }, "x");
  assert.equal(microbiomeRequest(small).headers["Content-Type"], "application/json");
  assert.equal(small.barcodes_text, barcodesText(4));

  const text = readsText(3000);
  const original = new Uint8Array(gzipSync(text));
  const plain = await prepareFastq("r.fastq", new TextEncoder().encode(text));
  const zipped = await prepareFastq("r.fastq.gz", original);
  assert.equal(gunzipSync(plain.bytes).toString(), text);
  assert.deepEqual(zipped.bytes, original);

  const payload = await microbiomeUpload({ reads: zipped, barcodes: await prepareFastq("b.fastq", new TextEncoder().encode(barcodesText(3000))), metadata }, "x");
  const request = () => new Request(URL_RUN, microbiomeRequest(payload, { approval: true, consent_id: "c1" }));
  const { payload: received, error } = await readMicrobiomeBody(request());
  assert.equal(error, null);
  assert.equal(received.approval, true);
  assert.equal(received.consent_id, "c1");
  assert.deepEqual(new Uint8Array(received.reads_bytes), original);

  const resolved = await resolveInputs(received, {});
  const inspection = inspectInputs(resolved);
  assert.equal(resolved.mode, "upload");
  assert.equal(validationOf(inspection).status, "pass");
  // Counts are never claimed from the part that was read.
  assert.equal(validationOf(inspection).reads, null);
  assert.ok(inspection.reads.record_count > 100 && inspection.reads.record_count < 3000);

  // Consent is bound to the exact bytes: one changed byte breaks it.
  const env = { GALAXY_BASE_URL: "https://galaxy.test" };
  const first = await buildMicrobiomeConsentCanonical(resolved, env);
  const changed = original.slice(); changed[changed.length - 9] ^= 1;
  const second = await buildMicrobiomeConsentCanonical({ ...resolved, reads_bytes: changed }, env);
  assert.notEqual(first.fingerprint, second.fingerprint);
  assert.equal(first.canonical.reads_bytes, original.length);
});

test("block-compressed gzip is accepted and wrong uploads are refused", async () => {
  const blocks = Buffer.concat([gzipSync(readsText(900)), gzipSync(readsText(900))]);
  const resolved = await resolveInputs({ reads_bytes: new Uint8Array(blocks), barcodes_bytes: new Uint8Array(gzipSync(barcodesText(900))),
    metadata_text: metadata.text }, {});
  assert.equal(validationOf(inspectInputs(resolved)).status, "pass");
  await assert.rejects(resolveInputs({ reads_bytes: new Uint8Array([0x1f, 0x8b, 1, 2, 3]), barcodes_bytes: new Uint8Array(gzipSync("x")), metadata_text: "a" }, {}),
    (error) => error.status === 400);

  const good = await new Response(microbiomeRequest({ reads_bytes: new Uint8Array(gzipSync("r")), barcodes_bytes: new Uint8Array(gzipSync("b")), metadata_text: "m" }).body).arrayBuffer();
  const send = (body, headers = {}) => readMicrobiomeUpload(new Request(URL_RUN, { method: "POST", headers, body }));
  assert.equal((await send(good)).error, null);
  assert.match((await send(good.slice(0, -1))).error, /incomplete/);
  assert.match((await send(new Uint8Array([255, 255, 255, 255, 1]))).error, /header is invalid/);
  assert.match((await readMicrobiomeUpload({ headers: new Headers({ "Content-Length": String(MAX_UPLOAD_BYTES * 2) }) })).error, /larger than the 32 MB/);
  const plain = microbiomeRequest({ reads_bytes: new TextEncoder().encode("plain"), barcodes_bytes: new TextEncoder().encode("plain"), metadata_text: "m" });
  assert.match((await send(plain.body)).error, /gzip/);
  // A JSON request can never pass itself off as file bytes.
  await assert.rejects(resolveInputs({ reads_bytes: { 0: 31, 1: 139 }, barcodes_bytes: {} }, {}), (error) => error.code === "missing_inputs");
  await assert.rejects(microbiomeUpload({ reads: { name: "r", text: "", bytes: new Uint8Array(MAX_UPLOAD_BYTES) },
    barcodes: { name: "b", text: "", bytes: new Uint8Array(1) }, metadata }, "x"), /up to 32 MB.*Nothing was sent/);
});
