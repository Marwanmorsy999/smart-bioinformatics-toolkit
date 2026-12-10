// Browser-only metadata extraction for the metadata-only project registry.
// The selected File is read locally to calculate metadata. Its bytes are never
// uploaded, persisted or returned by this module.
export const MAX_LOCAL_METADATA_HASH_BYTES = 128 * 1024 * 1024;
const FORMAT_RULES = Object.freeze([
  [/\.(?:fasta|fa|fna|ffn|frn|faa)\.gz$/i, "fasta.gz"],
  [/\.(?:fastq|fq)\.gz$/i, "fastq.gz"],
  [/\.(?:fasta|fa|fna|ffn|frn|faa)$/i, "fasta"],
  [/\.(?:fastq|fq)$/i, "fastq"],
  [/\.sam$/i, "sam"], [/\.bam$/i, "bam"], [/\.vcf(?:\.gz)?$/i, "vcf"],
  [/\.tsv$/i, "tsv"], [/\.csv$/i, "csv"], [/\.(?:gb|gbk|gbff)$/i, "genbank"], [/\.txt$/i, "txt"]
]);
export function datasetFormatFromFilename(filename) {
  const name = typeof filename === "string" ? filename.trim() : "";
  const match = FORMAT_RULES.find(([pattern]) => pattern.test(name));
  if (match) return match[1];
  const extension = name.match(/\.([a-z0-9]{1,12})$/i)?.[1];
  return extension ? extension.toLowerCase() : "unknown";
}
export async function describeLocalDatasetFile(file, {
  cryptoObject = globalThis.crypto, maxBytes = MAX_LOCAL_METADATA_HASH_BYTES
} = {}) {
  if (!file || typeof file.name !== "string" || !file.name.trim()) throw new Error("Choose a local file with a filename.");
  if (/[\\/]/.test(file.name)) throw new Error("The selected filename must not contain path separators.");
  if (!Number.isSafeInteger(file.size) || file.size <= 0) throw new Error("The selected file must contain at least one byte.");
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error("The local hashing limit is invalid.");
  if (file.size > maxBytes) {
    const limitMiB = Math.floor(maxBytes / (1024 * 1024));
    throw new Error(`This file exceeds the ${limitMiB} MiB in-browser hashing limit. Enter its SHA-256 manually; the file was not uploaded.`);
  }
  if (typeof file.arrayBuffer !== "function") throw new Error("This browser cannot read the selected file locally.");
  if (typeof cryptoObject?.subtle?.digest !== "function") {
    throw new Error("Web Crypto SHA-256 is unavailable in this browser. Enter the SHA-256 manually; no file was uploaded.");
  }
  const bytes = await file.arrayBuffer();
  if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== file.size) {
    throw new Error("The selected file could not be read consistently. No metadata was registered.");
  }
  const digest = await cryptoObject.subtle.digest("SHA-256", bytes);
  const sha256 = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return Object.freeze({ filename: file.name, size_bytes: file.size, sha256, file_format: datasetFormatFromFilename(file.name) });
}
