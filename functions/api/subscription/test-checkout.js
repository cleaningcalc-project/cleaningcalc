import {getSession,json,sameOrigin,readJson,rateLimit} from "../_lib/auth.js";
import {sandbox,reconcile} from "../_lib/test-checkout.js";

export async function onRequestPost({request,env}) {
  if (!sameOrigin(request)) return json({error:"invalid_origin"},403);
  const body=await readJson(request);
  const company=body?.companyId,shop=env.YOOKASSA_TEST_SHOP;
  if (!env.DB || !sandbox(env,company)) return json({error:"not_found"},404);
  const user=await getSession(request,env.DB);
  if (!user) return json({error:"unauthorized"},401);
  const owner=()=>env.DB.prepare("SELECT 1 FROM company_memberships WHERE company_id=? AND user_id=? AND role='owner' AND is_active=1").bind(company,user.id).first();
  if (!await owner()) return json({error:"forbidden"},403);
  if (!await rateLimit(env.DB,request,"test-checkout",30,600,user.id)) return json({error:"too_many_requests"},429);
  const {action,id,planCode,interval,amountRub}=body;
  if (!["start","status","latest"].includes(action) ||
      (action!=="latest" && (typeof id!=="string" || !/^[a-f0-9-]{36}$/.test(id))))
    return json({error:"invalid_checkout"},400);
  const db=env.DB;
  if (action==="start") {
    if (!["monthly","yearly"].includes(interval) || typeof planCode!=="string" ||
        !Number.isSafeInteger(amountRub) || amountRub<1) return json({error:"invalid_quote"},400);
    await db.prepare(`UPDATE test_checkouts SET state='expired' WHERE company_id=? AND shop=?
      AND state='creating' AND created_at<unixepoch()-3600`).bind(company,shop).run();
    await db.prepare(`INSERT INTO test_checkouts(id,company_id,owner_id,shop,plan_code,interval,amount)
      SELECT ?,m.company_id,m.user_id,?,p.code,?,?
      FROM subscription_plans p JOIN company_memberships m ON m.company_id=?
      WHERE m.user_id=? AND m.role='owner' AND m.is_active=1 AND p.is_active=1
        AND p.code=? AND p.currency='RUB'
        AND CASE WHEN ?='monthly' THEN p.price_monthly_rub ELSE p.price_yearly_rub END=?
      ON CONFLICT DO NOTHING`).bind(id,shop,interval,amountRub,company,user.id,planCode,interval,amountRub).run();
  }
  const row=await db.prepare(`SELECT * FROM test_checkouts WHERE company_id=? AND shop=? AND owner_id=?
    AND (?='latest' OR id=?) ORDER BY created_at DESC,rowid DESC LIMIT 1`).bind(company,shop,user.id,action,action==="latest"?null:id).first();
  if (!row) {
    if (action==="latest") return json({checkout:null});
    return json({error:action==="start"?"quote_or_checkout_changed":"not_found"},action==="start"?409:404);
  }
  if (action==="start" && (row.plan_code!==planCode || row.interval!==interval || row.amount!==amountRub))
    return json({error:"checkout_mismatch"},409);
  try {
    const result=action==="latest" ? {state:row.state} : await reconcile(env,row,action==="start");
    if (!await owner()) return json({error:"forbidden"},403);
    return json({checkout:{id:row.id,planCode:row.plan_code,amountRub:row.amount,interval:row.interval,...result}});
  } catch { return json({error:"payment_unconfirmed"},502); }
}
