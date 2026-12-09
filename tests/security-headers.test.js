import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { json } from "../functions/api/_lib/auth.js";

const headers = readFileSync(new URL("../_headers", import.meta.url), "utf8");

test("Pages static responses include baseline browser security headers", () => {
  assert.match(headers, /X-Content-Type-Options:\s*nosniff/i);
  assert.match(headers, /Referrer-Policy:\s*strict-origin-when-cross-origin/i);
  assert.match(headers, /X-Frame-Options:\s*DENY/i);
  assert.match(headers, /Permissions-Policy:/i);
  assert.match(headers, /Strict-Transport-Security:\s*max-age=31536000/i);
});

test("Content Security Policy blocks plugins, framing, foreign forms and untrusted origins", () => {
  assert.match(headers, /default-src 'self'/);
  assert.match(headers, /base-uri 'self'/);
  assert.match(headers, /object-src 'none'/);
  assert.match(headers, /frame-ancestors 'none'/);
  assert.match(headers, /form-action 'self'/);
  assert.match(headers, /connect-src 'self'/);
});


test("Pages Functions JSON responses include baseline transport and browser security headers", () => {
  const response = json({ ok: true });
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("permissions-policy"), "camera=(), microphone=(), geolocation=()");
  assert.equal(response.headers.get("strict-transport-security"), "max-age=31536000");
  assert.equal(response.headers.get("cache-control"), "no-store");
});
