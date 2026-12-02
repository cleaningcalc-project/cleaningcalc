import { createDataAccess } from "../_lib/data-access.js";

const REQUIRED_COLUMNS = {
  companies: ["id","name","slug","status","plan","created_at","updated_at"],
  users: ["id","email","password_hash","full_name","phone","status","last_login_at","updated_at"],
  company_members: ["id","company_id","user_id","role","status","created_at","updated_at"],
  invitations: ["id","company_id","email","role","token_hash","invited_by","expires_at","accepted_at","created_at"],
  customers: ["id","company_id","name","phone","email","address","notes","created_by","created_at","updated_at"],
  quotes: ["id","company_id","customer_id","created_by","status","cleaning_type","area_m2","amount_rub","calculation_json","valid_until","created_at","updated_at"],
  orders: ["id","company_id","quote_id","customer_id","assigned_to","created_by","status","scheduled_at","address","notes","amount_rub","created_at","updated_at"],
  sessions: ["id","user_id","active_company_id","token_hash","expires_at","last_seen_at","created_at"],
  audit_logs: ["id","company_id","actor_user_id","action","entity_type","entity_id","metadata_json","created_at"],
  auth_rate_limits: ["rate_key","window_started_at","attempts","updated_at"],
  company_settings: ["company_id","settings_json","updated_by","updated_at"],
  password_reset_tokens: ["id","user_id","token_hash","expires_at","used_at","created_at"]
};

export async function onRequestGet({ env }) {
  if (!env.DB) {
    return Response.json(
      { ok:false, database:"disconnected", error:"Database binding DB is not configured" },
      { status:503 }
    );
  }
  try {
    const schemaReady = await createDataAccess(env.DB).checkSchema(REQUIRED_COLUMNS);
    if (!schemaReady) {
      return Response.json({ ok:false, database:"connected", schema:"pending" }, { status:503 });
    }
    return Response.json({ ok:true, database:"connected", schema:"ready" });
  } catch {
    return Response.json({ ok:false, database:"connected", error:"Database health check failed" }, { status:500 });
  }
}
