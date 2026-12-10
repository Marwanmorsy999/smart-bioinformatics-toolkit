// Conservative objective defaults for fixed-purpose analysis pages.
// These are editable prompts, not inferred results or scientific claims.
const OBJECTIVES = Object.freeze({
  "16s": "Identify taxa for the supplied 16S rRNA sequence(s) using BLASTN evidence and conservative taxonomy assessment.",
  phylogenetics: "Infer evolutionary relationships among the supplied homologous nucleotide sequences using multiple-sequence alignment and phylogenetic tree inference.",
  protein: "Annotate the supplied protein sequence(s) using available reference, domain and functional evidence.",
  microbiome: "Characterize microbial community composition and diversity using validated quality control, denoising, taxonomy and diversity analyses."
});

export function defaultObjectiveFor(workflow) {
  return Object.hasOwn(OBJECTIVES, workflow) ? OBJECTIVES[workflow] : "";
}

export function fillDefaultObjective(field, workflow) {
  if (!field || typeof field.value !== "string" || field.value.trim()) return false;
  const objective = defaultObjectiveFor(workflow);
  if (!objective) return false;
  field.value = objective;
  return true;
}
