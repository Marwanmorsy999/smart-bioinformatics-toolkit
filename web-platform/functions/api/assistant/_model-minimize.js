// D5 model-facing data minimization (MODEL outputs ONLY).
//
// Everything returned to the chat model passes through `sanitizeForModel`
// before it enters the tool envelope. Human-facing HTTP endpoints and exports
// (e.g. /api/protein/result, /api/ai/workflows/protein/result,
// /api/ai/workflows/microbiome/result, /api/workspace/*, artifact downloads,
// report builder) read the SAME stored rows but are NOT routed through here:
// their scientific output shape is unchanged. The pure local validators
// (validateFasta / calculateStatistics / parseProteinFasta) are also untouched;
// only the model-facing copy of their output is minimized.
//
// Guarantees for model-facing payloads:
//   - raw user inputs are never re-emitted (no fasta_text / metadata_text /
//     reads_text / barcodes_text / raw uploaded bytes / raw `sequence` echoes);
//   - provider internals are stripped (raw_provider_response, storage_ref,
//     `galaxy:` refs, private refs, owner, provider URLs with credentials,
//     tokens / secrets / credentials);
//   - size is bounded: string length, array length, object keys, nesting depth
//     and total serialized size are all capped;
//   - bounded scalars, provenance ids, route/status and annotation summaries
//     are preserved; nothing is invented; no scientific value is recomputed.
//
// Nothing here weakens authorization: callers run `authorizeStoredResultAccess`
// FIRST and only sanitize output AFTER access is granted.

export const MODEL_LIMITS = Object.freeze({
  maxString: 2000,      // per string value
  maxArray: 200,        // entries per array
  maxKeys: 100,         // own keys per object
  maxDepth: 8,          // nesting depth
  maxSerialized: 60000  // total JSON size of a model-facing payload
});

const TRUNCATED = "[truncated]";
const REDACTED = "[redacted]";

// Keys that are never safe to forward to the model. Matched case-insensitively.
const DENIED_KEYS = new Set([
  // raw user inputs
  "fasta_text", "raw_text", "raw_uploaded_bytes", "uploaded_bytes", "raw_bytes",
  "metadata_text", "reads_text", "barcodes_text", "fasta", "raw_upload", "raw_uploaded_text",
  // provider internals / raw payloads
  "raw_provider_response", "raw_provider_body", "provider_raw_response", "raw_provider_json",
  // storage references
  "storage_ref", "storage_refs", "galaxy_ref", "galaxy_storage_ref", "object_key",
  // ownership / private refs
  "owner", "owner_id", "private", "private_ref", "private_refs", "privacy",
  // credentials / tokens
  "token", "tokens", "access_token", "refresh_token", "id_token", "auth_token",
  "api_token", "session_token", "bearer", "bearer_token", "secret", "secrets",
  "password", "passwd", "api_key", "apikey", "authorization", "credentials",
  "credential", "client_secret", "secret_key", "access_key", "private_key",
  "galaxy_token", "galaxy_api_key", "provider_token", "provider_api_key"
]);

const DENIED_SUFFIXES = ["_token", "_secret", "_password", "_credential", "_api_key"];

// A string that is itself a secret-ish reference.
const GALAXY_REF = /^galaxy:/i;                 // Galaxy artifact storage refs
const PRIVATE_REF = /^private(:|_|\b)/i;         // `private:` / `private_...` refs
const CREDENTIAL_QUERY = /[?&][^=&\s]*(token|key|secret|password|passwd|credential|auth|signature|sig)[^=&\s]*=/i;
const BASIC_AUTH_URL = /^[a-z][a-z0-9+.-]*:\/\/[^/@\s:]+:[^/@\s]+@/i;  // scheme://user:pass@host
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i;

function isDeniedKey(key) {
  const k = String(key).toLowerCase();
  if (DENIED_KEYS.has(k)) return true;
  return DENIED_SUFFIXES.some((suffix) => k.endsWith(suffix));
}

/** A string value that must never be forwarded to the model. */
function isSecretString(value) {
  if (GALAXY_REF.test(value)) return true;        // `galaxy:` refs
  if (PRIVATE_REF.test(value)) return true;       // `private` refs
  if (BASIC_AUTH_URL.test(value)) return true;    // provider URL with credentials
  if (CREDENTIAL_QUERY.test(value)) return true;  // provider URL with token/key query
  return false;
}

function capString(value, cap = MODEL_LIMITS.maxString) {
  return value.length > cap ? value.slice(0, cap) + TRUNCATED : value;
}

function scrubString(value) {
  if (isSecretString(value)) return REDACTED;
  // Mask bearer tokens embedded inside otherwise-ordinary text.
  return value.replace(BEARER_TOKEN, `Bearer ${REDACTED}`);
}

function scrub(value, depth, key, caps = MODEL_LIMITS) {
  if (key !== undefined && isDeniedKey(key)) return undefined; // strip key entirely
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === "string") return capString(scrubString(value), caps.maxString);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (typeof value !== "object") return null; // functions / symbols / bigint -> drop
  if (depth >= caps.maxDepth) return TRUNCATED;
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value.slice(0, caps.maxArray)) {
      const scrubbed = scrub(item, depth + 1, undefined, caps);
      // Strip secret-ish entries from arrays rather than forwarding them.
      if (scrubbed !== undefined) out.push(scrubbed);
    }
    return out;
  }
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(value)) {
    if (count >= caps.maxKeys) break;
    const scrubbed = scrub(v, depth + 1, k, caps);
    if (scrubbed === undefined) continue; // denied key
    out[k] = scrubbed;
    count += 1;
  }
  return out;
}

/**
 * Deep-scrub a model-facing value. Denied keys are removed; secret-ish strings
 * are redacted; `galaxy:` / `private` refs are dropped; sizes are capped;
 * a hard total-serialized-size cap is applied last. Never invents data.
 */
export function sanitizeForModel(value) {
  let scrubbed = scrub(value, 0, undefined);
  let json = safeStringify(scrubbed);
  // Total-serialized-size cap. Rather than dropping everything, first drop
  // bulky duplicated renderings (e.g. `report`, `report_html`, `html`,
  // `sections`), then re-tighten string/array caps, then fall back to bounded
  // scalars. Route/status/provenance ids are retained where present.
  if (json.length > MODEL_LIMITS.maxSerialized) {
    scrubbed = dropBulky(scrubbed);
    json = safeStringify(scrubbed);
  }
  if (json.length > MODEL_LIMITS.maxSerialized) {
    scrubbed = scrub(value, 0, undefined, { ...MODEL_LIMITS, maxString: 500, maxArray: 50 });
    scrubbed = dropBulky(scrubbed);
    json = safeStringify(scrubbed);
  }
  if (json.length > MODEL_LIMITS.maxSerialized) {
    return { truncated: true, note: TRUNCATED, serialized_chars: json.length };
  }
  return scrubbed;
}

function safeStringify(value) {
  try { return JSON.stringify(value) ?? ""; } catch { return ""; }
}

const BULKY_KEYS = ["report", "report_html", "html", "sections"];
function dropBulky(value) {
  if (Array.isArray(value)) return value.map(dropBulky);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (BULKY_KEYS.includes(k)) continue;
      out[k] = dropBulky(v);
    }
    return out;
  }
  return value;
}

// ---------------------------------------------------------------------------
// sequence-stats (D5): model-facing `validation.records[]` carry bounded
// scalars only; raw `sequence` is never returned. The pure validator output
// handed to `calculateStatistics` and to human/local callers is unchanged.
// ---------------------------------------------------------------------------

const MAX_RECORDS = 500;

function boundedScalarString(value, cap = 500) {
  return typeof value === "string" ? capString(value, cap) : null;
}

function boundedList(value, cap = 50) {
  return (Array.isArray(value) ? value : []).slice(0, cap).map((item) => scrub(item, 0, undefined)).filter((v) => v !== undefined);
}

/** Project one validateFasta record to bounded scalars (no raw `sequence`). */
export function minimizeValidationRecord(record) {
  const source = record ?? {};
  return {
    id: boundedScalarString(source.id ?? null),
    length: Number.isFinite(source.length) ? source.length : (typeof source.sequence === "string" ? source.sequence.length : null),
    valid: source.valid === true,
    ambiguous: Number.isFinite(source.ambiguous_count) ? source.ambiguous_count
      : (Number.isFinite(source.ambiguous) ? source.ambiguous : null),
    warnings: boundedList(source.warnings),
    errors: boundedList(source.errors)
  };
}

/** Model-facing `validation`: full report minus raw `sequence` in records. */
export function minimizeSequenceStatsValidation(validation) {
  const source = validation ?? {};
  const scrubbed = scrub({ ...source, records: [] }, 0, undefined);
  return {
    ...scrubbed,
    records: (Array.isArray(source.records) ? source.records : []).slice(0, MAX_RECORDS)
      .map(minimizeValidationRecord)
  };
}

/**
 * Model-facing `result_card.records` (statistics rows): bounded scalars only.
 * Raw `sequence` is never present, but this is defense in depth.
 */
export function minimizeStatRecords(records) {
  return (Array.isArray(records) ? records : []).slice(0, MAX_RECORDS).map((row) => {
    const { sequence, ...rest } = row ?? {};
    return scrub(rest, 0, undefined);
  });
}

// ---------------------------------------------------------------------------
// microbiome exports (D5): keep export provenance, drop raw `content`.
// The human/export endpoints read the stored result directly and are unaffected.
// ---------------------------------------------------------------------------

export function stripExportContent(exports) {
  return (Array.isArray(exports) ? exports : []).slice(0, MODEL_LIMITS.maxArray).map((item) => {
    const { content, storage_ref, ...rest } = item ?? {};
    return scrub(rest, 0, undefined);
  });
}
