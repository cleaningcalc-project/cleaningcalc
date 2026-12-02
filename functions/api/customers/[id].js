import { json, readJson, requireSameOrigin, cleanText } from "../../_lib/http.js";
import { requireSession, hasRole, forbidden, audit } from "../../_lib/permissions.js";
import { createDataAccess } from "../../_lib/data-access.js";
const STAFF = ["owner","admin","manager"];
export async function onRequestPatch({request,env,params}) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  if (!requireSameOrigin(request)) return json({error:"Invalid request origin"},403);
  const auth=await requireSession(request,env);
  if (auth.response) return auth.response;
  if (!hasRole(auth.session,STAFF)) return forbidden();
  try {
    const body=await readJson(request);
    const data = createDataAccess(env.DB);
    const existing = await data.fetchOne("SELECT id FROM customers WHERE id=? AND company_id=?", [params.id,auth.session.company_id]);
    if (!existing) return json({error:"Customer not found"},404);
    const name=cleanText(body.name,120), phone=cleanText(body.phone,40), email=cleanText(body.email,254).toLowerCase();
    const address=cleanText(body.address,300), notes=cleanText(body.notes,2000);
    if (!name) return json({error:"Customer name is required"},400);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({error:"Invalid email address"},400);
    await data.execute("UPDATE customers SET name=?,phone=?,email=?,address=?,notes=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND company_id=?",
      [name,phone||null,email||null,address||null,notes||null,params.id,auth.session.company_id]);
    await audit(env,auth.session,"customer.updated","customer",params.id);
    return json({ok:true});
  } catch { return json({error:"Unable to update customer"},400); }
}
export async function onRequestDelete({request,env,params}) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  if (!requireSameOrigin(request)) return json({error:"Invalid request origin"},403);
  const auth=await requireSession(request,env);
  if (auth.response) return auth.response;
  if (!hasRole(auth.session,["owner","admin"])) return forbidden();
  const data = createDataAccess(env.DB);
  const existing = await data.fetchOne("SELECT id FROM customers WHERE id=? AND company_id=?", [params.id,auth.session.company_id]);
  if (!existing) return json({error:"Customer not found"},404);
  await data.execute("DELETE FROM customers WHERE id=? AND company_id=?", [params.id,auth.session.company_id]);
  await audit(env,auth.session,"customer.deleted","customer",params.id);
  return json({ok:true});
}
