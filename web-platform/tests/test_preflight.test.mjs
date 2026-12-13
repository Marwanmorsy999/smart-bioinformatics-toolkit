import test from "node:test";
import assert from "node:assert/strict";
import { parseNodeVersion, supportsRequiredNode, runPreflight, verifyChromium } from "../scripts/test-preflight.mjs";

test("Node version parser handles supported releases", () => {
  assert.deepEqual(parseNodeVersion("v22.5.0"), [22, 5, 0]);
  assert.deepEqual(parseNodeVersion("24.0.0"), [24, 0, 0]);
  assert.deepEqual(parseNodeVersion("v23.7.1"), [23, 7, 1]);
  assert.equal(parseNodeVersion("not-a-version"), null);
});

test("preflight enforces the Node 22.5.0 minimum", () => {
  assert.equal(supportsRequiredNode("22.4.9"), false);
  assert.equal(supportsRequiredNode("22.5.0"), true);
  assert.equal(supportsRequiredNode("22.5.0-rc.1"), false);
  assert.equal(supportsRequiredNode("22.6.0"), true);
  assert.equal(supportsRequiredNode("23.0.0"), true);
  assert.equal(supportsRequiredNode("24.0.0"), true);
  assert.equal(supportsRequiredNode("garbage"), false);
});

test("unsupported Node version fails with the exact minimum-version guidance", async () => {
  await assert.rejects(
    runPreflight({ nodeVersion: "22.4.9" }),
    /Unsupported Node\.js version 22\.4\.9\. Required: Node\.js >= 22\.5\.0/
  );
});

test("missing Playwright package fails with installation guidance", async () => {
  await assert.rejects(
    verifyChromium({
      loadPlaywright: async () => {
        const error = new Error("module is missing");
        error.code = "ERR_MODULE_NOT_FOUND";
        throw error;
      }
    }),
    /Playwright is not installed.*npm ci.*npx playwright install chromium/
  );
});

test("missing Chromium executable fails with installation guidance", async () => {
  await assert.rejects(
    verifyChromium({
      loadPlaywright: async () => ({
        chromium: { executablePath: () => "/missing/playwright/chromium" }
      }),
      checkExecutable: async () => {
        throw new Error("ENOENT");
      }
    }),
    /Playwright Chromium is missing.*npx playwright install chromium.*playwright install --with-deps chromium/
  );
});
