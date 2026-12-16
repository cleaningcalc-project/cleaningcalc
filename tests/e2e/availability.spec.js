import {test, expect} from "@playwright/test";
import {readFileSync} from "node:fs";

const html=readFileSync(new URL("../../index.html",import.meta.url),"utf8");
for(const width of [320,390,1440]){
 test("Find available workers at "+width,async({page})=>{
  let writes=0;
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
   if(path==="/api/orders/assignees")json.executors=["Анна","Борис","Вера"].map((fullName,i)=>({userId:String(i+1),fullName}));
   if(path==="/api/orders"){
    if(req.method()==="PATCH")writes++;
    const params=new URL(req.url()).searchParams;
    const start=Date.UTC(2030,2,10,0,30)/1000;
    const base={id:"target",customerName:"Мария",status:"new",scheduledAt:start,durationMinutes:90,priceAmount:1000,createdAt:start};
    json.orders=[base];
    if(params.has("scheduledFrom")){
     json.orders=[];
     if(Number(params.get("scheduledFrom"))===start-86400){
      const other={...base,status:"assigned"};
      if(!params.has("cursor")){
       json.orders=[{...other,id:"prev",assignedTo:"1",scheduledAt:start-5400},{...other,id:"unknown",assignedTo:"3",scheduledAt:start-60,durationMinutes:null}];
       json.nextCursor="page2";
      }else json.orders=[{...other,id:"night",assignedTo:"2",scheduledAt:start-3600},{...other,id:"cancel",assignedTo:"1",status:"cancelled"}];
     }
    }
   }
   return route.fulfill({json});
  });
  await page.goto(origin);
  await expect(page.locator("#brandTitle")).toHaveText("Demo");
  if(await page.locator("#menuToggle").isVisible())await page.locator("#menuToggle").click();
  await page.locator("#ordersTab").click();
  const card=page.locator("#ordersList .record");
  const lookup=card.getByRole("button",{name:"Кто свободен?"});
  const result=card.locator(".workerAvailability");
  await lookup.click();
  await expect(result).toContainText("1 из 3");
  await expect(result).toContainText("Заняты: Борис");
  await expect(result).toContainText("предыдущего выезда: Вера");
  await result.getByRole("button",{name:"Выбрать · Анна"}).click();
  await expect(card.getByLabel("Назначить исполнителя")).toHaveValue("1");
  await card.locator(".visitDuration").fill("60");
  await lookup.click();
  await expect(result).toContainText("Сначала сохраните");
  expect(writes).toBe(0);
 });
}
