import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";

const base = (process.env.STAGING_BASE_URL || "https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev").replace(/\/+$/, "");
const origin = new URL(base).origin;
const url = base + "/api/assistant/workflows/16s/run";
const syntheticFasta = ">synthetic_16s_consent_gate\nACGTACGTACGTACGTACGT\n";

const response = await fetch(url, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "Origin": origin,
    "Accept": "application/json"
  },
  body: JSON.stringify({
    fasta: syntheticFasta,
    confirm_external_transfer: false
  })
});
const body = await response.json();
assert.equal(response.status, 403, "the chat submission route must refuse an unconfirmed sequence transfer");
assert.equal(body.code, "external_transfer_confirmation_required");
assert.equal(body.transmitted, false);
assert.equal(body.rid, undefined);
assert.equal(body.consent_token, undefined);

const invalidSequence = await fetch(url, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "Origin": origin,
    "Accept": "application/json"
  },
  body: JSON.stringify({
    fasta: ">invalid_synthetic\nACGX\n",
    confirm_external_transfer: true
  })
});
assert.equal(invalidSequence.status, 400, "invalid FASTA must be rejected before a consent is minted or NCBI is contacted");

const report = {
  result: "PASS",
  staging_url: origin,
  route: "/api/assistant/workflows/16s/run",
  confirmation_required: true,
  unconfirmed_status: response.status,
  unconfirmed_code: body.code,
  transmitted: body.transmitted,
  rid_returned: false,
  consent_token_returned: false,
  invalid_sequence_status: invalidSequence.status,
  external_submission_performed: false
};
await mkdir("test-results/staging-smoke", { recursive: true });
await writeFile("test-results/staging-smoke/assistant-16s-consent.log", JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
