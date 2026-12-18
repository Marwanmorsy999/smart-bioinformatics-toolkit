// Compact chart-ready contracts derived from genuine tool and stored-result outputs.
// Missing measurements are omitted. Raw sequence/input bytes never enter chart payloads.
const finite = (value) => typeof value === "number" && Number.isFinite(value);
const label = (value) => typeof value === "string"
  ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 72) : "";
const metric = (name, value, unit = "") => finite(value) ? { label: name, value, unit } : null;
// Bounded table cells for chart payloads. Numbers are passed through; strings
// are cleaned and capped so a hostile TSV cannot bloat a visualization frame.
const TABLE_ROW_LIMIT = 10;
const cellText = (value, cap = 48) => {
  if (typeof value === "string") return label(value).slice(0, cap) || null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return null;
};

export function buildSequenceProfileVisualization(stats) {
  const summary = stats?.summary ?? {};
  const rows = (Array.isArray(stats?.records) ? stats.records : [])
    .filter((row) => row && finite(row.length) && row.length >= 0).slice(0, 18);
  const metrics = [
    metric("Records profiled", summary.analyzed_records, "records"),
    metric("Total length", summary.total_length, "bp"),
    metric("Mean GC content", summary.gc_percent_mean, "%"),
    metric("N50", summary.n50, "bp")
  ].filter(Boolean);
  const charts = [];
  const lengths = rows.map((row) => ({ label: label(row.id), value: row.length })).filter((row) => row.label);
  if (lengths.length) charts.push({ type: "bar", title: "Sequence length by record", unit: "bp", data: lengths });
  const gc = rows.filter((row) => finite(row.gc_percent))
    .map((row) => ({ label: label(row.id), value: row.gc_percent })).filter((row) => row.label);
  if (gc.length) charts.push({ type: "bar", title: "GC content by record", unit: "%", data: gc });
  const bases = summary.nucleotide_counts ?? {};
  const composition = ["A", "T", "G", "C"]
    .map((base) => ({ label: base, value: bases[base] }))
    .filter((row) => finite(row.value) && row.value > 0);
  if (composition.length) charts.push({ type: "donut", title: "Nucleotide composition", unit: "bases", data: composition });
  return metrics.length || charts.length ? {
    version: 1, kind: "sequence_profile", title: "Sequence profile",
    subtitle: "Worker-computed statistics from the supplied FASTA", metrics, charts,
    note: "GC content excludes ambiguous symbols. Charts show at most 18 records."
  } : null;
}

export function buildProteinValidationVisualization(records) {
  const rows = (Array.isArray(records) ? records : [])
    .filter((row) => row && finite(row.length) && row.length >= 0).slice(0, 18);
  if (!rows.length) return null;
  const ambiguous = rows.filter((row) => finite(row.ambiguous));
  return {
    version: 1, kind: "protein_validation", title: "Protein input profile",
    subtitle: "Residue counts from the protein validator",
    metrics: [
      metric("Protein records", rows.length, "records"),
      metric("Total residues", rows.reduce((sum, row) => sum + row.length, 0), "residues"),
      ambiguous.length === rows.length
        ? metric("Ambiguous residues", ambiguous.reduce((sum, row) => sum + row.ambiguous, 0), "residues") : null
    ].filter(Boolean),
    charts: [{
      type: "bar", title: "Protein length by record", unit: "residues",
      data: rows.map((row) => ({ label: label(row.id), value: row.length })).filter((row) => row.label)
    }],
    note: "Length and ambiguity are input-validation properties, not functional annotation."
  };
}

export function buildProteinAnnotationVisualization(body) {
  const proteins = Array.isArray(body?.proteins) ? body.proteins : [];
  const types = new Map();
  const perProtein = [];
  for (const protein of proteins) {
    const features = Array.isArray(protein?.annotation?.features) ? protein.annotation.features
      : (Array.isArray(protein?.features) ? protein.features : []);
    const id = label(protein?.accession ?? protein?.id ?? protein?.protein_id);
    if (id) perProtein.push({ label: id, value: features.length });
    for (const feature of features) {
      const type = label(feature?.feature_type ?? feature?.type) || "other";
      types.set(type, (types.get(type) ?? 0) + 1);
    }
  }
  const typeData = [...types.entries()].slice(0, 8).map(([label, value]) => ({ label, value }));
  const total = typeData.reduce((sum, row) => sum + row.value, 0);
  const charts = [];
  if (typeData.length) charts.push({ type: "donut", title: "InterPro feature types", unit: "features", data: typeData });
  const proteinData = perProtein.filter((row) => row.value > 0).slice(0, 18);
  if (proteinData.length) charts.push({ type: "bar", title: "Features by protein", unit: "features", data: proteinData });
  return charts.length ? {
    version: 1, kind: "protein_annotation", title: "Protein annotation overview",
    subtitle: "Precomputed InterPro Matches evidence",
    metrics: [metric("Proteins", proteins.length, "proteins"), metric("Reported features", total, "features")].filter(Boolean),
    charts,
    note: "Precomputed reference annotation; this is not a newly submitted or executed InterProScan job."
  } : null;
}

export function buildMicrobiomeResultVisualization(result) {
  if (!result || typeof result !== "object") return null;
  const alpha = Array.isArray(result.alpha?.samples) ? result.alpha.samples : [];
  const axes = Array.isArray(result.pcoa?.axes) ? result.pcoa.axes.filter((axis) => typeof axis === "string") : [];
  const metrics = [
    metric("ASVs / features", result.asv?.feature_count, "ASVs"),
    metric("Samples", result.asv?.sample_count, "samples"),
    metric("Alpha-diversity samples", alpha.length, "samples"),
    metric("PCoA axes", axes.length, "axes")
  ].filter(Boolean);
  const charts = [];
  const shannon = alpha.filter((row) => finite(row?.shannon)).slice(0, 18)
    .map((row) => ({ label: label(row.sample_id), value: row.shannon })).filter((row) => row.label);
  if (shannon.length) charts.push({ type: "bar", title: "Shannon diversity by sample", unit: "Shannon index", data: shannon });
  if (axes.length >= 2) {
    const [xAxis, yAxis] = axes;
    const points = (Array.isArray(result.pcoa?.coordinates) ? result.pcoa.coordinates : [])
      .filter((row) => finite(row?.values?.[xAxis]) && finite(row?.values?.[yAxis])).slice(0, 24);
    const variance = result.pcoa?.variance_explained ?? {};
    const axisName = (axis) => finite(variance[axis])
      ? axis + " (" + (variance[axis] * 100).toFixed(2) + "% variance)" : axis + " (variance not reported)";
    if (points.length) charts.push({
      type: "scatter", title: "PCoA — first two reported axes",
      x_label: axisName(xAxis), y_label: axisName(yAxis),
      data: points.map((row) => ({ label: label(row.sample_id) || "sample", x: row.values[xAxis], y: row.values[yAxis] }))
    });
  }
  const sampleIds = Array.isArray(result.beta?.samples) ? result.beta.samples.slice(0, 12) : [];
  const sourceMatrix = Array.isArray(result.beta?.matrix) ? result.beta.matrix.slice(0, 12) : [];
  if (sampleIds.length > 1 && sourceMatrix.length === sampleIds.length) {
    const matrix = sourceMatrix.map((row) => Array.isArray(row) ? row.slice(0, 12) : []);
    if (matrix.every((row) => row.length === sampleIds.length && row.every((value) => finite(value) && value >= 0 && value <= 1))) {
      charts.push({
        type: "heatmap", title: "Bray–Curtis distance matrix",
        labels: sampleIds.map((value) => label(value)), matrix,
        note: "Up to 12 samples from the stored matrix."
      });
    }
  }
  return metrics.length || charts.length ? {
    version: 1, kind: "microbiome_result", title: "Microbiome result overview",
    subtitle: "Visual summaries from the owner-authorized stored result", metrics, charts,
    note: "Distances and ordination are shown as stored. They do not establish group separation or statistical significance."
  } : null;
}

export function buildBlastParseVisualization(analyzed) {
  if (!analyzed || typeof analyzed !== "object") return null;
  const rows = Array.isArray(analyzed.rows) ? analyzed.rows : [];
  const valid = rows.filter((row) => row?.valid === true);
  const summary = analyzed.summary ?? {};
  const noHit = finite(summary.queries_with_no_hits)
    ? summary.queries_with_no_hits
    : (Array.isArray(analyzed.no_hit_queries) ? analyzed.no_hit_queries.length : 0);
  const metrics = [
    metric("Parsed hit rows", valid.length, "rows"),
    metric("Unique queries", summary.unique_queries, "queries"),
    metric("Queries without hits", noHit, "queries"),
    metric("Malformed rows excluded", summary.malformed_rows, "rows")
  ].filter(Boolean);
  if (!metrics.length) return null;
  const charts = [];
  const bestByQuery = new Map();
  for (const row of valid) {
    const qid = cellText(row?.qseqid, 40);
    if (!qid || !finite(row?.pident)) continue;
    if (!bestByQuery.has(qid) || row.pident > bestByQuery.get(qid)) bestByQuery.set(qid, row.pident);
  }
  const identityData = [...bestByQuery.entries()]
    .sort((a, b) => b[1] - a[1]).slice(0, 12)
    .map(([query, pident]) => ({ label: query, value: pident }));
  if (identityData.length) charts.push({ type: "bar", title: "Best hit identity per query", unit: "%", data: identityData });
  const tableRows = valid.slice(0, TABLE_ROW_LIMIT).map((row) => ({
    query: cellText(row?.qseqid, 40),
    subject: cellText(row?.sseqid, 48),
    identity: finite(row?.pident) ? row.pident : null,
    coverage: finite(row?.query_coverage) ? row.query_coverage : null,
    evalue: cellText(row?.evalue, 12),
    bitscore: finite(row?.bitscore) ? row.bitscore : null
  }));
  if (tableRows.length) charts.push({
    type: "table", title: "Top parsed hits (first 10 rows)",
    columns: [
      { key: "query", label: "Query" }, { key: "subject", label: "Subject" },
      { key: "identity", label: "Identity %" }, { key: "coverage", label: "Q. cov %" },
      { key: "evalue", label: "E-value" }, { key: "bitscore", label: "Bitscore" }
    ],
    rows: tableRows
  });
  return {
    version: 1, kind: "blast_parse", title: "BLAST TSV parse",
    subtitle: "Deterministic parse of the supplied BLAST tabular report", metrics, charts,
    note: "Parsed similarity is not proof of taxonomic identity. The table shows at most 10 rows."
  };
}

export function buildTaxonomyVerdictVisualization(taxonomy) {
  if (!taxonomy || typeof taxonomy !== "object") return null;
  const summary = taxonomy.summary ?? {};
  const metrics = [
    metric("Queries screened", summary.total_queries, "queries"),
    metric("Queries with hits", summary.queries_with_hits, "queries"),
    metric("Queries without hits", summary.queries_without_hits, "queries")
  ].filter(Boolean);
  if (!metrics.length) return null;
  const charts = [];
  const verdictCounts = taxonomy.verdict_counts ?? {};
  const verdictData = Object.entries(verdictCounts)
    .filter(([name, count]) => typeof name === "string" && finite(count) && count > 0)
    .slice(0, 8).map(([name, count]) => ({ label: name, value: count }));
  if (verdictData.length) charts.push({ type: "donut", title: "Verdict statuses", unit: "queries", data: verdictData });
  const perQuery = taxonomy.per_query ?? {};
  const tableRows = Object.entries(perQuery).slice(0, TABLE_ROW_LIMIT).map(([queryId, entry]) => ({
    query: cellText(queryId, 40),
    verdict: cellText(entry?.verdict?.status, 24),
    taxon: cellText(entry?.verdict?.reported_taxon, 48),
    rank: cellText(entry?.verdict?.reported_rank, 16),
    candidates: finite(entry?.candidate_count) ? entry.candidate_count : null
  }));
  if (tableRows.length) charts.push({
    type: "table", title: "Per-query verdicts (first 10 queries)",
    columns: [
      { key: "query", label: "Query" }, { key: "verdict", label: "Verdict" },
      { key: "taxon", label: "Reported taxon" }, { key: "rank", label: "Rank" },
      { key: "candidates", label: "Candidates" }
    ],
    rows: tableRows
  });
  return {
    version: 1, kind: "taxonomy_verdict", title: "Taxonomy verdicts",
    subtitle: "Conservative consensus verdicts from the parsed BLAST evidence", metrics, charts,
    note: "Identity thresholds are screening references, not universal species boundaries. The table shows at most 10 queries."
  };
}

export function buildPhyloValidationVisualization(validation) {
  const rows = (Array.isArray(validation?.records) ? validation.records : [])
    .filter((row) => row && finite(row.length) && row.length >= 0).slice(0, 18);
  if (!rows.length) return null;
  const validCount = rows.filter((row) => row.valid === true).length;
  const ambiguous = rows.filter((row) => finite(row.ambiguous) && row.ambiguous > 0);
  return {
    version: 1, kind: "phylo_validation", title: "Phylogenetics input profile",
    subtitle: "DNA record check before alignment readiness",
    metrics: [
      metric("DNA records", rows.length, "records"),
      metric("Valid records", validCount, "records"),
      metric("Total length", rows.reduce((sum, row) => sum + row.length, 0), "bp"),
      ambiguous.length ? metric("Records with ambiguity codes", ambiguous.length, "records") : null
    ].filter(Boolean),
    charts: [{
      type: "bar", title: "Record length by record", unit: "bp",
      data: rows.map((row) => ({ label: label(row.id), value: row.length })).filter((row) => row.label)
    }],
    note: "Alignment on the workflow page requires at least three valid homologous DNA records."
  };
}
