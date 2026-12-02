/**
 * Local static server for the UI-quality evidence run.
 *
 * Serves the modified public/ directory verbatim and forwards read-only
 * GET/HEAD /api requests to the deployed staging worker so pages can render
 * their genuine stored results. No writes, no credentials, no synthetic data.
 *
 * Usage: node serve-quality-evidence.mjs [port] [upstreamBaseUrl]
 *   port default 4188; upstream default the public staging deployment.
 */
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, 'public');
const port = Number(process.argv[2] || 4188);
const upstream = (process.argv[3] || 'https://smart-bioinformatics-toolkit-staging.m-2396.workers.dev').replace(/\/$/, '');

const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
};

async function serveStatic(req, res, pathname) {
  let relative;
  try {
    relative = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400).end('Bad request');
    return;
  }
  if (relative === '/' || relative === '') relative = '/index.html';
  const filePath = path.resolve(publicDir, `.${path.normalize(relative)}`);
  if (filePath !== publicDir && !filePath.startsWith(publicDir + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  try {
    const body = await fs.readFile(filePath);
    res.writeHead(200, {
      'Content-Type': contentTypes[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
  }
}

async function proxyApi(req, res) {
  const method = (req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, { 'Allow': 'GET, HEAD' }).end('Read-only evidence server');
    return;
  }
  const target = new URL(req.url || '/', upstream);
  try {
    const response = await fetch(target, {
      method,
      headers: { accept: req.headers.accept || 'application/json' },
      redirect: 'manual',
    });
    const headers = { 'Content-Type': response.headers.get('content-type') || 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
    const body = Buffer.from(await response.arrayBuffer());
    res.writeHead(response.status, headers);
    res.end(method === 'HEAD' ? undefined : body);
  } catch (error) {
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Upstream read failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const server = http.createServer((req, res) => {
  const parsed = new URL(req.url || '/', 'http://127.0.0.1');
  if (parsed.pathname === '/api' || parsed.pathname.startsWith('/api/')) {
    proxyApi(req, res).catch((error) => {
      res.writeHead(500).end(String(error));
    });
  } else {
    serveStatic(req, res, parsed.pathname).catch((error) => {
      res.writeHead(500).end(String(error));
    });
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Quality evidence server: http://127.0.0.1:${port} (static ${publicDir}; read-only /api -> ${upstream})`);
});
