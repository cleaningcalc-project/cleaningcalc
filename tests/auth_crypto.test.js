import assert from "node:assert/strict";
import { test } from "node:test";

import { hashPassword, verifyPassword, configuredPasswordIterations } from "../functions/api/_lib/auth.js";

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


test("600,000-iteration hashes verify while legacy 100,000-iteration hashes remain supported", async () => {
  const password = "another-secure-test-password-2026";
  const legacy = await hashPassword(password, 100000);
  const strong = await hashPassword(password, 600000);
  assert.equal(legacy.split("$")[1], "100000");
  assert.equal(strong.split("$")[1], "600000");
  assert.equal(await verifyPassword(password, legacy), true);
  assert.equal(await verifyPassword(password, strong), true);
  assert.equal(await verifyPassword("wrong-password", strong), false);
});

test("hosted Workers always use the supported PBKDF2 ceiling even if a stronger env value is set", () => {
  assert.equal(configuredPasswordIterations({}), 100000);
  assert.equal(configuredPasswordIterations({ PASSWORD_HASH_ITERATIONS: "100000" }), 100000);
  assert.equal(configuredPasswordIterations({ PASSWORD_HASH_ITERATIONS: "600000" }), 100000);
  assert.equal(configuredPasswordIterations({ PASSWORD_HASH_ITERATIONS: "999999" }), 100000);
  assert.equal(configuredPasswordIterations({ NODE_RUNTIME: "1" }), 600000);
  assert.equal(configuredPasswordIterations({ NODE_RUNTIME: "1", PASSWORD_HASH_ITERATIONS: "100000" }), 600000);
  assert.equal(configuredPasswordIterations({ NODE_RUNTIME: "true" }), 100000);
});

test("password verification rejects non-canonical base64url pad bits", async () => {
  const password = "canonical-hash-test-password-2026";
  const stored = await hashPassword(password);
  const [algorithm, iterations, salt, digest] = stored.split("$");
  const nonCanonicalLastChar = (value, unusedBits) => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const index = alphabet.indexOf(value.at(-1));
    const mask = (1 << unusedBits) - 1;
    const alternate = (index & ~mask) | ((index + 1) & mask);
    return value.slice(0, -1) + alphabet[alternate];
  };

  assert.equal(await verifyPassword(password, stored), true);
  // 16-byte salts leave four unused bits in the final base64url character.
  assert.equal(await verifyPassword(password, [
    algorithm, iterations, nonCanonicalLastChar(salt, 4), digest
  ].join("$")), false);
  // 32-byte digests leave two unused bits in the final character.
  assert.equal(await verifyPassword(password, [
    algorithm, iterations, salt, nonCanonicalLastChar(digest, 2)
  ].join("$")), false);
});

