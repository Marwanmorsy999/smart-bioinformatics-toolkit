# Platform route inventory and integration audit

Audit scope: all top-level HTML files under `web-platform/public/` in the updated PR branch.

## Public page inventory

| Route | Purpose / destination |
|---|---|
| `index.html` | Homepage and main navigation |
| `tools.html` | Tool directory and local sequence analysis |
| `16s.html` | 16S identification workflow |
| `blast.html` | BLAST interface and results |
| `taxonomy.html` | Taxonomy analysis |
| `microbiome.html` | Microbiome workflow |
| `microbiome-studio.html` | Results Studio |
| `phylo.html` | Phylogenetics workflow |
| `protein.html` | Protein validation and annotation |
| `workspace.html` | Research workspace |
| `workbench.html` | Workbench and workflow orchestration |
| `ai.html` | AI Research Workspace (separate from the public chat Assistant) |
| `history.html` | Research history |
| `benchmark.html` | Benchmark and limitations |
| `research-use.html` | Research-use and evidence limitations |
| `research-assistant.html` | Canonical public AI Assistant |
| `assistant.html` | Legacy route; noindex canonical redirect to the canonical Assistant |

## Findings

- 17 top-level HTML routes were discovered and inventoried.
- Every internal anchor link targeting another top-level HTML page resolved to an existing file.
- Every internal HTML fragment target and same-page fragment checked against a declared element ID.
- No broken internal HTML links or missing linked fragments were found in this static audit.
- The homepage retains links to `research-use.html` and `research-assistant.html`.
- Research-use retains an explicit link to the canonical Assistant.
- `workspace.html`, `workbench.html`, and `ai.html` remain distinct destinations; the Workbench still links to the research workspace and AI Research Workspace.
- Other pages retain direct navigation to `research-assistant.html`.
- `assistant.html` is intentionally retained as a legacy alias. Its canonical/noindex metadata, visible fallback link, meta refresh, and same-origin redirect script preserve the incoming query string and fragment.

## Scope and limitations

This is a source-level static route and fragment audit. It does **not** claim that every route was opened in a real browser, that browser back/forward and refresh were exercised, or that every API endpoint or external provider URL was tested. Those require the browser/staging checks listed in the PR validation report. No blanket homepage redirect was added, and no route was removed to make the audit pass.
