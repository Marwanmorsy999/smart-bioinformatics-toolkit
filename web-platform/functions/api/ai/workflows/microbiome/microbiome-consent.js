// Microbiome data-transfer consent: server-verifiable, owner-bound, single-use.
//
// A consent token is NOT a client assertion. It is a short-lived record in the
// existing `provider_consents` table, issued by `issueMicrobiomeConsent` after
// the server itself has resolved and validated the exact input bytes and
// computed their fingerprints WITHOUT sending anything to Galaxy.
//
// A valid consent is bound to:
//   - authenticated user/owner            (provider_consents.owner)
//   - provider = galaxy                   (provider_consents.provider)
//   - actual destination                  (provider_consents.destination:
//                                          canonical Galaxy base URL)
//   - exact operation                     (provider_consents.operation:
//                                          MICROBIOME_OPERATION)
//   - exact reads + barcode data + metadata + filenames + byte lengths
//   - a server-computed SHA-256 fingerprint of all relevant inputs
//     (provider_consents.dataset_sha256 + canonical form in transfer_scope)
//   - a short expiry                      (provider_consents.expires_at)
//   - single-use consumption              (provider_consents.granted=0 +
//                                          used_at set by an atomic UPDATE)
//
// No raw biological inputs are persisted in the consent record. The client can
// never supply a SHA-256 as proof of approval: fingerprints are recomputed
// server-side from the exact bytes that will be transferred, in the preflight
// AND again in the run endpoint, and any client-sent digest is ignored.
//
// Consent verification ordering (enforced by handleRun in engine.js):
//   1. authenticated human
//   2. complete request validation (no Galaxy calls)
//   3. token belongs to this user
//   4. provider + destination + operation + expiry + exact input fingerprints
//   5. atomic single-use consumption
//   6. governor capacity reservation
//   7. only then the first external (Galaxy) request
// Every consent rejection happens before any Galaxy network request.

import { makeId, safeString, getRow, runStatement } from "../../_lib.js";
import { PROVIDER_SQL } from "../../../providers/_lib.js";

export const MICROBIOME_PROVIDER = "galaxy";
export const MICROBIOME_OPERATION = "microbiome.run";
export const MICROBIOME_CONSENT_FORM = "microbiome-consent-v1";
// Short-lived: consent must be re-verified against the exact bytes at run time.
export const MICROBIOME_CONSENT_TTL_MS = 5 * 60 * 1000;

const CONSENT_ID_PATTERN = /^pcon_[0-9a-f]{16}$/;

export const MICROBIOME_CONSENT_ERRORS = Object.freeze({
  consent_missing: "A consent token issued by the microbiome consent preflight is required.",
  consent_invalid: "The consent token is invalid.",
  consent_not_found: "Consent record not found.",
  consent_owner_mismatch: "Consent is not owned by the authenticated principal.",
  consent_provider_mismatch: "Consent was not granted for Galaxy.",
  consent_destination_mismatch: "Consent destination does not match the configured Galaxy destination.",
  consent_operation_mismatch: "Consent was not granted for this operation.",
  consent_not_granted: "Consent was denied or revoked.",
  consent_used: "Consent has already been used.",
  consent_expired: "Consent has expired.",
  consent_mismatch: "Consent does not match the exact reads, barcodes, metadata, provider, destination or operation being transferred.",
  consent_unavailable: "Consent could not be verified."
});

// ------------------------------------------------------------- canonical form

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function asUint8(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return new Uint8Array(0);
}

// Canonical Galaxy destination. Server-side env ONLY; never a request field.
// Trailing slashes and host casing are normalized; path casing is preserved.
export function canonicalGalaxyDestination(env) {
  const raw = safeString(env?.GALAXY_BASE_URL, 500).trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    const path = url.pathname.replace(/\/+$/, "");
    return `${url.origin}${path}`;
  } catch {
    return raw.replace(/\/+$/, "");
  }
}

// The EXACT bytes that runReservedMicrobiome will hand to the Galaxy adapter,
// reproduced here so the fingerprint can be recomputed independently.
//   raw upload mode:  reads/barcodes/metadata as UTF-8 text (pasted elements)
//   public mode and large uploads: original .fastq.gz bytes for reads/barcodes (file parts)
//                     + UTF-8 metadata text
export function transferredInputs(resolved) {
  const utf8 = new TextEncoder();
  const publicMode = resolved?.mode === "public" || Boolean(resolved?.reads_bytes);
  const readsBytes = publicMode
    ? asUint8(resolved?.reads_bytes)
    : utf8.encode(String(resolved?.reads_text ?? ""));
  const barcodesBytes = publicMode
    ? asUint8(resolved?.barcodes_bytes)
    : utf8.encode(String(resolved?.barcodes_text ?? ""));
  const metadataBytes = utf8.encode(String(resolved?.metadata_text ?? ""));
  return {
    readsBytes, barcodesBytes, metadataBytes,
    readsTransfer: publicMode ? "gzip-file-bytes" : "utf8-pasted-text",
    barcodesTransfer: publicMode ? "gzip-file-bytes" : "utf8-pasted-text",
    metadataTransfer: "utf8-pasted-text"
  };
}

// Build the canonical, fully-qualified consent claim + its SHA-256 fingerprint.
// Never includes raw biological inputs; only hashes, names, lengths and routing.
export async function buildMicrobiomeConsentCanonical(resolved, env) {
  const destination = canonicalGalaxyDestination(env);
  const t = transferredInputs(resolved);
  const readsSha256 = await sha256Hex(t.readsBytes);
  const barcodesSha256 = await sha256Hex(t.barcodesBytes);
  const metadataSha256 = await sha256Hex(t.metadataBytes);
  const canonical = {
    form: MICROBIOME_CONSENT_FORM,
    provider: MICROBIOME_PROVIDER,
    destination,
    operation: MICROBIOME_OPERATION,
    reads_sha256: readsSha256,
    barcodes_sha256: barcodesSha256,
    metadata_sha256: metadataSha256,
    reads_filename: safeString(resolved?.reads_filename, 200),
    barcodes_filename: safeString(resolved?.barcodes_filename, 200),
    metadata_filename: safeString(resolved?.metadata_filename, 200),
    reads_bytes: t.readsBytes.length,
    barcodes_bytes: t.barcodesBytes.length,
    metadata_bytes: t.metadataBytes.length,
    reads_transfer: t.readsTransfer,
    barcodes_transfer: t.barcodesTransfer,
    metadata_transfer: t.metadataTransfer,
    source_mode: resolved?.mode === "public" ? "public" : "upload",
    public_dataset: resolved?.mode === "public" ? (safeString(resolved?.public_dataset, 80) || null) : null
  };
  const fingerprint = await sha256Hex(new TextEncoder().encode(stableStringify(canonical)));
  return { canonical, fingerprint };
}

// -------------------------------------------------------------- persistence

// Issue a short-lived, owner-bound, single-use consent in `provider_consents`.
// No raw biological inputs are stored; only fingerprints + routing metadata.
export async function issueMicrobiomeConsent(db, { owner, resolved, env, now = Date.now(), idFactory } = {}) {
  if (!db) throw new Error("D1 binding is unavailable for consent issuance.");
  // The literal sentinel is reserved for public, account-free runs. It is
  // never a human/operator identity and cannot authorize private results.
  const ownerValue = owner ? String(owner) : "public";
  const { canonical, fingerprint } = await buildMicrobiomeConsentCanonical(resolved, env);
  const publicId = makeId("pcon", idFactory);
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + MICROBIOME_CONSENT_TTL_MS).toISOString();
  // `dataset_id` is NOT NULL; raw uploads have no registered dataset yet, so
  // store a non-secret binding reference derived from the server fingerprint.
  const datasetId = `ds_${fingerprint.slice(0, 16)}`;
  const scopeJson = JSON.stringify({
    form: MICROBIOME_CONSENT_FORM,
    workflow: "microbiome",
    provider: canonical.provider,
    destination: canonical.destination,
    operation: canonical.operation,
    reads_sha256: canonical.reads_sha256,
    barcodes_sha256: canonical.barcodes_sha256,
    metadata_sha256: canonical.metadata_sha256,
    reads_filename: canonical.reads_filename,
    barcodes_filename: canonical.barcodes_filename,
    metadata_filename: canonical.metadata_filename,
    raw_inputs_stored: false
  });
  await runStatement(db, PROVIDER_SQL.insertConsentRecord, [
    publicId, datasetId, MICROBIOME_PROVIDER, canonical.destination,
    scopeJson, 1, createdAt, expiresAt,
    ownerValue, fingerprint, MICROBIOME_OPERATION, stableStringify(canonical)
  ]);
  return {
    id: publicId,
    provider: MICROBIOME_PROVIDER,
    destination: canonical.destination,
    operation: MICROBIOME_OPERATION,
    expires_at: expiresAt,
    created_at: createdAt,
    single_use: true,
    owner: ownerValue,
    fingerprint,
    reads_sha256: canonical.reads_sha256,
    barcodes_sha256: canonical.barcodes_sha256,
    metadata_sha256: canonical.metadata_sha256,
    raw_inputs_stored: false
  };
}

// -------------------------------------------------------------- verification

// Fail-closed verification. `consentId` is the ONLY accepted basis; a bare
// `consent_granted: true`, a forged digest, or a truthy non-string never counts.
export async function verifyMicrobiomeConsent(db, {
  consentId, owner, canonical, fingerprint, now = Date.now()
} = {}) {
  if (!db) return { ok: false, code: "consent_unavailable" };
  if (typeof consentId !== "string" || !consentId.trim()) return { ok: false, code: "consent_missing" };
  if (!CONSENT_ID_PATTERN.test(consentId)) return { ok: false, code: "consent_invalid" };
  const ownerValue = owner ? String(owner) : "public";
  let row;
  try {
    row = await getRow(db, PROVIDER_SQL.getConsentRecord, [consentId]);
  } catch {
    return { ok: false, code: "consent_unavailable" };
  }
  if (!row) return { ok: false, code: "consent_not_found" };
  // Owner binding: a consent issued to another principal never authorizes.
  if (String(row.owner ?? "") !== ownerValue) return { ok: false, code: "consent_owner_mismatch" };
  // Provider + destination + operation binding.
  if (row.provider !== MICROBIOME_PROVIDER) return { ok: false, code: "consent_provider_mismatch" };
  if (String(row.destination ?? "") !== canonical.destination) return { ok: false, code: "consent_destination_mismatch" };
  if (String(row.operation ?? "") !== MICROBIOME_OPERATION) return { ok: false, code: "consent_operation_mismatch" };
  if (canonical.provider !== MICROBIOME_PROVIDER || canonical.operation !== MICROBIOME_OPERATION) {
    return { ok: false, code: "consent_mismatch" };
  }
  if (Number(row.granted) !== 1) return { ok: false, code: "consent_not_granted" };
  if (row.used_at) return { ok: false, code: "consent_used" };
  if (!row.expires_at || !(Date.parse(row.expires_at) > now)) return { ok: false, code: "consent_expired" };
  // Server-verified fingerprint of ALL relevant inputs. Never a client value.
  if (!row.dataset_sha256 || String(row.dataset_sha256).toLowerCase() !== String(fingerprint).toLowerCase()) {
    return { ok: false, code: "consent_mismatch" };
  }
  // Defense in depth: stored canonical transfer scope must equal recomputed.
  let storedCanonical = null;
  try { storedCanonical = JSON.parse(row.transfer_scope ?? "null"); } catch { storedCanonical = null; }
  if (!storedCanonical || stableStringify(storedCanonical) !== stableStringify(canonical)) {
    return { ok: false, code: "consent_mismatch" };
  }
  return { ok: true, row };
}

// Atomic single-use claim. EVERY binding is re-checked inside the same UPDATE
// as the unused + unexpired predicates, so concurrent/replayed requests cannot
// both consume one approval. A failed claim is never released.
export const MICROBIOME_CONSUME_SQL =
  "UPDATE provider_consents SET granted = 0, used_at = ? " +
  "WHERE public_id = ? AND provider = ? AND destination = ? AND operation = ? " +
  "AND owner = ? AND dataset_sha256 = ? AND granted = 1 AND used_at IS NULL AND expires_at > ?";
const CONSUME_SQL = MICROBIOME_CONSUME_SQL;

export async function consumeMicrobiomeConsent(db, {
  consentId, owner, canonical, fingerprint, now = Date.now()
} = {}) {
  if (!db || typeof consentId !== "string") return false;
  const timestamp = new Date(now).toISOString();
  let result;
  try {
    result = await runStatement(db, CONSUME_SQL, [
      timestamp, consentId, MICROBIOME_PROVIDER, canonical.destination,
      MICROBIOME_OPERATION, owner ? String(owner) : "public", String(fingerprint).toLowerCase(), timestamp
    ]);
  } catch {
    return false;
  }
  return Number(result?.meta?.changes ?? result?.changes ?? 0) === 1;
}
