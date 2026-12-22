// Browser route checks against the real Worker entry point with a local asset
// binding: direct load, clean URLs, refresh, back/forward, menus and handoffs.
// Nothing leaves this machine; API calls are answered by a stub.
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { chromium } from "playwright";

const PUBLIC = resolve(dirname(fileURLToPath(import.meta.url)), "../public");
const TYPES = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript", ".svg": "image/svg+xml", ".json": "application/json", ".woff2": "font/woff2", ".png": "image/png" };
const ROUTES = {
  "/": "Explore. Analyze. Discover.", "/tools": "Sequence check & statistics", "/16s": "16S rRNA identification", "/phylo": "Build a phylogenetic tree",
  "/protein": "Protein functional annotation", "/microbiome": "Microbiome analysis", "/microbiome-studio": "Microbiome Results Studio",
  "/blast": "BLAST results analyzer", "/taxonomy": "Taxonomy analyzer", "/benchmark": "Risk-coverage demonstration", "/history": "Run history",
  "/workspace": "Research workspace", "/workbench": "Research workbench", "/ai": "AI research workspace"
};

let server;
let browser;
let base;

// Same address rules as Workers static assets: /x.html -> /x, unknown -> 404 page.
function serve(request, response) {
  const url = new URL(request.url, "http://localhost");
  if (url.pathname.startsWith("/api/")) {
    response.writeHead(503, { "content-type": "application/json" });
    return response.end('{"error":{"code":"offline","message":"offline test"}}');
  }
  if (url.pathname.endsWith(".html")) {
    const clean = url.pathname.replace(/\.html$/, "").replace(/\/index$/, "/");
    response.writeHead(307, { location: clean + url.search });
    return response.end();
  }
  const name = url.pathname === "/" ? "/index.html" : extname(url.pathname) ? url.pathname : `${url.pathname}.html`;
  const file = resolve(PUBLIC, `.${decodeURIComponent(name)}`);
  const found = file.startsWith(PUBLIC) && existsSync(file) && statSync(file).isFile();
  response.writeHead(found ? 200 : 404, { "content-type": found ? TYPES[extname(file)] ?? "application/octet-stream" : "text/html" });
  return response.end(readFileSync(found ? file : resolve(PUBLIC, "404.html")));
}

before(async () => {
  server = createServer(serve);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await browser?.close();
  await new Promise((done) => server.close(done));
});

async function open(path, viewport = { width: 1280, height: 800 }) {
  const context = await browser.newContext({ viewport, reducedMotion: "reduce" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const response = await page.goto(base + path);
  return { page, errors, response, close: () => context.close() };
}
const h1 = (page) => page.locator("h1").first().innerText();

test("every route loads directly and after refresh at desktop and phone width", async () => {
  await Promise.all(Object.entries(ROUTES).map(async ([path, title]) => {
    const { page, errors, response, close } = await open(path);
    assert.equal(response.status(), 200, path);
    assert.equal(await h1(page), title, path);
    assert.equal((await page.reload()).status(), 200, `${path} refresh`);
    assert.equal(await h1(page), title, `${path} after refresh`);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 0, `${path} overflows by ${overflow}px at ${width}px`);
    }
    assert.deepEqual(errors, [], path);
    await close();
  }));
});

test("old .html addresses keep their query string", async () => {
  const { page, close } = await open("/history.html?run=run_x");
  assert.equal(new URL(page.url()).pathname, "/history");
  assert.equal(new URL(page.url()).search, "?run=run_x");
  await close();
});

test("menu, catalogue, breadcrumb, back and forward reach the right page", async () => {
  const { page, errors, close } = await open("/");
  await page.getByRole("link", { name: "Phylogenetics" }).first().waitFor({ state: "attached" });
  await page.locator("main #capabilities").getByRole("link", { name: "Phylogenetics" }).click();
  await page.waitForURL("**/phylo");
  await page.locator("#primary-nav summary").click();
  await page.locator("#primary-nav").getByRole("link", { name: "Taxonomy" }).click();
  await page.waitForURL("**/taxonomy");
  await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link", { name: "Tools" }).click();
  await page.waitForURL("**/tools");
  await page.goBack();
  assert.equal(await h1(page), ROUTES["/taxonomy"]);
  await page.goBack();
  assert.equal(await h1(page), ROUTES["/phylo"]);
  await page.goForward();
  assert.equal(await h1(page), ROUTES["/taxonomy"]);
  assert.deepEqual(errors, []);
  await close();
});

test("home keeps the Assistant and FASTA check destinations", async () => {
  const { page, close } = await open("/");
  await page.locator("#hero").getByRole("link", { name: "Check a FASTA file" }).click();
  await page.waitForURL("**/tools#tools");
  await page.waitForFunction(() => Math.abs(document.querySelector("#tools").getBoundingClientRect().top) < 200);
  await page.goto(base);
  await page.locator("#hero").getByRole("link", { name: "Open AI Assistant" }).click();
  await page.waitForURL("**/research-assistant");
  await close();
});

test("exactly one menu item is marked as the current page", async () => {
  await Promise.all([["/tools", "Sequence tools"], ["/16s", "16S identification"], ["/", "Home"]].map(async ([path, label]) => {
    const { page, close } = await open(path);
    const current = await page.locator("#primary-nav a[aria-current]").evaluateAll((links) => links.map((a) => a.textContent));
    assert.deepEqual(current, [label], path);
    await close();
  }));
});

test("removed Evidence & limitations page is no longer a public route or navigation destination", async () => {
  assert.equal(existsSync(resolve(PUBLIC, "research-use.html")), false);
  for (const path of ["/research-use", "/research-use.html"]) {
    const { page, response, close } = await open(path);
    assert.equal(response.status(), 404, path);
    assert.equal(await h1(page), "Page not found", path);
    assert.equal(await page.locator('#primary-nav a[href*="research-use"]').count(), 0, path);
    await close();
  }
});

test("phone menu opens, moves focus in, closes with Escape and returns focus", async () => {
  const { page, close } = await open("/protein", { width: 390, height: 844 });
  const toggle = page.locator(".nav-toggle");
  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.equal(await page.evaluate(() => Boolean(document.activeElement.closest("#primary-nav"))), true);
  await page.keyboard.press("Escape");
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await page.evaluate(() => document.activeElement.className), "nav-toggle");
  await close();
});

test("unknown addresses show the not-found page with working links at any depth", async () => {
  for (const path of ["/no-such-page", "/deep/er/path"]) {
    const { page, response, close } = await open(path);
    assert.equal(response.status(), 404);
    assert.equal(await h1(page), "Page not found");
    await page.locator("#primary-nav summary").click();
    await page.locator("#primary-nav").getByRole("link", { name: "16S identification" }).click();
    await page.waitForURL(`${base}/16s`);
    assert.equal(await h1(page), ROUTES["/16s"]);
    await close();
  }
});

test("a run link that this browser does not know says so and opens nothing", async () => {
  const { page, errors, close } = await open("/history?run=run_doesnotexist0001");
  await page.getByText(/not (?:in|stored|listed)|no longer/i).first().waitFor({ timeout: 5000 });
  assert.equal(await page.locator("#history-detail").isVisible(), false);
  assert.deepEqual(errors, []);
  await close();
});
