// One wire format for sending FASTQ files to the microbiome routes, shared by
// the pages and the Worker. Small inputs go as readable JSON. Larger ones go
// as gzip bytes behind a short JSON header, so the Worker passes the files on
// without decompressing them:
//   [4-byte header length][header JSON][reads.gz][barcodes.gz]

export const UPLOAD_TYPE = "application/x-microbiome-files";
export const MAX_JSON_CHARS = 128 * 1024;
// The Worker keeps both files in memory while it checks and forwards them.
export const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;
export const MAX_METADATA_CHARS = 256 * 1024;
const MAX_HEADER_BYTES = 1024 * 1024;

const isGzip = (bytes) => bytes[0] === 0x1f && bytes[1] === 0x8b;

/** Read up to `maxChars` of a FASTQ; `complete` says whether that is all. */
async function readStart(bytes, maxChars) {
  let stream = new Blob([bytes]).stream();
  if (isGzip(bytes)) stream = stream.pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  try {
    while (text.length <= maxChars) {
      const { done, value } = await reader.read();
      if (done) return { text, complete: true };
      text += value;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return { text: text.slice(0, maxChars), complete: false };
}

/** A FASTQ as { name, text } when small, else { name, text: its start, bytes }. */
export async function prepareFastq(name, input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const start = await readStart(bytes, MAX_JSON_CHARS);
  if (start.complete) return { name, text: start.text, complete: true };
  const gzip = isGzip(bytes) ? bytes : new Uint8Array(await new Response(
    new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
  return { name, text: start.text, complete: false, bytes: gzip };
}

async function gzipOf(file) {
  if (file.bytes) return file.bytes;
  return new Uint8Array(await new Response(
    new Blob([file.text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
}

/** The request payload for two prepared FASTQ files and a metadata file. */
export async function microbiomeUpload({ reads, barcodes, metadata }, objective) {
  const common = { metadata_text: metadata.text, reads_filename: reads.name, barcodes_filename: barcodes.name,
    metadata_filename: metadata.name, objective };
  const small = { reads_text: reads.text, barcodes_text: barcodes.text, ...common };
  // Room is left for the approval fields that the run request adds.
  if (!reads.bytes && !barcodes.bytes && JSON.stringify(small).length <= MAX_JSON_CHARS - 1024) return small;
  if (metadata.text.length > MAX_METADATA_CHARS) {
    throw new Error(`The metadata table is larger than ${MAX_METADATA_CHARS / 1024} KB. Nothing was sent.`);
  }
  const payload = { reads_bytes: await gzipOf(reads), barcodes_bytes: await gzipOf(barcodes), ...common };
  const size = payload.reads_bytes.length + payload.barcodes_bytes.length;
  if (size > MAX_UPLOAD_BYTES) {
    throw new Error(`These files are ${Math.ceil(size / 1024 / 1024)} MB compressed; one run accepts up to `
      + `${MAX_UPLOAD_BYTES / 1024 / 1024} MB. Nothing was sent.`);
  }
  return payload;
}

/** fetch() options for a payload, with extra fields such as the approval. */
export function microbiomeRequest(payload, extra = {}) {
  if (!payload.reads_bytes) {
    return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...payload, ...extra }) };
  }
  const { reads_bytes: reads, barcodes_bytes: barcodes, ...rest } = payload;
  const header = new TextEncoder().encode(JSON.stringify({ ...rest, ...extra,
    reads_length: reads.length, barcodes_length: barcodes.length }));
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, header.length);
  return { method: "POST", headers: { "Content-Type": UPLOAD_TYPE }, body: new Blob([length, header, reads, barcodes]) };
}

/** Worker side: the payload of an upload request, or a reason it was refused. */
export async function readMicrobiomeUpload(request) {
  const refuse = (error) => ({ payload: null, error });
  const tooLarge = `The files are larger than the ${MAX_UPLOAD_BYTES / 1024 / 1024} MB limit for one run.`;
  const limit = MAX_UPLOAD_BYTES + MAX_HEADER_BYTES + 4;
  if (Number(request.headers.get("Content-Length")) > limit) return refuse(tooLarge);
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > limit) return refuse(tooLarge);
  if (bytes.length < 4) return refuse("The upload is incomplete.");
  const headerLength = new DataView(bytes.buffer).getUint32(0);
  if (headerLength > MAX_HEADER_BYTES || 4 + headerLength > bytes.length) return refuse("The upload header is invalid.");
  let header;
  try { header = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + headerLength))); } catch { header = null; }
  if (!header || typeof header !== "object" || Array.isArray(header)) return refuse("The upload header is invalid.");
  const { reads_length: readsLength, barcodes_length: barcodesLength, ...payload } = header;
  const at = 4 + headerLength;
  if (![readsLength, barcodesLength].every((value) => Number.isInteger(value) && value > 0)
      || at + readsLength + barcodesLength !== bytes.length) return refuse("The upload is incomplete.");
  if (readsLength + barcodesLength > MAX_UPLOAD_BYTES) return refuse(tooLarge);
  if (String(payload.metadata_text ?? "").length > MAX_METADATA_CHARS) {
    return refuse(`The metadata table is larger than ${MAX_METADATA_CHARS / 1024} KB.`);
  }
  payload.reads_bytes = bytes.subarray(at, at + readsLength);
  payload.barcodes_bytes = bytes.subarray(at + readsLength);
  if (!isGzip(payload.reads_bytes) || !isGzip(payload.barcodes_bytes)) return refuse("The uploaded FASTQ files must be gzip-compressed.");
  delete payload.public_dataset;
  return { payload, error: null };
}
