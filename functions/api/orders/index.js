import { json, readJson, requireSameOrigin, cleanText } from "../../_lib/http.js";
import { requireSession, hasRole, forbidden, audit } from "../../_lib/permissions.js";
import { createDataAccess } from "../../_lib/data-access.js";
const STAFF=["owner","admin","manager"];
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

export async function onRequestGet({request,env}) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  const auth=await requireSession(request,env);
  if (auth.response) return auth.response;
  const data=createDataAccess(env.DB);
  let sql="SELECT o.id,o.quote_id,o.customer_id,o.assigned_to,o.status,o.scheduled_at,o.address,o.notes,o.amount_rub,o.created_at,c.name AS customer_name FROM orders o LEFT JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id WHERE o.company_id=?";
  const args=[auth.session.company_id];
  if (auth.session.role==="cleaner") { sql+=" AND o.assigned_to=?"; args.push(auth.session.membership_id); }
  else if (!hasRole(auth.session,STAFF)) return forbidden();
  sql+=" ORDER BY o.created_at DESC LIMIT 500";
  const orders=await data.fetchMany(sql,args);
  return json({orders});
}
export async function onRequestPost({request,env}) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  if (!requireSameOrigin(request)) return json({error:"Invalid request origin"},403);
  const auth=await requireSession(request,env);
  if (auth.response) return auth.response;
  if (!hasRole(auth.session,STAFF)) return forbidden();
  try {
    const body=await readJson(request);
    const data=createDataAccess(env.DB);
    const amount=Number(body.amountRub??0);
    if (!Number.isSafeInteger(amount)||amount<0||amount>100000000) return json({error:"Invalid amount"},400);
    if (body.scheduledAt!==undefined && body.scheduledAt!==null && body.scheduledAt!=="" && !validDateTimeLocal(body.scheduledAt)) return json({error:"Invalid scheduled date"},400);
    const customerId=body.customerId?String(body.customerId):null;
    const quoteId=body.quoteId?String(body.quoteId):null;
    const assignedTo=body.assignedTo?String(body.assignedTo):null;
    if (customerId && !await data.fetchOne("SELECT id FROM customers WHERE id=? AND company_id=?", [customerId,auth.session.company_id])) return json({error:"Customer not found"},404);
    if (quoteId && !await data.fetchOne("SELECT id FROM quotes WHERE id=? AND company_id=?", [quoteId,auth.session.company_id])) return json({error:"Quote not found"},404);
    if (assignedTo && !await data.fetchOne("SELECT id FROM company_members WHERE id=? AND company_id=? AND status='active' AND role='cleaner'", [assignedTo,auth.session.company_id])) return json({error:"Assignee not found"},404);
    const id=crypto.randomUUID();
    const inserted = await data.execute(
      "INSERT INTO orders (id,company_id,quote_id,customer_id,assigned_to,created_by,scheduled_at,address,notes,amount_rub) SELECT ?,?,?,?,?,?,?,?,?,? WHERE ? IS NULL OR EXISTS (SELECT 1 FROM company_members WHERE id=? AND company_id=? AND status='active' AND role='cleaner')",
      [id,auth.session.company_id,quoteId,customerId,assignedTo,auth.session.user_id,body.scheduledAt||null,cleanText(body.address,300)||null,cleanText(body.notes,2000)||null,amount,assignedTo,assignedTo,auth.session.company_id]
    );
    if (Number(inserted.meta?.changes || 0) !== 1) return json({error:"Assignee is no longer active"},404);
    await audit(env,auth.session,"order.created","order",id);
    return json({ok:true,order:{id,customerId,quoteId,assignedTo,amountRub:amount,status:"new"}},201);
  } catch { return json({error:"Unable to create order"},400); }
}
