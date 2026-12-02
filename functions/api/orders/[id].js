import { json, readJson, requireSameOrigin, cleanText } from "../../_lib/http.js";
import { requireSession, hasRole, forbidden, audit } from "../../_lib/permissions.js";
import { createDataAccess } from "../../_lib/data-access.js";
const STATUSES=["new","scheduled","in_progress","completed","cancelled"];
function validDateOnly(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year,month,day]=value.split("-").map(Number);
  const date=new Date(Date.UTC(year,month-1,day));
  return date.getUTCFullYear()===year && date.getUTCMonth()===month-1 && date.getUTCDate()===day;
}
function validDateTimeLocal(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(value)) return false;
  const [datePart,timePart]=value.split("T");
  if (!validDateOnly(datePart)) return false;
  const [hour,minute,second=0]=timePart.split(":").map(Number);
  return hour>=0 && hour<=23 && minute>=0 && minute<=59 && second>=0 && second<=59;
}

export async function onRequestPatch({request,env,params}) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  if (!requireSameOrigin(request)) return json({error:"Invalid request origin"},403);
  const auth=await requireSession(request,env);
  if (auth.response) return auth.response;
  try {
    const body=await readJson(request);
    const data=createDataAccess(env.DB);
    const order=await data.fetchOne("SELECT id,assigned_to,status FROM orders WHERE id=? AND company_id=?", [params.id,auth.session.company_id]);
    if (!order) return json({error:"Order not found"},404);
    if (auth.session.role==="cleaner") {
      if (order.assigned_to!==auth.session.membership_id) return forbidden();
      const allowedTransition = order.status==="scheduled" && body.status==="in_progress"
        || order.status==="in_progress" && body.status==="completed";
      if (!allowedTransition) return json({error:"This order cannot be changed to the requested status"},409);
      const result = await data.execute(
        "UPDATE orders SET status=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND company_id=? AND assigned_to=? AND status=?",
        [body.status,params.id,auth.session.company_id,auth.session.membership_id,order.status]
      );
      // Re-check assignment and current status atomically: a manager may reassign
      // the order after the initial read but before this update executes.
      if (Number(result.meta?.changes || 0) !== 1) {
        return json({error:"Order assignment or status changed. Refresh and try again."},409);
      }
    } else {
      if (!hasRole(auth.session,["owner","admin","manager"])) return forbidden();
      if (body.status!==undefined && !STATUSES.includes(body.status)) return json({error:"Invalid order status"},400);
      if (body.scheduledAt!==undefined && body.scheduledAt!==null && body.scheduledAt!=="" && !validDateTimeLocal(body.scheduledAt)) return json({error:"Invalid scheduled date"},400);
      const assignedTo=body.assignedTo===undefined?order.assigned_to:(body.assignedTo||null);
      if (assignedTo && !await data.fetchOne("SELECT id FROM company_members WHERE id=? AND company_id=? AND status='active' AND role='cleaner'", [assignedTo,auth.session.company_id])) return json({error:"Assignee not found"},404);
      const updated = await data.execute("UPDATE orders SET status=?,assigned_to=?,scheduled_at=CASE WHEN ?=1 THEN ? ELSE scheduled_at END,address=CASE WHEN ?=1 THEN ? ELSE address END,notes=CASE WHEN ?=1 THEN ? ELSE notes END,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND company_id=? AND (? IS NULL OR EXISTS (SELECT 1 FROM company_members WHERE id=? AND company_id=? AND status='active' AND role='cleaner'))", [
        body.status||order.status,assignedTo,
        body.scheduledAt!==undefined?1:0,body.scheduledAt||null,
        body.address!==undefined?1:0,body.address===undefined?null:(cleanText(body.address,300)||null),
        body.notes!==undefined?1:0,body.notes===undefined?null:(cleanText(body.notes,2000)||null),
        params.id,auth.session.company_id,assignedTo,assignedTo,auth.session.company_id
      ]);
      if (Number(updated.meta?.changes || 0) !== 1) return json({error:"Assignee is no longer active or order has changed"},409);
    }
    await audit(env,auth.session,"order.updated","order",params.id,{status:body.status||order.status});
    return json({ok:true});
  } catch { return json({error:"Unable to update order"},400); }
}
