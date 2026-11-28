// M7.16A QA-ONLY evidence shim. NOT a product endpoint and NOT deployed.
//
//   node web-platform/scripts/m716-qa-server.mjs [port=8740]
//
// Binds to 127.0.0.1 only and proxies every request to the LOCAL Worker on
// 127.0.0.1:8787 (cookies, bodies and download headers are forwarded unchanged).
// The only exceptions are two clearly labelled read-only evidence endpoints,
// which return the genuine stored M7.14.3 result snapshot instead of making any
// provider call. This server never submits a scientific job, never writes a
// database, never contacts a third party and never reads a secret.
//
// It exists solely so an offline browser E2E can open the genuine run by id.

import http from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const resultSnapshot = JSON.parse(
  readFileSync(join(repoRoot, "docs", "preview", "m715-result-snapshot.json"), "utf8"));
const recoverySnapshot = JSON.parse(
  readFileSync(join(repoRoot, "web-platform", "public", "preview", "m715-recovery-snapshot.json"), "utf8"));

const PORT = Number(process.argv[2] ?? process.env.PORT ?? 8740);
const UPSTREAM = "http://127.0.0.1:8787";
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
      console.log(`[evidence] ${req.method} ${url.pathname}`);
      sendJson(res, 200, req.method === "HEAD" ? {} : body);
      return;
    }
  }

  // Everything else is a transparent local proxy. The Origin/Referer/Host
  // headers are rewritten to the upstream origin so Better Auth sees the same
  // origin it would on a direct request. Cookie, Set-Cookie and all download
  // headers are passed through untouched.
  const headers = { ...req.headers };
  headers.host = "127.0.0.1:8787";
  if (headers.origin) headers.origin = UPSTREAM;
  if (headers.referer) headers.referer = `${UPSTREAM}${url.pathname}${url.search}`;
  const upstream = http.request(`${UPSTREAM}${url.pathname}${url.search}`, {
    method: req.method, headers
  }, (upstreamRes) => {
    res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
    upstreamRes.pipe(res);
  });
  upstream.on("error", (error) => {
    if (!res.headersSent) {
      res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
    }
    res.end(JSON.stringify({ error: "local_worker_unavailable", detail: error.message }));
  });
  req.pipe(upstream);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`M7.16A QA-only evidence shim on http://127.0.0.1:${PORT} -> ${UPSTREAM}`);
});
