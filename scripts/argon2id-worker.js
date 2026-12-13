import { randomBytes } from "node:crypto";
import { argon2id } from "@noble/hashes/argon2.js";

const PARAMETERS = Object.freeze({ m: 19 * 1024, t: 2, p: 1, dkLen: 32 });
const encoder = new TextEncoder();
const equal = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);

export default {
  async fetch(request) {
    if (request.method !== "GET" || new URL(request.url).pathname !== "/benchmark") return new Response("Not found", { status: 404 });
    const password = encoder.encode("cleaningcalc-workers-kdf-preflight");
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const start = performance.now();
    const derived = argon2id(password, salt, PARAMETERS);
    const hashMs = performance.now() - start;
    const verifyStart = performance.now();
    const check = argon2id(password, salt, PARAMETERS);
    const verifyMs = performance.now() - verifyStart;
    const wrong = argon2id(encoder.encode("wrong-password"), salt, PARAMETERS);
    const valid = equal(derived, check);
    const wrongRejected = !equal(derived, wrong);
    if (!valid || !wrongRejected) return Response.json({ ok: false }, { status: 500 });
    return Response.json({ ok: true, runtime: "local-workerd", warning: "Local workerd only; not hosted CPU-limit/plan evidence.", algorithm: "Argon2id v1.3 pure JavaScript", parameters: PARAMETERS, hashMs: Number(hashMs.toFixed(2)), verifyMs: Number(verifyMs.toFixed(2)), correctPasswordAccepted: valid, incorrectPasswordRejected: wrongRejected }, { headers: { "cache-control": "no-store" } });
  },
};
