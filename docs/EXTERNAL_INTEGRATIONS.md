# External Scientific Integrations

This document describes the external scientific service adapters available to the
AI Assistant, their tools, data destinations, configuration and honest limits.

Source: `web-platform/providers/external/` (adapters) and
`web-platform/functions/api/assistant/external-tools.js` (assistant tool contract).

## Design

- Every adapter has a fixed HTTPS base URL. The model never supplies a URL or
  arbitrary request target.
- All inputs are validated before any network call.
- Every request has a timeout, bounded retries for transient failures (HTTP 429
  and 5xx, network errors) and a response-size ceiling. Authentication failures
  and malformed input are never retried.
- Every tool result carries a common contract: tool id, execution state, result
  summary, provenance (service, endpoint, retrieved time), limitations and an
  honest typed error on failure.
- Every request sends a generic `User-Agent`; AlphaFold DB refuses requests without one.
- Database identifiers in a reply (ChEMBL, PMID, DOI, InterPro, Reactome, KEGG, dbSNP,
  GO, Ensembl, ClinicalTrials.gov and disease ontology IDs) are removed unless a tool
  result or the researcher supplied them (`functions/api/assistant/_id-grounding.js`).
- External values are provider-reported. The platform does not claim to
  independently validate them.
- Adapters accept an injected HTTP fetch, so tests are deterministic and offline.

## Services and tools

| Service | Tool ids | Access | Data sent | Configuration |
|---|---|---|---|---|
| Europe PMC | `literature.search`, `literature.get` | Read-only public API | Search terms or public identifier | None. Disable with `EXTERNAL_EUROPEPMC_ENABLED=false`. |
| UniProt | `protein.uniprot` | Read-only public API | Public accession | None. Disable with `EXTERNAL_UNIPROT_ENABLED=false`. |
| InterPro | `protein.interpro` | Read-only public API (precomputed matches, not an executed scan) | Public accession | None. Disable with `EXTERNAL_INTERPRO_ENABLED=false`. |
| AlphaFold DB | `structure.alphafold` | Read-only public API | Public accession | None. Disable with `EXTERNAL_ALPHAFOLD_ENABLED=false`. |
| RCSB PDB | `structure.pdb` | Read-only public API | Search terms or public identifier | None. Disable with `EXTERNAL_RCSB_PDB_ENABLED=false`. |
| Reactome | `pathway.reactome` | Read-only public API | Search terms or public identifier | None. Disable with `EXTERNAL_REACTOME_ENABLED=false`. |
| Ensembl | `gene.ensembl`, `variant.ensembl` | Read-only public API | Gene symbol or dbSNP ID | None. Disable with `EXTERNAL_ENSEMBL_ENABLED=false`. |
| Open Targets | `target.open_targets`, `drug.open_targets` | Read-only public API | Gene symbol, drug name or ChEMBL ID | None. Disable with `EXTERNAL_OPEN_TARGETS_ENABLED=false`. |
| NCBI Entrez | `ncbi.entrez` | Read-only E-utilities | Search terms | Optional `NCBI_TOOL_EMAIL`, `NCBI_API_KEY`. Disable with `EXTERNAL_NCBI_ENABLED=false`. |
| EMBL-EBI Job Dispatcher (MAFFT) | `alignment.mafft`, `alignment.mafft_status`, `alignment.mafft_result` | Submit, poll, retrieve | Multi-record FASTA **after explicit confirmation** | `EBI_TOOL_EMAIL` (or `EXTERNAL_CONTACT_EMAIL`) is required for submission. Disable with `EXTERNAL_EBI_ENABLED=false`. |

Shared optional setting: `EXTERNAL_HTTP_TIMEOUT_MS` (default 15000, clamped
1000-30000 for read tools; the MAFFT adapter uses 20000, max 60000).

## Confirmation and privacy

- Read-only public database lookups (`literature.*`, `protein.uniprot`,
  `protein.interpro`, `structure.alphafold`, `structure.pdb`, `pathway.reactome`,
  `gene.ensembl`, `variant.ensembl`, `target.open_targets`, `drug.open_targets`, `ncbi.entrez`, MAFFT status/result)
  send only the query or public identifier. They need no account.
- `alignment.mafft` transfers FASTA sequences to EMBL-EBI. A first call without
  `confirm_external_transfer=true` returns a disclosure card and sends nothing.
  The submission happens only when the user clearly requested it and the model
  passes `confirm_external_transfer=true` for that FASTA.
- Without an operator contact email configured through `EBI_TOOL_EMAIL`
  (or `EXTERNAL_CONTACT_EMAIL`), `alignment.mafft` fails closed with
  `configuration_required`. Set the variable on the staging Worker with
  `wrangler secret put EBI_TOOL_EMAIL --env staging` to enable submission.
- NCBI BLAST submission is **not** duplicated here. It stays behind the existing
  consent-gated `/api/blast/*` flow on the 16S identification page.

## Known limits

- InterPro results paginate at up to 3 pages (600 entries) and set
  `truncated: true` when more pages exist.
- Long tool results are retained in full on the researcher-facing result card.
  The model-facing copy is bounded and explicitly marks
  `model_context_truncated: true`; it is never silently truncated.
- Live acceptance of each public API depends on provider availability and
  network reachability from Cloudflare. Offline tests use injected stubs and do
  not prove live connectivity.
