// Shared by the microbiome pages and the server-side report.
export const RAW_COUNTS_BASIS = "worker_computed_from_real_feature_table_counts";
export const TOOL_OUTPUT_BASIS = "parsed_from_tool_output";
export const RAREFIED_COUNTS_BASIS = "worker_computed_from_rarefied_feature_table_counts";

// Says plainly which diversity values were rarefied. Runs stored before
// rarefaction was applied keep their original values, so they keep the "not
// applied" wording. Galaxy's own diversity jobs are given the full table.
export function diversityCountsNote(alphaBasis, betaBasis, rarefaction = null) {
  const names = (basis) => [
    alphaBasis === basis ? "Alpha-diversity metrics (including Shannon)" : null,
    betaBasis === basis ? "Bray–Curtis distances" : null
  ].filter(Boolean).join(" and ");
  const rarefied = names(RAREFIED_COUNTS_BASIS);
  const raw = names(RAW_COUNTS_BASIS);
  const parts = [];
  if (rarefied) {
    const applied = rarefaction?.applied ?? {};
    const kept = Number.isFinite(applied.reads_kept) && Number.isFinite(applied.reads_total)
      ? `, keeping ${applied.reads_kept.toLocaleString("en-US")} of ${applied.reads_total.toLocaleString("en-US")} reads` : "";
    const excluded = rarefaction?.excluded?.length ?? 0;
    parts.push(`${rarefied} use counts rarefied to ${rarefaction?.depth ?? "the reported number of"} reads per sample${kept}.`,
      `This is one random draw without replacement (fixed seed ${applied.seed ?? "recorded with the run"}), so rare features can be missed.`);
    if (excluded) parts.push(`${excluded} sample(s) without usable reads or metadata are left out.`);
  }
  if (raw) {
    parts.push(`${raw} use unrarefied feature-table counts.`,
      "The reported rarefaction depth was not applied to them, so differences in sequencing depth between samples can affect these values.");
  }
  const tool = names(TOOL_OUTPUT_BASIS);
  if (tool) parts.push(`${tool} come from Galaxy's own job on the unrarefied feature table; the reported rarefaction depth was not applied to them.`);
  if ([RAREFIED_COUNTS_BASIS, RAW_COUNTS_BASIS].includes(alphaBasis)) parts.push("Shannon uses the natural logarithm (ln).");
  return parts.length ? parts.join(" ") : null;
}
