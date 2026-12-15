import assert from "node:assert/strict";
import { test } from "node:test";

import { getEmailOrigin } from "../functions/api/_lib/email.js";

function request(url = "https://preview.example.test/api/auth/register") {
  return new Request(url, { method: "POST" });
}

test("uses a canonical configured HTTPS origin", () => {
  assert.equal(
    getEmailOrigin(request(), { APP_ORIGIN: "https://app.example.test" }),
    "https://app.example.test"
  );
});

test("uses the platform request origin when no explicit origin is configured", () => {
  assert.equal(getEmailOrigin(request()), "https://preview.example.test");
});

test("rejects non-HTTPS and non-canonical configured origins", () => {
  for (const APP_ORIGIN of [
    "http://app.example.test",
    "https://app.example.test/path",
    "https://app.example.test/?next=https://attacker.example",
    "https://user:pass@app.example.test",
    "https://app.example.test#fragment",
    " https://app.example.test",
    "https://app.example.test/",
  ]) {
    assert.equal(getEmailOrigin(request(), { APP_ORIGIN }), null, APP_ORIGIN);
  }
});

test("rejects malformed request URLs when no configured origin is available", () => {
  assert.equal(getEmailOrigin({ url: "not a URL" }), null);
});

test("rejects an oversized configured origin", () => {
  assert.equal(getEmailOrigin(request(), { APP_ORIGIN: "https://" + "a".repeat(2050) + ".example" }), null);
});
