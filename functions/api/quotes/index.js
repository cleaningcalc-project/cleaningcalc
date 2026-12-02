import { json, readJson, requireSameOrigin } from "../../_lib/http.js";
import { requireSession, hasRole, forbidden, audit } from "../../_lib/permissions.js";
import { createDataAccess } from "../../_lib/data-access.js";
const STAFF=["owner","admin","manager"];
const TYPES=["regular","general","after"];
function validDateOnly(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year,month,day]=value.split("-").map(Number);
  const date=new Date(Date.UTC(year,month-1,day));
  return date.getUTCFullYear()===year && date.getUTCMonth()===month-1 && date.getUTCDate()===day;
}

export async function onRequestGet({request,env}) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  const auth=await requireSession(request,env);
  if (auth.response) return auth.response;
  if (!hasRole(auth.session,STAFF)) return forbidden();
  const data = createDataAccess(env.DB);
  const quotes = await data.fetchMany(
    "SELECT q.id,q.customer_id,q.status,q.cleaning_type,q.area_m2,q.amount_rub,q.calculation_json,q.valid_until,q.created_at,c.name AS customer_name FROM quotes q LEFT JOIN customers c ON c.id=q.customer_id AND c.company_id=q.company_id WHERE q.company_id=? ORDER BY q.created_at DESC LIMIT 500",
    [auth.session.company_id]
  );
  return json({quotes});
}
export async function onRequestPost({request,env}) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  if (!requireSameOrigin(request)) return json({error:"Invalid request origin"},403);
  const auth=await requireSession(request,env);
  if (auth.response) return auth.response;
  if (!hasRole(auth.session,STAFF)) return forbidden();
  try {
    const body=await readJson(request);
    const cleaningType=String(body.cleaningType||"");
    const area=Number(body.areaM2), amount=Number(body.amountRub);
    if (!TYPES.includes(cleaningType)) return json({error:"Invalid cleaning type"},400);
    if (!Number.isFinite(area)||area<=0||area>100000) return json({error:"Invalid area"},400);
    if (!Number.isSafeInteger(amount)||amount<0||amount>100000000) return json({error:"Invalid amount"},400);
    if (body.validUntil!==undefined && body.validUntil!==null && body.validUntil!=="" && !validDateOnly(body.validUntil)) return json({error:"Invalid quote expiry date"},400);
    const calculationData=body.calculation===undefined||body.calculation===null?{}:body.calculation;
    if (typeof calculationData!=="object" || Array.isArray(calculationData)) return json({error:"Calculation data must be an object"},400);
    let calculation;
    try { calculation=JSON.stringify(calculationData); } catch { return json({error:"Invalid calculation data"},400); }
    if (calculation.length>12000) return json({error:"Calculation data is too large"},400);
    const customerId=body.customerId?String(body.customerId):null;
    if (customerId) {
      const data = createDataAccess(env.DB);
      const customer = await data.fetchOne("SELECT id FROM customers WHERE id=? AND company_id=?", [customerId,auth.session.company_id]);
      if (!customer) return json({error:"Customer not found"},404);
    }
    const id=crypto.randomUUID();
    const data = createDataAccess(env.DB);
    await data.execute("INSERT INTO quotes (id,company_id,customer_id,created_by,cleaning_type,area_m2,amount_rub,calculation_json,valid_until) VALUES (?,?,?,?,?,?,?,?,?)",
      [id,auth.session.company_id,customerId,auth.session.user_id,cleaningType,area,amount,calculation,body.validUntil||null]);
    await audit(env,auth.session,"quote.created","quote",id);
    return json({ok:true,quote:{id,customerId,cleaningType,areaM2:area,amountRub:amount}},201);
  } catch { return json({error:"Unable to create quote"},400); }
}
