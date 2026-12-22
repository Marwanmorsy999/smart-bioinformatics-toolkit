// Route integrity: every page is reachable, every internal link and anchor
// resolves, and every page shares one navigation and one footer.
// Static checks only; the browser counterpart is route_navigation.test.mjs.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const PUBLIC = resolve(dirname(fileURLToPath(import.meta.url)), "../public");
const read = (file) => readFileSync(resolve(PUBLIC, file), "utf8");
const pages = readdirSync(PUBLIC).filter((name) => name.endsWith(".html"));
const html = Object.fromEntries(pages.map((name) => [name, read(name)]));
const navJs = read("js/nav.js");

// The Assistant pages have their own shell and are only checked for links.
const ASSISTANT = new Set(["research-assistant.html", "assistant.html"]);
const platformPages = pages.filter((name) => !ASSISTANT.has(name));

const uncommented = (source) => source.replace(/<!--[\s\S]*?-->/g, "");
const idsOf = (source) => new Set([...uncommented(source).matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
const linksOf = (source) => [...uncommented(source).matchAll(/<a\b[^>]*\shref="([^"]+)"/g)].map((m) => m[1]);

function resolveLink(from, href) {
  const url = new URL(href, `https://site.test/${from}`);
  if (url.origin !== "https://site.test") return null;
  let file = url.pathname.slice(1) || "index.html";
  if (!/\.[a-z0-9]+$/i.test(file)) file += ".html";
  return { file, hash: decodeURIComponent(url.hash.slice(1)) };
}

test("every internal link and in-page anchor resolves", () => {
  const broken = [];
  for (const page of pages) {
    for (const href of linksOf(html[page])) {
      const target = resolveLink(page, href);
      if (!target) continue;
      if (!existsSync(resolve(PUBLIC, target.file))) broken.push(`${page} -> ${href} (no such file)`);
      else if (target.hash && target.file.endsWith(".html") && !idsOf(html[target.file]).has(target.hash)) {
        broken.push(`${page} -> ${href} (no such anchor)`);
      }
    }
  }
  assert.deepEqual(broken, []);
});

test("page links built in scripts point at pages that exist", () => {
  const broken = [];
  for (const file of readdirSync(resolve(PUBLIC, "js")).filter((name) => name.endsWith(".js"))) {
    for (const [, target, hash] of read(`js/${file}`).matchAll(/["'`]\/?([a-z0-9-]+\.html)(?:#([a-z][\w-]*))?/gi)) {
      if (!html[target]) broken.push(`${file} -> ${target}`);
      else if (hash && !idsOf(html[target]).has(hash)) broken.push(`${file} -> ${target}#${hash}`);
    }
  }
  assert.deepEqual(broken, []);
});

test("every stylesheet, script and image a page loads exists", () => {
  const missing = [];
  for (const page of pages) {
    const source = uncommented(html[page]);
    for (const [, ref] of source.matchAll(/<(?:link|script|img)\b[^>]*\s(?:href|src)="([^"]+)"/g)) {
      const { pathname } = new URL(ref, `https://site.test/${page}`);
      if (!existsSync(resolve(PUBLIC, pathname.slice(1)))) missing.push(`${page} -> ${ref}`);
    }
  }
  assert.deepEqual(missing, []);
});

test("no page is orphaned: all are reachable from the home page", () => {
  const seen = new Set(["index.html"]);
  const queue = ["index.html"];
  while (queue.length) {
    for (const href of linksOf(html[queue.shift()])) {
      const target = resolveLink("index.html", href);
      if (target && html[target.file] && !seen.has(target.file)) {
        seen.add(target.file);
        queue.push(target.file);
      }
    }
  }
  // 404.html is served for unknown addresses; assistant.html only redirects old bookmarks.
  assert.deepEqual(pages.filter((name) => !seen.has(name)), ["404.html", "assistant.html"]);
});

test("the rendered navigation lists every public tool and no missing page", () => {
  const targets = [...navJs.matchAll(/^\s+\["([^"]+)", "([^"]+)", /gm)].map((m) => m[1]);
  for (const page of ["tools.html", "16s.html", "phylo.html", "protein.html", "microbiome.html", "blast.html", "taxonomy.html", "index.html"]) {
    assert.ok(targets.some((target) => target.split("#")[0] === page), `navigation offers ${page}`);
  }
  // The assistant has its own header button (Open AI Assistant), so the menu does not repeat it.
  assert.ok(!targets.includes("research-assistant.html"), "the menu does not repeat the AI Assistant button");
  assert.doesNotMatch(navJs, /research-use\.html|Evidence & limitations/);
  for (const target of targets) assert.ok(html[target.split("#")[0]], `${target} exists`);
});

test("pages without JavaScript show the same navigation destinations", () => {
  const navOf = (page) => {
    const source = html[page];
    const start = source.indexOf('id="primary-nav"');
    assert.ok(start > 0, `${page} has a primary navigation`);
    return linksOf(source.slice(start, source.indexOf("</nav>", start))).map((href) => href.replace(/^\/$/, "/index.html").replace(/^\//, ""));
  };
  const expected = navOf("index.html");
  // The policy page deliberately lists only general destinations (see ui_quality).
  for (const page of platformPages) assert.deepEqual(navOf(page), expected, page);
});

test("every platform page has a unique title, one h1, a skip link and the shared style layer last", () => {
  const titles = new Map();
  for (const page of platformPages) {
    const source = uncommented(html[page]);
    const title = source.match(/<title>([^<]+)<\/title>/)?.[1] ?? "";
    assert.match(title, /Smart Bioinformatics AI/, `${page} title names the product`);
    assert.equal(titles.has(title), false, `${page} shares its title with ${titles.get(title)}`);
    titles.set(title, page);
    assert.equal((source.match(/<h1\b/g) ?? []).length, 1, `${page} has exactly one h1`);
    const skip = source.match(/class="skip-link" href="#([^"]+)"/)?.[1];
    assert.ok(skip && idsOf(source).has(skip), `${page} skip link target exists`);
    const sheets = [...source.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((m) => m[1]);
    assert.match(sheets.at(-1), /css\/platform\.css\?v=/, `${page} loads platform.css last`);
    assert.match(source, /class="site-footer app-footer"/, `${page} has the shared footer`);
    assert.match(source, /class="footer-disclaimer">Research and educational use only\./, `${page} keeps the concise research-use notice`);
    assert.doesNotMatch(source, /research-use\.html|Evidence &amp; limitations|Where your data goes|Full research-use statement/, `${page} has no deleted-page references`);
  }
});

test("the Assistant pages do not load the platform style layer", () => {
  for (const page of ASSISTANT) assert.doesNotMatch(html[page], /platform\.css/, page);
});

test("tool, result and project pages say where they sit", () => {
  for (const page of ["16s.html", "phylo.html", "protein.html", "microbiome.html", "microbiome-studio.html", "blast.html", "taxonomy.html", "benchmark.html", "workspace.html", "workbench.html", "ai.html"]) {
    const crumbs = html[page].match(/<nav class="breadcrumbs"[\s\S]*?<\/nav>/)?.[0] ?? "";
    assert.match(crumbs, /<li><a href="[^"]+">/, `${page} breadcrumb has a parent`);
    assert.match(crumbs, /<li aria-current="page">[^<]+<\/li><\/ol>/, `${page} breadcrumb ends on the current page`);
  }
});

test("unknown addresses get the not-found page on staging and in local development", () => {
  assert.match(html["404.html"], /<h1[^>]*>Page not found<\/h1>/);
  // It can be served at any depth, so nothing on it may be relative.
  for (const [, ref] of uncommented(html["404.html"]).matchAll(/\s(?:href|src)="([^"]+)"/g)) {
    assert.match(ref, /^[/#]/, `404.html uses a relative URL: ${ref}`);
  }
  const root = resolve(PUBLIC, "..");
  const staging = readFileSync(resolve(root, "wrangler.toml"), "utf8").split("[env.staging]")[1];
  assert.match(staging, /assets = \{[^}]*not_found_handling = "404-page"/);
  assert.match(readFileSync(resolve(root, "wrangler.local.example.toml"), "utf8"), /not_found_handling = "404-page"/);
});
