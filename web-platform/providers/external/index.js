// Registry of external scientific service adapters.
//
// Adapters are independently testable modules with fixed HTTPS endpoints,
// injected HTTP transport, input validation, retries, timeouts and typed
// results. The assistant reaches external services only through the tools
// declared here. Only web.read takes a URL, and only one the researcher wrote or
// a lookup returned.

import { createEuropePmcAdapter } from "./europepmc.js";
import { createUniProtAdapter } from "./uniprot.js";
import { createInterProAdapter } from "./interpro.js";
import { createAlphaFoldAdapter } from "./alphafold.js";
import { createNcbiEntrezAdapter } from "./entrez.js";
import { createEbiMafftAdapter } from "./ebi-mafft.js";
import { createRcsbPdbAdapter } from "./rcsb-pdb.js";
import { createReactomeAdapter } from "./reactome.js";
import { createEnsemblAdapter } from "./ensembl.js";
import { createOpenTargetsAdapter } from "./open-targets.js";
import { createWebAdapter } from "./web.js";

export const EXTERNAL_TOOL_TO_SERVICE = Object.freeze({
  "literature.search": "europepmc",
  "literature.get": "europepmc",
  "protein.uniprot": "uniprot",
  "protein.interpro": "interpro",
  "structure.alphafold": "alphafold",
  "structure.pdb": "rcsb_pdb",
  "pathway.reactome": "reactome",
  "gene.ensembl": "ensembl",
  "variant.ensembl": "ensembl",
  "target.open_targets": "open_targets",
  "drug.open_targets": "open_targets",
  "ncbi.entrez": "ncbi_entrez",
  "alignment.mafft": "ebi_mafft",
  "alignment.mafft_status": "ebi_mafft",
  "alignment.mafft_result": "ebi_mafft",
  "web.search": "web",
  "web.read": "web"
});

export const EXTERNAL_TOOL_IDS = Object.freeze(Object.keys(EXTERNAL_TOOL_TO_SERVICE));

// Static descriptions of each external tool's data destinations and risk. Used
// by the capability manifest so the assistant never overstates availability.
export const EXTERNAL_TOOL_META = Object.freeze({
  "literature.search": { destination: "Europe PMC (public literature index)", sends_user_data: "search terms only" },
  "literature.get": { destination: "Europe PMC (public literature index)", sends_user_data: "public record identifier only" },
  "protein.uniprot": { destination: "UniProt REST API", sends_user_data: "public accession only" },
  "protein.interpro": { destination: "InterPro API", sends_user_data: "public accession only" },
  "structure.alphafold": { destination: "AlphaFold DB API", sends_user_data: "public accession only" },
  "structure.pdb": { destination: "RCSB Protein Data Bank", sends_user_data: "search terms or public identifier only" },
  "pathway.reactome": { destination: "Reactome Content Service", sends_user_data: "search terms or public identifier only" },
  "gene.ensembl": { destination: "Ensembl REST API", sends_user_data: "gene symbol only" },
  "variant.ensembl": { destination: "Ensembl REST API", sends_user_data: "public variant identifier only" },
  "target.open_targets": { destination: "Open Targets Platform", sends_user_data: "gene symbol only" },
  "drug.open_targets": { destination: "Open Targets Platform", sends_user_data: "drug name or public identifier only" },
  "ncbi.entrez": { destination: "NCBI Entrez E-utilities", sends_user_data: "search terms only" },
  "alignment.mafft": { destination: "EMBL-EBI Job Dispatcher", sends_user_data: "FASTA sequences after explicit confirmation" },
  "alignment.mafft_status": { destination: "EMBL-EBI Job Dispatcher", sends_user_data: "job identifier only" },
  "alignment.mafft_result": { destination: "EMBL-EBI Job Dispatcher", sends_user_data: "job identifier only" },
  "web.search": { destination: "Web search provider or Wikipedia", sends_user_data: "search terms only" },
  "web.read": { destination: "The requested public web page", sends_user_data: "page address only" }
});

export function createExternalRegistry(env = {}) {
  const adapters = [
    createEuropePmcAdapter(env),
    createUniProtAdapter(env),
    createInterProAdapter(env),
    createAlphaFoldAdapter(env),
    createNcbiEntrezAdapter(env),
    createEbiMafftAdapter(env),
    createRcsbPdbAdapter(env),
    createReactomeAdapter(env),
    createEnsemblAdapter(env),
    createOpenTargetsAdapter(env),
    createWebAdapter(env)
  ];
  const byId = new Map(adapters.map((adapter) => [adapter.id, adapter]));
  const toolIndex = new Map();
  for (const adapter of adapters) {
    for (const [toolId, handler] of Object.entries(adapter.tools ?? {})) {
      toolIndex.set(toolId, { adapter, handler });
    }
  }
  return {
    adapters,
    getService(id) { return byId.get(id) ?? null; },
    hasTool(toolId) { return toolIndex.has(toolId); },
    manifest() {
      return adapters.map((adapter) => {
        const availability = adapter.availability();
        return {
          service: adapter.id,
          name: adapter.name,
          description: adapter.description,
          homepage: adapter.homepage,
          availability,
          tools: Object.keys(adapter.tools ?? {}).map((toolId) => ({
            tool_id: toolId,
            ...EXTERNAL_TOOL_META[toolId],
            available: availability.available === true
          }))
        };
      });
    },
    async execute(toolId, args = {}, deps = {}) {
      const entry = toolIndex.get(toolId);
      if (!entry) {
        return {
          ok: false, tool_id: toolId, execution_state: "rejected",
          error: { code: "unknown_external_tool", message: "That external service tool is not registered." }
        };
      }
      const availability = entry.adapter.availability();
      if (availability.available !== true) {
        return {
          ok: false, tool_id: toolId, execution_state: "unavailable",
          error: {
            code: availability.reason || "service_unavailable",
            message: `${entry.adapter.name} is not available in this deployment (${availability.reason || "unavailable"}).`
          }
        };
      }
      const result = await entry.handler(args, deps);
      return { ok: true, tool_id: toolId, service: entry.adapter.id, execution_state: "completed", data: result };
    }
  };
}

export {
  createEuropePmcAdapter, createUniProtAdapter, createInterProAdapter,
  createAlphaFoldAdapter, createNcbiEntrezAdapter, createEbiMafftAdapter,
  createRcsbPdbAdapter, createReactomeAdapter, createEnsemblAdapter, createOpenTargetsAdapter, createWebAdapter
};
export { ExternalServiceError } from "./contract.js";
