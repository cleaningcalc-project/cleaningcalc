import test from "node:test";
import assert from "node:assert/strict";
import { argon2id } from "@noble/hashes/argon2.js";

const hex = (value) => Uint8Array.from(value.match(/../g), (byte) => Number.parseInt(byte, 16));
const repeated = (byte, length) => new Uint8Array(length).fill(byte);

// RFC 9106 section 5.3, Argon2id v=19 full test vector.
test("RFC 9106 §5.3 Argon2id known-answer vector", () => {
  const actual = argon2id(repeated(1, 32), repeated(2, 16), {
    m: 32, t: 3, p: 4, dkLen: 32,
    secret: repeated(3, 8),
    associatedData: repeated(4, 12),
  });
  assert.deepEqual(actual, hex("0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659"));
});

test("Argon2id rejects a different password", () => {
  const salt = repeated(9, 16);
  const expected = argon2id(new TextEncoder().encode("correct-password"), salt, { m: 32, t: 2, p: 1, dkLen: 32 });
  const wrong = argon2id(new TextEncoder().encode("incorrect-password"), salt, { m: 32, t: 2, p: 1, dkLen: 32 });
  assert.notDeepEqual(wrong, expected);
});
