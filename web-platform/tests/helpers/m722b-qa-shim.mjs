// M7.22B E2E-only QA evidence shim. NOT a product endpoint and NOT deployed.
// Transparent local proxy to the isolated Worker with two explicitly labelled
// read-only GET endpoints serving the GENUINE stored M7.14.3 snapshots. This is
// the same behaviour as scripts/m716-qa-server.mjs, parameterised by port so
// parallel agents cannot shadow each other's Worker. No provider call, no DB
// write, no secret read, no external host.
//
//   node web-platform/tests/helpers/m722b-qa-shim.mjs <port> <upstreamPort>
import http from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");
const resultSnapshot = JSON.parse(
  readFileSync(join(REPO_ROOT, "docs", "preview", "m715-result-snapshot.json"), "utf8"));
const recoverySnapshot = JSON.parse(
  readFileSync(join(REPO_ROOT, "web-platform", "public", "preview", "m715-recovery-snapshot.json"), "utf8"));

const PORT = Number(process.argv[2] ?? 8747);
const UPSTREAM_PORT = Number(process.argv[3] ?? 8797);
const UPSTREAM = `http://127.0.0.1:${UPSTREAM_PORT}`;
const EVIDENCE_HEADER = "genuine-readonly-snapshot";
const RUN_ID = "job_a8817e35d7534d98";

function evidenceBody(pathname) {
  if (pathname === "/api/ai/workflows/microbiome/result") return resultSnapshot;
  if (pathname === "/api/ai/workflows/microbiome/status") {
    return {
      workflow_type: "microbiome", run_id: resultSnapshot.run_id ?? RUN_ID,
      status: resultSnapshot.status ?? "succeeded", current_step: null,
      steps: [], errors: [], terminal: true, poll_count: 1, poll_after_ms: null,
      result_url: `/api/ai/workflows/microbiome/result?run_id=${encodeURIComponent(RUN_ID)}`,
      read_only: true, evidence: EVIDENCE_HEADER
    };
  }
  if (pathname === `/api/ai/runs/${RUN_ID}/recovery`) return recoverySnapshot;
  return null;
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "X-M7-16-Evidence": EVIDENCE_HEADER,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer"
  });
  res.end(payload);
}

const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url, `http://127.0.0.1:${PORT}`); }
  catch { res.writeHead(400); res.end(); return; }

  if (req.method === "GET" || req.method === "HEAD") {
    const body = evidenceBody(url.pathname);
    if (body !== null) {
      sendJson(res, 200, req.method === "HEAD" ? {} : body);
      return;
    }
  }

  // Preserve cookies, bodies and download headers; rewrite Host/Origin/Referer
  // so Better Auth sees the same origin as the upstream Worker.
  const headers = { ...req.headers };
  headers.host = `127.0.0.1:${UPSTREAM_PORT}`;
  if (headers.origin) headers.origin = UPSTREAM;
  if (headers.referer) headers.referer = `${UPSTREAM}${url.pathname}${url.search}`;
  const upstream = http.request(`${UPSTREAM}${url.pathname}${url.search}`, { method: req.method, headers }, (upstreamRes) => {
    res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
    upstreamRes.pipe(res);
  });
  upstream.on("error", (error) => {
    if (!res.headersSent) res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "local_worker_unavailable", detail: error.message }));
  });
  req.pipe(upstream);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`M7.22B QA shim on http://127.0.0.1:${PORT} -> ${UPSTREAM}`);
});
