import { json } from "../../_lib/http.js";
import { requireSession, hasRole, forbidden } from "../../_lib/permissions.js";
import { createDataAccess } from "../../_lib/data-access.js";

// Managers may assign orders, but this endpoint deliberately exposes only
// active cleaners and does not grant access to the full team directory.
export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({ error: "Database is not configured" }, 503);
  const auth = await requireSession(request, env);
  if (auth.response) return auth.response;
  if (!hasRole(auth.session, ["owner", "admin", "manager"])) return forbidden();

  const data=createDataAccess(env.DB);
  const assignees=await data.fetchMany("SELECT cm.id AS membership_id, u.id AS user_id, u.email, u.full_name FROM company_members cm JOIN users u ON u.id=cm.user_id WHERE cm.company_id=? AND cm.status='active' AND cm.role='cleaner' ORDER BY u.full_name COLLATE NOCASE LIMIT 500", [auth.session.company_id]);

  return json({ assignees });
}
