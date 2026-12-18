# Academic discussion deliverables

This directory keeps reproducibility sources associated with the project discussion.

## Contents
- `Smart_Bioinformatics_AI_Reproducible_Notebook.ipynb`: runnable FASTA analysis using this repository's Python engine, plus inspection and plotting of a genuine microbiome result summary.
- `data/microbiome_result_summary.json`: extracted values and checksums from stored result run `job_a8817e35d7534d98`.
- `research_paper.md`: concise manuscript summary. The complete six-section editable paper with references is distributed as `Smart_Bioinformatics_AI_Research_Paper.docx` in the project discussion package.

## Run the notebook
From the repository root:

```bash
python -m pip install -r python-engine/requirements.txt
python -m pip install jupyter matplotlib
jupyter lab
```

Open this folder's notebook and run all cells. The notebook imports `smartbio.fasta` and `smartbio.statistics` from `python-engine/src`; it reads the FASTA fixture from `shared/test-cases/dna_valid.fasta`.

## Evidence boundary
The FASTA calculations are recomputed from project code. The microbiome values are read from the extracted summary of `web-platform/public/preview/m715-result-snapshot.json`; the notebook does not redownload raw reads or rerun the remote Galaxy/QIIME 2 pipeline. PCoA values are descriptive only. Faith's PD and per-sample QC were unavailable in that stored run. Synthetic BLAST fixtures are software tests, not biological observations.

Research and education use only; not a clinical diagnostic tool.
