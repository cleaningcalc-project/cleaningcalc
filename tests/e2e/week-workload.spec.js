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
     {id:"1",scheduledAt:start+36000,assignedTo:"a",executorName:"Ирина",durationMinutes:90,status:"assigned"},
     {id:"2",scheduledAt:start+38000,assignedTo:"a",executorName:"Ирина",durationMinutes:60,status:"cancelled"},
     {id:"3",scheduledAt:start+42000,status:"new"}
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
  await worker.selectOption({label:"Без исполнителя"});
  await expect(visits).toHaveCount(1);
  await expect(summary).not.toContainText("По плану");
  const label=await page.locator("#calendarWeekLabel").textContent();
  await page.locator("#calendarNext").click();
  await expect(worker).toBeVisible();
  await expect(page.locator("#calendarWeekLabel")).not.toHaveText(label);
  await expect(visits).toHaveCount(1);
  await worker.selectOption("");
  await expect(visits).toHaveCount(3);
 });
}
