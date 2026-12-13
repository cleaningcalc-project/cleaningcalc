import {
  json, sameOrigin, readJson, verifyPassword, hashPassword, configuredPasswordIterations, randomToken, sha256, sessionCookie, rateLimit
} from "../_lib/auth.js";

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  if (!(await rateLimit(env.DB, request, "login", 10, 900))) {
    return json({ error: "too_many_requests" }, 429);
  }

  const body = await readJson(request);
  if (!body) return json({ error: "invalid_json" }, 400);
  const email = String(body.email || "").trim().toLowerCase();
  const password = typeof body.password === "string" ? body.password : "";
  if (!email || email.length > 254 || !password || password.length > 128) {
    return json({ error: "invalid_credentials" }, 400);
  }
  // Per-account throttling blocks distributed attempts from many IP addresses.
  // The bucket is created for existing and nonexistent emails alike.
  if (!(await rateLimit(env.DB, request, "login-account", 10, 900, email))) {
    return json({ error: "too_many_requests" }, 429);
  }

  const user = await env.DB.prepare(
    "SELECT id, password_hash, email_verified_at FROM users WHERE email = ? LIMIT 1"
  ).bind(email).first();

  if (!user || !(await verifyPassword(password, user.password_hash))) {
    return json({ error: "invalid_credentials" }, 401);
  }
  if (!user.email_verified_at) {
    return json({ error: "email_not_verified" }, 403);
  }

  // Upgrade legacy hashes only after a successful password check. Compare-and-swap
  // prevents a concurrent password reset from being overwritten by this login.
  let authenticatedHash = user.password_hash;
  if (configuredPasswordIterations(env) > 100000 && user.password_hash.startsWith("pbkdf2-sha256$100000$")) {
    const upgradedHash = await hashPassword(password, configuredPasswordIterations(env));
    const upgrade = await env.DB.prepare(
      "UPDATE users SET password_hash = ?, updated_at = unixepoch() WHERE id = ? AND password_hash = ?"
    ).bind(upgradedHash, user.id, user.password_hash).run();

    // A concurrent password reset may win the compare-and-swap. Never create
    // a session from the stale password check if the stored hash has changed.
    if (Number(upgrade?.meta?.changes || 0) !== 1) {
      const current = await env.DB.prepare(
        "SELECT password_hash FROM users WHERE id = ? LIMIT 1"
      ).bind(user.id).first();
      if (!current || current.password_hash !== user.password_hash) {
        return json({ error: "invalid_credentials" }, 401);
      }
    } else {
      authenticatedHash = upgradedHash;
    }
  }

  // Insert the session conditionally against the exact hash that was verified.
  // This closes the remaining race where a password reset could happen after
  // password verification but immediately before a plain session INSERT.
  const token = randomToken();
  const tokenHash = await sha256(token);
  const sessionResult = await env.DB.prepare(
    `INSERT INTO sessions (token_hash, user_id, expires_at)
       SELECT ?, id, ?
         FROM users
        WHERE id = ? AND password_hash = ? AND email_verified_at IS NOT NULL`
  ).bind(tokenHash, Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30, user.id, authenticatedHash).run();
  if (Number(sessionResult?.meta?.changes || 0) !== 1) {
    return json({ error: "invalid_credentials" }, 401);
  }
  return json(
    { ok: true, message: "Вход выполнен." },
    200,
    { "set-cookie": sessionCookie(token) }
  );
}
