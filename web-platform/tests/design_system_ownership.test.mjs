import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
const url = (path) => new URL(path, import.meta.url);
const read = (path) => readFileSync(url(path), "utf8");
const assistant = read("../public/research-assistant.html");
const legacy = read("../public/assistant.html");
const tokens = read("../public/css/tokens.css");
const platform = read("../public/css/platform.css");
test("the platform design system stays out of Assistant-owned pages", () => {
  for (const html of [assistant, legacy]) assert.doesNotMatch(html, /css\/(?:platform|system)\.css/);
  assert.doesNotMatch(platform, /\.ra-[a-z0-9_-]+/);
});
test("there is one platform design system", () => {
  assert.equal(existsSync(url("../public/css/system.css")), false);
});
test("root tokens preserve the Assistant baseline while platform values stay in platform.css", () => {
  assert.match(tokens, /--font-ui:\s*Inter,/);
  assert.match(tokens, /--font-display:\s*Georgia,/);
  assert.match(tokens, /--accent:\s*#176f67/);
  assert.match(tokens, /font-family:\s*"Plus Jakarta Sans"/);
  assert.match(platform, /--font-display:\s*"Plus Jakarta Sans"/);
  assert.match(platform, /--accent:\s*#176b67/);
});
