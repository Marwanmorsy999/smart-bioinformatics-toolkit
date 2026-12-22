// Private biological-input handling for the Research Assistant.
//
// Raw FASTA and multiplexed microbiome inputs are processed only on the Worker.
// Their payload bytes must never appear in model-bound message/history strings.
// The model receives only a bounded summary of a real Worker result.

const SECTION_LABEL = /^\s*(reads(?:_text)?|barcodes(?:_text)?|metadata(?:_text)?|query_lengths(?:_text)?|blast_tsv(?:_text)?|tsv(?:_text)?|hits(?:_text)?)\s*[:=]\s*(.*)$/i;
const DNA_LINE = /^[ACGTUNRYKMSWBDHV]+$/i;
const PROTEIN_LINE = /^[ACDEFGHIKLMNPQRSTVWYBXZJUO*.-]+$/i;
const INLINE_SEQUENCE_LABEL = /^\s*(?:sequence|dna|rna|nucleotide(?: sequence)?|protein sequence|amino[- ]acid sequence)\s*[:=]\s*(.*?)\s*$/i;

function findFastaBlock(text) {
  const lines = String(text ?? "").split("\n");
  const start = lines.findIndex((line) => /^\s*>/.test(line));
  if (start < 0) return null;
  const records = lines.slice(start).filter((line) => /^\s*>/.test(line)).length;
  if (!records) return null;
  // Once a FASTA header appears, withhold the complete remainder. This also
  // protects malformed sequence lines that the validator must reject.
  return { start, end: lines.length, records, text: lines.slice(start).join("\n") };
}

const NUMERIC = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

// One pasted BLAST tabular row, with the schema its columns prove.
function blastRow(line) {
  const tabbed = line.includes("\t");
  const cells = (tabbed ? line.split("\t") : line.trim().split(/\s+/)).map((cell) => cell.trim());
  const numeric = (...columns) => columns.every((column) => NUMERIC.test(cells[column] ?? ""));
  if (!cells[0] || !cells[1] || cells[0].startsWith("#")) return null;
  if (cells.length === 12 && numeric(2, 3, 4, 5, 6, 7, 8, 9, 10, 11)) return { schema: "standard", cells };
  // Scientific names contain spaces, so these layouts need real tabs.
  if (tabbed && cells.length === 11 && numeric(4, 5, 6, 7, 8, 9, 10)) return { schema: "extended", cells };
  if (tabbed && cells.length === 12 && numeric(4, 5, 6, 7, 8, 9, 10, 11)) return { schema: "blastn_local_v1", cells };
  return null;
}

/** Find a BLAST table pasted without a label. Null unless every row agrees. */
export function findBlastTable(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const start = lines.findIndex((line) => blastRow(line));
  if (start < 0) return null;
  const schema = blastRow(lines[start]).schema;
  const rows = [];
  let end = start;
  while (end < lines.length) {
    const row = blastRow(lines[end]);
    if (row) {
      if (row.schema !== schema) return null;
      rows.push(row.cells.join("\t"));
    } else if (lines[end].includes("\t")) {
      // Keep malformed rows so the parser can report them.
      rows.push(lines[end]);
    } else break;
    end += 1;
  }
  return { start, end, schema, text: rows.join("\n") };
}

/** The FASTA part of a message (from the first header to the end), or "". */
export function extractFastaText(text) {
  // The page may append an "APP NOTE:" paragraph after attached files; it is
  // not part of the sequences.
  return (findFastaBlock(text)?.text ?? "").split(/\n\s*APP NOTE:/)[0].trim();
}

/** Classify a pasted FASTA by its letters: "dna", "protein" or null. */
export function inferFastaType(text) {
  const block = findFastaBlock(text);
  if (!block) return null;
  const letters = block.text.split("\n").filter((line) => !/^\s*>/.test(line)).join("").replace(/\s/g, "");
  if (!letters) return null;
  const canonical = letters.replace(/[^ACGTUN]/gi, "").length;
  if (DNA_LINE.test(letters) && canonical / letters.length >= 0.85) return "dna";
  return PROTEIN_LINE.test(letters) ? "protein" : null;
}

function findInputSections(text) {
  const lines = String(text ?? "").split("\n");
  const sections = [];
  let current = null;
  for (let index = 0; index < lines.length; index += 1) {
    const match = SECTION_LABEL.exec(lines[index]);
    if (match) {
      if (current) {
        current.end = index;
        current.text = current.values.join("\n").trim();
        sections.push(current);
      }
      const label = match[1].toLowerCase().replace(/_text$/, "");
      current = {
        key: label === "blast_tsv" || label === "hits" ? "tsv" : label,
        label: label === "reads" ? "Reads" : label === "barcodes" ? "Barcodes"
          : label === "metadata" ? "Metadata" : label === "query_lengths" ? "Query lengths" : "BLAST TSV",
        start: index,
        end: lines.length,
        values: match[2] ? [match[2]] : []
      };
    } else if (current) {
      current.values.push(lines[index]);
    }
  }
  if (current) {
    current.end = lines.length;
    current.text = current.values.join("\n").trim();
    sections.push(current);
  }
  if (!sections.length && !findFastaBlock(text)) {
    const table = findBlastTable(text);
    if (table) {
      sections.push({ key: "tsv", label: "BLAST TSV", start: table.start, end: table.end, text: table.text, schema: table.schema });
    }
  }
  return sections;
}

function findRawSequenceLines(text) {
  const lines = String(text ?? "").split("\n");
  const hasSequenceIntent = /\b(sequence|dna|rna|protein|amino[- ]acid)\b/i.test(text);
  const ranges = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line || line.startsWith(">")) continue;
    const inlineLabel = INLINE_SEQUENCE_LABEL.exec(lines[index]);
    if (inlineLabel && inlineLabel[1] && (DNA_LINE.test(inlineLabel[1]) || PROTEIN_LINE.test(inlineLabel[1]))) {
      ranges.push({ start: index, end: index + 1 });
      continue;
    }
    // An unlabelled FASTQ record is four lines: header, bases, plus, quality.
    // Redact whole consecutive records even when the user omitted a Reads: label.
    if (/^@[^\s]+/.test(line) && index + 3 < lines.length) {
      const bases = lines[index + 1]?.trim() ?? "";
      const plus = lines[index + 2]?.trim() ?? "";
      const quality = lines[index + 3]?.trim() ?? "";
      if (DNA_LINE.test(bases) && plus.startsWith("+") && quality.length === bases.length) {
        let end = index + 4;
        while (end + 3 < lines.length && /^@[^\s]+/.test(lines[end].trim())) {
          const nextBases = lines[end + 1]?.trim() ?? "";
          const nextPlus = lines[end + 2]?.trim() ?? "";
          const nextQuality = lines[end + 3]?.trim() ?? "";
          if (!DNA_LINE.test(nextBases) || !nextPlus.startsWith("+") || nextQuality.length !== nextBases.length) break;
          end += 4;
        }
        ranges.push({ start: index, end });
        index = end - 1;
        continue;
      }
    }
    const nucleotide = DNA_LINE.test(line) && line.length >= (hasSequenceIntent ? 4 : 12);
    const protein = PROTEIN_LINE.test(line) && line.length >= (hasSequenceIntent ? 16 : 28);
    if (nucleotide || protein) ranges.push({ start: index, end: index + 1 });
  }
  return ranges;
}
function redactRanges(text, ranges) {
  const lines = String(text ?? "").split("\n");
  const ordered = [...ranges].sort((a, b) => a.start - b.start);
  const out = [];
  let cursor = 0;
  for (const range of ordered) {
    if (range.start < cursor || range.end <= range.start) continue;
    out.push(...lines.slice(cursor, range.start), range.replacement);
    cursor = range.end;
  }
  out.push(...lines.slice(cursor));
  return out.join("\n").trim();
}

/** Replace raw biological payloads with a fixed marker before sending to 9Router. */
export function redactBiologicalPayloads(value) {
  const text = typeof value === "string" ? value : "";
  const fasta = findFastaBlock(text);
  const sections = findInputSections(text);
  const ranges = [];
  if (fasta) {
    ranges.push({
      start: fasta.start, end: fasta.end,
      replacement: "[FASTA payload withheld from 9Router; " + fasta.records + " record(s) retained on the Worker]"
    });
  }
  if (sections.length) {
    for (const section of sections) {
      ranges.push({
        start: section.start, end: section.end,
        replacement: section.label + ": [biological input withheld from 9Router; retained on the Worker]"
      });
    }
  }
  // Redact independent sequence-like lines even when another labelled input
  // section is present. Overlapping ranges inside an already-redacted FASTA or
  // section are discarded by redactRanges(), while earlier outside lines stay
  // protected.
  for (const range of findRawSequenceLines(text)) {
    ranges.push({
      ...range,
      replacement: "[raw sequence payload withheld from 9Router; no local FASTA action was selected]"
    });
  }
  return redactRanges(text, ranges);
}

/**
 * Parse a supported inline payload for Worker-side validation/plan review.
 * Only non-submitting operations are eligible: no scientific job is launched and
 * no approval or consent path is bypassed.
 */
export function preparePrivateToolInput(value, toolName) {
  const text = typeof value === "string" ? value : "";
  const fasta = findFastaBlock(text);
  const sections = findInputSections(text);
  const hasPayload = Boolean(fasta || sections.length || findRawSequenceLines(text).length);
  let toolRequest = null;

  if (fasta && (toolName === "sequence-stats.validate" || toolName === "sequence-stats.profile")) {
    if (/\b(?:dna|nucleotide)\b/i.test(text) || inferFastaType(text) === "dna") {
      toolRequest = {
        name: toolName,
        args: { sequence_type: "dna", filename: "inline.fasta", fasta_text: fasta.text }
      };
    }
  } else if (fasta && (toolName === "phylogenetics.validate" || toolName === "workflow.phylo-handoff" || toolName === "workflow.16s-handoff")) {
    toolRequest = {
      name: toolName,
      args: { filename: "inline.fasta", fasta_text: fasta.text }
    };
  } else if (fasta && toolName === "protein.validate") {
    toolRequest = {
      name: toolName,
      args: { mode: "fasta", filename: "inline.fasta", fasta_text: fasta.text }
    };
  } else if (fasta && toolName === "workflow.protein-handoff") {
    toolRequest = {
      name: toolName,
      args: { filename: "inline-protein.fasta", fasta_text: fasta.text }
    };
  } else if (sections.length && toolName === "microbiome.validate") {
    const byKey = new Map(sections.map((section) => [section.key, section.text]));
    const reads = byKey.get("reads");
    const barcodes = byKey.get("barcodes");
    const metadata = byKey.get("metadata");
    if (reads && barcodes && metadata) {
      toolRequest = {
        name: toolName,
        args: { mode: "upload", reads_text: reads, barcodes_text: barcodes, metadata_text: metadata }
      };
    }
  } else if (sections.length && (toolName === "microbiome-16s.blast-parse" || toolName === "microbiome-16s.taxonomy")) {
    const byKey = new Map(sections.map((section) => [section.key, section.text]));
    const tsv = byKey.get("tsv");
    if (tsv) {
      const args = { tsv_text: tsv, schema: sections.find((section) => section.key === "tsv")?.schema ?? "auto" };
      const queryLengthsText = byKey.get("query_lengths");
      if (toolName === "microbiome-16s.taxonomy" && queryLengthsText) {
        try {
          const parsedLengths = JSON.parse(queryLengthsText);
          if (parsedLengths && typeof parsedLengths === "object" && !Array.isArray(parsedLengths)) {
            const safeLengths = Object.create(null);
            for (const [queryId, length] of Object.entries(parsedLengths).slice(0, 1000)) {
              if (typeof queryId === "string" && queryId.length > 0 && queryId.length <= 120
                  && !/[\u0000-\u001f\u007f]/.test(queryId)
                  && !["__proto__", "constructor", "prototype"].includes(queryId)
                  && Number.isInteger(length) && length >= 1 && length <= 10000) {
                safeLengths[queryId] = length;
              }
            }
            if (Object.keys(safeLengths).length) args.query_lengths = safeLengths;
          }
        } catch {
          // Invalid query-length sidecar is ignored; coverage remains unknown.
        }
      }
      toolRequest = { name: toolName, args };
    }
  }

  return {
    hasPayload,
    message: redactBiologicalPayloads(text),
    toolRequest
  };
}

/**
 * Project a genuine Worker result to the minimum useful model context. Do not
 * forward input checksums, identifiers, digests, record headers or raw fields.
 */
export function summarizePrivateToolResult(toolName, result) {
  const card = result?.result_card ?? {};
  const summary = {
    ok: result?.ok === true,
    tool_id: typeof result?.tool_id === "string" ? result.tool_id : toolName,
    status: typeof card.status === "string" ? card.status : (result?.ok ? "completed" : "error"),
    summary: result?.ok ? "Worker completed a private-input operation." : "Worker could not complete the private-input operation.",
    evidence: result?.ok ? "actual tool output" : null
  };
  if (!result?.ok) {
    summary.error_code = result?.error?.code ?? "tool_execution_failed";
    return summary;
  }

  if (toolName === "sequence-stats.validate" || toolName === "sequence-stats.profile") {
    if (card.counts && typeof card.counts === "object") {
      summary.counts = {
        total_records: Number.isFinite(card.counts.total_records) ? card.counts.total_records : null,
        valid_records: Number.isFinite(card.counts.valid_records) ? card.counts.valid_records : null,
        invalid_records: Number.isFinite(card.counts.invalid_records) ? card.counts.invalid_records : null
      };
      summary.summary = `Worker validated ${summary.counts.valid_records ?? "an unknown number of"} of ${summary.counts.total_records ?? "an unknown number of"} sequence records; ${summary.counts.invalid_records ?? "unknown"} invalid.`;
    }
    if (card.statistics && typeof card.statistics === "object") summary.statistics = card.statistics;
  } else if (toolName === "protein.validate") {
    const validation = result.output?.validation ?? {};
    summary.validation = {
      valid: validation.valid === true,
      mode: typeof validation.mode === "string" ? validation.mode : null,
      record_count: Array.isArray(validation.records) ? validation.records.length : 0,
      error_count: Array.isArray(validation.errors) ? validation.errors.length : 0,
      record_lengths: (Array.isArray(validation.records) ? validation.records : [])
        .slice(0, 50).map((record) => ({
          length: Number.isFinite(record?.length) ? record.length : null,
          ambiguous: Number.isFinite(record?.ambiguous) ? record.ambiguous : null
        }))
    };
    summary.summary = `Worker-side protein FASTA validation ${validation.valid === true ? "passed" : "did not pass"} for ${summary.validation.record_count} record(s), with ${summary.validation.error_count} validation error(s).`;
  } else if (toolName === "microbiome.validate") {
    const output = result.output ?? {};
    const validation = output.validation ?? {};
    const input = output.input ?? {};
    summary.validation = {
      status: typeof validation.status === "string" ? validation.status : null,
      sample_count: Number.isFinite(input.sample_count) ? input.sample_count : null,
      read_records: Number.isFinite(input.reads?.records) ? input.reads.records : null,
      total_bases: Number.isFinite(input.reads?.total_bases) ? input.reads.total_bases : null
    };
    const params = output.params ?? {};
    summary.parameters = {
      trim_left: Number.isFinite(params.trim_left) ? params.trim_left : null,
      trunc_len: Number.isFinite(params.trunc_len) ? params.trunc_len : null
    };
    summary.summary = `Worker-side 16S input validation status: ${summary.validation.status ?? "not reported"}; samples: ${summary.validation.sample_count ?? "not reported"}. No Galaxy job was submitted.`;
  } else if (toolName === "phylogenetics.validate") {
    const counts = card.counts ?? {};
    summary.counts = {
      total_records: Number.isFinite(counts.total_records) ? counts.total_records : null,
      valid_records: Number.isFinite(counts.valid_records) ? counts.valid_records : null,
      invalid_records: Number.isFinite(counts.invalid_records) ? counts.invalid_records : null,
      alignment_ready: counts.alignment_ready === true
    };
    summary.summary = `Worker validated ${summary.counts.valid_records ?? "an unknown number of"} of ${summary.counts.total_records ?? "an unknown number of"} DNA records for the phylogenetics workflow; alignment-ready: ${summary.counts.alignment_ready}. No alignment or upload was run.`;
  } else if (toolName === "microbiome-16s.blast-parse" || toolName === "microbiome-16s.taxonomy") {
    if (toolName === "microbiome-16s.blast-parse") {
      const output = result.output ?? {};
      summary.counts = { ...(output.summary ?? {}) };
      // Query names stay on the Worker; the researcher's result card lists them.
      summary.best_hits_in_input_order = (Array.isArray(output.best_hit_per_query) ? output.best_hit_per_query : [])
        .map((hit, index) => ({
          query_number: index + 1, subject: hit.subject, scientific_name: hit.scientific_name ?? null,
          identity_percent: hit.identity, evalue: hit.evalue, bitscore: hit.bitscore
        }));
      summary.note = "Query names are withheld here and shown to the researcher in the result card. Report each query's best hit by query number.";
      summary.summary = `Worker parsed ${output.summary?.parsed_rows ?? "an unknown number of"} BLAST TSV rows across ${output.summary?.unique_queries ?? "an unknown number of"} queries; ${output.summary?.rows_passing_thresholds ?? 0} row(s) pass thresholds. No search was performed.`;
    } else {
      const output = result.output ?? {};
      summary.verdict_counts = output.verdict_counts ?? {};
      summary.counts = { ...(output.summary ?? {}) };
      summary.taxonomy_mapping = {
        loaded: output.taxonomy_mapping?.loaded === true,
        note: typeof output.taxonomy_mapping?.note === "string"
          ? output.taxonomy_mapping.note.slice(0, 300) : "Taxonomy lineage mapping is not available in this chat run."
      };
      summary.ncbi_reported_best_hits = (Array.isArray(output.ncbi_reported_best_hits)
        ? output.ncbi_reported_best_hits : []).slice(0, 20).map((hit) => ({
        accession: typeof hit?.accession === "string" ? hit.accession.slice(0, 100) : null,
        ncbi_taxids: typeof hit?.ncbi_taxids === "string" ? hit.ncbi_taxids.slice(0, 160) : null,
        ncbi_scientific_names: typeof hit?.ncbi_scientific_names === "string" ? hit.ncbi_scientific_names.slice(0, 200) : null,
        identity_percent: Number.isFinite(hit?.identity_percent) ? hit.identity_percent : null,
        query_coverage_percent: Number.isFinite(hit?.query_coverage_percent) ? hit.query_coverage_percent : null,
        evalue: Number.isFinite(hit?.evalue) ? hit.evalue : null,
        bitscore: Number.isFinite(hit?.bitscore) ? hit.bitscore : null
      }));
      summary.summary = `Worker derived conservative verdicts from the parsed BLAST evidence: ${Object.entries(output.verdict_counts ?? {}).map(([name, count]) => `${name}: ${count}`).join(", ") || "no verdicts"}. It also preserved up to 20 NCBI-reported best hits; no network taxonomy lookup or lineage-map resolution was performed.`;
    }
  } else if (toolName === "workflow.16s-handoff" || toolName === "workflow.phylo-handoff"
      || toolName === "workflow.microbiome-handoff" || toolName === "workflow.protein-handoff") {
    const output = result.output ?? {};
    summary.handoff = {
      page: typeof output.page === "string" ? output.page : null,
      valid_records: Number.isFinite(output.valid_records) ? output.valid_records : null
    };
    summary.summary = typeof card.summary === "string" && card.summary
      ? card.summary.slice(0, 400)
      : "A workflow handoff was prepared. No job was submitted and no data left the platform.";
    if (toolName === "workflow.phylo-handoff") {
      summary.summary += " An EMBL-EBI alignment cannot be started here for a pasted FASTA; do not offer to transfer it. The Run button shown in this chat runs the MAFFT alignment and the tree.";
    }
  }
  return summary;
}


