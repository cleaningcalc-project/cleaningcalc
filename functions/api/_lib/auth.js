const encoder = new TextEncoder();
const SESSION_COOKIE = "__Host-ck_session";
const SESSION_SECONDS = 60 * 60 * 24 * 30;
const CURRENT_PASSWORD_ITERATIONS = 100000;
// Keep this value aligned in creation and verification.
// Cloudflare docs do not specify a universal PBKDF2 iteration ceiling; benchmark the deployed
// Preview runtime and its CPU budget before raising it or evaluating a separate Argon2id implementation.

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
      "x-frame-options": "DENY",
      "permissions-policy": "camera=(), microphone=(), geolocation=()",
      "strict-transport-security": "max-age=31536000",
      ...extraHeaders,
    },
  });
}

export function sameOrigin(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return false;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

const MAX_JSON_BODY_BYTES = 64 * 1024;

export async function readJson(request) {
  const declaredLength = Number(request.headers.get("Content-Length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_JSON_BODY_BYTES) {
    return null;
  }
  if (!request.body) return null;

  const reader = request.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_JSON_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    try { await reader.cancel(); } catch {}
    return null;
  } finally {
    reader.releaseLock();
  }
}

function toBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function fromBase64Url(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export function randomToken(bytes = 32) {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function hashPassword(password) {
  const iterations = CURRENT_PASSWORD_ITERATIONS;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    key,
    256
  );
  return `pbkdf2-sha256$${iterations}$${toBase64Url(salt)}$${toBase64Url(new Uint8Array(bits))}`;
}

export function needsPasswordRehash(stored) {
  try {
    const [algorithm, iterationsText] = stored.split("$");
    return algorithm !== "pbkdf2-sha256" || Number(iterationsText) !== CURRENT_PASSWORD_ITERATIONS;
  } catch {
    return true;
  }
}

export async function verifyPassword(password, stored) {
  try {
    const [algorithm, iterationsText, saltText, hashText] = stored.split("$");
    if (algorithm !== "pbkdf2-sha256") return false;
    const iterations = Number(iterationsText);
    if (!Number.isInteger(iterations) || iterations !== CURRENT_PASSWORD_ITERATIONS) return false;
    const salt = fromBase64Url(saltText);
    const expected = fromBase64Url(hashText);
    const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
    const bits = new Uint8Array(await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations },
      key,
      256
    ));
    if (bits.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < bits.length; i++) diff |= bits[i] ^ expected[i];
    return diff === 0;
  } catch {
    return false;
  }
}

export function sessionCookie(token) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_SECONDS}`;
}

export function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

function cookieValue(request, name) {
  const cookie = request.headers.get("Cookie") || "";
  for (const part of cookie.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

export async function createSession(db, userId) {
  const token = randomToken();
  const tokenHash = await sha256(token);
  await db.prepare(
    "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)"
  ).bind(tokenHash, userId, Math.floor(Date.now() / 1000) + SESSION_SECONDS).run();
  return token;
}

export async function getSession(request, db) {
  const token = cookieValue(request, SESSION_COOKIE);
  if (!token || !db) return null;
  const tokenHash = await sha256(token);
  return await db.prepare(
    `SELECT u.id, u.email, u.full_name
       FROM sessions s
       JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
        AND s.expires_at > unixepoch()
        AND s.revoked_at IS NULL
        AND u.email_verified_at IS NOT NULL
      LIMIT 1`
  ).bind(tokenHash).first();
}

export async function rateLimit(db, request, scope, maxAttempts = 10, windowSeconds = 900, identity = null) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  // Use a normalized, non-secret identity bucket in addition to the IP bucket
  // when protecting login accounts against distributed password guessing.
  const subject = identity ? `identity:${identity}` : `ip:${ip}`;
  const bucket = await sha256(`${scope}:${subject}`);
  const now = Math.floor(Date.now() / 1000);
  await db.prepare(
    `INSERT INTO auth_rate_limits (bucket_key, attempts, window_started_at)
     VALUES (?, 1, ?)
     ON CONFLICT(bucket_key) DO UPDATE SET
       attempts = CASE
         WHEN auth_rate_limits.window_started_at <= ? THEN 1
         ELSE auth_rate_limits.attempts + 1
       END,
       window_started_at = CASE
         WHEN auth_rate_limits.window_started_at <= ? THEN excluded.window_started_at
         ELSE auth_rate_limits.window_started_at
       END`
  ).bind(bucket, now, now - windowSeconds, now - windowSeconds).run();
  const row = await db.prepare(
    "SELECT attempts FROM auth_rate_limits WHERE bucket_key = ?"
  ).bind(bucket).first();
  // Opportunistically discard buckets that cannot still be inside any active window.
  // Keep at least one day of history even for shorter limits.
  if (identity === null) {
    await db.prepare(
      "DELETE FROM auth_rate_limits WHERE window_started_at < ?"
    ).bind(now - Math.max(windowSeconds, 86400)).run();
  }
  return Number(row?.attempts || 0) <= maxAttempts;
}

export async function revokeSession(request, db) {
  const token = cookieValue(request, SESSION_COOKIE);
  if (!token) return;
  const tokenHash = await sha256(token);
  await db.prepare(
    "UPDATE sessions SET revoked_at = unixepoch() WHERE token_hash = ? AND revoked_at IS NULL"
  ).bind(tokenHash).run();
}
