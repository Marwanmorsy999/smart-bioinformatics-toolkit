// POST /api/ai/workflows/microbiome/consent
//
// Server-verifiable data-transfer consent preflight. Account-free public use is
// supported through a reserved "public" owner scope; signed-in users retain
// their private owner scope. The exact inputs are supplied ONCE; the server resolves and validates
// them WITHOUT sending anything to Galaxy, computes SHA-256 fingerprints of the
// precise bytes that would later be transferred, and issues a short-lived,
// owner-bound, single-use consent token bound to provider=galaxy + actual
// destination + exact operation + all input fingerprints.
//
// No raw biological inputs are persisted in the consent record. Any
// client-supplied SHA-256 in the request is ignored; the server recomputes.
// The run endpoint independently re-resolves the inputs, recomputes
// fingerprints against the exact bytes it will transfer, and atomically
// consumes this token before any external (Galaxy) request.

import {
  errorResponse, jsonResponse, requireMethod, safeString, getDb
} from "../../_lib.js";
import { requireHumanPrincipal } from "../../../auth/_lib.js";
import { isEnabled, rateLimit } from "../../../providers/_lib.js";
import { auditDecision } from "../../run_ownership.js";
import { issueMicrobiomeConsent } from "./microbiome-consent.js";
// Reuse EXACTLY the same input resolution + validation as plan + run.
import { inspectInputs, readMicrobiomeBody, validationOf, resolveInputs, LIMITS } from "./engine.js";

function errorBody(caught, request) {
  const status = Number.isInteger(caught?.status) && caught.status >= 400 && caught.status < 600 ? caught.status : 400;
  return jsonResponse({ error: caught?.message ?? String(caught), code: caught?.code ?? "invalid_input" }, status, request);
}

export async function onRequest(context) {
  const { request, env } = context;
  const rejected = requireMethod(request, "POST", "POST, OPTIONS");
  if (rejected) return rejected;

  let principal = null;
  try {
    const candidate = await requireHumanPrincipal(request, env);
    if (candidate?.kind === "human" && candidate.owner) principal = candidate;
  } catch {
    // Public first-run use is anonymous; no account is required.
  }
  const owner = principal?.owner ?? null;

  const limited = rateLimit(request, "microbiome-consent", 20, 5 * 60 * 1000);
  if (limited) return limited;

  const db = getDb(env);
  if (!db) return errorResponse("D1 binding is unavailable.", 503, request);

  const { payload, error } = await readMicrobiomeBody(request);
  if (error) return errorResponse(error, 400, request);

  // Consent can only bind a real Galaxy destination; fail closed otherwise.
  if (!isEnabled(env, "galaxy")) {
    return jsonResponse({ error: "The Galaxy provider is disabled.", code: "provider_disabled" }, 503, request);
  }
  if (!safeString(env?.GALAXY_BASE_URL, 500).trim() || !safeString(env?.GALAXY_API_KEY, 500).trim()) {
    return jsonResponse({ error: "The Galaxy provider is not configured.", code: "provider_unconfigured" }, 503, request);
  }

  const ctx = { fetch: context.fetchImpl ?? env?.FETCH_IMPL ?? globalThis.fetch };

  // Resolve + validate the EXACT inputs WITHOUT any Galaxy call.
  let resolved;
  try {
    resolved = await resolveInputs(payload, ctx, { sampleBytes: LIMITS.publicSampleBytes });
  } catch (caught) {
    return errorBody(caught, request);
  }
  const inspection = inspectInputs(resolved);
  const validation = validationOf(inspection);
  if (validation.status !== "pass") {
    return jsonResponse({ error: "Input validation failed; no consent was issued.", validation, code: "invalid_input" }, 400, request);
  }

  let consent;
  try {
    consent = await issueMicrobiomeConsent(db, { owner, resolved, env });
  } catch (caught) {
    return errorResponse(`Could not record consent: ${caught?.message ?? caught}`, 500, request);
  }

  await auditDecision(env, { actor: owner ?? "anonymous", action: "microbiome_consent_granted",
    target: consent.fingerprint, decision: "allow", reason: "microbiome_consent_preflight" });

  return jsonResponse({
    consent: {
      id: consent.id,
      token: consent.id,
      provider: consent.provider,
      destination: consent.destination,
      operation: consent.operation,
      expires_at: consent.expires_at,
      created_at: consent.created_at,
      single_use: true,
      short_lived: true,
      owner_bound: Boolean(owner),
      public_use: !owner,
      fingerprint: consent.fingerprint,
      reads_sha256: consent.reads_sha256,
      barcodes_sha256: consent.barcodes_sha256,
      metadata_sha256: consent.metadata_sha256,
      raw_inputs_stored: false
    },
    validation,
    notice: "Consent is single-use, short-lived, and bound to the actual Galaxy destination, operation and exact reads/barcodes/metadata fingerprints. Private runs are owner-bound; public runs use a separate public scope. No raw biological inputs are stored."
  }, 201, request);
}
