# One-time live phylogenetics staging acceptance

This marker deliberately enables one live Galaxy execution in the staging Worker.

Input:
- Six public 16S reference sequences.
- NCBI accession metadata is preserved alongside the FASTA panel.
- No private researcher dataset is used.

Execution:
- The deployed phylogenetics page supplies the human approval checkbox.
- The Worker independently checks the verified human session, approval, egress consent, provider enablement and usage governor.
- The Worker-side Galaxy secret is used internally; no credential is read into browser code or CI output.
- MAFFT alignment and IQ-TREE inference are submitted once, then actual outputs are retrieved and validated.
- No NCBI BLAST or InterProScan job is part of this run.

Acceptance requires a real completed workflow, six aligned records, valid Newick, and persisted job/provenance evidence. A failure is recorded as a failure, not substituted with sample output.
