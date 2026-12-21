import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const assistant = read("../public/research-assistant.html");
const legacy = read("../public/assistant.html");
const tokens = read("../public/css/tokens.css");
const system = read("../public/css/system.css");
test("the platform design system stays out of Assistant-owned pages", () => {
  for (const html of [assistant, legacy]) assert.doesNotMatch(html, /css\/system\.css/);
  assert.doesNotMatch(system, /\.ra-(?!page(?=[)\s,]))[a-z0-9_-]+|\bbody\.ra-page\b/);
  assert.doesNotMatch(system, /:root\s*\{\s*--ds-/);
  assert.match(system, /body:not\(\.home-page\):not\(\.ra-page\)\s*\{\s*\/\* Component tokens[\s\S]*?--ds-radius-control/);
  assert.doesNotMatch(system, /\n  font-family: var\(--font-ui\);\n  color: var\(--ink\);\n  background:\n/);
  assert.doesNotMatch(system, /text-transform:\s*none\s*!important/);
});
test("root tokens preserve the Assistant baseline while platform-only tokens remain scoped", () => {
  assert.match(tokens, /--font-ui:\s*Inter,/);
  assert.match(tokens, /--font-display:\s*Georgia,/);
  assert.match(tokens, /--accent:\s*#176f67/);
  assert.match(tokens, /font-family:\s*"Plus Jakarta Sans"/);
  assert.match(system, /body:not\(\.home-page\):not\(\.ra-page\)\s*\{/);
  assert.match(system, /--font-ui:\s*"Plus Jakarta Sans"/);
});
test("table rules target explicit scientific table wrappers", () => {
  assert.match(system, /\.table-wrap, \.wb-table-scroll, \.bench-table-wrap, \.protein-table-wrap\) table/);
  assert.doesNotMatch(system, /body:not\(\.home-page\):not\(\.ra-page\) table\s*\{/);
});
