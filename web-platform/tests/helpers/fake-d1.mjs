// Minimal D1 stand-in implementing exactly prepare/bind/run/all, plus request helpers.
import { SQL, hashInput, issueBlastConsent } from "../../functions/api/blast/_lib.js";
import { SQL as AI_SQL, SQL_META } from "../../functions/api/ai/_lib.js";
import { SQL_LIST_AGENT_QUEUED_JOBS, WORKER_EXECUTED_TOOL_IDS } from "../../functions/api/ai/jobs/index.js";

SQL_META[SQL_LIST_AGENT_QUEUED_JOBS] = {
  op: "select",
  table: "jobs",
  where: ["status"],
  orderBy: "created_at",
  limit: true,
  excludeToolIds: WORKER_EXECUTED_TOOL_IDS
};

export function createFakeD1(initialRows = []) {
  const state = {
    rows: initialRows.map((row) => ({ ...row })),
    consents: [],
    auditEvents: [],
    calls: [],
    throttle: { next_allowed_at: 0, reservation_id: null }
  };

  const db = {
    prepare(sql) {
      const statement = {
        sql,
        values: [],
        bind(...values) {
          statement.values = values;
          return statement;
        },
        async run() {
          state.calls.push({ sql, kind: "run", values: [...statement.values] });
          if (sql === SQL.insert) {
            const [rid, status, created_at, last_checked_at, input_hash, result_tsv, owner] = statement.values;
            const row = { rid, status, created_at, last_checked_at, input_hash, result_tsv, owner: owner ?? null };
            const index = state.rows.findIndex((existing) => existing.rid === rid);
            // Mirror the real upsert: ownership is immutable once written.
            if (index >= 0) state.rows[index] = { ...row, owner: state.rows[index].owner ?? null };
            else state.rows.push(row);
            return { success: true, meta: { changes: 1 } };
          }
          if (sql === SQL.updateStatus) {
            const [status, last_checked_at, rid] = statement.values;
            const row = state.rows.find((existing) => existing.rid === rid);
            if (row) {
              row.status = status;
              row.last_checked_at = last_checked_at;
            }
            return { success: true, meta: { changes: row ? 1 : 0 } };
          }
          if (sql === SQL.cacheResults) {
            const [result_tsv, rid] = statement.values;
            const row = state.rows.find((existing) => existing.rid === rid);
            if (row) {
              row.result_tsv = result_tsv;
              row.status = "complete";
            }
            return { success: true, meta: { changes: row ? 1 : 0 } };
          }
          if (sql === SQL.insertConsent) {
            const [token, input_hash, database, program, granted, expires_at, created_at, used_at, owner] = statement.values;
            const row = { token, input_hash, database, program, granted, expires_at, created_at, used_at, owner: owner ?? null };
            const index = state.consents.findIndex((existing) => existing.token === token);
            if (index >= 0) state.consents[index] = row;
            else state.consents.push(row);
            return { success: true, meta: { changes: 1 } };
          }
          if (sql === SQL.insertBlastAudit) {
            const [public_id, actor, action, target, detail_json, timestamp] = statement.values;
            const row = { public_id, actor, action, target, detail_json, timestamp };
            const index = state.auditEvents.findIndex((existing) => existing.public_id === public_id);
            if (index >= 0) state.auditEvents[index] = row;
            else state.auditEvents.push(row);
            return { success: true, meta: { changes: 1 } };
          }
          if (sql === SQL.updateBlastAudit) {
            const [detail_json, public_id] = statement.values;
            const row = state.auditEvents.find((existing) => existing.public_id === public_id);
            if (row) row.detail_json = detail_json;
            return { success: true, meta: { changes: row ? 1 : 0 } };
          }
          if (sql === SQL.releaseSubmitSlot) {
            const [reservationId] = statement.values;
            const matches = state.throttle.reservation_id === reservationId;
            if (matches) {
              state.throttle.next_allowed_at = 0;
              state.throttle.reservation_id = null;
            }
            return { success: true, meta: { changes: matches ? 1 : 0 } };
          }
          if (sql === SQL.claimConsent) {
            // [used_at, now_iso, token, input_hash, database, program, owner]
            const [used_at, nowIso, token, input_hash, database, program, owner] = statement.values;
            const row = state.consents.find((existing) => (
              existing.token === token
              && !existing.used_at
              && existing.granted === 1
              && existing.input_hash === input_hash
              && existing.database === database
              && existing.program === program
              && (existing.owner ?? null) === (owner ?? null)
              && Date.parse(existing.expires_at) > Date.parse(nowIso)
            ));
            if (row) row.used_at = used_at;
            return { success: true, meta: { changes: row ? 1 : 0 } };
          }
          throw new Error(`Unexpected run SQL: ${sql}`);
        },
        async all() {
          state.calls.push({ sql, kind: "all", values: [...statement.values] });
          if (sql === SQL.selectByRid) {
            const [rid] = statement.values;
            return {
              success: true,
              results: state.rows.filter((row) => row.rid === rid).map((row) => ({ ...row }))
            };
          }
          if (sql === SQL.selectOwnershipByRid) {
            const [rid] = statement.values;
            return {
              success: true,
              results: state.rows.filter((row) => row.rid === rid)
                .map((row) => ({ rid: row.rid, owner: row.owner ?? null }))
            };
          }
          if (sql === SQL.selectRecent || sql === SQL.selectRecentForOwner) {
            const values = statement.values;
            const owner = sql === SQL.selectRecentForOwner ? values[0] : null;
            const limit = values[values.length - 1];
            const rows = [...state.rows]
              .filter((row) => sql === SQL.selectRecent || (row.owner ?? null) === (owner ?? null))
              .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
              .slice(0, limit)
              .map((row) => ({ rid: row.rid, status: row.status, created_at: row.created_at }));
            return { success: true, results: rows };
          }
          if (sql === SQL.reserveSubmitSlot) {
            const [nextAllowedAt, reservationId, now] = statement.values;
            if (state.throttle.next_allowed_at <= now) {
              state.throttle.next_allowed_at = nextAllowedAt;
              state.throttle.reservation_id = reservationId;
              return { success: true, results: [{ next_allowed_at: nextAllowedAt }] };
            }
            return { success: true, results: [] };
          }
          if (sql === SQL.selectSubmitSlot) {
            return { success: true, results: [{ ...state.throttle }] };
          }
          if (sql === SQL.selectConsentByToken) {
            const [token] = statement.values;
            return {
              success: true,
              results: state.consents.filter((row) => row.token === token).map((row) => ({ ...row }))
            };
          }
          if (sql === SQL.selectBlastRetrieval) {
            const [action, target, limit] = statement.values;
            const rows = state.auditEvents
              .filter((row) => row.action === action && row.target === target)
              .sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)))
              .slice(0, Number(limit) || 1)
              .map((row) => ({
                public_id: row.public_id, detail_json: row.detail_json, timestamp: row.timestamp
              }));
            return { success: true, results: rows };
          }
          throw new Error(`Unexpected all SQL: ${sql}`);
        }
      };
      return statement;
    }
  };

  return { db, state };
}

export function mockEnv(db) {
  return {
    BLAST_DB: db,
    MOCK_NCBI: "1",
    NCBI_TOOL: "smart-bioinformatics-toolkit-tests",
    NCBI_EMAIL: "tests@example.invalid"
  };
}

export function makePostRequest(payload, path = "/api/blast/submit", headers = {}) {
  return new Request(`https://blast.example.test${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(payload)
  });
}

export function makeGetRequest(path, headers = {}) {
  return new Request(`https://blast.example.test${path}`, { method: "GET", headers });
}

export const VALID_PAYLOAD = {
  fasta: ">seq1 16S mock\nACGTACGTNRYSWKMBDHV\n>seq2\nTTTTacgt\n",
  database: "rRNA_typestrains/16S_ribosomal_RNA",
  program: "blastn"
};

// Issue a fresh single-use token for a payload before calling handleSubmit.
// Each submit consumes its token, so callers that submit twice need two tokens.
export async function withConsent(payload = VALID_PAYLOAD, db, {
  now = Date.now(),
  ttlSeconds,
  granted = true,
  owner = null
} = {}) {
  const fasta = payload.fasta ?? payload.sequence ?? payload.query;
  const inputHash = await hashInput(fasta);
  const consentToken = await issueBlastConsent(db, {
    inputHash,
    database: payload.database,
    program: payload.program,
    granted,
    ttlSeconds,
    now,
    owner
  });
  return { ...payload, consent_token: consentToken };
}

// Generic D1 stand-in for the AI tables, driven by the SQL metadata exported
// from functions/api/ai/_lib.js. Only prepare/bind/run/all are implemented.
// provider_consents support (microbiome data-transfer consent). Not in
// SQL_META; handled explicitly so consent flows can run offline.
export const PROVIDER_CONSENT_SQL = Object.freeze({
  insertConsentRecord: "INSERT INTO provider_consents (public_id, dataset_id, provider, destination, scope_json, granted, created_at, expires_at, owner, dataset_sha256, operation, transfer_scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  getConsentRecord: "SELECT * FROM provider_consents WHERE public_id = ?"
});
export function createFakeD1AI(initialRows = {}) {
  const state = { tables: {}, calls: [], batchCalls: 0 };
  let nextId = 1;
  for (const [table, rows] of Object.entries(initialRows)) {
    state.tables[table] = rows.map((row) => ({ ...row, id: row.id ?? nextId++ }));
  }
  const ensure = (table) => (state.tables[table] ??= []);
  const matchesWhere = (row, columns, values) => columns.every((column, index) => row[column] === values[index]);
  // Mirrors additive migration 0004_blast_consent_unique.sql.
  const uniquePairs = { jobs: ["plan_id", "step_id"], approvals: ["plan_id", "step_id"] };

  const db = {
    prepare(sql) {
      const providerConsentTable = ensure("provider_consents");
      if (sql === PROVIDER_CONSENT_SQL.insertConsentRecord) {
        const stmt = {
          sql, values: [],
          bind(...values) { stmt.values = values; return stmt; },
          async run() {
            state.calls.push({ sql, kind: "run", values: [...stmt.values] });
            const [public_id, dataset_id, provider, destination, scope_json, granted, created_at, expires_at, owner, dataset_sha256, operation, transfer_scope] = stmt.values;
            providerConsentTable.push({ public_id, dataset_id, provider, destination, scope_json, granted, created_at, expires_at, owner, dataset_sha256, operation, transfer_scope, used_at: null });
            return { success: true, meta: { changes: 1 } };
          },
          async all() { return { success: true, results: [] }; }
        };
        return stmt;
      }
      if (sql === PROVIDER_CONSENT_SQL.getConsentRecord) {
        const stmt = {
          sql, values: [],
          bind(publicId) { stmt.values = [publicId]; return stmt; },
          async run() { return { success: true, meta: { changes: 0 } }; },
          async all() {
            state.calls.push({ sql, kind: "all", values: [...stmt.values] });
            const [publicId] = stmt.values;
            return { success: true, results: providerConsentTable.filter((row) => row.public_id === publicId).map((row) => ({ ...row })) };
          }
        };
        return stmt;
      }
      if (sql.startsWith("UPDATE provider_consents SET granted = 0, used_at = ? WHERE public_id = ? AND provider = ? AND destination = ? AND operation = ?")) {
        const stmt = {
          sql, values: [],
          bind(...values) { stmt.values = values; return stmt; },
          async all() { return { success: true, results: [] }; },
          async run() {
            const [usedAt, publicId, provider, destination, operation, owner, datasetSha256, nowIso] = stmt.values;
            state.calls.push({ sql, kind: "run", values: [...stmt.values] });
            const row = providerConsentTable.find((existing) => (
              existing.public_id === publicId
              && existing.provider === provider
              && existing.destination === destination
              && existing.operation === operation
              && existing.owner === owner
              && String(existing.dataset_sha256 ?? "").toLowerCase() === String(datasetSha256 ?? "").toLowerCase()
              && Number(existing.granted) === 1
              && !existing.used_at
              && Date.parse(existing.expires_at) > Date.parse(nowIso)
            ));
            if (row) { row.granted = 0; row.used_at = usedAt; }
            return { success: true, meta: { changes: row ? 1 : 0 } };
          }
        };
        return stmt;
      }
      if (sql === AI_SQL.reserveProteinPoll) {
        const stmt = {
          sql, values: [],
          bind(...values) { stmt.values = values; return stmt; },
          async all() { return { success: true, results: [] }; },
          async run() {
            state.calls.push({ sql, kind: "run", values: [...stmt.values] });
            const now = stmt.values[0];
            const windowCutoff = stmt.values[1];
            const nowForWindow = stmt.values[2];
            const publicId = stmt.values[4];
            const pollCutoff = stmt.values[5];
            const maxPolls = stmt.values[7];
            const row = ensure("protein_runs").find((candidate) => candidate.public_id === publicId);
            if (!row || row.state !== "running" || !row.provider_job_id) {
              return { success: true, meta: { changes: 0 } };
            }
            const lastPolled = Number(row.last_polled_at_ms);
            if (Number.isFinite(lastPolled) && lastPolled > pollCutoff) {
              return { success: true, meta: { changes: 0 } };
            }
            const windowStarted = Number(row.poll_window_started_at_ms);
            const expired = !Number.isFinite(windowStarted) || windowStarted <= windowCutoff;
            if (!expired && Number(row.poll_count ?? 0) >= maxPolls) {
              return { success: true, meta: { changes: 0 } };
            }
            row.last_polled_at_ms = now;
            if (expired) {
              row.poll_window_started_at_ms = nowForWindow;
              row.poll_count = 1;
            } else {
              row.poll_window_started_at_ms = windowStarted;
              row.poll_count = Number(row.poll_count ?? 0) + 1;
            }
            return { success: true, meta: { changes: 1 } };
          }
        };
        return stmt;
      }
      const meta = SQL_META[sql];
      if (!meta) throw new Error(`Unexpected AI SQL: ${sql}`);
      const statement = {
        sql,
        values: [],
        bind(...values) {
          statement.values = values;
          return statement;
        },
        async run() {
          state.calls.push({ sql, kind: "run", values: [...statement.values] });
          const rows = ensure(meta.table);
          if (meta.op === "insert") {
            const uniqueColumns = uniquePairs[meta.table];
            if (uniqueColumns) {
              const values = uniqueColumns.map((column) => statement.values[meta.columns.indexOf(column)]);
              if (rows.some((existing) => matchesWhere(existing, uniqueColumns, values))) {
                throw new Error(`UNIQUE constraint failed: ${meta.table}.${uniqueColumns.join(", ")}`);
              }
            }
            const row = { id: nextId++ };
            meta.columns.forEach((column, index) => { row[column] = statement.values[index] ?? null; });
            rows.push(row);
            return { success: true, meta: { changes: 1 } };
          }
          if (meta.op === "update" || meta.op === "claim") {
            const whereValues = statement.values.slice(-meta.where.length);
            const matches = rows.filter((row) => matchesWhere(row, meta.where, whereValues));
            for (const row of matches) {
              for (const [column, index] of Object.entries(meta.assignments)) row[column] = statement.values[index];
              if (meta.increment) row[meta.increment] = (row[meta.increment] ?? 0) + 1;
            }
            return { success: true, meta: { changes: matches.length } };
          }
          throw new Error(`Unexpected AI run SQL: ${sql}`);
        },
        async all() {
          state.calls.push({ sql, kind: "all", values: [...statement.values] });
          if (meta.op !== "select") throw new Error(`Unexpected AI all SQL: ${sql}`);
          let rows = ensure(meta.table).filter((row) => matchesWhere(row, meta.where, statement.values));
          if (meta.excludeToolIds?.length) rows = rows.filter((row) => !meta.excludeToolIds.includes(row.tool_id));
          if (meta.orderBy) rows = [...rows].sort((a, b) => String(a[meta.orderBy]).localeCompare(String(b[meta.orderBy])));
          if (meta.limit) rows = rows.slice(0, statement.values[statement.values.length - 1]);
          return { success: true, results: rows.map((row) => ({ ...row })) };
        }
      };
      return statement;
    },
    async batch(statements) {
      state.batchCalls += 1;
      const tablesBefore = JSON.parse(JSON.stringify(state.tables));
      const callsBefore = state.calls.length;
      try {
        const results = [];
        for (let index = 0; index < statements.length; index += 1) {
          if (db.failBatchAtIndex === index) {
            db.failBatchAtIndex = null;
            throw new Error("Injected D1 batch failure for rollback coverage.");
          }
          results.push(await statements[index].run());
        }
        return results;
      } catch (error) {
        state.tables = tablesBefore;
        state.calls.length = callsBefore;
        throw error;
      }
    }
  };
  return { db, state };
}

export function mockAIEnv(db, token = "test-agent-token") {
  // Offline seam: the existing focused suite drives the stage machine through
  // /status. Production never sets this flag; there status is strictly
  // read-only and progress is driven by POST /advance.
  return { AI_DB: db, AI_AGENT_TOKEN: token, MICROBIOME_TEST_ADVANCE: true };
}