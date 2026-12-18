# Academic discussion deliverables

## Contents
- `Smart_Bioinformatics_AI_Reproducible_Notebook.ipynb`: runnable FASTA analysis using this repository's Python engine and inspection of a genuine microbiome result summary.
- `research_paper.md`: manuscript source with Abstract, Introduction, Methods, Results, Discussion, and References.
- `data/microbiome_result_summary.json`: extracted summary of run `job_a8817e35d7534d98`.

## Run the notebook
From the repository root, install the Python dependencies and Jupyter, then launch Jupyter:

```bash
python -m pip install -r python-engine/requirements.txt
python -m pip install jupyter matplotlib
jupyter lab
```

Open this folder's notebook and run all cells. FASTA outputs are computed from `shared/test-cases/dna_valid.fasta` using the project source. The microbiome summary is read from the committed run snapshot; no remote workflow is rerun in the notebook.

## Scientific limitations
The microbiome values are descriptive, not inferential. The notebook does not claim statistical significance or 16S identification accuracy. Per-sample QC and Faith's PD were unavailable in the stored run. Synthetic BLAST fixtures are software tests only. Research and education use only; not a clinical diagnostic tool.
