import {test, expect} from "@playwright/test";
import {readFileSync} from "node:fs";

const html=readFileSync(new URL("../../index.html",import.meta.url),"utf8");
for(const width of [320,390,1440]){
 test("Independent customer drafts at "+width,async({page})=>{
  const customers=[{id:"a",name:"Анна"},{id:"b",name:"Борис"}];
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
   if(path==="/api/customers"){
    if(req.method()==="PUT")customers[1].name=req.postDataJSON().name;
    json.customers=customers;
   }
   if(path==="/api/orders")json.orders=[];
   return route.fulfill({json});
  });
  await page.goto(origin);
  await expect(page.locator("#brandTitle")).toHaveText("Demo");
  if(await page.locator("#menuToggle").isVisible())await page.locator("#menuToggle").click();
  await page.locator("#customersTab").click();
  const rows=page.locator("#customerList .record"),a=rows.first(),b=rows.nth(1);
  await a.getByText("Изменить",{exact:true}).click();
  const draft=a.locator("textarea");
  await draft.fill("Ключи у консьержа");
  await b.getByText("Изменить",{exact:true}).click();
  await b.getByText("Отмена",{exact:true}).click();
  await expect(draft).toHaveValue("Ключи у консьержа");
  await b.getByText("Изменить",{exact:true}).click();
  await b.locator("input[name=name]").fill("Борис Иванов");
  await b.getByText("Сохранить",{exact:true}).click();
  await expect(b.locator("strong")).toHaveText("Борис Иванов");
  await expect(draft).toHaveValue("Ключи у консьержа");
 });
}
