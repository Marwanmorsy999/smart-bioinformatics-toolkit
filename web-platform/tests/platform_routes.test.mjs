import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, "../public");
const routeFiles = readdirSync(publicDir).filter((name) => name.endsWith(".html")).sort();
const read = (name) => readFileSync(join(publicDir, name), "utf8");
const pages = new Map(routeFiles.map((name) => [name, read(name)]));
const ids = new Map([...pages].map(([name, html]) => [
  name,
  new Set([...html.matchAll(/\bid=["']([^"']+)["']/g)].map((match) => match[1]))
]));

test("all discoverable top-level public HTML routes are accounted for", () => {
  assert.deepEqual(routeFiles, [
    "16s.html", "ai.html", "assistant.html", "benchmark.html", "blast.html",
    "history.html", "index.html", "microbiome-studio.html", "microbiome.html",
    "phylo.html", "protein.html", "research-assistant.html", "research-use.html",
    "taxonomy.html", "tools.html", "workbench.html", "workspace.html"
  ]);
});

test("all internal HTML links and their deep-link fragments resolve", () => {
  const failures = [];
  for (const [source, html] of pages) {
    for (const match of html.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>/gi)) {
      const href = match[1].trim();
      if (!href || /^(?:https?:|mailto:|tel:|javascript:|data:)/i.test(href)) continue;
      const [pathPart, fragment] = href.split("#");
      const cleanPath = (pathPart || "").split("?")[0];
      const target = cleanPath ? cleanPath.replace(/^\.?\//, "") : source;
      if (target.endsWith(".html")) {
        if (!pages.has(target)) failures.push({ source, href, issue: "missing-page" });
        else if (fragment && !ids.get(target).has(fragment)) failures.push({ source, href, issue: "missing-fragment" });
      } else if (!cleanPath && fragment && !ids.get(source).has(fragment)) {
        failures.push({ source, href, issue: "missing-same-page-fragment" });
      }
    }
  }
  assert.deepEqual(failures, []);
});

test("Assistant entry points stay distinct and legacy links preserve deep-link context", () => {
  for (const [name, html] of pages) {
    if (name === "assistant.html") continue;
    assert.match(html, /href=["']research-assistant\.html(?:[?#][^"']*)?["']/,
      name + " should keep a direct link to the canonical public Assistant");
  }
  const legacy = pages.get("assistant.html");
  const redirect = readFileSync(join(publicDir, "js/assistant-redirect.js"), "utf8");
  assert.match(legacy, /<meta name="robots" content="noindex">/);
  assert.match(legacy, /<link rel="canonical" href="research-assistant\.html">/);
  assert.match(legacy, /<meta http-equiv="refresh" content="1; url=research-assistant\.html">/);
  assert.match(redirect, /window\.location\.search/);
  assert.match(redirect, /window\.location\.hash/);
  assert.match(redirect, /window\.location\.replace\(target\)/);
  assert.doesNotMatch([...pages].filter(([name]) => name !== "assistant.html").map(([, html]) => html).join("\n"),
    /href=["']assistant\.html/);
});

test("research-use and workflow routes retain their intentional entry points", () => {
  assert.match(pages.get("index.html"), /href=["']research-use\.html["']/);
  assert.match(pages.get("research-use.html"), /href=["']research-assistant\.html["']/);
  assert.match(pages.get("workspace.html"), /href=["']workbench\.html["']/);
  assert.match(pages.get("workbench.html"), /href=["']workspace\.html["']/);
  assert.match(pages.get("workbench.html"), /href=["']ai\.html["']/);
});
