import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { argon2id } from "@noble/hashes/argon2.js";

// Host-runtime preflight only. Not a Cloudflare Workers benchmark.
const PARAMETERS = Object.freeze({ m: 19 * 1024, t: 2, p: 1, dkLen: 32 });
const password = new TextEncoder().encode("cleaningcalc-kdf-preflight-password");
const salt = randomBytes(16);
const start = performance.now();
const derived = argon2id(password, salt, PARAMETERS);
const hashMs = performance.now() - start;
const verifyStart = performance.now();
const check = argon2id(password, salt, PARAMETERS);
const verifyMs = performance.now() - verifyStart;
const wrong = argon2id(new TextEncoder().encode("incorrect-password"), salt, PARAMETERS);
const equal = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);
if (!equal(derived, check) || equal(derived, wrong)) throw new Error("Argon2id self-check failed");
console.log(JSON.stringify({
  purpose: "host-runtime-preflight-not-worker-benchmark",
  algorithm: "Argon2id v1.3 (@noble/hashes pure JavaScript)",
  parameters: PARAMETERS,
  hashMs: Number(hashMs.toFixed(2)),
  verifyMs: Number(verifyMs.toFixed(2)),
  correctPasswordAccepted: equal(derived, check),
  incorrectPasswordRejected: !equal(derived, wrong),
}, null, 2));
