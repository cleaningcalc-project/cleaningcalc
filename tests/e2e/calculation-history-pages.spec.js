import {test, expect} from "@playwright/test";
import {readFileSync} from "node:fs";

const html=readFileSync(new URL("../../index.html",import.meta.url),"utf8");
for(const width of [320,390,1440]){
 test("Filter older calculations and restore parameters at "+width,async({page})=>{
  const origin="https://example.test";
  let retries=0;
  const record={id:"new",client:"Мария",area:72,rooms:3,bathrooms:1,totalAmount:8000,cleaningType:"regular",createdAt:1700000000};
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
   if(path==="/api/calculations"){
    const cursor=new URL(req.url()).searchParams.get("cursor");
    if(!cursor){json.calculations=[record];json.nextCursor="1700000000:new";}
    else if(cursor==="1700000000:new"){
     if(!retries++)return route.fulfill({status:503,json:{error:"unavailable"}});
     json.calculations=[{...record,id:"old",cleaningType:"general",client:"Семён",phone:"+7 (999) 123-45-67",city:"Сертолово",area:88}];
    }
   }
   return route.fulfill({json});
  });
  await page.goto(origin);
  await expect(page.locator("#brandTitle")).toHaveText("Demo");
  if(await page.locator("#menuToggle").isVisible())await page.locator("#menuToggle").click();
  await page.locator('button[data-page="history"]').click({timeout:5000});
  const search=page.locator("#calcSearch"),kind=page.locator("#calcType"),more=page.locator("#calcMore");
  const rows=page.locator("#historyList .record");
  await expect(rows).toContainText("Мария");
  await search.fill("семен");
  await kind.selectOption("general");
  await expect(rows).toHaveCount(0);
  await more.click();
  await expect(page.locator("#calcError")).toContainText("Повторите");
  await more.click();
  await expect(rows).toContainText("Семён");
  await expect(more).toBeHidden();
  await expect(kind).toHaveValue("general");
  await expect(search).toHaveValue("семен");
  await page.locator("#calcReset").click();
  await expect(rows).toHaveCount(2);
  for(const query of ["999123","сертолово"]){
   await search.fill(query);
   await expect(rows).toHaveCount(1);
  }
  await rows.getByRole("button",{name:"Повторить",exact:true}).click();
  await expect(page.locator("#area")).toHaveValue("88");
  await expect(page.locator("#client")).toHaveValue("Семён");
 });
}
