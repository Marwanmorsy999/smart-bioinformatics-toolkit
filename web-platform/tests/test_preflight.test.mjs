import test from "node:test";
import assert from "node:assert/strict";
import { parseNodeVersion, supportsRequiredNode } from "../scripts/test-preflight.mjs";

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
