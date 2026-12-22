import { extractPdfText } from "./assistant-pdf.js?v=assistant-pdf-20261221-1";
import { profilePrivateBioFile } from "./assistant-bio-files.js?v=assistant-bio-files-20261221-1";

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const OFFICE_TYPES = new Set([
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation"
]);
const TEXT_EXTENSIONS = new Set([
  "txt", "text", "md", "markdown", "csv", "tsv", "json", "xml", "yaml", "yml", "log",
  "fa", "fasta", "fas", "fna", "ffn", "faa", "frn", "gb", "gbk", "genbank",
  "gff", "gff3", "gtf", "bed", "pdb", "ent", "cif", "mmcif", "aln", "clustal",
  "phy", "phylip", "nwk", "newick", "tree", "sto", "stockholm", "hmm", "html", "htm", "rtf",
  "js", "jsx", "mjs", "cjs", "ts", "tsx", "py", "r", "sql", "sh", "bash", "ps1", "bat",
  "ipynb", "toml", "ini", "cfg", "conf", "properties", "env", "mdx", "rst", "tex", "dockerfile", "makefile"
]);
const PRIVATE_BIO_EXTENSIONS = new Set(["fastq", "fq", "fastq.gz", "fq.gz", "vcf", "sam", "bam", "cram", "bcf", "gb", "gbk", "genbank"]);
const PROFILEABLE_PRIVATE_BIO_EXTENSIONS = new Set(["fastq", "fq", "fastq.gz", "fq.gz", "vcf", "sam", "gb", "gbk", "genbank"]);
const MAX_FILES = 8;
const MAX_IMAGE_FILES = 4;
const MAX_IMAGE_BYTES = 2.5 * 1024 * 1024;
const MAX_IMAGE_TOTAL_BYTES = 6 * 1024 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_CHARS = 220000;

function extensionOf(name) {
  if (typeof name !== "string") return "";
  const lower = name.toLowerCase();
  if (lower.endsWith(".fastq.gz")) return "fastq.gz";
  if (lower.endsWith(".fq.gz")) return "fq.gz";
  const match = /\.([a-z0-9]+)$/i.exec(name);
  return match ? match[1].toLowerCase() : "";
}

export function classifyAssistantFile(file) {
  if (!file || typeof file !== "object") return "unsupported";
  const type = String(file.type || "").toLowerCase();
  const ext = extensionOf(file.name);
  if (IMAGE_TYPES.has(type) || (!type && ["png", "jpg", "jpeg", "webp", "gif"].includes(ext))) return "image";
  if (OFFICE_TYPES.has(type) || ["docx", "xlsx", "pptx"].includes(ext)) return "office";
  if (PRIVATE_BIO_EXTENSIONS.has(ext)) return "private-bio";
  if (type.startsWith("text/") || TEXT_EXTENSIONS.has(ext)
      || ["application/json", "application/xml", "application/x-pdb", "application/javascript",
        "text/javascript", "application/x-python", "application/sql", "application/yaml",
        "application/x-ndjson"].includes(type)
      || ["dockerfile", "makefile"].includes(String(file.name || "").toLowerCase())) return "text";
  if (type === "application/pdf" || ext === "pdf") return "pdf";
  return "local-only";
}

function readDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read " + file.name + "."));
    reader.onload = () => typeof reader.result === "string"
      ? resolve(reader.result) : reject(new Error("Could not read " + file.name + "."));
    reader.readAsDataURL(file);
  });
}

function findZipEntries(buffer) {
  const view = new DataView(buffer);
  const minimum = Math.max(0, view.byteLength - 65557);
  let eocd = -1;
  for (let offset = view.byteLength - 22; offset >= minimum; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) { eocd = offset; break; }
  }
  if (eocd < 0) throw new Error("The office document is not a readable ZIP container.");
  const count = view.getUint16(eocd + 10, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  if (count > 1200 || centralOffset > view.byteLength) throw new Error("The office document structure is outside supported bounds.");
  const decoder = new TextDecoder();
  const entries = new Map();
  let offset = centralOffset;
  for (let i = 0; i < count; i += 1) {
    if (offset + 46 > view.byteLength || view.getUint32(offset, true) !== 0x02014b50) {
      throw new Error("The office document contains an invalid ZIP directory.");
    }
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    if ([compressedSize, uncompressedSize, localOffset].includes(0xffffffff)) {
      throw new Error("ZIP64 office documents are not supported by this in-browser reader.");
    }
    const nameStart = offset + 46;
    const name = decoder.decode(new Uint8Array(buffer, nameStart, nameLength));
    if (uncompressedSize > 2 * 1024 * 1024) throw new Error("An extracted office document part exceeds the 2 MB safety limit.");
    entries.set(name, { method, compressedSize, uncompressedSize, localOffset });
    offset = nameStart + nameLength + extraLength + commentLength;
  }
  return { view, entries };
}

async function extractZipEntry(buffer, archive, name) {
  const entry = archive.entries.get(name);
  if (!entry) return null;
  const view = archive.view;
  const local = entry.localOffset;
  if (local + 30 > view.byteLength || view.getUint32(local, true) !== 0x04034b50) {
    throw new Error("An office document part has an invalid local header.");
  }
  const fileNameLength = view.getUint16(local + 26, true);
  const extraLength = view.getUint16(local + 28, true);
  const start = local + 30 + fileNameLength + extraLength;
  const end = start + entry.compressedSize;
  if (end > view.byteLength) throw new Error("An office document part extends beyond the file.");
  const compressed = new Uint8Array(buffer, start, entry.compressedSize);
  if (entry.method === 0) return compressed.slice();
  if (entry.method !== 8 || typeof DecompressionStream !== "function") {
    throw new Error("This browser cannot decompress this office document format.");
  }
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks = [];
  let outputBytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      outputBytes += value.byteLength;
      if (outputBytes > 2 * 1024 * 1024) {
        await reader.cancel();
        throw new Error("An extracted office document part exceeds the 2 MB safety limit.");
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* cancelled or closed */ }
  }
  if (outputBytes !== entry.uncompressedSize) {
    throw new Error("An extracted office document part failed its size check.");
  }
  const output = new Uint8Array(outputBytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function xmlDocument(bytes, name) {
  const xml = new DOMParser().parseFromString(new TextDecoder().decode(bytes), "application/xml");
  if (xml.querySelector("parsererror")) throw new Error(name + " contains malformed document XML.");
  return xml;
}

function descendantsText(node, localName = "t") {
  return [...node.getElementsByTagNameNS("*", localName)].map((item) => item.textContent || "").join("");
}

async function extractOfficeText(file) {
  const buffer = await file.arrayBuffer();
  if (buffer.byteLength > MAX_FILE_BYTES) throw new Error(file.name + " exceeds the 8 MB office-document limit.");
  const archive = findZipEntries(buffer);
  let output = "";
  let totalExtractedBytes = 0;
  const checkedPart = (bytes) => {
    if (!bytes) return null;
    totalExtractedBytes += bytes.byteLength;
    if (totalExtractedBytes > 8 * 1024 * 1024) {
      throw new Error("Extracted office document text exceeds the 8 MB safety limit.");
    }
    return bytes;
  };
  if (extensionOf(file.name) === "docx") {
    const part = checkedPart(await extractZipEntry(buffer, archive, "word/document.xml"));
    if (!part) throw new Error("The DOCX file has no main document body.");
    const xml = xmlDocument(part, file.name);
    output = [...xml.getElementsByTagNameNS("*", "p")].map((p) => descendantsText(p)).filter(Boolean).join("\n");
  } else if (extensionOf(file.name) === "pptx") {
    const slides = [...archive.entries.keys()].filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
      .sort((a, b) => Number(/slide(\d+)/i.exec(a)?.[1]) - Number(/slide(\d+)/i.exec(b)?.[1]));
    const parts = [];
    for (const slide of slides.slice(0, 80)) {
      const bytes = checkedPart(await extractZipEntry(buffer, archive, slide));
      if (bytes) {
        const xml = xmlDocument(bytes, file.name);
        const content = [...xml.getElementsByTagNameNS("*", "p")].map((p) => descendantsText(p)).filter(Boolean).join("\n");
        if (content) parts.push(content);
      }
    }
    output = parts.join("\n\n");
  } else {
    const sharedBytes = await extractZipEntry(buffer, archive, "xl/sharedStrings.xml");
    const shared = sharedBytes
      ? [...xmlDocument(sharedBytes, file.name).getElementsByTagNameNS("*", "si")].map((si) => descendantsText(si))
      : [];
    const sheets = [...archive.entries.keys()].filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name))
      .sort((a, b) => Number(/sheet(\d+)/i.exec(a)?.[1]) - Number(/sheet(\d+)/i.exec(b)?.[1]));
    const sections = [];
    for (const sheet of sheets.slice(0, 30)) {
      const bytes = checkedPart(await extractZipEntry(buffer, archive, sheet));
      if (!bytes) continue;
      const xml = xmlDocument(bytes, file.name);
      const rows = [...xml.getElementsByTagNameNS("*", "row")].map((row) => {
        const values = [...row.getElementsByTagNameNS("*", "c")].map((cell) => {
          const value = cell.getElementsByTagNameNS("*", "v")[0]?.textContent ?? "";
          const type = cell.getAttribute("t");
          if (type === "s") return shared[Number(value)] ?? "";
          if (type === "inlineStr") return descendantsText(cell.getElementsByTagNameNS("*", "is")[0] ?? cell);
          return value;
        });
        return values.join("\t");
      }).filter((line) => line.trim());
      if (rows.length) sections.push(sheet + "\n" + rows.join("\n"));
    }
    output = sections.join("\n\n");
  }
  const cleaned = output.replace(/\u0000/g, "").trim();
  if (!cleaned) throw new Error(file.name + " contains no extractable text.");
  return cleaned;
}

export async function prepareAssistantAttachments(files) {
  const selected = [...(files ?? [])];
  if (selected.length > MAX_FILES) throw new Error("Attach up to " + MAX_FILES + " files per message.");
  const images = [];
  const metadata = [];
  const textParts = [];
  const fastaParts = [];
  const warnings = [];
  let textChars = 0;
  let imageBytes = 0;
  for (const file of selected) {
    if (!file || typeof file.name !== "string") continue;
    if (file.size > MAX_FILE_BYTES && /\.(?:fastq|fq)(?:\.gz)?$/i.test(file.name)) {
      // Large reads stay on this device; the microbiome run takes them from here.
      metadata.push({ name: file.name, mime_type: file.type || "application/octet-stream", size: file.size, status: "local_private_data" });
      continue;
    }
    if (file.size > MAX_FILE_BYTES) {
      warnings.push(file.name + ": skipped because it exceeds the 8 MB per-file limit.");
      metadata.push({ name: file.name, mime_type: file.type || "application/octet-stream", size: file.size, status: "too_large" });
      continue;
    }
    const kind = classifyAssistantFile(file);
    if (kind === "image") {
      if (!IMAGE_TYPES.has(String(file.type || "").toLowerCase())) {
        warnings.push(file.name + ": image format is not supported; use PNG, JPEG, WebP or GIF.");
        metadata.push({ name: file.name, mime_type: file.type || "", size: file.size, status: "unsupported_image" });
        continue;
      }
      if (file.size > MAX_IMAGE_BYTES || images.length >= MAX_IMAGE_FILES || imageBytes + file.size > MAX_IMAGE_TOTAL_BYTES) {
        warnings.push(file.name + ": skipped because images are limited to four, 2.5 MB each and 6 MB total.");
        metadata.push({ name: file.name, mime_type: file.type, size: file.size, status: "image_limit" });
        continue;
      }
      const dataUrl = await readDataUrl(file);
      images.push({ name: file.name, mime_type: file.type, data_url: dataUrl });
      imageBytes += file.size;
      metadata.push({ name: file.name, mime_type: file.type, size: file.size, status: "sent_as_image" });
      continue;
    }
    if (kind === "private-bio") {
      const extension = extensionOf(file.name);
      if (PROFILEABLE_PRIVATE_BIO_EXTENSIONS.has(extension)) {
        try {
          const summary = await profilePrivateBioFile(file);
          if (textChars + summary.length > MAX_TEXT_CHARS) {
            warnings.push(file.name + ": the local profile was not added because the extracted summaries exceed the chat context limit.");
            metadata.push({ name: file.name, mime_type: file.type || "application/octet-stream", size: file.size, status: "text_limit" });
            continue;
          }
          textChars += summary.length;
          textParts.push("--- BEGIN LOCAL BIOINFORMATICS PROFILE (filename withheld) ---\n"
            + summary + "\n--- END LOCAL BIOINFORMATICS PROFILE ---");
          metadata.push({ name: file.name, mime_type: file.type || "application/octet-stream", size: file.size, status: "private_profiled_local" });
        } catch (error) {
          warnings.push(file.name + ": local profiling was unavailable (" + (error?.message || "unsupported content") + "); raw data stayed in this browser.");
          metadata.push({ name: file.name, mime_type: file.type || "application/octet-stream", size: file.size, status: "local_private_data" });
        }
      } else {
        warnings.push(file.name + ": kept local. This binary bioinformatics format needs a dedicated parser; raw data is not sent to a model.");
        metadata.push({ name: file.name, mime_type: file.type || "application/octet-stream", size: file.size, status: "local_private_data" });
      }
      continue;
    }
    if (kind === "text" || kind === "office" || kind === "pdf") {
      let content = "";
      try {
        content = String(kind === "pdf" ? await extractPdfText(file)
          : kind === "office" ? await extractOfficeText(file) : await file.text()).replace(/\u0000/g, "").trim();
      } catch (error) {
        if (kind !== "pdf") throw error;
        warnings.push(file.name + ": " + (error?.message || "PDF text extraction was not available; the file stayed local."));
        metadata.push({ name: file.name, mime_type: file.type || "application/pdf", size: file.size, status: "pdf_no_text" });
        continue;
      }
      if (!content) {
        warnings.push(file.name + ": no readable text was found.");
        metadata.push({ name: file.name, mime_type: file.type || "text/plain", size: file.size, status: "empty" });
        continue;
      }
      if (textChars + content.length > MAX_TEXT_CHARS) {
        warnings.push(file.name + ": skipped because extracted text would exceed the " + MAX_TEXT_CHARS.toLocaleString() + " character total.");
        metadata.push({ name: file.name, mime_type: file.type || "text/plain", size: file.size, status: "text_limit" });
        continue;
      }
      textChars += content.length;
      const fastaLike = /^\s*>/m.test(content);
      let status = "text_extracted";
      if (fastaLike && content.length <= 65536) {
        fastaParts.push(content.replace(/^\s+/, ""));
        status = "fasta_private_input";
      } else if (fastaLike) {
        warnings.push(file.name + ": FASTA is kept local because private chat validation is limited to 65,536 characters; use the dedicated public workflow page for larger sequences.");
        status = "fasta_too_large_local";
      } else {
        textParts.push("--- BEGIN ATTACHMENT: " + file.name + " ---\n" + content + "\n--- END ATTACHMENT: " + file.name + " ---");
      }
      metadata.push({ name: file.name, mime_type: file.type || "text/plain", size: file.size, status });
      continue;
    }
    const detail = kind === "pdf"
      ? "PDF is kept local; text extraction is not enabled yet. Export pages to text or images for analysis."
      : "This binary file is kept local because its contents are not supported for model input yet.";
    warnings.push(file.name + ": " + detail);
    metadata.push({ name: file.name, mime_type: file.type || "application/octet-stream", size: file.size, status: "local_only" });
  }
  const imageNote = images.length
    ? "\n\nAttached image(s) supplied as visual input: " + images.map((item) => item.name).join(", ") + "."
    : "";
  const localOnly = metadata.filter((item) => !["sent_as_image", "text_extracted", "private_profiled_local"].includes(item.status));
  const availabilityNote = localOnly.length
    ? "\n\nATTACHMENT CONTENT NOT PROVIDED: " + localOnly.map((item) =>
      ["local_private_data", "fasta_private_input", "fasta_too_large_local"].includes(item.status)
        ? "private bioinformatics attachment (" + item.status + ")"
        : item.name + " (" + item.status + ")"
    ).join("; ") + ". Do not infer or summarize the contents of these local-only files."
    : "";
  const extracted = textParts.length ? "\n\nATTACHED FILE CONTENTS\n" + textParts.join("\n\n") : "";
  const fastaText = fastaParts.length
    ? "\n\nFASTA INPUT FILES (the Worker processes these privately; raw sequences must not be sent to a model)\n" + fastaParts.join("\n")
    : "";
  let fastaType = "none";
  if (fastaParts.length) {
    const sequenceRecords = fastaParts.join("\n").split(/^\s*>/m).filter(Boolean).map((record) =>
      record.split(/\r?\n/).slice(1).join("").replace(/\s/g, "")
    );
    const dna = /^[ACGTUNRYKMSWBDHV]+$/i;
    const protein = /^[ACDEFGHIKLMNPQRSTVWYBXZJUO*.-]+$/i;
    if (sequenceRecords.length && sequenceRecords.every((sequence) => sequence && dna.test(sequence))) fastaType = "dna";
    else if (sequenceRecords.length && sequenceRecords.every((sequence) => sequence && protein.test(sequence))) fastaType = "protein";
    else fastaType = "mixed_or_invalid";
  }
  return { images, metadata, warnings, promptText: extracted + imageNote + availabilityNote + fastaText, hasFasta: fastaParts.length > 0, fastaType };
}

export const ASSISTANT_ATTACHMENT_LIMITS = Object.freeze({
  maxFiles: MAX_FILES, maxImageFiles: MAX_IMAGE_FILES, maxImageBytes: MAX_IMAGE_BYTES,
  maxImageTotalBytes: MAX_IMAGE_TOTAL_BYTES, maxFileBytes: MAX_FILE_BYTES, maxTextChars: MAX_TEXT_CHARS
});
