// Open Targets Platform adapter — drugs and diseases linked to a human gene,
// and drug records with ChEMBL IDs.
// Documented API: https://platform-docs.opentargets.org/data-access/graphql-api
// The GraphQL documents are fixed here; callers supply only variables.

import {
  asArray, asObject, assertInput, clampInt, ExternalServiceError, firstString, nowIso,
  requestExternal, resolveFetcher, safeString, timeoutFrom
} from "./contract.js";

export const SERVICE_ID = "open_targets";
const URL_GRAPHQL = "https://api.platform.opentargets.org/api/v4/graphql";
const STAGE_ORDER = ["APPROVAL", "PHASE_4", "WITHDRAWAL", "PHASE_3", "PHASE_2_3", "PHASE_2", "PHASE_1_2", "PHASE_1"];
const STAGE_NOTE = "max_stage is the highest reported to Open Targets for the drug in any indication and region; use it to say whether a drug is approved. stage_in_target_evidence covers only the reports linked to this gene and is given where it differs. APPROVAL is not specific to the FDA, and PHASE_4 usually means post-marketing study. Salts are listed separately.";

const SEARCH = "query($q:String!,$e:[String!]){search(queryString:$q,entityNames:$e,page:{index:0,size:5}){hits{id name object{... on Target{approvedSymbol}}}}}";
const TARGET = "query($id:String!,$n:Int!){target(ensemblId:$id){id approvedSymbol approvedName drugAndClinicalCandidates{count rows{maxClinicalStage drug{id name drugType maximumClinicalStage mechanismsOfAction{rows{mechanismOfAction actionType targets{id}}}}}} associatedDiseases(page:{index:0,size:$n}){count rows{score disease{id name}}}}}";
const DRUG = "query($id:String!){drug(chemblId:$id){id name drugType maximumClinicalStage description mechanismsOfAction{rows{mechanismOfAction actionType targets{id approvedSymbol}}} indications{count rows{maxClinicalStage disease{id name}}}}}";

const stageRank = (stage) => { const rank = STAGE_ORDER.indexOf(stage); return rank < 0 ? STAGE_ORDER.length : rank; };

export function createOpenTargetsAdapter(env = {}) {
  const disabled = env?.EXTERNAL_OPEN_TARGETS_ENABLED === "false";
  const timeoutMs = timeoutFrom(env);

  async function graphql(tool, query, variables, deps) {
    const { data } = await requestExternal({
      service: SERVICE_ID, tool, fetcher: resolveFetcher(env, deps), url: URL_GRAPHQL, method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query, variables }),
      timeoutMs, attempts: 2, signal: deps.signal, maxBytes: 4_000_000
    });
    if (asArray(data.errors).length || !data.data) {
      throw new ExternalServiceError({ service: SERVICE_ID, tool, code: "provider_error", message: "Open Targets could not answer the query." });
    }
    return data.data;
  }
  const notFound = (tool, message) => new ExternalServiceError({ service: SERVICE_ID, tool, code: "not_found", message });
  const provenance = (deps) => ({ service: SERVICE_ID, source: "Open Targets Platform", url: URL_GRAPHQL, retrieved_at: nowIso(deps.now) });

  async function target(args = {}, deps = {}) {
    const tool = "target.open_targets";
    const gene = firstString(args.gene).toUpperCase();
    assertInput(/^[A-Z0-9][A-Z0-9._-]{0,39}$/.test(gene), { service: SERVICE_ID, tool, message: "Provide a human gene symbol, for example EGFR." });
    let id = /^ENSG\d{11}$/.test(gene) ? gene : null;
    if (!id) {
      const found = await graphql(tool, SEARCH, { q: gene, e: ["target"] }, deps);
      // Only an exact symbol match is accepted; a near match is a different gene.
      id = asArray(found.search?.hits).find((hit) => String(hit?.object?.approvedSymbol).toUpperCase() === gene)?.id ?? null;
      if (!id) throw notFound(tool, `Open Targets has no human gene with the approved symbol ${gene}.`);
    }
    const limit = clampInt(args.limit, { fallback: 40, min: 1, max: 60 });
    const record = (await graphql(tool, TARGET, { id, n: 10 }, deps)).target;
    if (!record) throw notFound(tool, "Open Targets returned no record for that gene.");
    const drugs = asArray(record.drugAndClinicalCandidates?.rows).filter((row) => row?.drug?.id).map((row) => ({
      chembl_id: safeString(row.drug.id, 30), name: safeString(row.drug.name, 120),
      // The drug's own stage decides whether it is approved. The row's stage
      // covers only the evidence linking it to this gene and is often lower.
      max_stage: safeString(row.drug.maximumClinicalStage, 30) || null,
      ...(row.maxClinicalStage !== row.drug.maximumClinicalStage ? { stage_in_target_evidence: safeString(row.maxClinicalStage, 30) || null } : {}),
      mechanism: asArray(row.drug.mechanismsOfAction?.rows)
        .find((item) => asArray(item?.targets).some((entry) => entry?.id === record.id))?.mechanismOfAction?.slice(0, 160) ?? null
    })).sort((a, b) => stageRank(a.max_stage) - stageRank(b.max_stage) || a.name.localeCompare(b.name));
    return {
      gene: safeString(record.approvedSymbol, 40), name: safeString(record.approvedName, 200) || null, ensembl_id: record.id,
      drug_count: drugs.length, approved_count: drugs.filter((item) => item.max_stage === "APPROVAL").length, drugs_truncated: drugs.length > limit, drugs: drugs.slice(0, limit), stage_note: STAGE_NOTE,
      disease_count: Number.isFinite(record.associatedDiseases?.count) ? record.associatedDiseases.count : null,
      top_diseases: asArray(record.associatedDiseases?.rows).map((row) => ({
        id: safeString(row?.disease?.id, 40), name: safeString(row?.disease?.name, 160),
        association_score: Number.isFinite(row?.score) ? Number(row.score.toFixed(3)) : null
      })).filter((row) => row.id),
      url: `https://platform.opentargets.org/target/${record.id}`,
      provenance: provenance(deps)
    };
  }

  async function drug(args = {}, deps = {}) {
    const tool = "drug.open_targets";
    const name = safeString(args.drug, 100);
    assertInput(name.length >= 3, { service: SERVICE_ID, tool, message: "Provide a drug name or ChEMBL ID, for example gefitinib." });
    let id = /^CHEMBL\d+$/i.test(name) ? name.toUpperCase() : null;
    let matchedByName = true;
    if (!id) {
      const hits = asArray((await graphql(tool, SEARCH, { q: name, e: ["drug"] }, deps)).search?.hits);
      const exact = hits.find((hit) => String(hit?.name).toUpperCase() === name.toUpperCase());
      // A brand name resolves to a differently named record; that is disclosed.
      id = (exact ?? hits[0])?.id ?? null;
      matchedByName = Boolean(exact);
      if (!id) throw notFound(tool, `Open Targets has no drug matching ${name}.`);
    }
    const record = (await graphql(tool, DRUG, { id }, deps)).drug;
    if (!record) throw notFound(tool, "Open Targets returned no record for that drug.");
    const indications = asArray(record.indications?.rows).filter((row) => row?.disease?.name)
      .sort((a, b) => stageRank(a.maxClinicalStage) - stageRank(b.maxClinicalStage));
    return {
      chembl_id: safeString(record.id, 30), name: safeString(record.name, 120), queried: name, exact_name_match: matchedByName,
      type: safeString(record.drugType, 60) || null, max_stage: safeString(record.maximumClinicalStage, 30) || null,
      stage_note: STAGE_NOTE, description: safeString(record.description, 500) || null,
      mechanisms: asArray(record.mechanismsOfAction?.rows).slice(0, 10).map((row) => ({
        mechanism: safeString(row?.mechanismOfAction, 200), action: safeString(row?.actionType, 60) || null,
        targets: asArray(row?.targets).map((item) => safeString(item?.approvedSymbol, 40)).filter(Boolean).slice(0, 10)
      })),
      indication_count: indications.length,
      indications: indications.slice(0, 20).map((row) => ({ name: safeString(row.disease.name, 160), id: safeString(row.disease.id, 40), max_stage: safeString(row.maxClinicalStage, 30) || null })),
      url: `https://platform.opentargets.org/drug/${encodeURIComponent(record.id)}`,
      provenance: provenance(deps)
    };
  }

  return {
    id: SERVICE_ID, name: "Open Targets", homepage: "https://platform.opentargets.org/",
    description: "Public drug, target and disease evidence with ChEMBL drug IDs.",
    availability: () => ({ id: SERVICE_ID, available: !disabled, reason: disabled ? "disabled_by_configuration" : null, authentication_required: false }),
    tools: { "target.open_targets": target, "drug.open_targets": drug }
  };
}
