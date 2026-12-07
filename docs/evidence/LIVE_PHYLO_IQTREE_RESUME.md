# Read-only recovery checkpoint for live staging phylogenetics

This one-time checkpoint resumes the two already-submitted Galaxy jobs. It must not submit either tool again.

- Original input history: `11ac94870d0bb33a3ba34b64adc1aa2d`
- Existing MAFFT job: `4838ba20a6d867657c073755a8207b98` (observed state: `ok`)
- Existing IQ-TREE job: `4838ba20a6d86765b8ece7c3e1f2ee69` (previously returned non-terminal timeout from the Worker's bounded poll)
- Existing MAFFT recovery application run: `run_7ac862dd8e2749d7`
- Reference FASTA SHA-256: `eea2c33d562187dbb72a976160b355a8780944b101cecefeb98770a6645a00ea`

The acceptance polls both exact provider jobs through the authenticated, server-side Galaxy status route. Only when both are succeeded does it invoke the approved application resume path. That path verifies provider outputs against actual history contents, downloads alignment/tree/report artifacts, validates the alignment and Newick, and performs independent output SHA-256 checks. No new Galaxy upload, MAFFT submission or IQ-TREE submission is allowed.

## Verified final-tree representation

The completed recovery returned a valid six-tip Newick tree from the final-tree section of the genuine IQ-TREE report (`tree_source=iqtree_report_final_tree`). The browser acceptance now independently parses that Newick with the application's own parser and verifies six uniquely labelled tips and a reproducible SHA-256. It no longer requires a separate Galaxy artifact to be classified as `kind=tree`.
