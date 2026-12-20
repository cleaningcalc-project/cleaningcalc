// Test merchant only. These records are never read by subscription or order guards.
export function sandbox(env, companyId) {
  if (env.NODE_RUNTIME !== "1" || env.NODE_ENV !== "test" ||
      !companyId || env.TEST_CHECKOUT_COMPANY !== companyId ||
      !/^\d{1,20}$/.test(env.YOOKASSA_TEST_SHOP || "") ||
      !/^test_[!-~]{12,240}$/.test(env.YOOKASSA_TEST_SECRET || "")) return false;
  try {
    const url = new URL(env.PUBLIC_ORIGIN);
    return url.protocol === "https:" && url.origin === env.PUBLIC_ORIGIN && env.APP_ORIGIN === url.origin;
  } catch { return false; }
}

const validId = id => typeof id === "string" && /^[a-z0-9-]{12,64}$/i.test(id);

async function provider(env,path,body,key) {
  const response = await fetch("https://api.yookassa.ru/v3/"+path,{
    method:body ? "POST" : "GET", redirect:"error", signal:AbortSignal.timeout(8000),
    headers:{
      Authorization:"Basic "+btoa(env.YOOKASSA_TEST_SHOP+":"+env.YOOKASSA_TEST_SECRET),
      ...(body ? {"Content-Type":"application/json","Idempotence-Key":key} : {})
    },
    body:body ? JSON.stringify(body) : undefined
  });
  if (!response.ok) throw Error("provider_unavailable");
  return response.json();
}

export async function reconcile(env,row,allowCreate=false) {
  if (!sandbox(env,row.company_id) || row.shop !== env.YOOKASSA_TEST_SHOP) throw Error();
  if (!["creating","pending"].includes(row.state)) return {state:row.state};
  const amount={value:row.amount+".00",currency:"RUB"};
  let paymentId=row.payment_id,initialUrl;
  if (!paymentId) {
    if (!allowCreate) return {state:"creating"};
    if (Date.now()/1000-row.created_at > 3600) throw Error();
    const merchant=await provider(env,"me");
    if (merchant.test!==true || merchant.account_id!==row.shop) throw Error();
    const back=new URL("/",env.PUBLIC_ORIGIN);
    back.search=new URLSearchParams({page:"cabinet",companyId:row.company_id,testCheckout:row.id});
    const created=await provider(env,"payments",{
      amount,capture:true,confirmation:{type:"redirect",return_url:back.href},
      metadata:{checkout_id:row.id},description:"КлинингКальк. Тестовая оплата тарифа"
    },row.id);
    if (!validId(created.id) || created.test!==true) throw Error();
    paymentId=created.id;
    initialUrl=created.confirmation?.confirmation_url;
  }
  if (!validId(paymentId)) throw Error();
  // Neither a return URL nor notification data proves that payment succeeded.
  const result=await provider(env,"payments/"+paymentId);
  if (result.id!==paymentId || result.test!==true || result.metadata?.checkout_id!==row.id ||
      result.recipient?.account_id!==row.shop || result.amount?.currency!=="RUB" ||
      result.amount.value!==amount.value || !["pending","succeeded","canceled"].includes(result.status) ||
      (result.status==="succeeded" && result.paid!==true)) throw Error();
  let confirmationUrl;
  const redirect=result.confirmation?.confirmation_url || initialUrl;
  if (result.status==="pending" && redirect) {
    const url=new URL(redirect);
    if (url.protocol!=="https:" || !["yoomoney.ru","yookassa.ru"].includes(url.host) ||
        url.username || url.password) throw Error();
    confirmationUrl=url.href;
  }
  const saved=await env.DB.prepare(
    `UPDATE test_checkouts SET state=?,payment_id=?,updated_at=unixepoch()
       WHERE id=? AND company_id=? AND shop=? AND state IN ('creating','pending')
         AND (payment_id IS NULL OR payment_id=?) RETURNING state`
  ).bind(result.status,paymentId,row.id,row.company_id,row.shop,paymentId).first();
  if (!saved) {
    const current=await env.DB.prepare("SELECT state FROM test_checkouts WHERE id=? AND payment_id=?").bind(row.id,paymentId).first();
    if (!current) throw Error();
    return current;
  }
  return {state:saved.state,confirmationUrl};
}
