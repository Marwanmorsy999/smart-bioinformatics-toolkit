const MAX_DECOMPRESSED_FASTQ_BYTES = 32 * 1024 * 1024;

function summarizeFastq(text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let index = 0;
  let reads = 0;
  let totalBases = 0;
  let minLength = Infinity;
  let maxLength = 0;
  let qualityTotal = 0;
  let qualityBases = 0;
  let q20 = 0;
  let q30 = 0;
  const bases = { A: 0, C: 0, G: 0, T: 0, U: 0, N: 0, ambiguous: 0 };

  while (index < lines.length) {
    while (index < lines.length && !lines[index].trim()) index += 1;
    if (index >= lines.length) break;
    if (!lines[index].startsWith("@")) throw new Error("FASTQ record " + (reads + 1) + " has no @ header.");
    index += 1;
    let sequence = "";
    while (index < lines.length && !lines[index].startsWith("+")) {
      sequence += lines[index].trim();
      index += 1;
    }
    if (index >= lines.length || !lines[index].startsWith("+") || !sequence.length) {
      throw new Error("FASTQ record " + (reads + 1) + " has no separator or sequence.");
    }
    index += 1;
    let quality = "";
    while (index < lines.length && quality.length < sequence.length) {
      quality += lines[index];
      index += 1;
    }
    if (quality.length !== sequence.length) {
      throw new Error("FASTQ record " + (reads + 1) + " has a quality string that does not match its sequence length.");
    }
    reads += 1;
    totalBases += sequence.length;
    minLength = Math.min(minLength, sequence.length);
    maxLength = Math.max(maxLength, sequence.length);
    for (const base of sequence.toUpperCase()) {
      if (Object.hasOwn(bases, base) && base !== "ambiguous") bases[base] += 1;
      else if ("RYSWKMBDHV".includes(base)) bases.ambiguous += 1;
      else throw new Error("FASTQ sequence contains an unsupported character.");
    }
    for (let position = 0; position < quality.length; position += 1) {
      const score = quality.charCodeAt(position) - 33;
      if (score < 0 || score > 93) throw new Error("FASTQ quality contains a character outside Phred+33 encoding.");
      qualityTotal += score;
      qualityBases += 1;
      if (score >= 20) q20 += 1;
      if (score >= 30) q30 += 1;
    }
  }
  if (!reads) throw new Error("No FASTQ records were found.");
  const averageLength = totalBases / reads;
  const meanQuality = qualityTotal / qualityBases;
  const pct = (count) => (100 * count / qualityBases).toFixed(2);
  return [
    "Local FASTQ profile (computed in this browser; raw reads and quality strings were not sent to the assistant):",
    "Reads: " + reads,
    "Total bases: " + totalBases,
    "Read length: min " + minLength + ", mean " + averageLength.toFixed(2) + ", max " + maxLength,
    "Base counts: A " + bases.A + ", C " + bases.C + ", G " + bases.G + ", T " + bases.T + ", U " + bases.U
      + ", N " + bases.N + ", other IUPAC ambiguity codes " + bases.ambiguous,
    "Mean Phred+33 quality: " + meanQuality.toFixed(2),
    "Bases with Q20 or higher: " + pct(q20) + "%",
    "Bases with Q30 or higher: " + pct(q30) + "%",
    "Scope: input-format and read-quality profile only; no trimming, alignment, mapping or taxonomic identification was run."
  ].join("\n");
}

function summarizeVcf(text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const header = lines.find((line) => line.startsWith("#CHROM\t"));
  if (!header) throw new Error("VCF has no #CHROM header line.");
  const columns = header.split("\t");
  if (columns.length < 8) throw new Error("VCF header has fewer than the eight required fixed columns.");
  let records = 0;
  let snps = 0;
  let indels = 0;
  let multiallelic = 0;
  let filtered = 0;
  let pass = 0;
  let qualTotal = 0;
  let qualCount = 0;
  const contigs = new Set();
  const version = /^##fileformat=(.+)$/m.exec(text)?.[1] ?? "not declared";
  for (const line of lines) {
    if (!line || line.startsWith("#")) continue;
    const fields = line.split("\t");
    if (fields.length < 8) throw new Error("VCF data row has fewer than eight columns.");
    const ref = fields[3];
    const alts = fields[4].split(",").filter((alt) => alt !== ".");
    records += 1;
    if (contigs.size < 10000) contigs.add(fields[0]);
    if (alts.length > 1) multiallelic += 1;
    if (alts.length && ref.length === 1 && alts.every((alt) => alt.length === 1)) snps += 1;
    if (alts.some((alt) => alt.length !== ref.length)) indels += 1;
    if (fields[6] === "PASS" || fields[6] === ".") pass += 1;
    else filtered += 1;
    if (fields[5] !== ".") {
      const quality = Number(fields[5]);
      if (Number.isFinite(quality)) { qualTotal += quality; qualCount += 1; }
    }
  }
  if (!records) throw new Error("VCF contains no variant records.");
  return [
    "Local VCF profile (computed in this browser; variant rows and genotype values were not sent to the assistant):",
    "Format: " + version,
    "Variant records: " + records,
    "Distinct contigs observed: " + contigs.size,
    "Sample columns: " + Math.max(0, columns.length - 9) + " (sample names withheld)",
    "Single-base SNP records: " + snps,
    "Records with an indel alternate allele: " + indels,
    "Multiallelic records: " + multiallelic,
    "PASS or unfiltered records: " + pass,
    "Filtered records: " + filtered,
    "Mean QUAL among numeric values: " + (qualCount ? (qualTotal / qualCount).toFixed(2) : "not reported"),
    "Scope: file-level profile only; no variant annotation, clinical interpretation or genotype association was run."
  ].join("\n");
}

function summarizeSam(text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let alignments = 0;
  let mapped = 0;
  let unmapped = 0;
  let secondary = 0;
  let supplementary = 0;
  let duplicate = 0;
  let qcFail = 0;
  let mapqTotal = 0;
  let mapqCount = 0;
  let totalLength = 0;
  let minLength = Infinity;
  let maxLength = 0;
  let referenceCount = 0;
  let readLengthCount = 0;
  const cigarCounts = Object.create(null);
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("@SQ")) {
      referenceCount += 1;
      continue;
    }
    if (line.startsWith("@")) continue;
    const fields = line.split("\t");
    if (fields.length < 11) throw new Error("SAM alignment row has fewer than eleven required columns.");
    const flag = Number(fields[1]);
    const mapq = Number(fields[4]);
    if (!Number.isInteger(flag) || flag < 0 || !Number.isFinite(mapq)) {
      throw new Error("SAM alignment row has an invalid FLAG or MAPQ value.");
    }
    alignments += 1;
    if (flag & 0x4) unmapped += 1;
    else {
      mapped += 1;
      mapqTotal += mapq;
      mapqCount += 1;
    }
    if (flag & 0x100) secondary += 1;
    if (flag & 0x800) supplementary += 1;
    if (flag & 0x400) duplicate += 1;
    if (flag & 0x200) qcFail += 1;
    const sequence = fields[9];
    if (sequence !== "*") {
      totalLength += sequence.length;
      minLength = Math.min(minLength, sequence.length);
      maxLength = Math.max(maxLength, sequence.length);
      readLengthCount += 1;
    }
    for (const match of fields[5].matchAll(/(\d+)([MIDNSHP=X])/g)) {
      const operation = match[2];
      cigarCounts[operation] = (cigarCounts[operation] ?? 0) + Number(match[1]);
    }
  }
  if (!alignments) throw new Error("SAM contains no alignment records.");
  const cigarSummary = Object.entries(cigarCounts).map(([key, value]) => key + ":" + value).join(", ") || "not reported";
  return [
    "Local SAM profile (computed in this browser; read names, reference names, sequences and qualities were not sent to the assistant):",
    "Alignment records: " + alignments,
    "Mapped: " + mapped + ", unmapped: " + unmapped,
    "Secondary: " + secondary + ", supplementary: " + supplementary,
    "Duplicate-flagged: " + duplicate + ", QC-fail-flagged: " + qcFail,
    "Reference sequences declared: " + referenceCount,
    "Mapped mean MAPQ: " + (mapqCount ? (mapqTotal / mapqCount).toFixed(2) : "not reported"),
    "Read length: " + (minLength === Infinity ? "not reported" : "min " + minLength + ", mean " + (readLengthCount ? totalLength / readLengthCount : 0).toFixed(2) + ", max " + maxLength),
    "CIGAR operation lengths aggregated across records: " + cigarSummary,
    "Scope: alignment-file profile only; no realignment, variant calling or biological interpretation was run."
  ].join("\n");
}

function summarizeGenbank(text) {
  const starts = [...text.matchAll(/^LOCUS\s+/gm)].map((item) => item.index);
  if (!starts.length) throw new Error("No GenBank LOCUS records were found.");
  let records = 0;
  let totalBases = 0;
  const molecules = new Set();
  const featureCounts = Object.create(null);
  for (let index = 0; index < starts.length; index += 1) {
    const record = text.slice(starts[index], starts[index + 1] ?? text.length);
    const locus = /^LOCUS\s+\S+\s+(\d+)\s+(\S+)\s+(\S+)(?:\s+(\S+))?/m.exec(record);
    if (locus) {
      totalBases += Number(locus[1]);
      molecules.add(locus[3] + (locus[4] ? " " + locus[4] : ""));
    }
    const featureBlock = /FEATURES\s+Location\/Qualifiers([\s\S]*?)(?:\nORIGIN\b|$)/.exec(record)?.[1] ?? "";
    for (const match of featureBlock.matchAll(/^ {5}([A-Za-z][A-Za-z0-9_-]*)\s+/gm)) {
      featureCounts[match[1]] = (featureCounts[match[1]] ?? 0) + 1;
    }
    records += 1;
  }
  const features = Object.entries(featureCounts).sort((a, b) => b[1] - a[1]).slice(0, 12)
    .map(([name, count]) => name + ":" + count).join(", ") || "not present";
  return [
    "Local GenBank profile (computed in this browser; raw ORIGIN sequence and feature coordinates were not sent to the assistant):",
    "Records: " + records,
    "Total sequence length declared in LOCUS rows: " + totalBases,
    "Molecule/topology labels: " + ([...molecules].slice(0, 8).join(", ") || "not reported"),
    "Feature counts: " + features,
    "Scope: record-structure profile only; no sequence validation, annotation or functional interpretation was run."
  ].join("\n");
}

async function readPossiblyGzippedText(file, compressed) {
  if (!compressed) return file.text();
  if (typeof DecompressionStream !== "function") throw new Error("This browser cannot decompress gzip FASTQ files.");
  const reader = new Blob([await file.arrayBuffer()]).stream()
    .pipeThrough(new DecompressionStream("gzip")).getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_DECOMPRESSED_FASTQ_BYTES) {
        await reader.cancel();
        throw new Error("Gzip FASTQ expands beyond the 32 MB local profiling limit.");
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* closed or cancelled */ }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

export async function profilePrivateBioFile(file) {
  const name = String(file?.name ?? "").toLowerCase();
  const isGzip = /\.(?:fastq|fq)\.gz$/.test(name);
  const extension = isGzip ? name.endsWith(".fastq.gz") ? "fastq" : "fq" : (/\.(fastq|fq|vcf|sam|gb|gbk|genbank)$/.exec(name)?.[1] ?? "");
  const text = await readPossiblyGzippedText(file, isGzip);
  let summary;
  if (extension === "fastq" || extension === "fq") summary = summarizeFastq(text);
  else if (extension === "vcf") summary = summarizeVcf(text);
  else if (extension === "sam") summary = summarizeSam(text);
  else if (["gb", "gbk", "genbank"].includes(extension)) summary = summarizeGenbank(text);
  else throw new Error("This biological file format cannot be profiled locally yet.");
  return summary;
}
