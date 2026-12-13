const CONSENSUS_STATUS = new Set([
  "species_agreement","ambiguous_species","higher_rank_only","conflicting_lineages","insufficient_evidence",
]);
const VERDICT_STATUS = new Set([
  "species_supported","group_level_only","genus_level_only","below_screening_threshold","insufficient_evidence",
]);
function safeStatus(value, allowed) {
  return typeof value === "string" && allowed.has(value) ? value : "insufficient_evidence";
}
export function consensusStatusToken(value) {
  return safeStatus(value, CONSENSUS_STATUS);
}
export function verdictStatusToken(value) {
  return safeStatus(value, VERDICT_STATUS);
}
export function safeEvidenceHref(value) {
  if (typeof value !== "string" || value.length > 2048 || value.trim() !== value) return null;
  let parsed;
  try { parsed = new URL(value); } catch { return null; }
  if (!["http:","https:"].includes(parsed.protocol)) return null;
  if (!parsed.hostname || parsed.username || parsed.password) return null;
  return parsed.href;
}
