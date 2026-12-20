import {test, expect} from "@playwright/test";
import {readFileSync} from "node:fs";

const html=readFileSync(new URL("../../index.html",import.meta.url),"utf8");
for(const width of [320,390,1440]){
 test("Delayed subscription preserves catalog and events at "+width,async({page})=>{
  let release;
  const pending=new Promise(resolve=>{release=resolve;});
  const origin="https://example.test";
  await page.setViewportSize({width,height:820});
  await page.route("**/*",async route=>{
   const req=route.request(), path=new URL(req.url()).pathname;
   if(req.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
   let json={ok:true};
   if(path==="/api/auth/me")Object.assign(json,{user:{fullName:"Tester"},companies:[{companyId:"company",role:"owner",companyName:"Demo"}]});
   if(path==="/api/settings")Object.assign(json,{company:{name:"Demo"},settings:{
    rates:{regular:90,general:160,after:220},
    extras:{windows:350,fridge:700,oven:800,balcony:900,ironing:600,supplies:400},validDays:7
   }});
   if(path==="/api/orders")json.orders=[];
   if(path==="/api/subscription/plans")json.plans=[{code:"plus",displayName:"Пакет Плюс",features:[],maxActiveSeats:4,maxOrdersPerPeriod:10},{code:"large",displayName:"Бизнес",maxActiveSeats:null,maxOrdersPerPeriod:null}];
   if(path==="/api/subscription/events")json.events=[];
   if(path==="/api/subscription"){
    await pending;
    json.subscription={planName:"Старт",planCode:"start",status:"active",maxActiveSeats:5,maxOrdersPerPeriod:10};
    json.usage={seatsReserved:3,activeSeats:2,pendingInvitations:1,ordersInPeriod:10};
   }
   return route.fulfill({json});
  });
  const overview=page.locator("#billingOverview");
  const catalog=page.locator("#billingCatalog");
  const events=page.locator("#billingEvents");
  try{
   await page.goto(origin+"/?page=cabinet",{waitUntil:"domcontentloaded"});
   await expect(catalog).toContainText("Пакет Плюс");
   await expect(events).toContainText("История подписки");
  }finally{release();}
  await expect(overview).toContainText("Осталось мест: 2");
  await expect(overview).toContainText("Лимит заказов исчерпан");
  await expect(catalog).toContainText("Пакет Плюс");
  await expect(events).toContainText("История подписки");
  const capacity=catalog.locator(".planCapacity");
  await expect(capacity.first()).toContainText("Места: в запасе 1");
  await expect(capacity.first()).toContainText("Заказы: без запаса");
  const seats=catalog.getByLabel("Мест в команде");
  await seats.fill("6");
  await expect(capacity.first()).toContainText("Места: не хватает 2");
  await expect(capacity.last()).toContainText("Заказы: без ограничений");
  await seats.fill("-1");
  await expect(capacity.first()).toContainText("Для сравнения");
  await catalog.getByText("Вернуть данные компании").click();
  await expect(seats).toHaveValue("3");
  await expect(capacity.first()).toContainText("Лимитов хватает");
 });
}

for(const preview of [true,false]){
 test("Empty catalog examples limited to Preview: "+preview,async({page})=>{
  const width=320;
  const origin=preview?"https://integration-saas-release-can.cleaningcalc.pages.dev":"https://example.test";
  await page.setViewportSize({width,height:820});
  await page.route("**/*",async route=>{
   const req=route.request(), path=new URL(req.url()).pathname;
   if(req.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
   let json={ok:true};
   if(path==="/api/auth/me")Object.assign(json,{user:{fullName:"Tester"},companies:[{companyId:"company",role:"owner",companyName:"Demo"}]});
   if(path==="/api/settings")Object.assign(json,{company:{name:"Demo"},settings:{
    rates:{regular:90,general:160,after:220},
    extras:{windows:350,fridge:700,oven:800,balcony:900,ironing:600,supplies:400},validDays:7
   }});
   if(path==="/api/orders")json.orders=[];
   if(path==="/api/subscription/plans")json.plans=[];
   if(path==="/api/subscription/events")json.events=[];
   if(path==="/api/subscription"){
    json.legacy=true;
    json.subscription={planName:"Старт",planCode:"start",status:"active",maxActiveSeats:5,maxOrdersPerPeriod:10};
    json.usage={seatsReserved:3,activeSeats:2,pendingInvitations:1,ordersInPeriod:10};
   }
   return route.fulfill({json});
  });

  await page.goto(origin+"/?page=cabinet");
  const box=page.locator("#billingCatalog");
  await expect(box).toBeVisible();
  await expect(box).toContainText("пока не опубликованы");
  await expect(box.locator(".planCapacity")).toHaveCount(preview?3:0);
  if(!preview)return;
  await expect(box.getByLabel("Заказов за период")).toHaveValue("");
  await box.getByText("5 мест · 100 заказов").click();
  await expect(box).toContainText("нагрузки — «Команда»");
  await box.getByLabel("Заказов за период").fill("501");
  await expect(box).toContainText("превышает лимиты");
  await box.getByText("Вернуть данные компании").click();
  await expect(box.getByLabel("Мест в команде")).toHaveValue("3");
  await expect(box.getByLabel("Заказов за период")).toHaveValue("");
  await expect(box.getByText("Рассчитать за месяц")).toHaveCount(0);
 });
}

for(const width of [320,1440]){
 test("Sandbox owner verifies returned payment without a second checkout at "+width,async({page})=>{
  const origin="https://example.test",id="ad572775-4015-46ac-b28b-13644f2dc271";
  const actions=[];
  await page.setViewportSize({width,height:820});
  await page.route("**/*",route=>{
   const req=route.request(),path=new URL(req.url()).pathname;
   if(req.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
   const json={ok:true};
   if(path==="/api/auth/me")Object.assign(json,{user:{fullName:"Tester"},companies:[{companyId:"company",role:"owner",companyName:"Demo"}]});
   if(path==="/api/settings")Object.assign(json,{company:{name:"Demo"},settings:{
    rates:{regular:90,general:160,after:220},extras:{windows:350,fridge:700,oven:800,balcony:900,ironing:600,supplies:400},validDays:7
   }});
   const quote={planName:"Демо",planCode:"demo",interval:"monthly",amountRub:100};
   if(path==="/api/subscription/plans")Object.assign(json,{testCheckout:true,plans:[{code:"demo",displayName:"Демо",priceMonthlyRub:100}]});
   if(path==="/api/subscription/quote")json.quote=quote;
   if(path==="/api/subscription/test-checkout"){
    const input=req.postDataJSON();
    actions.push(input.action);
    json.checkout=input.action==="latest"?null:{...quote,id,state:input.action==="status"&&input.id===id?"succeeded":"pending",confirmationUrl:"https://yoomoney.ru/demo"};
   }
   if(path==="/api/subscription")Object.assign(json,{legacy:true,usage:{activeSeats:1,pendingInvitations:0,seatsReserved:1}});
   return route.fulfill({json});
  });
  const catalog=page.locator("#billingCatalog");
  await page.goto(origin+"/?page=cabinet");
  await expect(catalog).toContainText("Тестовый магазин");
  await catalog.getByText("Рассчитать за месяц").click();
  await catalog.getByText("Создать тестовый платёж").click();
  await expect(catalog.getByRole("link")).toHaveAttribute("href","https://yoomoney.ru/demo");
  await page.goto(origin+"/?page=cabinet&companyId=company&testCheckout="+id);
  await expect(catalog).toContainText("Тестовый платёж подтверждён");
  await expect(catalog.getByRole("link")).toHaveCount(0);
  expect(actions).toEqual(["latest","start","status"]);
 });
}
