import {test,expect} from "@playwright/test";
import {readFileSync} from "node:fs";
const html=readFileSync(new URL("../../index.html",import.meta.url),"utf8");

test("Owner controls lead mail and exports trial reminders without payment",async({page})=>{
 await page.setViewportSize({width:393,height:844});
 const writes=[];
 let enabled=false;
 const end=Math.floor(Date.now()/1000)+864000;
 await page.route("**/*",route=>{
  const req=route.request(),path=new URL(req.url()).pathname;
  if(req.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
  if(req.method()!=="GET")writes.push(path);
  let json={ok:true,orders:[],calculations:[],customers:[],executors:[],members:[],invitations:[]};
  if(path==="/api/auth/me")json={user:{id:"u"},companies:[{companyId:"a",role:"owner",companyName:"Demo"}]};
  if(path==="/api/settings")json={company:{name:"Demo"},settings:{
   rates:{regular:90,general:160,after:220},extras:{windows:350,fridge:700,oven:800,balcony:900,ironing:600,supplies:400}
  }};
  if(path==="/api/lead-mail"){
   if(req.method()==="PUT")enabled=req.postDataJSON().enabled;
   json={enabled,ready:true};
  }
  if(path==="/api/subscription")json={subscription:{status:"trialing",trialEndsAt:end,planName:"Demo",planCode:"demo"},
    usage:{seatsReserved:1,activeSeats:1,pendingInvitations:0,ordersInPeriod:0}};
  return route.fulfill({json});
 });
 await page.goto("https://example.test/?page=cabinet");
 await page.getByRole("button",{name:"Включить письма"}).click();
 await expect(page.locator("#mailStatus")).toHaveText("Письма включены.");
 await page.getByRole("button",{name:"Отключить письма"}).click();
 await expect(page.locator("#mailStatus")).toHaveText("Письма отключены.");
 const reminder=page.getByRole("link",{name:/Напоминание в календарь/});
 await expect(reminder).toBeVisible();
 const ics=decodeURIComponent(await reminder.getAttribute("href"));
 expect(ics).toContain("DTSTART:"+new Date((end-259200)*1000).toISOString().replace(/[-:]/g,"").slice(0,15)+"Z");
 expect(ics).toContain("BEGIN:VALARM");
 expect(writes).toEqual(["/api/lead-mail","/api/lead-mail"]);
 await page.goto("https://example.test/?page=customers&companyId=a");
 await expect(page.locator("#customers")).toBeVisible();
});
test("Lead name and phone search normalizes Russian numbers, resets and fits narrow screens",async({page})=>{
 const filters=[],submitted=[],shares=[];
 let duration=60;
 await page.route("**/*",route=>{
  const req=route.request(),url=new URL(req.url()),path=url.pathname;
  if(req.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
  let json={ok:true,orders:[],calculations:[],customers:[],executors:[],members:[],invitations:[]};
  if(path==="/api/auth/me")json={user:{id:"u"},companies:[{companyId:"a",role:"owner",companyName:"Demo"}]};
  if(path==="/api/settings")json={company:{name:"Demo"},settings:{rates:{regular:90,general:160,after:220},extras:{windows:350}}};
  if(path==="/api/customers"&&req.headers()["x-customer-search"]===encodeURIComponent("алена")&&!url.searchParams.has("q")){
   json=url.searchParams.get("cursor")==="1000:a"?{customers:[{id:"b",name:"Алёна Б"}]}:
    {customers:[{id:"a",name:"Алёна А"}],nextCursor:"1000:a"};
  }
  if(path==="/api/orders"&&url.searchParams.get("customerId")==="a"){
   const older=url.searchParams.get("cursor")==="customer:200:a";
   json={orders:[{id:older?"old":"new",customerId:"a",createdAt:older?100:200,status:"completed",
    calculationId:"saved",repeatType:"general",repeatArea:50,repeatTotal:5000,customerName:"Алёна А",
    durationMinutes:120,scheduledAt:1800000000,notes:"Не копировать",address:older?"Второй адрес":"Первый адрес",priceAmount:5000,paidAmount:4000,balanceAmount:1000}],
    nextCursor:older?null:"customer:200:a"};
  }
  if(path==="/api/calculations"&&req.method()==="POST"){
   const body=req.postDataJSON();
   if(body.repeatOrderId==="new")json=body.repeatAction==="preview"?
    {preview:{totalAmount:6000,baseAmount:5400,extrasAmount:600,adjustmentAmount:0}}:
    body.expectedTotal===6000?{calculation:{id:"repriced",customerId:"a",totalAmount:6000}}:{};
  }
  if(path==="/api/quotes/share"){
   shares.push(req.postDataJSON());
   json={url:"/quote.html?t=sample"+shares.length,expiresAt:1900000000};
  }
  if(path==="/api/orders"&&req.method()==="POST"){
   submitted.push(req.postDataJSON());json={ok:true,order:{id:"repeat"}};
  }
  if(path==="/api/orders"&&req.method()==="PATCH"){
   const patch=req.postDataJSON();
   if(patch.orderId==="linked")duration=patch.durationMinutes;
  }
  if(path==="/api/orders"&&url.searchParams.get("orderId")==="linked"){
   json={orders:[{id:"linked",customerName:"Тест",address:"Дом 17",status:"new",priceAmount:4500,
    balanceAmount:3500,paidAmount:1000,paymentStatus:"partial",durationMinutes:duration}]};
  }
  if(path==="/api/leads"){
   if(!url.searchParams.has("summary"))filters.push([req.headers()["x-lead-phone"]||"",url.search,req.headers()["x-lead-name"]||""]);
   json={enabled:true,pending:1,latest:1,leads:[{id:1,orderId:url.searchParams.get("handled")==="1"?"linked":null,name:"Тест",phone:"+79001234567",amount:4500,
    createdAt:1797500000,details:{type:"regular",area:50,rooms:1,baths:1,extraKeys:[]}}]};
  }
  return route.fulfill({json});
 });
 await page.goto("https://example.test/?page=customers&companyId=a");
 await expect(page.locator("#leadRows .record")).toBeVisible();
 for(const width of [320,375,390,768,1280]){
  await page.setViewportSize({width,height:844});
  expect(await page.locator("#leadInbox").evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
 }
 await page.setViewportSize({width:390,height:844});
 for(const value of ["+7 (900) 123-45-67","8 900 123 45 67"]){
  const count=filters.length;
  await page.fill("#leadPhone",value);
  await page.click("#leadSearch [type=submit]");
  await expect.poll(()=>filters.length).toBeGreaterThan(count);
  await expect(page.locator("#leadRows .record")).toBeVisible();
  expect(filters.at(-1)[0]).toBe("9001234567");
  expect(filters.at(-1)[1]).not.toContain("9001234567");
 }
 await page.check("#handledLeads");
 await page.getByRole("button",{name:"Открыть заказ",exact:true}).click();
 const panel=page.locator(".linkedOrder");
 await expect(panel).toContainText("Дом 17");
 await expect(panel).toContainText("Частично оплачен");
 await page.setViewportSize({width:320,height:844});
 expect(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
 await panel.locator(".visitDuration").fill("90");
 await panel.getByText("Сохранить время").click();
 await expect(panel).toContainText("90 мин");
 await page.getByText("Свернуть заказ").click();
 await expect(panel).toBeHidden();
 await expect(page.locator("#leadPhone")).toHaveValue("8 900 123 45 67");
 await page.click("#leadSearch [type=reset]");
 await expect.poll(()=>filters.at(-1)[0]).toBe("");
 await expect(page.locator("#leadPhone")).toHaveValue("");
 await page.fill("#leadPhone","ТеСт");
 await page.press("#leadPhone","Enter");
 await expect(page.locator("#leadState")).toContainText("По имени «ТеСт»");
 expect(filters.at(-1)[2]).toBe(encodeURIComponent("ТеСт"));
 expect(filters.at(-1)[1]).not.toContain(encodeURIComponent("ТеСт"));
 await page.uncheck("#handledLeads");
 await expect(page.locator("#leadState")).toContainText("По имени «ТеСт»");
 expect(filters.at(-1)[2]).toBe(encodeURIComponent("ТеСт"));
 await page.click("#leadSearch [type=reset]");
 await expect.poll(()=>filters.at(-1)[2]).toBe("");
 await page.fill("#customerSearch","алена");
 await expect(page.locator("#customerList")).toContainText("Алёна А");
 await page.click("#customerMore");
 await expect(page.locator("#customerList .customer-summary strong")).toHaveText(["Алёна А","Алёна Б"]);
 await expect(page.locator("#customerMore")).toBeHidden();
 const first=page.locator("#customerList>.record").first();
 await first.getByRole("button",{name:"Заказы",exact:true}).click();
 const history=first.locator(".customer-orders");
 await expect(history).toContainText("Первый адрес");
 await expect(history).toContainText("Остаток");
 await history.getByRole("button",{name:"Показать ещё заказы"}).click();
 await expect(history.locator("article")).toHaveCount(2);
 await expect(history).toContainText("Второй адрес");
 expect(await history.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
 await first.getByText("Скрыть заказы").click();
 await expect(history).toBeHidden();
 await expect(page.locator("#customerSearch")).toHaveValue("алена");
 await page.fill("#customerSearch","нет совпадений");
 await expect(page.locator("#customerList")).toContainText("Клиенты не найдены");
 await page.fill("#customerSearch","алена");
 await first.getByRole("button",{name:"Заказы",exact:true}).click();
 await history.getByText("Повторить заказ").click();
 await expect(page.locator("#orderSourceNote")).toContainText("Цена по прежней смете");
 await expect(page.locator("#orderAddress")).toHaveValue("Первый адрес");
 await expect(page.locator("#orderDuration")).toHaveValue("120");
 await expect(page.locator("#orderScheduledAt")).toHaveValue("");
 await expect(page.locator("#orderNotes")).toHaveValue("");
 expect(submitted).toHaveLength(0);
 await page.fill("#orderAddress","Новый адрес");
 await page.click("#compareRepeat");
 await expect(page.locator("#repeatComparison")).toContainText("дороже на");
 await expect(page.locator("#orderSourceNote")).toContainText("Цена по прежней смете");
 expect(shares).toHaveLength(0);
 await page.click("#repeatShare");
 await expect(page.locator("#quoteMessage")).toHaveValue(/5\s*000/);
 expect(shares).toEqual([{companyId:"a",calculationId:"saved"}]);
 await page.click("#quoteClose");
 await page.click("#applyRepeat");
 await expect(page.locator("#orderSourceNote")).toContainText("Новая смета");
 await expect(page.locator("#orderAddress")).toHaveValue("Новый адрес");
 expect(submitted).toHaveLength(0);
 await page.click("#menuToggle");
 await page.click("#customersTab");
 await first.getByRole("button",{name:"Заказы",exact:true}).click();
 await history.getByText("Повторить заказ").click();
 await expect(page.locator("#orderSourceNote")).toContainText("Новая смета");
 await expect(page.locator("#orderAddress")).toHaveValue("Новый адрес");
 await expect(page.locator("#repeatShare")).toHaveText(/6\s*000/);
 await page.click("#repeatShare");
 await expect(page.locator("#quoteAddress")).toHaveValue(/quote.html\?t=sample2/);
 await expect(page.locator("#quoteMessage")).toHaveValue(/6\s*000/);
 await expect(page.locator("#quoteMessage")).not.toHaveValue(/Новый адрес|Не копировать|5\s*000/);
 expect(shares[1]).toEqual({companyId:"a",calculationId:"repriced"});
 expect(submitted).toHaveLength(0);
 await page.click("#quoteClose");
 await page.click("#createOrder");
 await expect(page.locator("#orderCreateStatus")).toHaveText("Повторный заказ создан.");
 expect(submitted).toHaveLength(1);
 expect(submitted[0]).toMatchObject({customerId:"a",calculationId:"repriced",durationMinutes:120,
  scheduledAt:null,notes:"",address:"Новый адрес",checkActiveOrder:true});
 expect(submitted[0]).not.toHaveProperty("paidAmount");
});
