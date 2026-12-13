const ITERATIONS = 600_000;
const encoder = new TextEncoder();
const equal = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);

async function derive(password, salt) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: ITERATIONS }, key, 256));
}

export default {
  async fetch(request) {
    if (request.method !== "GET" || new URL(request.url).pathname !== "/benchmark") return new Response("Not found", { status: 404 });
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const start = performance.now();
    const first = await derive("cleaningcalc-pbkdf2-preflight", salt);
    const hashMs = performance.now() - start;
    const verifyStart = performance.now();
    const check = await derive("cleaningcalc-pbkdf2-preflight", salt);
    const verifyMs = performance.now() - verifyStart;
    const wrong = await derive("wrong-password", salt);
    const valid = equal(first, check);
    const wrongRejected = !equal(first, wrong);
    if (!valid || !wrongRejected) return Response.json({ ok: false }, { status: 500 });
    return Response.json({ ok: true, runtime: "local-workerd", warning: "Local workerd only; not hosted CPU-limit/plan evidence.", algorithm: "WebCrypto PBKDF2-HMAC-SHA-256", iterations: ITERATIONS, hashMs: Number(hashMs.toFixed(2)), verifyMs: Number(verifyMs.toFixed(2)), correctPasswordAccepted: valid, incorrectPasswordRejected: wrongRejected }, { headers: { "cache-control": "no-store" } });
  },
};
