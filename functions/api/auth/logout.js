import { json, sameOrigin, revokeSession, clearSessionCookie } from "../_lib/auth.js";

export async function onRequestPost({ request, env }) {
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  if (env.DB) await revokeSession(request, env.DB);
  return json({ ok: true }, 200, { "set-cookie": clearSessionCookie() });
}
