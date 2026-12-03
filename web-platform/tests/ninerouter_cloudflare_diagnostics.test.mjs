// Cloudflare 530 diagnostics must preserve only the specific 1xxx code.
import test from "node:test";
import assert from "node:assert/strict";
import { requestResponse } from "../providers/common/retry.js";

const SECRET = "ninerouter-test-secret-that-must-never-escape";

test("Cloudflare cf-error-type exposes a bounded 1xxx diagnostic without secrets", async () => {
  const response = new Response(`<html><h1>Error 1033</h1><p>${SECRET}</p></html>`, {
    status: 530,
    headers: {
      "Content-Type": "text/html",
      "Server": "cloudflare",
      "cf-error-type": "1033",
      "cf-ray": "test-ray-id"
    }
  });
  await assert.rejects(
    requestResponse("ninerouter", async () => response, "https://not-used.invalid/v1/chat/completions", {}, {
      attempts: 1,
      timeoutMs: 1000,
      env: { NINEROUTER_API_KEY: SECRET }
    }),
    (error) => {
      assert.equal(error.status, 530);
      assert.equal(error.code, "cloudflare_1033");
      assert.ok(!error.upstream_excerpt.includes(SECRET));
      return true;
    }
  );
});

test("Cloudflare HTML 1xxx code is recognized when cf-error-type header is absent", async () => {
  const response = new Response("<html><h1>Error 1016: Origin DNS error</h1></html>", {
    status: 530,
    headers: { "Content-Type": "text/html", "Server": "cloudflare", "cf-ray": "test-ray-id" }
  });
  await assert.rejects(
    requestResponse("ninerouter", async () => response, "https://not-used.invalid/v1/chat/completions", {}, {
      attempts: 1, timeoutMs: 1000
    }),
    (error) => error.code === "cloudflare_1016"
  );
});

test("non-Cloudflare upstream 530 does not invent a Cloudflare 1xxx code", async () => {
  const response = new Response("<html><h1>Error 1033</h1></html>", {
    status: 530,
    headers: { "Content-Type": "text/html", "Server": "nginx" }
  });
  await assert.rejects(
    requestResponse("ninerouter", async () => response, "https://not-used.invalid/v1/chat/completions", {}, {
      attempts: 1, timeoutMs: 1000
    }),
    (error) => error.code === "http_530"
  );
});
