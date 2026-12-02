import { json, readJson, requireSameOrigin } from "../../../_lib/http.js";
import { enforceRateLimit, hashPassword, sha256 } from "../../../_lib/auth.js";
import { createDataAccess } from "../../../_lib/data-access.js";

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "Database is not configured" }, 503);
  if (!requireSameOrigin(request)) return json({ error: "Invalid request origin" }, 403);
  try {
    if (!await enforceRateLimit(request, env, "password_reset_complete", 10)) {
      return json({ error: "Too many attempts. Try again later." }, 429);
    }
    const body = await readJson(request);
    const data=createDataAccess(env.DB);
    const token = typeof body.token === "string" ? body.token : "";
    const password = typeof body.password === "string" ? body.password : "";
    if (token.length < 32 || token.length > 200) return json({ error: "Reset link is invalid or expired" }, 410);
    if (password.length < 12 || password.length > 128) {
      return json({ error: "Password must be 12–128 characters" }, 400);
    }
    const tokenHash = await sha256(token);
    const record = await data.fetchOne("SELECT id,user_id FROM password_reset_tokens WHERE token_hash=? AND used_at IS NULL AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') LIMIT 1", [tokenHash]);
    if (!record) return json({ error: "Reset link is invalid or expired" }, 410);

    const passwordHash = await hashPassword(password);
    // A unique per-request nonce proves which request claimed this one-time token.
    // Timestamp equality is not an ownership check: concurrent requests can share it.
    const claimNonce = crypto.randomUUID();
    const results = await data.executeBatch([
      {sql:"UPDATE password_reset_tokens SET used_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),claim_nonce=? WHERE id=? AND token_hash=? AND used_at IS NULL AND claim_nonce IS NULL AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')",params:[claimNonce,record.id,tokenHash]},
      {sql:"UPDATE users SET password_hash=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND EXISTS (SELECT 1 FROM password_reset_tokens WHERE id=? AND claim_nonce=?)",params:[passwordHash,record.user_id,record.id,claimNonce]},
      {sql:"DELETE FROM sessions WHERE user_id=? AND EXISTS (SELECT 1 FROM password_reset_tokens WHERE id=? AND claim_nonce=?)",params:[record.user_id,record.id,claimNonce]}
    ]);
    if (Number(results[0]?.meta?.changes || 0) !== 1 || Number(results[1]?.meta?.changes || 0) !== 1) {
      return json({ error: "Reset link is invalid or expired" }, 410);
    }
    return json({ ok: true, message: "Password updated. Sign in with your new password." });
  } catch (error) {
    const message = String(error?.message || "");
    if (message.includes("Invalid JSON") || message.includes("Request body")) return json({ error: message }, 400);
    return json({ error: "Unable to reset password" }, 500);
  }
}
