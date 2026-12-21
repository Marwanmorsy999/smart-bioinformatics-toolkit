// Shared by the microbiome pages and the server-side report.
// Says plainly that the reported rarefaction depth was not applied. Only values
// computed here from the feature table are covered: for values parsed from tool
// output, whether that tool rarefied first is not known, so nothing is claimed.
export function diversityCountsNote(alphaBasis, betaBasis) {
  const computed = "worker_computed_from_real_feature_table_counts";
  const names = [];
  if (alphaBasis === computed) names.push("Alpha-diversity metrics (including Shannon)");
  if (betaBasis === computed) names.push("Bray–Curtis distances");
  if (!names.length) return null;
  return `${names.join(" and ")} use unrarefied feature-table counts. ` +
    "The reported rarefaction depth was not applied to them, so differences in sequencing depth between samples can affect these values." +
    (alphaBasis === computed ? " Shannon uses the natural logarithm (ln)." : "");
}
