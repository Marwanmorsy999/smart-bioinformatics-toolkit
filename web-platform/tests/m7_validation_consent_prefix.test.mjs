// M7 validation-only test: consent id prefix regression (no production code changed).
// The consent endpoint issues ids with makeId("pcon"), but the job submission
// endpoint validates consent_id with isPublicId(), whose prefix whitelist does
// not include "pcon_". This test asserts the intended behavior and therefore
// fails until the prefix mismatch is fixed.
import test from "node:test";
import assert from "node:assert/strict";

import { isPublicId } from "../functions/api/ai/_lib.js";
import { PROVIDER_SQL } from "../functions/api/providers/_lib.js";
import { onRequest as consentOnRequest } from "../functions/api/providers/consent.js";
import { humanSession } from "./helpers/human-session.js";

const DATASET = "ds_0123456789abcdef";
const OWNER = "owner_1e907dece97b9ae2";
const AGENT_TOKEN = "consent-prefix-token";
const DS_SHA = "a".repeat(64);

function createDb() {
  const rows = [];
  const ownerRef = { value: OWNER };
  return {
    rows,
    bindHumanOwner(owner) { ownerRef.value = owner; },
    prepare(sql) {
      const stmt = {
        values: [],
        bind(...values) { stmt.values = values; return stmt; },
        async run() {
          if (sql === PROVIDER_SQL.insertConsentRecord) { rows.push([...stmt.values]); return { success: true, meta: { changes: 1 } }; }
          throw new Error(`Unexpected SQL: ${sql}`);
        },
        async all() {
            if ((sql === PROVIDER_SQL.getDatasetByPublicId || sql === PROVIDER_SQL.getDatasetOwnership)) return { success: true, results: [{ public_id: DATASET, owner: ownerRef.value, sha256: DS_SHA, project_id: null }] };
            if (sql === PROVIDER_SQL.getProjectByPublicId) return { success: true, results: [] };
            throw new Error(`Unexpected SQL: ${sql}`);
          }
      };
      return stmt;
    }
  };
}

function post(path, payload, headers = {}) {
  return new Request(`https://m7-validation.example.test${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(payload)
  });
}

test("consent ids issued by /api/providers/consent are accepted by /api/providers/jobs validation", async () => {
  const db = createDb();
  const env = { AI_DB: db, AI_AGENT_TOKEN: AGENT_TOKEN, __testBindHumanOwner: db.bindHumanOwner };
  const session = await humanSession(env, { origin: "https://m7-validation.example.test", label: "consent-prefix" });
  const response = await consentOnRequest({
    request: post("/api/providers/consent", {
      provider: "galaxy", dataset_id: DATASET, granted: true, ttl_seconds: 60
    }, { cookie: session.cookie }),
    env
  });
  assert.equal(response.status, 201);
  const body = await response.json();
  const consentId = body.consent.id;
  assert.match(consentId, /^pcon_[0-9a-f]{16}$/);
  assert.equal(db.rows.length, 1, "consent record must be persisted");

  // jobs/index.js:47 rejects any consent_id that fails isPublicId().
  assert.equal(
    isPublicId(consentId),
    true,
    `consent id ${consentId} is issued by the consent endpoint but rejected as a consent_id by provider job submission (isPublicId whitelist: functions/api/ai/_lib.js:17)`
  );
});
