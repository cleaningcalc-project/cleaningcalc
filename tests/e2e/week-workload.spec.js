import {test, expect} from "@playwright/test";
import {readFileSync} from "node:fs";

const html=readFileSync(new URL("../../index.html",import.meta.url),"utf8");
for(const width of [320,390,1440]){
 test("Weekly workload filters at "+width,async({page})=>{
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
   if(path==="/api/orders"){
    const start=Number(new URL(req.url()).searchParams.get("scheduledFrom"));
    json.orders=start?[
     {id:"1",address:"Лесная 7",notes:"SECRET",priceAmount:54321,customerPhone:"79000000000",scheduledAt:start+36000,assignedTo:"a",executorName:"Ирина",durationMinutes:90,status:"assigned"},
     {id:"2",address:"Отменённый адрес",scheduledAt:start+38000,assignedTo:"a",executorName:"Ирина",durationMinutes:60,status:"cancelled"},
     {id:"3",address:"Садовая 2",scheduledAt:start+128400,status:"new"}
    ]:[];
   }
   return route.fulfill({json});
  });
  await page.goto(origin);
  await expect(page.locator("#brandTitle")).toHaveText("Demo");
  if(await page.locator("#menuToggle").isVisible())await page.locator("#menuToggle").click();
  await page.locator("#ordersTab").click();
  const worker=page.locator("#weekWorker"),summary=page.locator("#weekLoad"),visits=page.locator("#ordersCalendar .visit");
  await expect(visits).toHaveCount(3);
  await expect(summary).toContainText("1 ч 30 мин");
  await expect(summary).toContainText("Без длительности: 1");
  await worker.selectOption({label:"Ирина"});
  await expect(visits).toHaveCount(2);
  await expect(summary).not.toContainText("Без длительности");
  await page.evaluate(()=>{window.print=()=>{window.printed=true;};});
  const print=page.locator("#printWeek"),sheet=page.locator("#dispatchSheet");
  await print.click();
  expect(await page.evaluate(()=>window.printed)).toBe(true);
  await page.emulateMedia({media:"print"});
  await expect(sheet).toBeVisible();
  await expect(page.locator("#calculator")).toBeHidden();
  await expect(sheet.locator("article")).toHaveCount(1);
  await expect(sheet).toContainText("Лесная 7");
  await expect(sheet).toContainText("10:00 – 11:30");
  await expect(sheet).not.toContainText(/SECRET|54321|79000000000|Отменённый адрес|Садовая 2/);
  await page.evaluate(()=>window.dispatchEvent(new Event("afterprint")));
  await expect(sheet).toBeEmpty();
  await page.emulateMedia({media:"screen"});
  await worker.selectOption({label:"Без исполнителя"});
  await expect(visits).toHaveCount(1);
  await expect(summary).not.toContainText("По плану");
  await print.click();
  await expect(sheet).toContainText("Садовая 2");
  await expect(sheet).not.toContainText("Лесная 7");
  await page.evaluate(()=>window.dispatchEvent(new Event("afterprint")));
  const day=page.locator("#dispatchDay");
  await day.selectOption("0");
  await expect(visits).toHaveCount(0);
  await expect(print).toBeDisabled();
  await expect(page.locator("#ordersCalendar>div")).toHaveCount(1);
  await day.selectOption("1");
  await expect(summary).toContainText("Без исполнителя: 1");
  await expect(print).toHaveText("Распечатать план дня");
  await expect(day.locator("option").nth(2)).toContainText("· 1");
  await worker.selectOption("");
  await expect(visits).toHaveCount(1);
  await print.click();
  await expect(sheet).toContainText("Садовая 2");
  await expect(sheet).not.toContainText("Лесная 7");
  await page.evaluate(()=>window.dispatchEvent(new Event("afterprint")));
  await worker.selectOption("unassigned");
  const label=await page.locator("#calendarWeekLabel").textContent();
  await page.locator("#calendarNext").click();
  await expect(worker).toBeVisible();
  await expect(page.locator("#calendarWeekLabel")).not.toHaveText(label);
  await expect(visits).toHaveCount(1);
  await expect(day).toHaveValue("1");
  await worker.selectOption("");
  await expect(visits).toHaveCount(1);
  await day.selectOption("");
  await expect(page.locator("#ordersCalendar>div")).toHaveCount(7);
  await expect(visits).toHaveCount(3);
 });
}
