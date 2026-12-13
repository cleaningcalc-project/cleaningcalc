import assert from "node:assert/strict";
import { test } from "node:test";
import { readJson } from "../functions/api/_lib/auth.js";

test("readJson parses a normal JSON request", async () => {
  const request = new Request("https://preview.example.test/api/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ companyId: "company-1", amount: 12500 }),
  });
  assert.deepEqual(await readJson(request), { companyId: "company-1", amount: 12500 });
});

test("readJson rejects a body whose declared size exceeds the API limit", async () => {
  const request = new Request("https://preview.example.test/api/test", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Content-Length": "70000" },
    body: "{}",
  });
  assert.equal(await readJson(request), null);
});

test("readJson rejects a streamed body that exceeds the limit without a content-length header", async () => {
  const chunk = new Uint8Array(32 * 1024).fill(0x20);
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(chunk);
      controller.enqueue(chunk);
      controller.enqueue(chunk);
    },
    cancel() { cancelled = true; },
  });
  const request = new Request("https://preview.example.test/api/test", {
    method: "POST",
    body: stream,
    duplex: "half",
  });
  assert.equal(await readJson(request), null);
  assert.equal(cancelled, true);
});

test("readJson rejects malformed JSON and invalid UTF-8", async () => {
  const malformed = new Request("https://preview.example.test/api/test", {
    method: "POST",
    body: "{",
  });
  assert.equal(await readJson(malformed), null);
  const invalidUtf8 = new Request("https://preview.example.test/api/test", {
    method: "POST",
    body: new Uint8Array([0xff, 0xfe]),
  });
  assert.equal(await readJson(invalidUtf8), null);
});
