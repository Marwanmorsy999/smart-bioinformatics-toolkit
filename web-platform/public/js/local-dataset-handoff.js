// Browser-local dataset handoff for authenticated research projects.
// Sequence bytes are retained only in this browser's IndexedDB after explicit
// opt-in. They are never sent by this module. Every destination read first
// re-authorizes the project through the existing owner-scoped metadata API.
export const LOCAL_DATASET_DB = "smart-bioinformatics-local-datasets";
export const LOCAL_DATASET_STORE = "files";
export const MAX_LOCAL_HANDOFF_BYTES = 128 * 1024 * 1024;
const PROJECT_RE = /^proj_[0-9a-f]{16}$/;
const DATASET_RE = /^ds_[0-9a-f]{16}$/;
const SHA_RE = /^[0-9a-f]{64}$/;

function keyFor(projectId, datasetId) {
  return `${projectId}::${datasetId}`;
}

function validateIdentity(projectId, datasetId) {
  if (!PROJECT_RE.test(String(projectId ?? ""))) throw new Error("A valid project reference is required.");
  if (!DATASET_RE.test(String(datasetId ?? ""))) throw new Error("A valid dataset reference is required.");
}

function openDatabase(indexedDb = globalThis.indexedDB) {
  if (!indexedDb || typeof indexedDb.open !== "function") {
    return Promise.reject(new Error("Browser-local storage is unavailable in this browser."));
  }
  return new Promise((resolve, reject) => {
    const request = indexedDb.open(LOCAL_DATASET_DB, 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(LOCAL_DATASET_STORE)) {
        database.createObjectStore(LOCAL_DATASET_STORE, { keyPath: "key" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open browser-local storage."));
    request.onblocked = () => reject(new Error("Browser-local storage is busy in another tab. Close the other tab and retry."));
  });
}

function readRecord(database, key) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(LOCAL_DATASET_STORE, "readonly");
    const request = transaction.objectStore(LOCAL_DATASET_STORE).get(key);
    request.onsuccess = () => resolve(request.result ?? null);
    request.onerror = () => reject(request.error ?? new Error("Could not read the local dataset record."));
    transaction.onabort = () => reject(transaction.error ?? new Error("Local dataset read was interrupted."));
  });
}

function writeRecord(database, record) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(LOCAL_DATASET_STORE, "readwrite");
    transaction.objectStore(LOCAL_DATASET_STORE).put(record);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Could not save the local dataset copy."));
    transaction.onabort = () => reject(transaction.error ?? new Error("Saving the local dataset copy was interrupted."));
  });
}

function deleteRecord(database, key) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(LOCAL_DATASET_STORE, "readwrite");
    transaction.objectStore(LOCAL_DATASET_STORE).delete(key);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("Could not remove the local dataset copy."));
    transaction.onabort = () => reject(transaction.error ?? new Error("Removing the local dataset copy was interrupted."));
  });
}

async function sha256Hex(bytes, cryptoObject = globalThis.crypto) {
  if (!cryptoObject?.subtle?.digest) throw new Error("Web Crypto SHA-256 is unavailable in this browser.");
  const digest = await cryptoObject.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Persist a File only after the user opted in and the server accepted the
 * metadata-only dataset registration. This writes to IndexedDB on this device.
 */
export async function saveLocalDatasetCopy({
  projectId, dataset, file, indexedDb = globalThis.indexedDB,
  cryptoObject = globalThis.crypto, maxBytes = MAX_LOCAL_HANDOFF_BYTES
}) {
  const datasetId = dataset?.id;
  validateIdentity(projectId, datasetId);
  if (dataset.project_id !== projectId) throw new Error("The registered dataset belongs to another project.");
  if (String(dataset.file_format ?? "").toLowerCase() !== "fasta") {
    throw new Error("Local handoff currently supports uncompressed FASTA files only.");
  }
  if (!SHA_RE.test(String(dataset.sha256 ?? ""))) throw new Error("The registered dataset has no valid SHA-256.");
  if (!file || typeof file.arrayBuffer !== "function" || typeof file.name !== "string") {
    throw new Error("Choose the original local file before keeping a browser copy.");
  }
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > maxBytes) {
    throw new Error("The selected FASTA is empty or exceeds the 128 MiB browser-local copy limit.");
  }
  if (file.name !== dataset.filename || file.size !== Number(dataset.size_bytes)) {
    throw new Error("The selected file no longer matches the registered filename and size.");
  }
  const bytes = await file.arrayBuffer();
  if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== file.size) {
    throw new Error("The browser could not read the complete selected file.");
  }
  const actualSha = await sha256Hex(bytes, cryptoObject);
  if (actualSha !== String(dataset.sha256).toLowerCase()) {
    throw new Error("The selected file does not match the registered SHA-256. No local copy was kept.");
  }
  const blob = new Blob([bytes], { type: file.type || "text/plain" });
  const record = {
    key: keyFor(projectId, datasetId), projectId, datasetId,
    filename: file.name, sizeBytes: file.size, sha256: actualSha,
    fileFormat: "fasta", mime: file.type || "text/plain",
    blob, savedAt: new Date().toISOString()
  };
  const database = await openDatabase(indexedDb);
  try { await writeRecord(database, record); }
  finally { database.close(); }
  return { saved: true, bytes_stored_locally: file.size, sha256: actualSha };
}

/** Check only whether a metadata-matching local record exists; do not read bytes. */
export async function hasLocalDatasetCopy({ projectId, dataset, indexedDb = globalThis.indexedDB }) {
  try {
    validateIdentity(projectId, dataset?.id);
    // Workbench's workflow DTO deliberately omits owner id and SHA-256;
    // its dataset list is already owner-scoped to the currently opened project.
    // Compare fields available in that DTO here. The restore path below fetches
    // the full dataset row from the owner-checked endpoint and verifies SHA-256.
    if ((dataset.project_id && dataset.project_id !== projectId) || dataset.file_format !== "fasta") return false;
    const expectedSha = typeof dataset.sha256 === "string" && SHA_RE.test(dataset.sha256)
      ? dataset.sha256.toLowerCase()
      : null;
    const database = await openDatabase(indexedDb);
    try {
      const record = await readRecord(database, keyFor(projectId, dataset.id));
      return Boolean(record
        && record.projectId === projectId && record.datasetId === dataset.id
        && record.filename === dataset.filename
        && record.sizeBytes === Number(dataset.size_bytes)
        && (!expectedSha || record.sha256 === expectedSha)
        && record.fileFormat === "fasta"
        && record.blob instanceof Blob
        && record.blob.size === Number(dataset.size_bytes));
    } finally { database.close(); }
  } catch { return false; }
}

/** Delete one browser-local copy. Server metadata and analysis history are untouched. */
export async function deleteLocalDatasetCopy({ projectId, datasetId, indexedDb = globalThis.indexedDB }) {
  validateIdentity(projectId, datasetId);
  const database = await openDatabase(indexedDb);
  try { await deleteRecord(database, keyFor(projectId, datasetId)); }
  finally { database.close(); }
  return { deleted: true };
}

/**
 * Load a local copy only after the server confirms that the current session
 * owns the project and the exact dataset metadata still matches. A copied URL
 * alone is insufficient to expose a researcher's local dataset.
 */
export async function loadLocalDatasetCopy({
  projectId, datasetId, fetchImpl = globalThis.fetch,
  indexedDb = globalThis.indexedDB, cryptoObject = globalThis.crypto
}) {
  try { validateIdentity(projectId, datasetId); }
  catch (error) { return { status: "invalid_reference", message: error.message }; }
  if (typeof fetchImpl !== "function") {
    return { status: "verification_unavailable", message: "This browser cannot verify project ownership." };
  }
  let response;
  try {
    response = await fetchImpl(
      `/api/workspace/projects/${encodeURIComponent(projectId)}/datasets`,
      { method: "GET", credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } }
    );
  } catch {
    return { status: "verification_unavailable", message: "Project ownership could not be verified. Sign in and retry; no data was loaded." };
  }
  if (response.status === 401 || response.status === 403) {
    return { status: "authorization_required", message: "Sign in to the researcher account that owns this project before reusing its local dataset." };
  }
  if (!response.ok) {
    return { status: "verification_unavailable", message: `Project ownership could not be verified (HTTP ${response.status}). No data was loaded.` };
  }
  let body;
  try { body = await response.json(); }
  catch { return { status: "verification_unavailable", message: "The project metadata response was invalid. No data was loaded." }; }
  const dataset = Array.isArray(body?.datasets)
    ? body.datasets.find((item) => item?.id === datasetId && item?.project_id === projectId)
    : null;
  if (!dataset) {
    return { status: "dataset_unavailable", message: "This dataset is not available in the active project. No local data was loaded." };
  }
  if (dataset.file_format !== "fasta" || !SHA_RE.test(String(dataset.sha256 ?? ""))) {
    return { status: "metadata_mismatch", message: "The registered dataset is not a supported FASTA record. Choose a file manually." };
  }
  let database;
  let record;
  try {
    database = await openDatabase(indexedDb);
    record = await readRecord(database, keyFor(projectId, datasetId));
  } catch {
    return { status: "local_copy_missing", message: "No usable browser-local copy was found on this device. Choose the file manually." };
  } finally { database?.close(); }
  if (!record || !(record.blob instanceof Blob)) {
    return { status: "local_copy_missing", message: "No browser-local copy was found on this device. Choose the file manually." };
  }
  if (record.projectId !== projectId || record.datasetId !== datasetId
    || record.filename !== dataset.filename
    || record.sizeBytes !== Number(dataset.size_bytes)
    || record.blob.size !== Number(dataset.size_bytes)
    || record.sha256 !== String(dataset.sha256).toLowerCase()
    || record.fileFormat !== "fasta") {
    return { status: "metadata_mismatch", message: "The local copy no longer matches the server's registered metadata. Nothing was loaded." };
  }
  try {
    const bytes = await record.blob.arrayBuffer();
    const actualSha = await sha256Hex(bytes, cryptoObject);
    if (actualSha !== String(dataset.sha256).toLowerCase()) {
      return { status: "integrity_failed", message: "The browser-local file failed its SHA-256 check. Nothing was loaded." };
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!text.trim()) return { status: "integrity_failed", message: "The browser-local FASTA is empty. Nothing was loaded." };
    return { status: "loaded", projectId, datasetId, filename: dataset.filename,
      sizeBytes: Number(dataset.size_bytes), sha256: actualSha, text, blob: record.blob };
  } catch {
    return { status: "integrity_failed", message: "The browser-local FASTA could not be decoded and verified. Nothing was loaded." };
  }
}
