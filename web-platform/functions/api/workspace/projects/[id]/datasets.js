// GET/POST /api/workspace/projects/:id/datasets - metadata-only dataset
// registration. NO file bytes are accepted and no public URL is stored.
// A microbiome bundle is committed as one D1 batch to prevent partial sets.

import {
  SQL,
  envExecutionMode,
  errorResponse,
  insertRow,
  isPublicId,
  jsonResponse,
  listRows,
  makeId,
  nowIso,
  readJsonBody
} from "../../../ai/_lib.js";
import {
  deriveOwner,
  getProject,
  requireAnyMethod,
  requireDb,
  toDatasetDto,
  validateDatasetCreate,
  workspaceAudit
} from "../../_lib.js";

const MICROBIOME_BUNDLE_ROLES = Object.freeze(["reads", "barcodes", "metadata"]);
const MICROBIOME_BUNDLE_FORMATS = Object.freeze({
  reads: new Set(["fastq", "fastq.gz"]),
  barcodes: new Set(["fastq", "fastq.gz"]),
  metadata: new Set(["tsv", "tab", "txt"])
});
const MICROBIOME_BUNDLE_FIELDS = new Set([
  "role", "filename", "sha256", "size_bytes", "mime", "file_format",
  "source", "validation_state", "provider_history_ref"
]);

export async function onRequest(context) {
  const rejected = requireAnyMethod(context.request, ["GET", "POST"]);
  if (rejected) return rejected;
  if (context.request.method === "GET") {
    return handleListDatasets(context.request, context.env, context.params?.id);
  }

  const contextResult = await ownedProject(context.request, context.env, context.params?.id);
  if (contextResult.error) return contextResult.error;
  const { payload, error: bodyError } = await readJsonBody(context.request);
  if (bodyError) return bodyError;
  const options = { now: context.now ?? Date.now(), idFactory: context.idFactory };
  if (payload && typeof payload === "object" && Object.hasOwn(payload, "datasets")) {
    return createDatasetBundleFromPayload(
      context.request, context.env, context.params?.id, contextResult, payload, options
    );
  }
  return createDatasetFromPayload(
    context.request, context.env, context.params?.id, contextResult, payload, options
  );
}

async function ownedProject(request, env, projectId) {
  if (!isPublicId(projectId) || !projectId.startsWith("proj_")) {
    return { error: errorResponse("Invalid project id.", 400, request) };
  }
  const { owner, error: authError } = await deriveOwner(request, env);
  if (authError) return { error: authError };
  const { db, error: dbError } = requireDb(env, request);
  if (dbError) return { error: dbError };
  const project = await getProject(db, projectId, owner);
  if (!project) return { error: errorResponse("Project not found.", 404, request), owner, db };
  return { owner, db, project };
}

export async function handleListDatasets(request, env, projectId) {
  const contextResult = await ownedProject(request, env, projectId);
  if (contextResult.error) return contextResult.error;
  const { db, owner } = contextResult;
  try {
    const rows = await listRows(db, SQL.listDatasetsForProject, [projectId, owner]);
    rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return jsonResponse({
      datasets: rows.map(toDatasetDto),
      count: rows.length,
      execution_mode: envExecutionMode(env)
    }, 200, request);
  } catch {
    return errorResponse("Could not list datasets.", 500, request);
  }
}

function datasetStorageRef(value) {
  return value.provider_history_ref ? "metadata-only://provider-history" : "metadata-only://none";
}

function datasetInsertValues(datasetId, projectId, value, storageRef, createdAt, owner) {
  return [
    datasetId, projectId, value.filename, value.sha256, value.size_bytes,
    value.mime ?? "application/octet-stream", storageRef, null, createdAt,
    value.file_format, value.source, value.validation_state,
    value.provider_history_ref, createdAt, owner, 0
  ];
}

function validateMicrobiomeBundle(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { error: "Request body must be an object." };
  }
  if (Object.keys(payload).some((key) => key !== "datasets")) {
    return { error: "A microbiome bundle may contain only the datasets array." };
  }
  if (!Array.isArray(payload.datasets) || payload.datasets.length !== MICROBIOME_BUNDLE_ROLES.length) {
    return { error: "A microbiome bundle must contain exactly one reads, one barcodes and one metadata file." };
  }

  const byRole = new Map();
  for (const item of payload.datasets) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { error: "Each microbiome bundle item must be a metadata object." };
    }
    if (Object.keys(item).some((key) => !MICROBIOME_BUNDLE_FIELDS.has(key))) {
      return { error: "Microbiome bundle items accept metadata only; file bytes and URLs are not accepted." };
    }
    const role = typeof item.role === "string" ? item.role.trim() : "";
    if (!MICROBIOME_BUNDLE_ROLES.includes(role)) {
      return { error: "Each microbiome bundle item must have role reads, barcodes or metadata." };
    }
    if (byRole.has(role)) return { error: "The " + role + " role was supplied more than once." };

    const checked = validateDatasetCreate(item);
    if (checked.error) return { error: role + ": " + checked.error };
    const value = checked.value;
    const format = String(value.file_format ?? "").toLowerCase();
    if (!MICROBIOME_BUNDLE_FORMATS[role].has(format)) {
      return {
        error: role === "metadata"
          ? "The metadata file must be TSV, TAB or TXT."
          : "The " + role + " file must be FASTQ or FASTQ.GZ."
      };
    }
    if (value.provider_history_ref) {
      return { error: "A local microbiome bundle cannot declare a provider history reference." };
    }

    // Client-provided validation labels cannot upgrade local files. Role tags
    // also make an identical retry safely reuse already-committed metadata.
    byRole.set(role, {
      ...value,
      file_format: format,
      source: "workbench-microbiome-bundle:" + role,
      validation_state: "unvalidated",
      provider_history_ref: null
    });
  }

  if (MICROBIOME_BUNDLE_ROLES.some((role) => !byRole.has(role))) {
    return { error: "A microbiome bundle must contain one reads, one barcodes and one metadata file." };
  }
  return {
    error: null,
    value: MICROBIOME_BUNDLE_ROLES.map((role) => ({ role, dataset: byRole.get(role) }))
  };
}

async function createDatasetFromPayload(request, env, projectId, contextResult, payload, { now = Date.now(), idFactory } = {}) {
  const { db, owner } = contextResult;
  const checked = validateDatasetCreate(payload);
  if (checked.error) return errorResponse(checked.error, 400, request);

  const createdAt = nowIso(now);
  const datasetId = makeId("ds", idFactory);
  const value = checked.value;
  const storageRef = datasetStorageRef(value);
  try {
    await insertRow(db, SQL.insertWorkspaceDataset, datasetInsertValues(
      datasetId, projectId, value, storageRef, createdAt, owner
    ));
    await workspaceAudit(db, owner, "workspace_dataset_registered", datasetId, {
      project_id: projectId,
      has_provider_history_ref: Boolean(value.provider_history_ref),
      bytes_uploaded: false
    }, idFactory, createdAt);
  } catch {
    return errorResponse("Could not register the dataset.", 500, request);
  }

  return jsonResponse({
    dataset: toDatasetDto({
      public_id: datasetId,
      project_id: projectId,
      ...value,
      mime: value.mime ?? "application/octet-stream",
      storage_ref: storageRef,
      fasta_text: null,
      created_at: createdAt,
      uploaded_at: createdAt,
      owner,
      is_demo: 0
    }),
    bytes_uploaded: false,
    storage_policy: "metadata-only",
    execution_mode: envExecutionMode(env)
  }, 201, request);
}

async function createDatasetBundleFromPayload(request, env, projectId, contextResult, payload, { now = Date.now(), idFactory } = {}) {
  const checked = validateMicrobiomeBundle(payload);
  if (checked.error) return errorResponse(checked.error, 400, request);

  const { db, owner } = contextResult;
  let existingRows;
  try {
    existingRows = await listRows(db, SQL.listDatasetsForProject, [projectId, owner]);
  } catch {
    return errorResponse("Could not check existing microbiome bundle records.", 500, request);
  }

  const createdAt = nowIso(now);
  const resultsByRole = new Map();
  const inserts = [];
  for (const entry of checked.value) {
    const role = entry.role;
    const value = entry.dataset;
    const existing = existingRows.find((row) => (
      row.source === value.source
      && row.filename === value.filename
      && String(row.sha256 ?? "").toLowerCase() === value.sha256
      && Number(row.size_bytes) === value.size_bytes
      && String(row.file_format ?? "").toLowerCase() === value.file_format
    ));
    if (existing) {
      resultsByRole.set(role, { role, dataset: toDatasetDto(existing), reused: true });
      continue;
    }

    const datasetId = makeId("ds", idFactory);
    const storageRef = datasetStorageRef(value);
    const row = {
      public_id: datasetId,
      project_id: projectId,
      ...value,
      mime: value.mime ?? "application/octet-stream",
      storage_ref: storageRef,
      fasta_text: null,
      created_at: createdAt,
      uploaded_at: createdAt,
      owner,
      is_demo: 0
    };
    resultsByRole.set(role, { role, dataset: toDatasetDto(row), reused: false });
    inserts.push({ role, datasetId, value, storageRef });
  }

  if (inserts.length > 0) {
    if (typeof db.batch !== "function") {
      return errorResponse("Atomic microbiome bundle registration is unavailable for this database binding.", 503, request);
    }
    const statements = [];
    for (const entry of inserts) {
      statements.push(db.prepare(SQL.insertWorkspaceDataset).bind(
        ...datasetInsertValues(entry.datasetId, projectId, entry.value, entry.storageRef, createdAt, owner)
      ));
      statements.push(db.prepare(SQL.insertAudit).bind(
        makeId("aud", idFactory),
        owner,
        "workspace_dataset_registered",
        entry.datasetId,
        JSON.stringify({
          project_id: projectId,
          has_provider_history_ref: false,
          bytes_uploaded: false,
          bundle_role: entry.role,
          bundle_registration: "atomic"
        }),
        createdAt
      ));
    }
    try {
      const results = await db.batch(statements);
      if (!Array.isArray(results) || results.length !== statements.length
        || results.some((result) => result?.success === false)) {
        throw new Error("D1 batch did not confirm every statement.");
      }
    } catch {
      // D1 batch uses one SQLite transaction. A retry reuses committed items
      // by role, filename, size and content hash instead of duplicating them.
      return errorResponse(
        "The microbiome bundle could not be confirmed. Retry with the same files; any committed bundle records will be reused.",
        500,
        request
      );
    }
  }

  const datasets = MICROBIOME_BUNDLE_ROLES.map((role) => resultsByRole.get(role));
  const createdCount = inserts.length;
  return jsonResponse({
    datasets,
    count: datasets.length,
    created_count: createdCount,
    reused_count: datasets.length - createdCount,
    bytes_uploaded: false,
    storage_policy: "metadata-only",
    execution_mode: envExecutionMode(env)
  }, 201, request);
}

export async function handleCreateDataset(request, env, projectId, options = {}) {
  const contextResult = await ownedProject(request, env, projectId);
  if (contextResult.error) return contextResult.error;
  const { payload, error: bodyError } = await readJsonBody(request);
  if (bodyError) return bodyError;
  return createDatasetFromPayload(request, env, projectId, contextResult, payload, options);
}

export async function handleCreateDatasetBundle(request, env, projectId, options = {}) {
  const contextResult = await ownedProject(request, env, projectId);
  if (contextResult.error) return contextResult.error;
  const { payload, error: bodyError } = await readJsonBody(request);
  if (bodyError) return bodyError;
  return createDatasetBundleFromPayload(request, env, projectId, contextResult, payload, options);
}

export default { onRequest };
