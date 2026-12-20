import {test, expect} from "@playwright/test";
import {readFileSync} from "node:fs";

const html=readFileSync(new URL("../../index.html",import.meta.url),"utf8");
for(const width of [320,390,1440]){
 test("Load a complete week and retry a filtered order page at "+width,async({page})=>{
  const origin="https://example.test";
  let retries=0;
  const searches=[];
  let writes=0,monthlyTries=0;
  const record={id:"first",customerName:"Мария",status:"new",priceAmount:8000,createdAt:1700000000};
  await page.setViewportSize({width,height:820});
  await page.route("**/*",route=>{
   const req=route.request(), path=new URL(req.url()).pathname;
   if(req.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
   let json={ok:true};
   if(path==="/api/auth/me")Object.assign(json,{user:{fullName:"Tester"},companies:[{companyId:"company",role:"owner",companyName:"Demo"}]});
   if(path==="/api/settings")Object.assign(json,{company:{name:"Demo"},settings:{
    rates:{regular:90,general:160,after:220},
    extras:{windows:350,fridge:700,oven:800,balcony:900,ironing:600,supplies:400},validDays:7
   }});
   if(path==="/api/orders/assignees")json.executors=[{userId:"worker",fullName:"Дарья"}];
   if(path==="/api/payments"&&req.method()==="POST"){
    writes++;
    const {orderId,amount,paymentMethod}=req.postDataJSON();
    return route.fulfill({json:{ok:true,payment:{id:"test-payment",orderId,amount,paymentMethod}}});
   }
   if(path==="/api/payments"&&new URL(req.url()).searchParams.get("priorityOrderId")==="due"){
    json.balances=[{orderId:"other",customerName:"Антон",balanceAmount:6000},{orderId:"due",customerName:"Антон",balanceAmount:4500}];
   }
   if(path==="/api/payments"&&req.method()==="GET"){
    const q=new URL(req.url()).searchParams;
    if(q.get("reportOnly")==="1"&&q.get("onlyDue")==="1"&&decodeURIComponent(req.headers()["x-report-search"]||"")==="Озерная"&&!req.url().includes(encodeURIComponent("Озерная"))){
     const older=q.get("reportCursor")==="10:due";
     return route.fulfill({json:{ok:true,reportTotals:older?undefined:{count:2,balance:9000},orderReport:[{address:"Озёрная 5",orderId:older?"older":"due",customerName:older?"Марина":"Антон",orderAmount:9000,paidAmount:4500,balanceAmount:4500}],nextReportCursor:older?null:"10:due"}});
    }
    const term=decodeURIComponent(req.headers()["x-payment-search"]||"");
    if(term==="Семён"&&q.get("state")==="reversed"&&q.get("method")==="card"&&q.get("listOnly")==="1"&&!req.url().includes(encodeURIComponent(term))){
     const older=q.get("paymentCursor")==="98:xyz";
     json.payments=[{id:older?"old":"xyz",paidAt:98,amount:200,paymentMethod:"card",note:' =1+1;"тест"',customerName:term,reversalReason:older?"Повторный ввод":"Ошибка кассы"}];
     if(!older){
      json.nextPaymentCursor="98:xyz";
      json.ledgerTotals={count:2,received:0,reversedCount:2,reversed:400};
     }
    }else if(q.get("paymentCursor")==="100:abc"){
     if(!q.has("orderId")&&!monthlyTries++)return route.fulfill({status:503,json:{error:"unavailable"}});
     const note=q.get("orderId")==="extra"?"Ранний аванс":q.has("month")?"Ранний перевод":"Ошибка периода";
     json.payments=[{id:"aaa",paidAt:100,amount:500,note}];
    }else{
     json.payments=[{id:"abc",paidAt:100,amount:600,note:"Первый платёж"}];
     json.nextPaymentCursor="100:abc";
    }
   }
   if(path==="/api/orders"){
    const q=new URL(req.url()).searchParams;
    const query=decodeURIComponent(req.headers()["x-order-search"]||"");
    if(query)searches.push({query,url:req.url(),status:q.get("status")});
    if(q.get("orderId")==="older"){
     json.orders=[{...record,id:"older",customerName:"Марина",balanceAmount:3200}];
    }else if(q.get("orderId")==="due"){
     json.orders=[{...record,id:"due",customerName:"Антон",balanceAmount:2900}];
    }else if(q.get("payment")==="outstanding"&&q.get("workerId")==="worker"&&q.has("scheduledFrom")&&query==="антон"&&q.get("status")==="new"){
     json.orders=[{...record,id:"due",customerName:"Антон",address:"Остаток по заказу",paidAmount:writes?5100:2000,balanceAmount:writes?2900:6000,paymentStatus:"partial"}];
    }else if(q.get("unassigned")==="1"&&q.get("unscheduled")==="1"){
     json.orders=[{...record,customerName:"Свободный заказ"}];
    }else if(q.get("workerId")==="worker"&&q.has("scheduledFrom")){
     json.orders=[{...record,customerName:"Антон",address:"Выбранный период"}];
    }else if(q.has("scheduledFrom")){
     const scheduledAt=Number(q.get("scheduledFrom"))+3600;
     if(!q.has("cursor")){json.orders=[{...record,scheduledAt}];json.nextCursor="week";}
     else if(q.get("cursor")==="week")json.orders=[{...record,id:"extra",customerName:"Второй выезд",address:"Улица Тестовая, 12",customerPhone:"+7 (999) 123-45-67",scheduledAt}];
    }else if(query==="нет"){json.orders=[];}
    else if(!q.has("cursor")){
     json.orders=query==="антон"?[{...record,id:"found",customerName:"Антон"}]:[record];
     json.nextCursor="list";
    }
    else if(q.get("cursor")==="list"){
     if(!retries++)return route.fulfill({status:503,json:{error:"temporary"}});
     json.orders=[{...record,id:"older",customerName:"Антон"}];
    }
   }
   return route.fulfill({json});
  });
  await page.goto(origin);
  await expect(page.locator("#brandTitle")).toHaveText("Demo");
  if(await page.locator("#menuToggle").isVisible())await page.locator("#menuToggle").click();
  await page.locator("#ordersTab").click({timeout:5000});
  await expect(page.locator("#ordersCalendar")).toContainText("Второй выезд");
  const search=page.locator("#orderSearch"),more=page.locator("#ordersMore");
  const duration=page.locator("#ordersList .visitDuration").first();
  // A refresh may observe a changed field before its input event reaches the card.
  if(width===390){
   await expect(duration).toBeVisible();
   // Locate and edit in the same browser task, even if a refresh replaced the card.
   await page.evaluate(()=>{document.querySelector("#ordersList .visitDuration").value="95";});
  }
  else await duration.fill("95");
  await expect(duration).toHaveValue("95");
  await search.fill("нет");
  await expect(page.locator("#ordersList")).toContainText("Совпадений нет");
  await page.click("#resetOrderFilters");
  await expect(duration).toHaveValue("95");
  await page.selectOption("#orderFilterStatus","new");
  await search.fill("антон");
  await expect(page.locator("#ordersList .record:visible")).toContainText("Антон");
  await more.click();
  await expect(page.locator("#ordersMoreNotice")).toContainText("Повторите");
  await more.click();
  await expect(page.locator("#ordersList .record:visible")).toHaveCount(2);
  const hits=searches.filter(r=>r.query==="антон");
  expect(hits.length).toBeGreaterThanOrEqual(3);
  for(const hit of hits){
   expect(hit.status).toBe("new");
   expect(hit.url).not.toContain(encodeURIComponent("антон"));
  }
  await expect(more).toBeHidden();
  const visit=page.locator("#ordersCalendar").getByRole("button",{name:/Второй выезд/});
  const panel=page.locator("#visitPanel");
  await visit.click();
  await expect(panel).toContainText("Улица Тестовая, 12");
  await expect(panel.locator("a")).toHaveAttribute("href","tel:+79991234567");
  await expect(panel.getByText("Сохранить время")).toBeVisible();
  expect(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await panel.getByRole("button",{name:"История"}).click();
  await expect(panel).toContainText("История изменений пока пуста");
  await panel.getByText("Показать ещё платежи").click();
  await expect(panel).toContainText("Ранний аванс");
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(visit).toBeFocused();
  await visit.click();
  await page.locator("#visitClose").click();
  await expect(visit).toBeFocused();
  await visit.click();
  await page.locator("#calendarNext").click();
  await expect(panel).toBeHidden();
  await expect(page.locator("#ordersCalendar")).toContainText("Второй выезд");
  await expect(search).toHaveValue("антон");
  await expect(page.locator("#ordersList .record")).toHaveCount(2);
  await page.selectOption("#orderWorkerFilter","id:worker");
  await page.selectOption("#orderPeriod","custom");
  await page.fill("#orderFrom","2026-12-17");
  await page.fill("#orderTo","2026-12-16");
  await expect(page.locator("#orderMatchCount")).toContainText("раньше");
  await page.fill("#orderTo","2026-12-18");
  await expect(page.locator("#ordersList")).toContainText("Выбранный период");
  const period=new URL(searches.at(-1).url).searchParams;
  expect(period.get("workerId")).toBe("worker");
  expect(period.get("status")).toBe("new");
  expect(Number(period.get("scheduledTo"))-Number(period.get("scheduledFrom"))).toBe(172800);
  await page.selectOption("#orderPaymentFilter","outstanding");
  await expect(page.locator("#ordersList")).toContainText("Остаток по заказу");
  expect(await page.locator("#orderFilters").evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await duration.fill("75");
  let warning="";
  page.once("dialog",async dialog=>{warning=dialog.message();await dialog.dismiss();});
  await page.locator("#ordersList").getByRole("button",{name:"К оплате",exact:true}).click();
  expect(warning).toContain("длительность выезда");
  await expect(duration).toBeVisible();
  await expect(duration).toHaveValue("75");
  expect(writes).toBe(0);
  await duration.fill("");
  await page.locator("#ordersList").getByRole("button",{name:"К оплате",exact:true}).click();
  await expect(page.locator("#paymentOrder")).toHaveValue("due");
  await expect(page.locator("#paymentAmount")).toHaveValue("4500");
  const ledger=page.locator("#paymentsList");
  await ledger.getByText("Показать ещё платежи").click();
  await ledger.getByText("Не удалось загрузить. Повторить").click();
  await expect(ledger).toContainText("Ранний перевод");
  await expect(ledger.locator(".record")).toHaveCount(2);
  await page.fill("#ledgerQuery","Семён");
  await page.selectOption("#ledgerMethod","card");
  await page.selectOption("#ledgerState","reversed");
  await expect(ledger).toContainText("Ошибка кассы");
  const totals=page.locator("#ledgerTotals");
  await expect(totals.locator("strong")).toHaveText(["2","0 ₽","400 ₽"]);
  expect(await totals.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  const ready=page.waitForEvent("download",{timeout:8000});
  await page.click("#ledgerDownload");
  const file=await ready;
  expect(file.suggestedFilename()).toMatch(/^cleaningcalc-payments-\d{4}-\d{2}\.csv$/);
  const csv=readFileSync(await file.path(),"utf8");
  expect(csv.startsWith("\ufeffДата (UTC)")).toBe(true);
  expect(csv.trimEnd().split("\r\n")).toHaveLength(3);
  expect(csv).toContain('"Семён";"200";"0";"Аннулирован";"Карта"');
  expect(csv).toContain("\"' =1+1;\"\"тест\"\"\"");
  expect(csv).toContain("Повторный ввод");
  await expect(ledger).not.toContainText("Повторный ввод");
  await ledger.getByText("Показать ещё платежи").click();
  await expect(ledger).toContainText("Повторный ввод");
  await expect(totals.locator("strong")).toHaveText(["2","0 ₽","400 ₽"]);
  expect(await page.locator("#ledgerFilters").evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await page.click("#resetLedger");
  await expect(ledger).toContainText("Первый платёж");
  await expect(page.locator("#ledgerQuery")).toHaveValue("");
  await expect(totals).toBeEmpty();
  await expect(page.locator("#paymentAmount")).toHaveValue("4500");
  await page.fill("#paymentAmount","1500");
  await page.fill("#paymentNote","Частичная оплата");
  await page.selectOption("#paymentOrder","other");
  await expect(page.locator("#paymentAmount")).toHaveValue("");
  await expect(page.locator("#paymentNote")).toHaveValue("");
  await page.fill("#reportSearch","Озерная");
  await page.check("#onlyDue");
  const debts=page.locator("#orderFinanceReport");
  await debts.getByText("Показать ещё заказы").click();
  await expect(debts.locator(".record")).toHaveCount(2);
  await expect(debts).toContainText("Озёрная 5");
  await expect(page.locator("#reportTotal")).toContainText(/2 · К получению: 9\s?000/);
  await debts.locator(".record").filter({hasText:"Марина"}).getByText("К оплате").click();
  await expect(page.locator("#paymentOrder")).toHaveValue("older");
  await expect(page.locator("#paymentAmount")).toHaveValue("3200");
  await page.click("#reportReset");
  await expect(page.locator("#reportSearch")).toHaveValue("");
  await expect(page.locator("#reportTotal")).toBeEmpty();
  await expect(page.locator("#paymentAmount")).toHaveValue("3200");
  expect(writes).toBe(0);
  await page.click("#paymentBack");
  await expect(page.locator("#orderReceipt")).toBeHidden();
  await page.locator("#ordersList").getByRole("button",{name:"К оплате",exact:true}).click();
  await expect(page.locator("#paymentOrder")).toHaveValue("due");
  await page.fill("#paymentAmount","1500");
  await page.click("#recordPayment");
  await expect(page.locator("#paymentStatus")).toContainText("Оплата записана");
  await page.click("#paymentBack");
  await expect(page.locator("#orderReceipt")).toContainText(/Антон.*Остаток 2\s?900/);
  expect(writes).toBe(1);
  await expect(page.locator("#orderPaymentFilter")).toHaveValue("outstanding");
  await expect(search).toHaveValue("антон");
  await expect(page.locator("#ordersList")).toContainText("Остаток по заказу");
  await page.click("#resetOrderFilters");
  await expect(page.locator("#orderReceipt")).toBeHidden();
  await expect(page.locator("#orderPaymentFilter")).toHaveValue("");
  await page.selectOption("#orderPeriod","none");
  await page.selectOption("#orderWorkerFilter","none");
  await expect(page.locator("#ordersList")).toContainText("Свободный заказ");
  await expect(page.locator("#ordersCalendar")).toContainText("Второй выезд");
  await page.click("#resetOrderFilters");
  await expect(page.locator("#orderWorkerFilter")).toHaveValue("");
  await expect(page.locator("#orderPeriod")).toHaveValue("");
 });
}

test("Executor calendar exposes no pricing or assignment controls",async({page})=>{
 await page.route("**/*",route=>{
  const req=route.request(),url=new URL(req.url());
  if(req.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
  const json={ok:true};
  if(url.pathname==="/api/auth/me")Object.assign(json,{user:{fullName:"Tester"},companies:[{companyId:"company",role:"executor",companyName:"Demo"}]});
  if(url.pathname==="/api/orders")json.orders=[{id:"visit",customerName:"Клиент",priceAmount:7000,balanceAmount:7000,status:"assigned",assignedTo:"u",scheduledAt:Number(url.searchParams.get("scheduledFrom"))+3600}];
  return route.fulfill({json});
 });
 await page.goto("https://example.test");
 await expect(page.locator("#ordersCalendar")).toContainText("Клиент");
 await expect(page.locator("#orderPaymentField")).toBeHidden();
 await expect(page.locator("#orderWorkerField")).toBeHidden();
 await expect(page.locator("#teamDispatch")).toBeHidden();
 await page.locator("#ordersCalendar .visit").click();
 const panel=page.locator("#visitPanel");
 await expect(panel).toContainText("Клиент");
 await expect(panel).not.toContainText("₽");
 await expect(panel.getByText("К оплате",{exact:true})).toHaveCount(0);
 await expect(panel.locator("select,input[type=datetime-local]")).toHaveCount(0);
 await panel.getByRole("button",{name:"История"}).click();
 await expect(panel).toContainText("История изменений пока пуста");
 await expect(panel).not.toContainText("История оплат");
});

for(const width of [320,390,1440]){
 test("Customer balances, payment reminder and filtered CSV at "+width,async({page})=>{
  await page.setViewportSize({width,height:840});
  let writes=0,stale=false;
  await page.route("**/*",route=>{
   const req=route.request(),url=new URL(req.url()),q=url.searchParams;
   if(req.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
   if(req.method()!=="GET")writes++;
   const json={ok:true};
   if(url.pathname==="/api/auth/me")Object.assign(json,{user:{id:"u",fullName:"Tester"},companies:[{companyId:"company",role:"manager",companyName:"Demo"}]});
   if(url.pathname==="/api/settings")Object.assign(json,{company:{name:"Demo"},settings:{
    rates:{regular:90,general:160,after:220},
    extras:{windows:350,fridge:700,oven:800,balcony:900,ironing:600,supplies:400},validDays:7
   }});
   if(url.pathname==="/api/customers")json.customers=[{id:"exact",name:"Анна"},{id:"another",name:"Анна"}];
   if(url.pathname==="/api/payments"){
    if(q.has("customerDebts")&&q.get("minimum")==="3500"&&q.get("debtSort")==="orders"&&
       decodeURIComponent(req.headers()["x-report-search"]||"")==="Анна"&&!decodeURIComponent(req.url()).includes("Анна"))
      return route.fulfill({json:{groups:[{customerId:"exact",customerName:"Анна",orderCount:2,balance:4000}],orderTotal:2,groupCount:1,balanceTotal:4000}});
    if(q.has("customerDebts"))return route.fulfill({json:{groups:[
     {customerId:"exact",customerName:"Анна",orderCount:2,balance:4000},
     {customerId:"another",customerName:"Анна",orderCount:1,balance:700},
     {customerId:null,customerName:null,orderCount:1,balance:300}
    ],orderTotal:4,groupCount:3,balanceTotal:5000}});
    const match=q.get("reportCustomer")==="exact";
    const filtered=match&&q.get("reportStatus")==="completed"&&q.get("reportPayment")==="partial";
    const next=q.get("reportCursor")==="12:one";
    const item={orderId:next?"two":"one",customerName:"Анна",status:"completed",createdAt:12,address:next?"Садовая 2":"Лесная 1",orderAmount:5000,paidAmount:3000,balanceAmount:2000};
    json.orderReport=match?[item]:q.has("reportUnlinked")?[{...item,customerName:null,address:"Без карточки"}]:[];
    if(filtered&&!next)json.nextReportCursor="12:one";
    if(!next)json.reportTotals={count:filtered?2:1,balance:filtered?4000:2000};
   }
   if(url.pathname==="/api/orders"&&q.get("orderId")==="one")json.orders=[{id:"one",status:"completed",customerPhone:"+7 (900) 000-00-01",balanceAmount:stale?0:1700}];
   return route.fulfill({json});
  });
  await page.goto("https://example.test");
  await expect(page.locator("#brandTitle")).toHaveText("Demo");
  if(await page.locator("#menuToggle").isVisible())await page.click("#menuToggle");
  await page.click("#customersTab");
  await page.locator("#customerList").getByText("Оплаты клиента").first().click();
  const report=page.locator("#orderFinanceReport");
  await expect(report).toContainText("Лесная 1");
  await expect(page.locator("#reportClientLabel")).toContainText("Анна");
  await page.selectOption("#reportStatus","completed");
  await page.selectOption("#reportPayment","partial");
  await expect(page.locator("#reportTotal")).toContainText(/4\s?000/);
  const download=page.waitForEvent("download",{timeout:8000});
  await page.click("#reportExport");
  const file=await download;
  const csv=readFileSync(await file.path(),"utf8");
  expect(csv.trimEnd().split("\r\n")).toHaveLength(3);
  expect(csv).toContain("Садовая 2");
  await expect(report).not.toContainText("Садовая 2");
  await report.getByText("Напоминание").click();
  await expect(report.locator("textarea")).toHaveValue(/1\s?700/);
  await expect(report.locator("a")).toHaveAttribute("href","tel:+79000000001");
  expect(await report.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await report.getByText("Закрыть черновик").click();
  stale=true;
  await report.getByText("Напоминание").click();
  await expect(report.locator("textarea")).toHaveCount(0);
  await page.click("#showDue");
  await expect(page.locator("#onlyDue")).toBeChecked();
  await expect(page.locator("#reportClientLabel")).toBeEmpty();
  await page.selectOption("#reportPayment","paid");
  await expect(page.locator("#onlyDue")).not.toBeChecked();
  const debts=page.locator("#customerDebts");
  await debts.locator("summary").click();
  await expect(debts).toContainText(/К получению: 5\s?000/);
  await expect(debts.getByRole("button",{name:/Анна/})).toHaveCount(2);
  await page.fill("#debtName","Анна");
  await page.fill("#debtMinimum","3500");
  await page.selectOption("#debtSort","orders");
  await expect(page.locator("#debtGroups button")).toHaveCount(1);
  await expect(page.locator("#debtSummary")).toContainText(/К получению: 4\s?000/);
  await page.fill("#debtMinimum","-1");
  await expect(page.locator("#debtSummary")).toContainText("целую сумму");
  await page.click("#resetDebts");
  await expect(page.locator("#debtGroups button")).toHaveCount(3);
  expect(await debts.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await debts.getByRole("button",{name:/Анна.*4\s?000/}).click();
  await expect(page.locator("#reportStatus")).toHaveValue("completed");
  await expect(page.locator("#onlyDue")).toBeChecked();
  await expect(report).toContainText("Лесная 1");
  await debts.locator("summary").click();
  await debts.getByRole("button",{name:/Без привязки/}).click();
  await expect(report).toContainText("Без карточки");
  await expect(report).not.toContainText("Лесная 1");
  expect(writes).toBe(0);
 });
}

for(const width of [320,390,1440]){
 test("Daily dispatch detects conflicts, scopes text and downloads private calendar at "+width,async({page})=>{
  await page.setViewportSize({width,height:860});
  await page.route("**/*",route=>{
   const req=route.request(),url=new URL(req.url()),q=url.searchParams;
   if(req.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
   const json={ok:true};
   if(url.pathname==="/api/auth/me")Object.assign(json,{user:{id:"u",fullName:"Tester"},companies:[{companyId:"company",role:"owner",companyName:"Demo"}]});
   if(url.pathname==="/api/settings")Object.assign(json,{company:{name:"Demo"},settings:{
    rates:{regular:90,general:160,after:220},
    extras:{windows:350,fridge:700,oven:800,balcony:900,ironing:600,supplies:400},validDays:7
   }});
   if(url.pathname==="/api/orders/assignees")json.executors=[{userId:"w",fullName:"Ольга"}];
   if(url.pathname==="/api/orders"&&q.has("scheduledFrom")){
    const start=Number(q.get("scheduledFrom"))+9*3600;
    const base={scheduledAt:start,status:"assigned",assignedTo:"w",executorName:"Ольга",customerName:"Скрытое имя",customerPhone:"+79001112233",priceAmount:82491,notes:"Внутреннее",durationMinutes:60};
    json.orders=[
     {...base,id:"a",address:"Лесная, 1; корпус 2"},
     {...base,id:"b",scheduledAt:start+1800,address:"Длинный адрес ".repeat(9)},
     {...base,id:"c",scheduledAt:start+5400,address:"Садовая 3"},
     {...base,id:"d",scheduledAt:start+7200,address:"Отмена",status:"cancelled"},
     {...base,id:"e",address:"Готово",status:"completed"},
     {...base,id:"f",assignedTo:"x",executorName:"Антон",address:"Чужой адрес"},
     {...base,id:"g",scheduledAt:start+86400,address:"Вторник",durationMinutes:null}
    ];
   }
   return route.fulfill({json});
  });
  await page.goto("https://example.test");
  await expect(page.locator("#brandTitle")).toHaveText("Demo");
  if(await page.locator("#menuToggle").isVisible())await page.click("#menuToggle");
  await page.click("#ordersTab");
  await page.locator("#dispatchTools summary").click();
  await expect(page.locator("#ordersCalendar .dispatchOverlap")).toHaveCount(2);
  await expect(page.locator("#dispatchIcs")).toBeDisabled();
  await page.selectOption("#weekWorker","worker:w");
  await page.selectOption("#dispatchView","clash");
  await expect(page.locator("#ordersCalendar .visit")).toHaveCount(2);
  await page.selectOption("#dispatchView","duration");
  await expect(page.locator("#ordersCalendar .visit")).toHaveCount(1);
  await page.selectOption("#dispatchView","open");
  await page.fill("#dispatchDate","2026-12-14");
  await expect(page.locator("#dispatchDay")).toHaveValue("0");
  await expect(page.locator("#ordersCalendar .visit")).toHaveCount(3);
  await page.click("#dispatchText");
  const field=page.locator("#dispatchMessage");
  const text=await field.inputValue();
  expect(text).toContain("Садовая 3");
  expect(text).not.toMatch(/Чужой адрес|Вторник|Отмена|Готово|Скрытое имя|79001112233|82491|Внутреннее/);
  const ready=page.waitForEvent("download",{timeout:8000});
  await page.click("#dispatchIcs");
  const download=await ready;
  const file=readFileSync(await download.path(),"utf8");
  expect(file.match(/BEGIN:VEVENT/g)).toHaveLength(3);
  expect(file).toContain("LOCATION:Лесная\\, 1\\; корпус 2");
  expect(file).not.toMatch(/Чужой адрес|Вторник|Отмена|Готово|Скрытое имя|79001112233|82491|Внутреннее/);
  expect(file.split("\r\n").every(line=>Buffer.byteLength(line)<=75)).toBe(true);
  expect(await page.locator("#dispatchTools").evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await page.selectOption("#dispatchDay","1");
  await expect(field).toBeHidden();
  await expect(field).toHaveValue("");
  await page.selectOption("#weekWorker","");
  await expect(page.locator("#dispatchText")).toBeDisabled();
 });
}

for(const width of [320,390,1440]){
 test("Team roster, travel gaps and assisted assignment at "+width,async({page})=>{
  await page.setViewportSize({width,height:860});
  const changes=[];
  let assigned=false;
  await page.route("**/*",route=>{
   const req=route.request(),url=new URL(req.url()),q=url.searchParams;
   if(req.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
   const json={ok:true};
   if(url.pathname==="/api/auth/me")Object.assign(json,{user:{id:"u",fullName:"Tester"},companies:[{companyId:"company",role:"manager",companyName:"Demo"}]});
   if(url.pathname==="/api/settings")Object.assign(json,{company:{name:"Demo"},settings:{
    rates:{regular:90,general:160,after:220},
    extras:{windows:350,fridge:700,oven:800,balcony:900,ironing:600,supplies:400},validDays:7
   }});
   if(url.pathname==="/api/orders/assignees")json.executors=[{userId:"a",fullName:"Анна"},{userId:"b",fullName:"Борис"},{userId:"c",fullName:"Вера"}];
   if(url.pathname==="/api/orders"&&req.method()==="PATCH"){
    changes.push(req.postDataJSON());assigned=true;
   }
   if(url.pathname==="/api/orders"&&q.has("scheduledFrom")){
    const week=Number(q.get("scheduledTo"))-Number(q.get("scheduledFrom"))>500000;
    const target=week?Number(q.get("scheduledFrom"))+10*3600:Number(q.get("scheduledTo"))-5400;
    const base={assignedTo:"a",executorName:"Анна",scheduledAt:target-4200,address:"Дом 1",status:"assigned",durationMinutes:60};
    json.orders=[
     {...base,id:"first"},
     {...base,id:"second",address:"Дом 2",scheduledAt:target},
     {...base,id:"busy",assignedTo:"b",executorName:"Борис",scheduledAt:target-1800,durationMinutes:30,address:"Дом 3"},
     {...base,id:"new",assignedTo:assigned?"c":null,executorName:assigned?"Вера":"",status:assigned?"assigned":"new",scheduledAt:target,address:"Дом 4"},
     {...base,id:"cancelled",assignedTo:"c",status:"cancelled",scheduledAt:target,address:"Отмена"}
    ];
   }
   return route.fulfill({json});
  });
  await page.goto("https://example.test");
  await expect(page.locator("#brandTitle")).toHaveText("Demo");
  if(await page.locator("#menuToggle").isVisible())await page.click("#menuToggle");
  await page.click("#ordersTab");
  await page.locator("#teamDispatch summary").click();
  const team=page.locator("#teamDispatch"),queue=page.locator("#teamQueue");
  await expect(team.getByRole("button",{name:/Анна/})).toContainText("2 ч 0 мин");
  await expect(queue.locator("article")).toHaveCount(1);
  await page.selectOption("#teamTravel","30");
  await page.selectOption("#teamIssue","travel");
  await expect(queue.locator("article")).toHaveCount(2);
  await expect(queue).toContainText("до выезда 10 мин");
  await expect(queue).toContainText("после выезда 10 мин");
  await team.getByRole("button",{name:/Борис/}).click();
  await expect(page.locator("#weekWorker")).toHaveValue("worker:b");
  await expect(queue.locator("article")).toHaveCount(0);
  await team.getByRole("button",{name:/Все исполнители/}).click();
  await page.selectOption("#teamIssue","unassigned");
  await expect(queue).toContainText("Дом 4");
  expect(await team.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await queue.getByRole("button",{name:"Подобрать исполнителя"}).click();
  const panel=page.locator("#visitPanel");
  await expect(panel.locator(".availabilityBuffer")).toHaveValue("30");
  await expect(panel.locator(".workerAvailability")).toContainText("Свободны по расписанию: 1 из 3");
  await expect(panel.locator(".workerAvailability")).toContainText("Борис");
  await panel.getByRole("button",{name:"Выбрать · Вера"}).click();
  await expect(panel.getByLabel("Назначить исполнителя")).toHaveValue("c");
  expect(changes).toHaveLength(0);
  await panel.getByRole("button",{name:"Назначить",exact:true}).click();
  await expect.poll(()=>changes.length).toBe(1);
  expect(changes[0]).toMatchObject({orderId:"new",assignedTo:"c",expectedSlot:{assignedTo:null}});
  await expect(queue.locator("article")).toHaveCount(0);
  await expect(team.getByRole("button",{name:/Вера/})).toContainText("Выездов: 1");
 });
}

for(const width of [320,390,1440]){
 for(const staffing of [false,true])test("Plan monthly repeats, skip overlaps and retry only unfinished dates, staffing="+staffing+" at "+width,async({page})=>{
  await page.setViewportSize({width,height:860});
  let includeFuture=false,settled=false;
  const receipts=[];
  const sent=[];
  page.on("dialog",dialog=>dialog.accept());
  await page.route("**/*",route=>{
   const req=route.request(),url=new URL(req.url()),q=url.searchParams;
   if(req.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
   const json={ok:true};
   if(url.pathname==="/api/auth/me")Object.assign(json,{user:{id:"u",fullName:"Tester"},companies:[{companyId:"company",role:"manager",companyName:"Demo"}]});
   if(url.pathname==="/api/settings")Object.assign(json,{company:{name:"Demo"},settings:{
    rates:{regular:90,general:160,after:220},extras:{windows:350,fridge:700,oven:800,balcony:900,ironing:600,supplies:400},validDays:7
   }});
   if(url.pathname==="/api/customers")json.customers=[{id:"client",name:"Анна"}];
   if(url.pathname==="/api/orders"&&req.method()==="POST"){
    sent.push(req.postDataJSON());
    if(sent.length===2)return route.fulfill({status:503,json:{error:"unavailable"}});
    json.order={id:"saved-"+sent.length,status:staffing?"assigned":"new",assignedTo:req.postDataJSON().seriesWorker};
   }
   if(url.pathname==="/api/payments"){
    if(req.method()==="POST"){
     const {orderId,amount,paymentMethod}=req.postDataJSON();
     receipts.push({orderId,amount});
     settled=true;
     json.payment={id:"receipt",orderId,amount,paymentMethod};
    }else if(!settled)json.balances=[{orderId:"saved-1",balanceAmount:1500,customerName:"Анна"}];
   }
   if(url.pathname==="/api/orders"&&req.method()==="GET"){
    json.orders=[];
    if(q.has("seriesId")||q.has("recurring")){
     const seriesId=sent[0].idempotencyKey.split(":")[1];
     const base={seriesId,calculationId:"estimate",repeatType:"regular",repeatTotal:4500,repeatArea:50,customerId:"client",customerName:"Анна",priceAmount:4500,durationMinutes:90};
     json.orders=[{...base,id:"saved-1",scheduledAt:sent[0].scheduledAt,status:"completed",executorName:"Борис",balanceAmount:settled?0:1500,paidAmount:settled?4500:3000},
      {...base,id:"saved-3",scheduledAt:sent[1].scheduledAt,status:"cancelled",balanceAmount:4500}];
     if(q.has("recurring")||includeFuture)json.orders.push({...base,id:"future",scheduledAt:sent[1].scheduledAt+86400,status:"assigned",
      executorName:"Дарья",address:"Дом 1",notes:"Код двери",balanceAmount:4500});
    }
    if(q.has("seriesTimes")){
     const times=q.get("seriesTimes").split(",").map(Number);
     json.availability=times.map(scheduledAt=>({scheduledAt,userId:"worker-a",fullName:"Дарья"}));
     if(q.get("seriesTravel")==="30"&&q.get("seriesDuration")==="90")json.availability.push({scheduledAt:times[0],userId:"worker-b",fullName:"Борис"});
    }
    if(q.get("customerId")==="client"){
     json.orders=q.has("scheduledFrom")?
      [{customerId:"client",status:"assigned",scheduledAt:Number(q.get("scheduledFrom"))+86400+1800,durationMinutes:60}]:
      [{id:"prior",customerId:"client",customerName:"Анна",status:"completed",calculationId:"estimate",repeatType:"regular",repeatArea:50,repeatTotal:4500,priceAmount:4500,address:"Дом 1",durationMinutes:90,createdAt:1700000000}];
    }
   }
   return route.fulfill({json});
  });
  await page.goto("https://example.test");
  await expect(page.locator("#brandTitle")).toHaveText("Demo");
  if(await page.locator("#menuToggle").isVisible())await page.click("#menuToggle");
  await page.click("#customersTab");
  await page.locator("#customerList").getByRole("button",{name:"Заказы",exact:true}).click();
  await page.locator("#customerList").getByText("Повторить заказ").click();
  await expect(page.locator("#orderDuration")).toHaveValue("90");
  await page.fill("#orderScheduledAt","2032-01-31T10:00");
  await page.selectOption("#seriesMode","month");
  await page.click("#seriesPlan");
  const dates=page.locator("#seriesDates");
  await expect(dates.locator("input")).toHaveCount(4);
  await expect(dates.locator("input").first()).toBeDisabled();
  await expect(dates).toContainText("29 февраля");
  await expect(dates).toContainText("31 марта");
  await dates.locator("input").last().uncheck();
  await expect(page.locator("#seriesAmount")).toContainText(/9\s?000/);
  await expect(page.locator("#seriesMessage")).not.toHaveValue(/апреля/);
  expect(await page.locator("#seriesPanel").evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  if(staffing){
   await page.click("#seriesTeam summary");
   await page.selectOption("#seriesTravel","30");
   await page.click("#seriesLookup");
   await expect(page.locator("#seriesPeopleStatus")).toContainText("Свободны на все даты: 1");
   await expect(page.locator("#seriesAllWorker option")).toHaveCount(2);
   await page.selectOption("#seriesAllWorker","worker-a");
   await expect(page.locator("#seriesPeopleStatus")).toContainText("Назначено: 2 из 2");
   await page.locator("#seriesPeople select[data-time]").first().selectOption("worker-b");
   await expect(page.locator("#seriesAllWorker")).toHaveValue("mixed");
   await expect(page.locator("#seriesMessage")).not.toHaveValue(/Борис|Дарья/);
   expect(await page.locator("#seriesPanel").evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  }
  expect(sent).toHaveLength(0);
  await page.click("#seriesSave");
  await expect(page.locator("#seriesStatus")).toContainText("Подтверждено заказов: 1");
  await page.click("#seriesSave");
  await expect(page.locator("#seriesStatus")).toContainText("Подтверждено заказов: 2");
  expect(sent).toHaveLength(3);
  expect(sent[0]).toMatchObject({customerId:"client",seriesVisit:true,calculationId:"estimate",expectedAmount:4500,durationMinutes:90,address:"Дом 1"});
  expect(sent[0].idempotencyKey).not.toBe(sent[1].idempotencyKey);
  expect(sent[1]).toEqual(sent[2]);
  if(staffing){
   expect(sent[0]).toMatchObject({seriesWorker:"worker-b",seriesTravel:30});
   expect(sent[1]).toMatchObject({seriesWorker:"worker-a",seriesTravel:30});
   await expect(dates).toContainText("Создан · Борис");
   await expect(dates).toContainText("Создан · Дарья");
  }else expect(sent[0].seriesWorker).toBeUndefined();
  expect(sent[0].idempotencyKey.split(":")[1]).toMatch(/^[a-f0-9]{32}$/);
  expect(sent[1].idempotencyKey.split(":")[1]).toBe(sent[0].idempotencyKey.split(":")[1]);
  await page.click("#savedSeries");
  await expect(page.locator("#seriesTotals")).toContainText(/Завершено: 1 · Отменено: 1 · К оплате без отменённых: 1\s?500/);
  await expect(page.locator("#seriesRows button")).toHaveCount(2);
  expect(await page.locator("#seriesOverview").evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await page.locator("#seriesRows button").first().click();
  await expect(page.locator("#visitDetails")).toContainText("Борис");
  await page.click("#visitClose");
  await page.click("#seriesClose");
  await page.selectOption("#recurringFilter","1");
  await page.locator("#ordersList").getByRole("button",{name:/Серия №/}).first().click();
  await expect(page.locator("#seriesRows button")).toHaveCount(2);
  await expect(page.locator("#seriesUpcoming")).toHaveText("Предстоящих выездов нет.");
  includeFuture=true;
  await page.click("#seriesReload");
  await expect(page.locator("#seriesTotals")).toContainText(/выполненные уборки: 1\s?500.*активные: 4\s?500/);
  await page.click("#seriesDebt summary");
  const debt=page.locator("#seriesDebt textarea");
  await expect(debt).toHaveValue(/Всего к оплате: 1\s?500/);
  await expect(debt).not.toHaveValue(/Борис|Дарья|Дом 1|Код двери|Анна|4\s?500|saved-1/);
  await page.evaluate(()=>Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>window.copied=text},configurable:true}));
  await page.click("#seriesDebt button");
  await expect(page.locator("#seriesDebt")).toContainText("Напоминание скопировано");
  expect(await page.evaluate(()=>window.copied)).toBe(await debt.inputValue());
  settled=true;
  await page.evaluate(()=>window.copied=null);
  await page.click("#seriesDebt button");
  await expect(page.locator("#seriesDebt")).toContainText("Данные изменились");
  await expect(debt).toBeHidden();
  expect(await page.evaluate(()=>window.copied)).toBeNull();
  await page.click("#seriesReload");
  await expect(page.locator("#seriesDebt")).toBeEmpty();
  await page.click("#clientSchedule summary");
  const message=page.locator("#clientSchedule textarea");
  await expect(message).toHaveValue(/1 апреля/);
  await expect(message).not.toHaveValue(/Дом 1|Дарья|Борис|Код двери|марта|февраля|4500/);
  const download=page.waitForEvent("download");
  await page.locator("#clientSchedule button").last().click();
  const file=readFileSync(await (await download).path(),"utf8");
  expect(file.match(/BEGIN:VEVENT/g)).toHaveLength(1);
  expect(file).not.toMatch(/LOCATION|Дарья|Борис|Код двери|Дом 1|company|future/);
  expect(await page.locator("#seriesOverview").evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await page.selectOption("#seriesFilter","cancelled");
  await expect(page.locator("#seriesRows button:visible")).toHaveCount(1);
  await page.locator("#seriesUpcoming > button").click();
  await expect(page.locator("#seriesFilter")).toHaveValue("all");
  await expect(page.locator("#visitDetails")).toContainText("Дарья");
  await page.click("#visitClose");
  await page.click("#seriesClose");
  await page.click("#resetOrderFilters");
  await expect(page.locator("#recurringFilter")).toHaveValue("");
  await page.selectOption("#seriesMode","7");
  await page.click("#seriesPlan");
  await expect(dates).toContainText("7 февраля");
  await page.fill("#orderDuration","75");
  await expect(dates).toBeEmpty();
  await page.selectOption("#seriesMode","");
  await expect(page.locator("#createOrder")).toBeVisible();
  await page.selectOption("#recurringFilter","1");
  await page.locator("#ordersList").getByRole("button",{name:/Серия №/}).first().click();
  await page.selectOption("#extendInterval","7");
  await page.click("#extendSeries");
  await expect(page.locator("#orderSourceNote")).toContainText("Продление серии");
  await expect(page.locator("#orderScheduledAt")).toHaveValue("2032-04-08T10:00");
  await expect(page.locator("#orderDuration")).toHaveValue("90");
  await expect(page.locator("#orderAddress")).toHaveValue("Дом 1");
  await expect(page.locator("#orderNotes")).toHaveValue("");
  await expect(dates.locator("input").first()).toBeDisabled();
  expect(sent).toHaveLength(3);
  await page.fill("#orderScheduledAt","2032-03-10T10:00");
  await page.click("#seriesPlan");
  await expect(page.locator("#seriesStatus")).toContainText("после последней уборки");
  await page.fill("#orderScheduledAt","2032-04-08T10:00");
  await page.fill("#seriesCount","2");
  await page.click("#seriesPlan");
  await expect(dates.locator("input")).toHaveCount(2);
  await page.click("#seriesSave");
  await expect(page.locator("#seriesStatus")).toContainText("Подтверждено заказов: 1");
  expect(sent).toHaveLength(4);
  expect(sent[3].idempotencyKey.split(":")[1]).toBe(sent[0].idempotencyKey.split(":")[1]);
  expect(sent[3]).toMatchObject({extendFrom:"future",customerId:"client",calculationId:"estimate",notes:"",expectedAmount:4500});
  expect(sent[3].seriesWorker).toBeUndefined();
  settled=false;
  await page.click("#savedSeries");
  await page.selectOption("#seriesFilter","due");
  const visible=page.locator("#seriesRows button:visible");
  await expect(visible).toHaveCount(1);
  await expect(visible).toContainText("Борис");
  await page.click("#seriesReload");
  await expect(page.locator("#seriesFilter")).toHaveValue("due");
  await visible.click();
  await page.locator("#visitDetails").getByRole("button",{name:"К оплате",exact:true}).click();
  await expect(page.locator("#paymentAmount")).toHaveValue("1500");
  await page.click("#recordPayment");
  await expect(page.locator("#paymentStatus")).toContainText("Оплата записана");
  await page.click("#paymentBack");
  await expect(page.locator("#seriesFilter")).toHaveValue("due");
  await expect(page.locator("#seriesTools")).toContainText("без задолженности");
  await expect(page.locator("#seriesTotals")).toContainText(/Оплата записана.*1\s?500/);
  await expect(visible).toHaveCount(0);
  await page.selectOption("#seriesFilter","paid");
  await expect(visible).toContainText("Борис");
  expect(receipts).toEqual([{orderId:"saved-1",amount:1500}]);
 });
}
