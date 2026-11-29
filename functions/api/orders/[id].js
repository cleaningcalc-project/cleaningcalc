import { json, readJson, requireSameOrigin, cleanText } from "../../_lib/http.js";
import { requireSession, hasRole, forbidden, audit } from "../../_lib/permissions.js";
const STATUSES=["new","scheduled","in_progress","completed","cancelled"];
export async function onRequestPatch({request,env,params}) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  if (!requireSameOrigin(request)) return json({error:"Invalid request origin"},403);
  const auth=await requireSession(request,env);
  if (auth.response) return auth.response;
  try {
    const body=await readJson(request);
    const order=await env.DB.prepare("SELECT id,assigned_to,status FROM orders WHERE id=? AND company_id=?").bind(params.id,auth.session.company_id).first();
    if (!order) return json({error:"Order not found"},404);
    if (auth.session.role==="cleaner") {
      if (order.assigned_to!==auth.session.membership_id) return forbidden();
      const allowedTransition = order.status==="scheduled" && body.status==="in_progress"
        || order.status==="in_progress" && body.status==="completed";
      if (!allowedTransition) return json({error:"This order cannot be changed to the requested status"},409);
      await env.DB.prepare("UPDATE orders SET status=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND company_id=?")
        .bind(body.status,params.id,auth.session.company_id).run();
    } else {
      if (!hasRole(auth.session,["owner","admin","manager"])) return forbidden();
      if (body.status!==undefined && !STATUSES.includes(body.status)) return json({error:"Invalid order status"},400);
      const assignedTo=body.assignedTo===undefined?order.assigned_to:(body.assignedTo||null);
      if (assignedTo && !await env.DB.prepare("SELECT id FROM company_members WHERE id=? AND company_id=? AND status='active' AND role='cleaner'").bind(assignedTo,auth.session.company_id).first()) return json({error:"Assignee not found"},404);
      await env.DB.prepare("UPDATE orders SET status=?,assigned_to=?,scheduled_at=COALESCE(?,scheduled_at),address=COALESCE(?,address),notes=COALESCE(?,notes),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND company_id=?")
        .bind(body.status||order.status,assignedTo,body.scheduledAt||null,body.address===undefined?null:cleanText(body.address,300),body.notes===undefined?null:cleanText(body.notes,2000),params.id,auth.session.company_id).run();
    }
    await audit(env,auth.session,"order.updated","order",params.id,{status:body.status||order.status});
    return json({ok:true});
  } catch { return json({error:"Unable to update order"},400); }
}
