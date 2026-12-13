import { argon2id, argon2Verify } from "hash-wasm";

const PARAMETERS = Object.freeze({ memorySize: 19 * 1024, iterations: 2, parallelism: 1, hashLength: 32 });

export default {
  async fetch(request) {
    if (request.method !== "GET" || new URL(request.url).pathname !== "/benchmark") {
      return new Response("Not found", { status: 404 });
    }

    const password = "cleaningcalc-workers-kdf-preflight";
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const start = performance.now();
    const encoded = await argon2id({ password, salt, ...PARAMETERS, outputType: "encoded" });
    const hashMs = performance.now() - start;
    const verifyStart = performance.now();
    const valid = await argon2Verify({ password, hash: encoded });
    const verifyMs = performance.now() - verifyStart;
    const wrongPasswordAccepted = await argon2Verify({ password: "wrong-password", hash: encoded });
    if (!valid || wrongPasswordAccepted) {
      return Response.json({ ok: false, error: "self_check_failed" }, { status: 500 });
    }

    return Response.json({
      ok: true,
      runtime: "workerd-via-wrangler-dev-local",
      warning: "Local workerd result only; not a hosted Cloudflare CPU-limit or plan benchmark.",
      algorithm: "Argon2id v1.3",
      parameters: PARAMETERS,
      hashMs: Number(hashMs.toFixed(2)),
      verifyMs: Number(verifyMs.toFixed(2)),
      correctPasswordAccepted: valid,
      incorrectPasswordRejected: !wrongPasswordAccepted,
    }, { headers: { "cache-control": "no-store" } });
  },
};
