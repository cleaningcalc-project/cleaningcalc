import { json, readJson, requireSameOrigin, cleanText } from "../../_lib/http.js";
import { requireSession, hasRole, forbidden, audit } from "../../_lib/permissions.js";
import { createDataAccess } from "../../_lib/data-access.js";
const STAFF = ["owner","admin","manager"];
export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  const auth = await requireSession(request,env);
  if (auth.response) return auth.response;
  if (!hasRole(auth.session,STAFF)) return forbidden();
  const data = createDataAccess(env.DB);
  const customers = await data.fetchMany(
    "SELECT id,name,phone,email,address,notes,created_at,updated_at FROM customers WHERE company_id = ? ORDER BY created_at DESC LIMIT 500",
    [auth.session.company_id]
  );
  return json({customers});
}
export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  if (!requireSameOrigin(request)) return json({error:"Invalid request origin"},403);
  const auth = await requireSession(request,env);
  if (auth.response) return auth.response;
  if (!hasRole(auth.session,STAFF)) return forbidden();
  try {
    const body = await readJson(request);
    const name = cleanText(body.name,120);
    const phone = cleanText(body.phone,40), email = cleanText(body.email,254).toLowerCase();
    const address = cleanText(body.address,300), notes = cleanText(body.notes,2000);
    if (!name) return json({error:"Customer name is required"},400);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({error:"Invalid email address"},400);
    const id = crypto.randomUUID();
    const data = createDataAccess(env.DB);
    await data.execute(
      "INSERT INTO customers (id,company_id,name,phone,email,address,notes,created_by) VALUES (?,?,?,?,?,?,?,?)",
      [id,auth.session.company_id,name,phone||null,email||null,address||null,notes||null,auth.session.user_id]
    );
    await audit(env,auth.session,"customer.created","customer",id);
    return json({ok:true,customer:{id,name,phone,email,address,notes}},201);
  } catch (error) {
    return json({error:error.message==="Invalid JSON"?"Invalid JSON":"Unable to create customer"},400);
  }
}
