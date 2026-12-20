import {json,readJson,rateLimit} from "../_lib/auth.js";
import {sandbox,reconcile} from "../_lib/test-checkout.js";

export async function onRequestPost({env,request}) {
  const company=env.TEST_CHECKOUT_COMPANY;
  if (!env.DB || !sandbox(env,company)) return json({error:"not_found"},404);
  const data=await readJson(request);
  if (data?.type!=="notification" || !["payment.succeeded","payment.canceled"].includes(data.event) ||
      typeof data.object?.id!=="string" || data.object.id.length>64) return json({error:"invalid_notice"},400);
  const row=await env.DB.prepare("SELECT * FROM test_checkouts WHERE company_id=? AND shop=? AND payment_id=?")
    .bind(company,env.YOOKASSA_TEST_SHOP,data.object.id).first();
  if (!row || row.state!=="pending") return json({ok:true});
  if (!await rateLimit(env.DB,request,"test-notice",30,60,row.id)) return json({error:"retry"},429);
  try {
    const status=await reconcile(env,row);
    if (status.state==="pending") return json({error:"retry"},503);
    return json({ok:true});
  } catch { return json({error:"retry"},503); }
}
