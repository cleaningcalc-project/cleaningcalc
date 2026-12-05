import assert from "node:assert/strict";
import { test } from "node:test";

import { hashPassword, verifyPassword } from "../functions/api/_lib/auth.js";

test("password hashes use the Cloudflare Workers-supported PBKDF2 iteration count", async () => {
  const password = "a-secure-test-password-2026";
  const stored = await hashPassword(password);
  const [algorithm, iterations, salt, digest] = stored.split("$");

  assert.equal(algorithm, "pbkdf2-sha256");
  assert.equal(iterations, "100000");
  assert.ok(salt.length > 0);
  assert.ok(digest.length > 0);
  assert.equal(await verifyPassword(password, stored), true);
  assert.equal(await verifyPassword("incorrect-password", stored), false);
});

test("password verification rejects hashes above the Workers PBKDF2 limit safely", async () => {
  const legacyUnsupported = "pbkdf2-sha256$310000$c2FsdA$ZGlnaWVzdA";
  assert.equal(await verifyPassword("any-password", legacyUnsupported), false);
});
