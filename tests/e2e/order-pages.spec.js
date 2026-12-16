import {test, expect} from "@playwright/test";
import {readFileSync} from "node:fs";

const html=readFileSync(new URL("../../index.html",import.meta.url),"utf8");
for(const width of [320,390,1440]){
 test("Load a complete week and retry a filtered order page at "+width,async({page})=>{
  const origin="https://example.test";
  let retries=0;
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
   if(path==="/api/orders"){
    const q=new URL(req.url()).searchParams;
    if(q.has("scheduledFrom")){
     const scheduledAt=Number(q.get("scheduledFrom"))+3600;
     if(!q.has("cursor")){json.orders=[{...record,scheduledAt}];json.nextCursor="week";}
     else if(q.get("cursor")==="week")json.orders=[{...record,id:"extra",customerName:"Второй выезд",scheduledAt}];
    }else if(!q.has("cursor")){json.orders=[record];json.nextCursor="list";}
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
  await search.fill("антон");
  await expect(page.locator("#ordersList .record:visible")).toHaveCount(0);
  await more.click();
  await expect(page.locator("#ordersMoreNotice")).toContainText("Повторите");
  await more.click();
  await expect(page.locator("#ordersList .record:visible")).toContainText("Антон");
  await expect(more).toBeHidden();
  await page.locator("#calendarNext").click();
  await expect(page.locator("#ordersCalendar")).toContainText("Второй выезд");
  await expect(search).toHaveValue("антон");
  await expect(page.locator("#ordersList .record")).toHaveCount(2);
 });
}
