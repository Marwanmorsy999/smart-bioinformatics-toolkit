// Private, one-time reconciliation for one already-submitted BLAST request.
// This module is intentionally not an HTTP route. It can only read canonical
// NCBI output for an existing RID; it has no CMD=Put / submission path.

import { getDb, getRow, listRows, SQL } from "../ai/_lib.js";
import {
  ALLOWED_DATABASE,
  ALLOWED_PROGRAM,
  BLAST_API_URL,
  BLAST_RETRIEVAL_ACTION,
  SQL as BLAST_SQL,
  hashInput,
  isMock
} from "./_lib.js";
import { handleStatus } from "./status/[rid].js";
import { handleResults } from "./results/[rid].js";
import { isJson2Report, parseBlastJson2, toDerivedTabular } from "./json2.js";

export const TRUSTED_RECONCILIATION_ACTION = "trusted_reconciliation_claimed";
export const TRUSTED_RECONCILIATION_TARGET = Object.freeze({
  rid: "HGSVZW3K014",
  requestId: "req_991ee498a7f5acd1",
  planId: "plan_353c1b7f4d0c7ccf",
  jobId: "job_f43bae90f86013da",
  stepId: "step_1"
});

const TOOL_ID = "ncbi.blastn";
const LEADING_ACCESSION = "NR_074666";
const VERSIONED_LEADING_ACCESSION = "NR_074666.1";
const EXPECTED_LEADING_ORGANISM = "Francisella tularensis subsp. mediasiatica";
const EXPECTED_HIT_COUNT = 50;
const EXPECTED_LEADING_IDENTITY = 100;
const EXPECTED_LEADING_QUERY_COVERAGE = 100;
const EXPECTED_ROWS_RECEIVED = EXPECTED_HIT_COUNT + 2;
const ORIGINAL_RETRIEVAL_KIND = "original_retrieval";
const RESULT_FORMAT = "json2";

export class BlastReconciliationError extends Error {
  constructor(check) {
    super(`Trusted BLAST reconciliation failed closed: ${check}`);
    this.name = "BlastReconciliationError";
    this.check = check;
  }
}

function check(condition, name) {
  if (!condition) throw new BlastReconciliationError(name);
}

function parseJson(value, name) {
  if (value && typeof value === "object") return value;
  try {
    const parsed = JSON.parse(value ?? "null");
    check(parsed !== null && typeof parsed === "object" && !Array.isArray(parsed), name);
    return parsed;
  } catch (error) {
    if (error instanceof BlastReconciliationError) throw error;
    throw new BlastReconciliationError(name);
  }
}

function jsonArray(value) {
  return Array.isArray(value) ? value : [];
}

function retrievalDetail(retrieval) {
  try {
    const detail = JSON.parse(retrieval?.detail_json ?? "{}");
    return detail && typeof detail === "object" && !Array.isArray(detail) ? detail : null;
  } catch {
    return null;
  }
}

function randomAuditId() {
  if (!globalThis.crypto || typeof globalThis.crypto.getRandomValues !== "function") {
    throw new BlastReconciliationError("crypto_unavailable");
  }
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return `aud_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function datasetIdFromStep(step) {
  for (const input of jsonArray(step?.inputs)) {
    if (typeof input === "string" && input.startsWith("dataset:")) return input.slice("dataset:".length);
  }
  return null;
}

function timestampMs(value, name = "timestamp") {
  const parsed = value instanceof Date ? value.getTime() : Number(value);
  check(Number.isFinite(parsed), name);
  return parsed;
}

function countRows(value) {
  const lines = String(value || "").replace(/\r\n?/g, "\n").split("\n").filter((line) => line.trim());
  const tabular = lines.filter((line) => !line.startsWith("#") && line.includes("\t"));
  const headerIndex = tabular.findIndex((line) => /^\s*qseqid\b/i.test(line));
  const data = headerIndex >= 0 ? tabular.filter((_, index) => index !== headerIndex) : tabular;
  const parsed = data.filter((line) => line.split("\t").length >= 2).length;
  return { rows_received: lines.length, rows_parsed: parsed, rows_rejected: data.length - parsed };
}

function rawSearch(raw) {
  let document;
  try { document = JSON.parse(raw); } catch { return null; }
  const search = document?.BlastOutput2?.report?.results?.search;
  return search && typeof search === "object" && !Array.isArray(search) ? search : null;
}

function rawLeadingMatch(raw) {
  const hit = jsonArray(rawSearch(raw)?.hits)[0] ?? null;
  const description = jsonArray(hit?.description).find((item) => item && typeof item === "object") ?? null;
  return { hit, description };
}

function versionedLeadingAccession(value) {
  return typeof value === "string" && value.includes(VERSIONED_LEADING_ACCESSION) ? VERSIONED_LEADING_ACCESSION : null;
}

function firstValue(value) {
  return Array.isArray(value) ? (value[0] ?? null) : value;
}

export function checkLeadingMatch(result, raw) {
  check(isJson2Report(result), "json2_report");
  check(!result.no_hits, "no_hits");
  check(Array.isArray(result.hits) && result.hits.length === EXPECTED_HIT_COUNT, "hit_count_50");
  check(Array.isArray(rawSearch(raw)?.hits) && rawSearch(raw).hits.length === EXPECTED_HIT_COUNT, "raw_hit_count_50");

  const hit = result.hits[0];
  check(hit && typeof hit === "object", "leading_match");
  check(hit.rank === 1 || hit.rank === "1", "leading_match_rank");
  check(hit.accession === LEADING_ACCESSION || hit.accession === VERSIONED_LEADING_ACCESSION, "leading_match_accession");
  check(hit.identity === EXPECTED_LEADING_IDENTITY, "leading_match_identity_100");
  check(hit.query_coverage === EXPECTED_LEADING_QUERY_COVERAGE, "leading_match_query_coverage_100");
  check(typeof result.query?.length === "number" && result.query.length > 0, "query_length"); // raw query content is never read

  const { description } = rawLeadingMatch(raw);
  check(description && typeof description === "object", "raw_leading_description");
  const versionedId = versionedLeadingAccession(description.id);
  check(versionedId === VERSIONED_LEADING_ACCESSION, "raw_leading_versioned_id_not_accession");
  check(description.accession == null || description.accession === LEADING_ACCESSION || description.accession === VERSIONED_LEADING_ACCESSION, "raw_leading_accession");
  check(typeof description.title === "string" && description.title.length > 0, "leading_match_title");
  check(hit.title === description.title, "leading_match_title_match");
  const rawOrganism = description.sciname ?? description.organism ?? null;
  check(typeof rawOrganism === "string" && rawOrganism.length > 0, "leading_match_organism");
  check(rawOrganism === EXPECTED_LEADING_ORGANISM, "leading_match_organism");
  check(hit.organism === EXPECTED_LEADING_ORGANISM, "leading_match_organism_match");
  check(hit.organism === rawOrganism, "leading_match_organism_match");
  const rawTaxid = firstValue(description.taxid);
  check(rawTaxid != null && String(rawTaxid) === String(hit.taxid), "leading_match_taxid");
  check(String(rawTaxid) === "135248", "leading_match_taxid_value"); // verified against provider output; no query/subject data

  return {
    accession: hit.accession,
    versioned_accession: VERSIONED_LEADING_ACCESSION,
    title: hit.title,
    organism: hit.organism,
    taxid: hit.taxid,
    rank: 1,
    identity: hit.identity,
    query_coverage: hit.query_coverage,
    query_coverage_method: hit.query_coverage_method ?? null
  };
}

function checkProvenance(provenance, { rid, raw, sha256, retrievedAt = null } = {}) {
  check(provenance && typeof provenance === "object", "provenance");
  check(provenance.rid === rid, "provenance_rid");
  check(provenance.database === ALLOWED_DATABASE, "database");
  check(provenance.program === ALLOWED_PROGRAM, "program");
  check(provenance.mock === false, "not_synthetic");
  check(provenance.result_format === RESULT_FORMAT, "result_format_json2");
  check(provenance.derived_from === RESULT_FORMAT, "derived_from_json2");
  check(provenance.sha256 === sha256, "sha256");
  check(provenance.rows_received === EXPECTED_ROWS_RECEIVED, "rows_received_52");
  check(provenance.rows_parsed === EXPECTED_HIT_COUNT, "rows_parsed_50");
  check(provenance.rows_rejected === 0, "rows_rejected_0");
  check(typeof provenance.retrieved_at === "string" && Number.isFinite(Date.parse(provenance.retrieved_at)), "retrieved_at");
  if (retrievedAt !== null) check(provenance.retrieved_at === retrievedAt, "retrieval_timestamp");
  check(typeof raw === "string" && raw.length > 0, "stored_output");
}

function checkRetrieval(retrieval, { rid, sha256, retrievedAt = null } = {}) {
  check(retrieval && typeof retrieval === "object", "retrieval_audit");
  check(retrieval.public_id, "retrieval_audit_public_id");
  const detail = retrievalDetail(retrieval);
  check(detail, "retrieval_audit_detail");
  check(detail.rid === rid, "retrieval_audit_rid");
  check(detail.sha256 === sha256, "retrieval_audit_sha256");
  check(detail.result_format === RESULT_FORMAT, "retrieval_audit_result_format");
  check(detail.kind === ORIGINAL_RETRIEVAL_KIND, "retrieval_audit_kind");
  check(typeof detail.retrieved_at === "string" && Number.isFinite(Date.parse(detail.retrieved_at)), "retrieval_audit_retrieved_at");
  check(retrieval.timestamp === detail.retrieved_at, "retrieval_audit_timestamp");
  if (retrievedAt !== null) check(detail.retrieved_at === retrievedAt, "retrieval_audit_retrieval_timestamp");
  return detail;
}

async function retrievalRecord(db, rid) {
  return getRow(db, BLAST_SQL.selectBlastRetrieval, [BLAST_RETRIEVAL_ACTION, rid]);
}

async function retrievalCount(db, rid, action = BLAST_RETRIEVAL_ACTION) {
  const row = await getRow(
    db,
    "SELECT COUNT(*) AS count FROM audit_events WHERE action = ? AND target = ?",
    [action, rid]
  );
  return Number(row?.count ?? 0);
}

async function blastRequest(db, rid) {
  return getRow(
    db,
    "SELECT rid, status, created_at, last_checked_at, input_hash, result_tsv, owner FROM blast_requests WHERE rid = ?",
    [rid]
  );
}

async function verifyReconciliationChain(db, target) {
  const { rid, requestId, planId, jobId, stepId } = target;

  const blast = await blastRequest(db, rid);
  check(blast, "blast_request_exists");
  check(blast.rid === rid, "blast_rid");
  check(typeof blast.owner === "string" && blast.owner.startsWith("usr_"), "human_owner");
  const owner = blast.owner;
  check(owner.length > 4, "human_owner");
  check(blast.input_hash && /^[0-9a-f]{64}$/.test(blast.input_hash), "input_hash");
  check(typeof blast.created_at === "string" && Number.isFinite(Date.parse(blast.created_at)), "blast_created_at");

  const planRow = await getRow(db, SQL.getPlan, [planId]);
  check(planRow, "plan_exists");
  check(planRow.request_id === requestId, "plan_request_linkage");
  check((planRow.owner ?? null) === owner, "plan_owner");
  const plan = parseJson(planRow.plan_json, "plan_json");
  check(plan.plan_id === planId, "plan_id");
  check(plan.request_id === requestId, "plan_json_request_linkage");
  const matchingSteps = jsonArray(plan.steps).filter((step) => step?.id === stepId);
  check(matchingSteps.length === 1, "single_matching_step");
  const step = matchingSteps[0];
  check(step.tool_id === TOOL_ID, "tool_ncbi_blastn");
  check(step.backend === "local-python", "backend");
  check(step.external_egress === true, "external_egress");
  check(step.consent_required === true, "consent_required");
  check(step.params?.database === ALLOWED_DATABASE, "database");
  check(step.params?.program === ALLOWED_PROGRAM, "program");

  const request = await getRow(db, SQL.getAiRequest, [requestId]);
  check(request?.public_id === requestId, "request_exists");
  check((request.owner ?? null) === owner, "request_owner");
  check(request.dataset_id, "request_dataset_linkage");

  const datasetId = datasetIdFromStep(step);
  check(datasetId, "step_dataset_linkage");
  check(request.dataset_id === datasetId, "request_dataset_match");
  const dataset = await getRow(db, SQL.getDataset, [datasetId]);
  check(dataset?.public_id === datasetId, "dataset_exists");
  check((dataset.owner ?? null) === owner, "dataset_owner");
  check(typeof dataset.fasta_text === "string" && dataset.fasta_text.trim(), "dataset_fasta");
  check(request.project_id == null || request.project_id === dataset.project_id, "request_project_linkage");
  if (dataset.project_id) {
    const project = await getRow(db, SQL.getProjectOwnerById, [dataset.project_id]);
    check((project?.owner ?? null) === owner, "project_owner");
    check(request.project_id == null || request.project_id === dataset.project_id, "dataset_project_linkage");
  }

  const inputHash = await hashInput(dataset.fasta_text);
  check(blast.input_hash === inputHash, "blast_input_hash");
  check(jsonArray(step.inputs).some((input) => input === `dataset:${datasetId}`), "step_dataset");

  const job = await getRow(db, SQL.getJob, [jobId]);
  check(job?.public_id === jobId, "job_exists");
  check(job.plan_id === planId, "job_plan_linkage");
  check(job.step_id === stepId, "job_step_linkage");
  check(job.tool_id === TOOL_ID, "job_tool_ncbi_blastn");
  check(job.backend === step.backend, "job_backend");
  const params = parseJson(job.params_json, "job_params");
  check(params.database === ALLOWED_DATABASE, "job_database");
  check(params.program === ALLOWED_PROGRAM, "job_program");
  const inputs = parseJson(job.inputs_json, "job_inputs");
  check(inputs.dataset_id === datasetId, "job_dataset_linkage");
  check(inputs.fasta_text === dataset.fasta_text, "job_input_hash_source");
  check(inputs.external_egress === true, "job_external_egress");
  check(inputs.consent_required === true, "job_consent_required");
  const consent = parseJson(job.consent_json, "job_consent");
  check(consent.granted === true, "job_consent_granted");

  const approvals = await listRows(
    db,
    "SELECT * FROM approvals WHERE plan_id = ? AND step_id = ?",
    [planId, stepId]
  );
  check(approvals.length === 1, "single_matching_approval");
  const approval = approvals[0];
  check(approval.approved_by === "browser", "approval_by_browser");
  check(approval.expires_at == null, "approval_expiry");
  const approvalConsent = parseJson(approval.consents_json, "approval_consents");
  check(approvalConsent.consent_granted === true, "approval_consent_granted");
  check(typeof approval.approved_at === "string" && Number.isFinite(Date.parse(approval.approved_at)), "approval_timestamp");

  const auditEvents = await listRows(
    db,
    "SELECT public_id, actor, action, target, detail_json, timestamp FROM audit_events ORDER BY timestamp ASC",
    []
  );
  const matching = (action, targetValue) => auditEvents.filter((event) => event.action === action && event.target === targetValue);
  const withDetail = (action, targetValue) => matching(action, targetValue).map((event) => ({ event, detail: retrievalDetail({ detail_json: event.detail_json }) ?? {} }));

  const jobCreatedRows = withDetail("ai_job_created", jobId).filter(({ detail }) => detail.plan_id === planId && detail.step_id === stepId);
  check(jobCreatedRows.length === 1, "single_ai_job_created_audit");
  const jobCreated = jobCreatedRows[0];
  check(jobCreated.event.actor === "browser", "ai_job_created_actor");
  check(jobCreated.detail.tool_id === TOOL_ID, "ai_job_created_tool");
  check(jobCreated.detail.consent_granted === true, "ai_job_created_consent");
  check(jobCreated.event.timestamp === approval.approved_at, "job_approval_timestamp");
  check(jobCreated.event.timestamp === job.created_at, "job_created_timestamp");

  const planApprovedRows = withDetail("ai_plan_approved", planId).filter(({ detail }) => jsonArray(detail.job_ids).includes(jobId));
  check(planApprovedRows.length === 1, "single_ai_plan_approved_audit");
  check(planApprovedRows[0].event.actor === "browser", "ai_plan_approved_actor");

  const consentIssuedRows = withDetail("ai_blast_consent_issued", planId).filter(({ detail }) => detail.step_id === stepId);
  check(consentIssuedRows.length === 1, "single_ai_blast_consent_issued_audit");
  const consentIssued = consentIssuedRows[0];
  check(consentIssued.event.actor === "system", "consent_issued_actor");
  check(consentIssued.detail.input_hash === inputHash, "consent_issued_input_hash");
  check(consentIssued.detail.database === ALLOWED_DATABASE, "consent_issued_database");
  check(consentIssued.detail.program === ALLOWED_PROGRAM, "consent_issued_program");
  check(typeof consentIssued.detail.expires_at === "string" && Number.isFinite(Date.parse(consentIssued.detail.expires_at)), "consent_issued_expiry");
  check(consentIssued.event.timestamp === approval.approved_at, "consent_issued_approval_timestamp");

  // Reuse the append-only audit helper's safe shape, but select no token.
  const consents = await listRows(
    db,
    `SELECT input_hash, database, program, granted, expires_at, created_at, used_at, owner
       FROM blast_consents
      WHERE input_hash = ? AND database = ? AND program = ? AND owner = ?
        AND granted = 1 AND used_at IS NOT NULL AND used_at = ?`,
    [inputHash, ALLOWED_DATABASE, ALLOWED_PROGRAM, owner, blast.created_at]
  );
  check(consents.length === 1, "single_consumed_matching_consent");
  const blastConsent = consents[0];
  check(blastConsent.granted === 1 || blastConsent.granted === true, "blast_consent_granted");
  check(blastConsent.owner === owner, "blast_consent_owner");
  check(blastConsent.input_hash === inputHash, "blast_consent_input_hash");
  check(blastConsent.database === ALLOWED_DATABASE, "blast_consent_database");
  check(blastConsent.program === ALLOWED_PROGRAM, "blast_consent_program");
  check(blastConsent.used_at, "blast_consent_used_at");
  check(blastConsent.created_at, "blast_consent_created_at");
  check(blastConsent.expires_at, "blast_consent_expires_at");
  check(blastConsent.created_at === consentIssued.event.timestamp, "blast_consent_created_at_issued");
  check(blastConsent.expires_at === consentIssued.detail.expires_at, "blast_consent_expiry_matches");
  check(Date.parse(blastConsent.created_at) <= Date.parse(blastConsent.used_at), "blast_consent_created_order");
  check(Date.parse(blastConsent.used_at) <= Date.parse(blastConsent.expires_at), "blast_consent_used_within_expiry");
  check(blastConsent.used_at === blast.created_at, "blast_consent_submission_time");

  const egressRows = withDetail("blast_egress", BLAST_API_URL).filter(({ detail }) => detail.rid === rid);
  check(egressRows.length === 1, "single_matching_blast_egress");
  const egress = egressRows[0];
  check(egress.event.actor === "browser", "blast_egress_actor");
  check(egress.detail.actor === "browser", "blast_egress_detail_actor");
  check(egress.detail.action === "blast_egress", "blast_egress_action");
  check(egress.detail.target === BLAST_API_URL, "blast_egress_target");
  check(egress.detail.success === true, "blast_egress_success");
  check(egress.detail.status === "succeeded", "blast_egress_status");
  check(egress.detail.transmitted === true, "blast_egress_transmitted");
  check(egress.detail.mock === false, "blast_egress_not_mock");
  check(egress.detail.input_hash === inputHash, "blast_egress_input_hash");
  check(egress.detail.database === ALLOWED_DATABASE, "blast_egress_database");
  check(egress.detail.program === ALLOWED_PROGRAM, "blast_egress_program");
  check(Number.isInteger(egress.detail.payload_bytes) && egress.detail.payload_bytes >= 0, "blast_egress_payload_bytes");
  check(egress.detail.hash_bytes === 32, "blast_egress_hash_bytes");
  check(egress.event.timestamp === blast.created_at, "blast_egress_request_timestamp");
  check(egress.event.timestamp === blastConsent.used_at, "blast_egress_consent_used_at");

  // Explicitly reject ambiguity for every original-request filter, including
  // the same provider destination and consent input without a matching RID.
  const sameOriginal = withDetail("blast_egress", BLAST_API_URL).filter(({ detail }) =>
    detail.input_hash === inputHash
    && detail.database === ALLOWED_DATABASE
    && detail.program === ALLOWED_PROGRAM
    && detail.success === true
    && detail.status === "succeeded"
    && detail.transmitted === true
    && detail.mock === false
    && detail.rid === rid
  );
  check(sameOriginal.length === 1, "unambiguous_original_blast_egress");

  return { blast, owner, inputHash, plan, step, job, approval };
}

async function validateStoredReconciliation(db, target, retrieval) {
  const rid = target.rid;
  const state = await blastRequest(db, rid);
  check(state?.status === "complete", "stored_status_complete");
  check(typeof state.result_tsv === "string" && state.result_tsv.trim(), "stored_result_tsv");
  const sha256 = await hashInput(state.result_tsv);
  const detail = checkRetrieval(retrieval, { rid, sha256 });
  const result = parseBlastJson2(state.result_tsv);
  checkLeadingMatch(result, state.result_tsv);
  check(Array.isArray(result.warnings), "result_warnings");
  const tsv = toDerivedTabular(result);
  const renderedCounts = countRows(tsv);
  check(renderedCounts.rows_received === EXPECTED_ROWS_RECEIVED, "stored_rows_received_52");
  check(renderedCounts.rows_parsed === EXPECTED_HIT_COUNT, "stored_rows_parsed_50");
  check(renderedCounts.rows_rejected === 0, "stored_rows_rejected_0");
  check((await retrievalCount(db, rid)) === 1, "append_only_single_retrieval");
  return { result, sha256, detail };
}

function claimInsert(db, target, timestamp) {
  const detail = JSON.stringify({
    rid: target.rid,
    request_id: target.requestId,
    plan_id: target.planId,
    job_id: target.jobId,
    step_id: target.stepId,
    tool_id: TOOL_ID,
    database: ALLOWED_DATABASE,
    program: ALLOWED_PROGRAM,
    result_format: RESULT_FORMAT
  });
  const sql = `
    INSERT INTO audit_events (public_id, actor, action, target, detail_json, timestamp)
    SELECT ?, ?, ?, ?, ?, ?
    WHERE EXISTS (
      SELECT 1 FROM blast_requests
      WHERE rid = ? AND status = 'queued' AND result_tsv IS NULL
    )
      AND NOT EXISTS (SELECT 1 FROM audit_events WHERE action = ? AND target = ?)
      AND NOT EXISTS (SELECT 1 FROM audit_events WHERE action = ? AND target = ?)
  `;
  return db.prepare(sql).bind(
    randomAuditId(),
    "system",
    TRUSTED_RECONCILIATION_ACTION,
    target.rid,
    detail,
    timestamp,
    target.rid,
    BLAST_RETRIEVAL_ACTION,
    target.rid,
    TRUSTED_RECONCILIATION_ACTION,
    target.rid
  ).run();
}

function requestFor(path, query = "") {
  return new Request(`https://trusted-reconciliation.invalid${path}${query}`);
}

function checkFreshState(state) {
  check(state?.status === "queued", "original_status_queued");
  check(state.result_tsv == null, "original_result_empty");
}

function summary(target, { retrievedAt, sha256, provenance, leadingMatch, retrieval, storedRaw, alreadyReconciled = false }) {
  return {
    ok: true,
    rid: target.rid,
    request_id: target.requestId,
    plan_id: target.planId,
    job_id: target.jobId,
    step_id: target.stepId,
    tool_id: TOOL_ID,
    status: "complete",
    hit_count: EXPECTED_HIT_COUNT,
    leading_match: leadingMatch,
    provenance: {
      retrieved_at: retrievedAt,
      sha256,
      result_format: RESULT_FORMAT,
      derived_from: RESULT_FORMAT,
      database: provenance?.database ?? ALLOWED_DATABASE,
      program: provenance?.program ?? ALLOWED_PROGRAM,
      mock: false,
      rows_received: provenance?.rows_received ?? EXPECTED_ROWS_RECEIVED,
      rows_parsed: provenance?.rows_parsed ?? EXPECTED_HIT_COUNT,
      rows_rejected: provenance?.rows_rejected ?? 0,
      parser_schema: provenance?.parser_schema ?? null
    },
    stored: {
      result_reference: "blast_requests.result_tsv",
      result_format: RESULT_FORMAT,
      stored_output_sha256: sha256,
      retrieval_audit_action: BLAST_RETRIEVAL_ACTION,
      retrieval_audit_public_id: retrieval?.public_id ?? null,
      retrieval_audit_target: target.rid,
      retrieval_audit_kind: ORIGINAL_RETRIEVAL_KIND
    },
    already_reconciled: alreadyReconciled,
    stored_output_bytes: typeof storedRaw === "string" ? new TextEncoder().encode(storedRaw).length : null
  };
}

/**
 * Reconcile exactly one pre-existing NCBI BLAST request. No owner, query,
 * credentials, arbitrary RID, or production override is accepted from callers.
 */
export async function reconcileExistingBlastResult(env, {
  rid = TRUSTED_RECONCILIATION_TARGET.rid,
  requestId = TRUSTED_RECONCILIATION_TARGET.requestId,
  planId = TRUSTED_RECONCILIATION_TARGET.planId,
  jobId = TRUSTED_RECONCILIATION_TARGET.jobId,
  stepId = TRUSTED_RECONCILIATION_TARGET.stepId,
  now = Date.now(),
  fetchImpl
} = {}) {
  check(env?.ENVIRONMENT === "staging", "ENVIRONMENT_staging");
  check(!isMock(env), "not_mock");
  check(rid === TRUSTED_RECONCILIATION_TARGET.rid, "rid_exact_target");
  check(requestId === TRUSTED_RECONCILIATION_TARGET.requestId, "request_id_exact_target");
  check(planId === TRUSTED_RECONCILIATION_TARGET.planId, "plan_id_exact_target");
  check(jobId === TRUSTED_RECONCILIATION_TARGET.jobId, "job_id_exact_target");
  check(stepId === TRUSTED_RECONCILIATION_TARGET.stepId, "step_id_step_1");

  const target = { rid, requestId, planId, jobId, stepId };
  const db = getDb(env);
  check(db, "d1_binding");
  const numericNow = timestampMs(now, "now");
  const nowIso = new Date(numericNow).toISOString();

  const initialRetrieval = await retrievalRecord(db, rid);
  if (initialRetrieval) {
    const initialState = await blastRequest(db, rid);
    check(initialState?.status === "complete" && typeof initialState.result_tsv === "string", "already_reconciliation_incomplete");
    check((await retrievalCount(db, rid)) === 1, "append_only_single_retrieval");
    const { result, sha256, detail } = await validateStoredReconciliation(db, target, initialRetrieval);
    const leadingMatch = checkLeadingMatch(result, (await blastRequest(db, rid)).result_tsv);
    return summary(target, {
      retrievedAt: detail.retrieved_at,
      sha256,
      provenance: {
        ...countRows(toDerivedTabular(result)),
        rows_received: EXPECTED_ROWS_RECEIVED,
        rows_parsed: EXPECTED_HIT_COUNT,
        rows_rejected: 0
      },
      leadingMatch,
      retrieval: initialRetrieval,
      storedRaw: initialState.result_tsv,
      alreadyReconciled: true
    });
  }

  const initialState = await blastRequest(db, rid);
  checkFreshState(initialState);
  check((await retrievalCount(db, rid)) === 0, "no_existing_retrieval");
  check((await retrievalCount(db, rid, TRUSTED_RECONCILIATION_ACTION)) === 0, "no_existing_reconciliation_claim");

  await verifyReconciliationChain(db, target);

  // Re-read after verification and use an atomic INSERT ... SELECT claim. A
  // concurrent caller can win, but it can never cause a second NCBI retrieval
  // or a second append-only retrieval record.
  const currentState = await blastRequest(db, rid);
  checkFreshState(currentState);
  check(!(await retrievalRecord(db, rid)), "no_existing_retrieval");
  check((await retrievalCount(db, rid, TRUSTED_RECONCILIATION_ACTION)) === 0, "no_existing_reconciliation_claim");
  const claimed = await claimInsert(db, target, nowIso);
  check((claimed?.meta?.changes ?? claimed?.changes ?? 0) === 1, "atomic_one_time_claim");

  const statusRequest = requestFor(`/api/blast/status/${rid}`);
  const statusResponse = await handleStatus(rid, statusRequest, env, { now: numericNow, fetchImpl });
  check(statusResponse.ok, "handle_status_http");
  const statusBody = await statusResponse.json();
  check(statusBody.status === "complete" && statusBody.state === "complete", "canonical_complete");
  check(statusBody.mock === false, "handle_status_not_mock");
  check(statusBody.evidence?.qblast_status === "READY", "canonical_qblast_ready");
  check(statusBody.evidence?.no_hits !== true && statusBody.evidence?.there_are_hits !== "no", "canonical_not_no_hits");
  check(statusBody.evidence?.there_are_hits !== "no", "canonical_there_are_hits_not_no");

  const afterStatus = await blastRequest(db, rid);
  check(afterStatus?.status === "complete", "stored_status_complete");

  const resultsRequest = requestFor(`/api/blast/results/${rid}`, "?format=json&structured=1");
  const resultsResponse = await handleResults(rid, resultsRequest, env, { now: numericNow, fetchImpl });
  check(resultsResponse.ok, "handle_results_http");
  const resultsBody = await resultsResponse.json();
  check(resultsBody.status === "complete" && resultsBody.state === "complete", "results_complete");
  check(resultsBody.outcome === "hits", "results_hits_not_no_hits_or_mock");
  check(resultsBody.mock === false, "results_not_synthetic");
  check(resultsBody.cached === false, "results_original_not_cache_only");
  check(resultsBody.table === null, "results_table_shape");
  check(Array.isArray(resultsBody.result?.hits), "results_hits");
  check(typeof resultsBody.tsv === "string" && resultsBody.tsv.trim(), "rendered_tsv");
  const stored = await blastRequest(db, rid);
  check(stored?.status === "complete" && typeof stored.result_tsv === "string" && stored.result_tsv.trim(), "result_cached");
  const sha256 = await hashInput(stored.result_tsv);
  const provenance = resultsBody.provenance;
  checkProvenance(provenance, { rid, raw: stored.result_tsv, sha256, retrievedAt: provenance?.retrieved_at });

  // `handleResults` returns rendered `tsv`; verify that real rendered output
  // has exactly 50 rows, independently of any provider-side claimed counts.
  const renderedCounts = countRows(resultsBody.tsv);
  check(renderedCounts.rows_received === EXPECTED_ROWS_RECEIVED, "rendered_rows_received_52");
  check(renderedCounts.rows_parsed === EXPECTED_HIT_COUNT, "rendered_rows_parsed_50");
  check(renderedCounts.rows_rejected === 0, "rendered_rows_rejected_0");
  const leadingMatch = checkLeadingMatch(resultsBody.result, stored.result_tsv);
  check(provenance.sha256 === sha256, "provenance_sha256");
  check(provenance.retrieved_at === new Date(numericNow).toISOString(), "retrieved_at_original");

  const retrieval = await retrievalRecord(db, rid);
  const retrievalAudit = checkRetrieval(retrieval, { rid, sha256, retrievedAt: provenance.retrieved_at });
  check(retrievalAudit.retrieved_at === provenance.retrieved_at, "retrieval_provenance_match");
  check((await retrievalCount(db, rid)) === 1, "append_only_single_retrieval");

  // Re-read persisted output and independently validate raw NCBI versioned id,
  // rendered output, provenance, and append-only retrieval evidence.
  await validateStoredReconciliation(db, target, retrieval);

  return summary(target, {
    retrievedAt: provenance.retrieved_at,
    sha256,
    provenance,
    leadingMatch,
    retrieval,
    storedRaw: stored.result_tsv
  });
}
