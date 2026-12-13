import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { argon2id, argon2Verify } from "hash-wasm";

// Host-runtime preflight only. This is NOT a Cloudflare Workers benchmark and
// must not be used to approve production parameters or a production rollout.
const PARAMETERS = Object.freeze({ memorySize: 19 * 1024, iterations: 2, parallelism: 1, hashLength: 32 });
const password = "cleaningcalc-kdf-preflight-password";
const salt = randomBytes(16);
const start = performance.now();
const encoded = await argon2id({ password, salt, ...PARAMETERS, outputType: "encoded" });
const hashMs = performance.now() - start;
const verifyStart = performance.now();
const valid = await argon2Verify({ password, hash: encoded });
const verifyMs = performance.now() - verifyStart;
const wrongPasswordAccepted = await argon2Verify({ password: "incorrect-password", hash: encoded });
if (!valid || wrongPasswordAccepted) throw new Error("Argon2id self-check failed");
console.log(JSON.stringify({
  purpose: "host-runtime-preflight-not-worker-benchmark",
  algorithm: "Argon2id v1.3",
  parameters: PARAMETERS,
  hashMs: Number(hashMs.toFixed(2)),
  verifyMs: Number(verifyMs.toFixed(2)),
  encodedFormat: encoded.split("$").slice(0, 4).join("$"),
  correctPasswordAccepted: valid,
  incorrectPasswordRejected: !wrongPasswordAccepted,
}, null, 2));
