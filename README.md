# Smart Bioinformatics AI

> **Research and education use only. Not a clinical diagnostic device.** Results are
> computational evidence. BLAST similarity does not prove species identity, nothing here is
> clinically validated, and nothing here may be used for treatment or patient-management
> decisions. See [Limitations](#limitations).

Smart Bioinformatics AI is a free, web-based set of bioinformatics tools with an AI Assistant.
No account or workspace setup is required. Every scientific value comes from an executed
tool or a stored result, never from a language model.

**Live preview (staging):** <https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev>

## Tools

| Tool | Page | What it does | Where it runs |
| --- | --- | --- | --- |
| Sequence check and statistics | `tools.html` | Validates DNA or protein FASTA; length, GC content, composition and N50 | In your browser |
| 16S identification | `16s.html` | Finds the closest reference organisms for a 16S rRNA sequence | NCBI BLASTN |
| Phylogenetics | `phylo.html` | MAFFT alignment and IQ-TREE maximum-likelihood tree | Galaxy Europe |
| Protein annotation | `protein.html` | Domains, families and GO terms for a UniProt accession or protein FASTA | UniProt, InterPro, EMBL-EBI |
| Microbiome analysis | `microbiome.html` | Multiplexed 16S reads to ASVs, taxonomy, diversity and ordination (QIIME 2, DADA2) | Galaxy Europe |
| BLAST results | `blast.html` | Filters, ranks and exports a BLAST tabular file you already have | In your browser |
| Taxonomy | `taxonomy.html` | Taxonomic consensus with support from BLAST results | In your browser |
| Microbiome Results Studio | `microbiome-studio.html` | Explores a completed microbiome result | Stored result |
| AI Assistant | `research-assistant.html` | Answers questions, reads attached files and calls the tools and public scientific services | Cloudflare Worker |

The site also has a run history (`history.html`) and a risk-coverage demonstration that uses
synthetic data (`benchmark.html`).

**Data handling:** browser tools read files on your device and upload nothing. External
tools send your input only after you press **Run**, and each page names the destination
next to its Run button. No sign-in is required.

The AI Assistant can also query Europe PMC, UniProt, InterPro, AlphaFold DB, RCSB PDB,
Reactome, Ensembl, Open Targets and NCBI Entrez. It shows every tool call and its status. See
[`docs/EXTERNAL_INTEGRATIONS.md`](docs/EXTERNAL_INTEGRATIONS.md).

## Architecture

```mermaid
flowchart LR
  U[Browser] -->|static pages| A[Cloudflare Worker<br/>web-platform/worker.js]
  A -->|non-API paths| S[Static assets<br/>web-platform/public]
  A -->|/api/*| F[API handlers<br/>web-platform/functions/api]
  F --> D[(Cloudflare D1)]
  F --> P[Providers<br/>web-platform/providers]
  P --> N[NCBI BLAST]
  P --> G[Galaxy Europe]
  P --> E[UniProt / InterPro / EMBL-EBI]
  P --> R[9Router<br/>language model routing]
  C[Python CLI<br/>python-engine] --- SH[Shared rules,<br/>schemas and test cases<br/>shared/]
  F --- SH
```

- **Frontend:** plain HTML, CSS and vanilla JavaScript in `web-platform/public/`. No
  framework and no build step.
- **Backend:** one Cloudflare Worker (`web-platform/worker.js`) routes `/api/*` to the
  handlers in `web-platform/functions/api/` and serves every other path from `public/`.
- **Storage:** Cloudflare D1 (binding `BLAST_DB`), schema in `web-platform/migrations/`.
  Private R2 artifact storage is optional and off unless configured.
- **Providers:** adapters for NCBI, Galaxy, UniProt/InterPro/EMBL-EBI and the 9Router model
  gateway in `web-platform/providers/`. Each provider has a feature flag in
  `web-platform/wrangler.toml`. The flags default to off and are on in staging only.
- **Python engine:** a command-line tool and library (`python-engine/src/smartbio`) for FASTA
  validation, BLAST analysis, local BLAST+, taxonomy consensus and benchmarking.
- **Shared contract:** sequence rules, JSON schemas, plugin manifests and test cases in
  `shared/`, so the Python and JavaScript implementations give the same results.

## Project layout

```text
smart-bioinformatics-toolkit/
├── web-platform/             # The product
│   ├── public/               # Static site: HTML pages, css/, js/, brand/, fonts/, media/
│   ├── worker.js             # Cloudflare Worker entry point
│   ├── functions/api/        # API handlers: ai, assistant, auth, blast, protein, providers,
│   │                         #   tools, workflow, workspace, artifacts
│   ├── providers/            # External service adapters (galaxy, ninerouter, external, ...)
│   ├── storage/              # R2 artifact storage and hashing helpers
│   ├── migrations/           # D1 schema, applied in order
│   ├── tests/                # Node unit tests (*.test.mjs) and Playwright suites (*.e2e.mjs)
│   ├── scripts/              # Test preflight and local QA servers
│   └── wrangler.toml         # Worker, D1 and environment configuration
├── python-engine/            # Python CLI (main.py), src/smartbio, tests
├── shared/                   # Rules, schemas, plugin manifests and shared test cases
├── scripts/                  # Benchmark, taxonomy-map and plugin-registry scripts,
│                             #   local agent setup, secrets helpers, live smoke tests
├── docs/                     # Architecture, design, milestone reports, evidence,
│                             #   deployment and plugin authoring
├── academic-deliverables/    # Research paper, reproducible notebook and its data
└── *.md                      # Product, architecture and integration documents (see Documentation)
```

## Quickstart

### Prerequisites

- **Node.js 22.5 or later** (CI uses Node 24) for the web platform and its tests.
- **Python 3.11** (the version CI uses) for the Python engine.
- **NCBI BLAST+** (`blastn`, `makeblastdb`, `blastdbcmd`), only for local BLAST runs and the
  benchmark. No installer is bundled.
- **Wrangler**, through `npx`, only to run the Worker locally or deploy it.

### Run the tests

```bash
cd web-platform
npm ci
npm test                       # Node unit tests
npm run lint:js
```

```bash
cd python-engine
python -m pip install -r requirements.txt
python -m pytest
```

Browser suites use Playwright. Install the browser once, then run a suite on its own:

```bash
cd web-platform
npx playwright install chromium
node tests/uiux_browser.e2e.mjs      # also: sixteen_s, phylo_page, tool_apps,
                                     # m7_17_1_studio_hardening, m7_23_orchestration_approval_handoff
```

CI (`.github/workflows/tests.yml`) runs the Python tests, the Node tests, those browser suites,
the plugin compliance checks and lint on every push and pull request.

### Run the site locally

The browser-only tools (sequence check, BLAST results, taxonomy) work from any static server:

```bash
cd web-platform
python -m http.server 8000 --directory public
```

To run the API as well, use the Worker with a local D1 database:

```bash
cd web-platform
npx wrangler d1 migrations apply smart-bioinformatics-toolkit-blast --local
npx wrangler dev
```

External providers stay off locally unless you enable them and set their secrets. Copy
`.dev.vars.example` to `.dev.vars` for local-only values. See
[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

### Python command-line tool

```bash
cd python-engine

# FASTA validation and statistics
python main.py validate --input ../shared/test-cases/dna_valid.fasta --type dna
python main.py stats    --input ../shared/test-cases/dna_valid.fasta --type dna --csv-out output/sequence_statistics.csv
python main.py analyze  --input ../shared/test-cases/dna_valid.fasta --type dna --out-dir output/demo-run

# BLAST tabular analyzer (standard outfmt 6, extended 11-column, or blastn_local_v1)
python main.py blast --input ../shared/test-cases/blast_sample.tsv --schema auto --min-query-coverage 80 \
  --query-lengths ../shared/test-cases/ql.tsv --out-dir output/blast-run

# Local BLAST+ (requires blastn and a local database)
python main.py blast-run --input ../shared/test-cases/dna_valid.fasta --database /path/to/16S_ribosomal_RNA \
  --task megablast --evalue 1e-5 --max-target-seqs 500 --threads 1 --out-dir output/local_blast

# Taxonomy consensus and verdict
python main.py taxonomy --input ../shared/test-cases/verdict_pipeline.tsv \
  --taxonomy-map ../shared/test-cases/verdict_pipeline_map.tsv --schema blastn_local_v1 --out-dir output/verdict-demo
```

Commands: `validate`, `stats`, `analyze`, `blast`, `blast-run`, `taxonomy`,
`benchmark-queries`, `benchmark-eval`. Run `python main.py <command> -h` for options.

## Deployment

The project deploys as a Cloudflare Worker with static assets and D1.

- **Staging:** every push to `phase-1-robustness-safety` that passes CI applies the D1
  migrations and deploys the `staging` environment. Post-deploy checks then run against the
  live staging site.
- **Production:** CI never deploys production. The external providers are off in
  production.

Secrets are set with `wrangler secret put` per environment and are never committed. See
[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) for the full procedure, the migration order and the
names of the required secrets.

## Reference

### Sequence validation rules

The accepted symbols are configured in `shared/sequence-rules.json`.

- DNA accepts the IUPAC nucleotide alphabet `ACGTRYSWKMBDHVN`. `U` is not accepted in DNA mode.
- Protein accepts the standard amino acids plus `B`, `Z`, `J`, `X`, `U`, `O` and `*` (stop).
- Lowercase letters are normalised to uppercase. Spaces and tabs inside sequence lines are
  ignored. The identifier is the first whitespace-delimited header token.
- Duplicate identifiers are flagged; every record sharing one is invalid.
- Ambiguous but valid IUPAC DNA symbols are warnings, not errors. For protein, `B`, `Z`, `J`,
  `X`, `U` and `O` are non-canonical, and `*` is counted separately as a stop symbol.
- DNA GC% is `(G + C) / (A + C + G + T) * 100`. Ambiguous bases are excluded from the
  denominator and counted separately.
- Statistics use only valid, non-empty records. N50 is the length at which the cumulative
  length of sequences, sorted longest first, reaches 50% of the total. L50 is the number of
  sequences needed to reach that point.

### BLAST results analyzer

Imports a tabular BLAST file produced elsewhere; it does not run BLAST. It supports
standard 12-column outfmt 6, extended 11-column and `blastn_local_v1`. The schema is chosen
explicitly or inferred from a uniform column count; mixed counts require an explicit choice.

- **Query coverage** is `(|qend - qstart| + 1) / qlen * 100`, and only when `qlen` is
  available. It is never invented for standard input.
- **Ranking:** rows are ranked within each query by bitscore, then E-value, identity and
  aligned length. Ties are kept.
- **Exports:** full JSON and a CSV of the displayed rows.

### Local BLAST+ (`blast-run`)

Runs an installed `blastn` and feeds its tabular output into the analyzer.

- **Outputs:**
  - `blast_results.tsv`
  - `filtered_results.csv`
  - `analysis.json`
  - `blast_run.json`, which records parameters, version, hashes, timing and warnings
  - `execution.log`
- **Hit limit:** `max_target_seqs` can truncate tied hits. The tool warns when a query
  reaches the limit.

### Taxonomy analyzer

Builds a transparent consensus from compatible BLAST TSV.

- **Taxonomy map:** the optional mapping TSV has the header
  `taxid  scientific_name  rank  parent_taxid  full_lineage`.
- **Consensus:** the tool groups hits by query and ranks candidates. It keeps exact ties at
  the cutoff, then computes the lowest common ancestor and support fractions over unique
  species-level units.
- **No hits:** queries with no hits are reported as insufficient evidence.
- **Defaults:** `--top-n 10` and `--min-consensus 0.8` are experimental, not biological
  standards.

### Benchmark

The benchmark protocol is in [`docs/BENCHMARK_PROTOCOL.md`](docs/BENCHMARK_PROTOCOL.md), with
`scripts/build_taxonomy_map.py`, `scripts/run_benchmark.py` and `scripts/generate_results.py`.

It cannot run from a clean clone. The NCBI reference, taxdump and accession-to-taxid mapping
must be downloaded first into `benchmark_data/`, which is not tracked in Git.

Earlier benchmark figures came from that untracked folder and are **unverified in this
repository**. Do not quote them before the benchmark is rerun.

## Limitations

- **Research and education only.** Not a validated clinical diagnostic device. Support
  fractions are evidence fractions, not calibrated probabilities.
- **98.65% identity is a screening reference, not a universal species boundary.** A lower
  value does not establish a novel species.
- **Difficult groups need curator review.** The groups in `shared/difficult-groups.json`
  (Bacillus cereus group, mitis-group viridans streptococci, Escherichia/Shigella) are marked
  `needs_curator_review: true`. See [`docs/EXPERT_REVIEW_REQUEST.md`](docs/EXPERT_REVIEW_REQUEST.md).
- **No name-drift check.** There is no nomenclatural-validity check. See
  [`docs/NAME_DRIFT_NOTES.md`](docs/NAME_DRIFT_NOTES.md).
- **FASTA is not sequencing quality.** There are no per-base Phred scores. N50 and L50 are
  descriptive metrics, not identification evidence.
- **External services can be slow or unavailable.** Results appear only after the provider
  returns them and the checks pass. Incomplete runs are not presented as results.

Scientific and external claims are tracked in [`docs/EVIDENCE_LEDGER.md`](docs/EVIDENCE_LEDGER.md).
Rows marked UNVERIFIED there are not settled fact.

## Documentation

| Topic | Documents |
| --- | --- |
| Product | [`PRODUCT_VISION.md`](PRODUCT_VISION.md), [`PRODUCT_REQUIREMENTS.md`](PRODUCT_REQUIREMENTS.md), [`COMPETITOR_ANALYSIS.md`](COMPETITOR_ANALYSIS.md) |
| Architecture | [`SYSTEM_ARCHITECTURE.md`](SYSTEM_ARCHITECTURE.md), [`AI_AGENT_ARCHITECTURE.md`](AI_AGENT_ARCHITECTURE.md), [`PROVIDER_INTEGRATION_ARCHITECTURE.md`](PROVIDER_INTEGRATION_ARCHITECTURE.md), [`COMPUTE_INFRASTRUCTURE.md`](COMPUTE_INFRASTRUCTURE.md), [`shared/AI_PLATFORM_CONTRACT.md`](shared/AI_PLATFORM_CONTRACT.md) |
| Integrations | [`GALAXY_API_INTEGRATION.md`](GALAXY_API_INTEGRATION.md), [`NINEROUTER_INTEGRATION.md`](NINEROUTER_INTEGRATION.md), [`docs/EXTERNAL_INTEGRATIONS.md`](docs/EXTERNAL_INTEGRATIONS.md), [`VERIFIED_TOOL_CATALOG.md`](VERIFIED_TOOL_CATALOG.md), [`WORKFLOW_CATALOG.md`](WORKFLOW_CATALOG.md) |
| Privacy and security | [`DATA_TRANSFER_AND_PRIVACY.md`](DATA_TRANSFER_AND_PRIVACY.md), [`PROVIDER_USAGE_POLICY.md`](PROVIDER_USAGE_POLICY.md), [`docs/PRIVACY_NOTE.md`](docs/PRIVACY_NOTE.md), [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md) |
| Design | [`web-platform/docs/PLATFORM_DESIGN_SYSTEM.md`](web-platform/docs/PLATFORM_DESIGN_SYSTEM.md) |
| Operations | [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md), [`scripts/agent-setup/README.md`](scripts/agent-setup/README.md), [`IMPLEMENTATION_ROADMAP.md`](IMPLEMENTATION_ROADMAP.md) |
| Science | [`docs/SCIENTIFIC_RULES.md`](docs/SCIENTIFIC_RULES.md), [`docs/BENCHMARK_PROTOCOL.md`](docs/BENCHMARK_PROTOCOL.md), [`docs/CONTRACTS.md`](docs/CONTRACTS.md) |
| Plugins | [`docs/plugins/PLUGIN_AUTHORING.md`](docs/plugins/PLUGIN_AUTHORING.md) |
| Reports | Milestone and acceptance reports in [`docs/`](docs/), for example [`STAGING_ACCEPTANCE_REPORT.md`](STAGING_ACCEPTANCE_REPORT.md) and [`M7_FINAL_REPORT.md`](M7_FINAL_REPORT.md) |

## Development rules

- Keep the frontend framework-free: HTML, CSS and vanilla JavaScript only.
- Keep each tool usable on its own; do not force a single pipeline.
- Do not send a user's data anywhere unless the user starts that action, and name the
  destination before they do.
- Never present a value from a language model as a scientific result. Show missing data as
  missing.
- Add Python and JavaScript tests whenever validation or metric behaviour changes, and keep
  the two implementations consistent through `shared/`.
- Never commit secrets. Record third-party dependencies and licences in
  [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) before reusing code.

## Academic deliverables

[`academic-deliverables/`](academic-deliverables/README.md) contains:
- the manuscript source;
- a runnable Jupyter notebook;
- a provenance-labelled summary of the stored microbiome run `job_a8817e35d7534d98`.

The notebook reruns the FASTA analysis from project code and reads the microbiome values from
the stored snapshot. It does not rerun the Galaxy workflow.

## Licence

See [`LICENSE`](LICENSE) and [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
