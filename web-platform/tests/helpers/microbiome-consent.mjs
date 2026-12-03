// Test helper: issue a REAL server-side microbiome consent token bound to the
// exact payload bytes, using the same production code path as the preflight.
import { inspectInputs, validationOf, resolveInputs, LIMITS } from "../../functions/api/ai/workflows/microbiome/engine.js";
import { issueMicrobiomeConsent } from "../../functions/api/ai/workflows/microbiome/microbiome-consent.js";

export async function issueTestMicrobiomeConsent(db, payload, env, owner = "usr_legacy_test") {
  const resolved = await resolveInputs(payload, { fetch: env?.FETCH_IMPL ?? globalThis.fetch }, { sampleBytes: LIMITS.publicSampleBytes });
  const validation = validationOf(inspectInputs(resolved));
  if (validation.status !== "pass") throw new Error("test fixture invalid: " + JSON.stringify(validation.errors));
  return issueMicrobiomeConsent(db, { owner, resolved, env });
}

// Strip the legacy bypass flag and attach a freshly issued consent token.
export async function withMicrobiomeConsent(db, payload, env, owner = "usr_legacy_test") {
  const { consent_granted, ...rest } = payload;
  const issued = await issueTestMicrobiomeConsent(db, rest, env, owner);
  return { ...rest, consent_id: issued.id };
}
