import {test, expect} from "@playwright/test";
import {readFileSync} from "node:fs";

const html=readFileSync(new URL("../../index.html",import.meta.url),"utf8");
for(const width of [320,390,1440]){
 test("Create order with initial duration at "+width,async({page})=>{
  const writes=[];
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
   if(path==="/api/calculations")Object.assign(json,{calculation:{id:"calc"},calculations:[]});
   if(path==="/api/orders"){
    json.orders=[];
    if(req.method()==="POST"){
     writes.push(req.postDataJSON());
     json.order={id:"new-order"};
    }
   }
   return route.fulfill({json});
  });
  await page.goto(origin);
  await expect(page.locator("#brandTitle")).toHaveText("Demo");
  if(await page.locator("#menuToggle").isVisible())await page.locator("#menuToggle").click();
  await page.locator("#ordersTab").click();
  await page.locator("#orderAddress").fill("Тестовая улица, 1");
  const duration=page.locator("#orderDuration");
  const preview=page.locator("#orderEndPreview");
  const submit=page.locator("#createOrder");
  await page.locator("#orderScheduledAt").fill("2030-03-10T23:30");
  for(const [minutes,clock] of [["1","23:31"],["1440","23:30"],["90","01:00"]]){
   await duration.fill(minutes);
   await expect(preview).toContainText(clock);
  }
  for(const invalid of ["0","1441","1.5"]){
   await duration.fill(invalid);
   if(await submit.isEnabled())await submit.click();
   expect(writes).toHaveLength(0);
  }
  await duration.fill("90");
  await expect(preview).toContainText("01:00");
  await submit.click();
  await expect(page.locator("#orderCreateStatus")).toContainText("Заказ создан");
  expect(writes).toHaveLength(1);
  expect(writes[0].durationMinutes).toBe(90);
  expect(writes[0].scheduledAt).toBeGreaterThan(0);
 });
}
