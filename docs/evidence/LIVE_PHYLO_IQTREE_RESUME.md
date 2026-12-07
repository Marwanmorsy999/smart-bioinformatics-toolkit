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

## Final live staging acceptance — PASS

**Completed:** 2026-12-07, staging Worker v213, source commit `14a01275b55cb5171a644c87d0397873c5da8121`.

- GitHub Actions run: https://github.com/Marwanmorsy999/smart-bioinformatics-toolkit/actions/runs/47744193590
- Output application run: `run_f362037be8f8a698`
- Output history: `11ac94870d0bb33a2537491ac94e1fca`
- Input: six public NCBI 16S reference records, lengths 1467, 1544, 1488, 1530, 1550 and 1527 bp
- Input SHA-256: `eea2c33d562187dbb72a976160b355a8780944b101cecefeb98770a6645a00ea`

### Provider execution

| Tool | Version | Existing Galaxy job | Final state |
|---|---|---|---|
| MAFFT | 7.526+galaxy2 | `4838ba20a6d867657c073755a8207b98` | `ok` |
| IQ-TREE | 3.1.4+galaxy1 | `4838ba20a6d86765b8ece7c3e1f2ee69` | `ok` |

Both were resumed from their existing jobs. The recovery performed **zero** additional uploads and **zero** new MAFFT or IQ-TREE submissions.

### Scientific validation and artifacts

- Workflow response: HTTP 200; `workflow_completed=true`
- Alignment validation: pass; six records; alignment valid
- Tree validation: pass; tree valid; no warnings
- Retrieved MAFFT alignment: `MAFFT on dataset 1`, 9,796 bytes, SHA-256 `529d98c6f0a76d049ab2a1b0a9550eeaa981ea094eabe68657bba066aa6e53cd`
- IQ-TREE final Newick selected from the report (`iqtree_report_final_tree`): 315 bytes, SHA-256 `6d594c3e3b75b6f16c156e2858e3b12adb36261c5ba3c9cf59255698c95aeead`
- Independent Newick parse: six uniquely labelled tips — Escherichia coli, Salmonella enterica, Shigella flexneri, Klebsiella pneumoniae, Bacillus subtilis and Pseudomonas aeruginosa reference records.
- Galaxy retrieval returned four files: MAFFT alignment, IQ-TREE BIONJ starting tree, IQ-TREE maximum-likelihood tree, and IQ-TREE report/final-tree file.

### Persisted workflow provenance

All seven persisted D1 workflow steps for `run_f362037be8f8a698` are `succeeded`:

| Step | Persisted job ID |
|---|---|
| upload_input | `job_69a076e8d133534d` |
| galaxy_mafft | `job_acc6a384da5e92cb` |
| galaxy_iqtree | `job_6078c5fc8cec0251` |
| retrieve_outputs | `job_dd6cb0cb6c2e028b` |
| validate_alignment | `job_5c8e9aef351207ff` |
| validate_tree | `job_4d03cf90a2796022` |
| generate_report | `job_7d544e41bc2833f0` |

The final GitHub acceptance run passed Python, JavaScript, plugin compliance, staging deployment, live approval-gate verification, and read-only recovery acceptance. Production was not targeted.
