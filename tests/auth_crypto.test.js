import assert from "node:assert/strict";
import { test } from "node:test";
import { hashPassword, verifyPassword, needsPasswordRehash } from "../functions/api/_lib/auth.js";

async function legacyHash(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 }, key, 256);
  const encode = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
  return `pbkdf2-sha256$100000$${encode(salt)}$${encode(new Uint8Array(bits))}`;
}

test("new password hashes use the stronger PBKDF2-HMAC-SHA256 work factor", async () => {
  const password = "a-secure-test-password-2026";
  const stored = await hashPassword(password);
  const [algorithm, iterations, salt, digest] = stored.split("$");
  assert.equal(algorithm, "pbkdf2-sha256");
  assert.equal(iterations, "100000");
  assert.ok(salt.length > 0);
  assert.ok(digest.length > 0);
  assert.equal(await verifyPassword(password, stored), true);
  assert.equal(await verifyPassword("incorrect-password", stored), false);
  assert.equal(needsPasswordRehash(stored), false);
});

test("existing 100000-iteration hashes remain verifiable without an unsafe runtime upgrade", async () => {
  const password = "legacy-password-for-migration";
  const stored = await legacyHash(password);
  assert.equal(await verifyPassword(password, stored), true);
  assert.equal(await verifyPassword("wrong-password", stored), false);
  assert.equal(needsPasswordRehash(stored), false);
});

test("unsupported and malformed PBKDF2 hashes are rejected safely", async () => {
  const unsupported = "pbkdf2-sha256$310000$c2FsdA$ZGlnaWVzdA";
  const malformed = "pbkdf2-sha256$600000$%%%$%%%";
  assert.equal(await verifyPassword("any-password", unsupported), false);
  assert.equal(await verifyPassword("any-password", malformed), false);
  assert.equal(needsPasswordRehash(unsupported), true);
});
