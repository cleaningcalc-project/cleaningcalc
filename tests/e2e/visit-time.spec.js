import {test, expect} from "@playwright/test";
import {readFileSync} from "node:fs";

const html=readFileSync(new URL("../../index.html",import.meta.url),"utf8");
for(const width of [320,390,1440]){
 test("Cancel and confirm same-minute schedule warnings at "+width,async({page})=>{
  const origin="https://example.test";
  const writes=[];
  let listRequests=0,release;
  const delayed=new Promise(resolve=>{release=resolve;});
  const record={id:"first",customerName:"Мария",status:"new",priceAmount:8000,createdAt:1700000000};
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
    if(req.method()==="PATCH"){
     const body=req.postDataJSON();
     writes.push(body);
     if(!body.confirmSameMinute)return route.fulfill({status:409,json:{error:"same_minute_visit"}});
    }
    json.orders=[{...record,assignedTo:"worker",status:"assigned",scheduledAt:1900000000}];
    if(req.method()==="GET"&&!new URL(req.url()).searchParams.has("scheduledFrom")&&++listRequests===2){
     await delayed;
     json.orders.push({...record,id:"additional",customerName:"Обновление"});
    }
   }
   return route.fulfill({json});
  });
  await page.goto(origin);
  await expect(page.locator("#brandTitle")).toHaveText("Demo");
  await expect(page.locator("#ordersList .record")).toHaveCount(1);
  if(await page.locator("#menuToggle").isVisible())await page.locator("#menuToggle").click();
  await page.locator("#ordersTab").click();
  const card=page.locator("#ordersList .record").filter({hasText:"Мария"});
  const input=card.locator("input[type=datetime-local]");
  const button=card.getByRole("button",{name:"Сохранить время"});
  await input.fill("2030-03-10T12:30");
  const duration=card.getByLabel("Длительность, мин");
  const end=card.locator(".visitEndPreview");
  await expect(end).toBeHidden();
  await duration.fill("90");
  await expect(end).toHaveText("Окончание выезда в 14:00");
  await input.fill("2030-03-10T23:30");
  await expect(end).toContainText("01:00 (11");
  await input.fill("2030-03-10T12:30");
  await duration.fill("1441");
  await expect(end).toBeHidden();
  await button.click();
  expect(writes).toHaveLength(0);
  await duration.fill("90");
  const worker=card.getByLabel("Назначить исполнителя");
  await worker.selectOption("");
  for(const [action,warning] of [
   [card.getByRole("button",{name:"Изменить назначение"}),"длительность выезда"],
   [button,"выбор исполнителя"],
   [card.getByRole("button",{name:"В работе",exact:true}),"выбор исполнителя"]
  ]){
   let warningText="";
   page.once("dialog",async d=>{warningText=d.message();await d.dismiss();});
   await action.click();
   expect(warningText).toContain(warning);
   expect(writes).toHaveLength(0);
   await expect(action).toBeEnabled();
   await expect(duration).toHaveValue("90");
   await expect(input).toHaveValue("2030-03-10T12:30");
   await expect(worker).toHaveValue("");
  }
  await worker.selectOption("worker");
  let message="";
  page.once("dialog",async d=>{message=d.message();await d.dismiss();});
  await button.click();
  await expect(button).toBeEnabled();
  expect(message).toContain("другой выезд");
  expect(writes).toHaveLength(1);
  expect(writes[0].durationMinutes).toBe(90);
  expect(writes[0].expectedSlot).toEqual({assignedTo:"worker",scheduledAt:1900000000});
  release();
  await expect(page.locator("#ordersList")).toContainText("Обновление");
  await expect(duration).toHaveValue("90");
  await expect(end).toHaveText("Окончание выезда в 14:00");
  await expect(input).toHaveValue("2030-03-10T12:30");
  page.once("dialog",d=>d.accept());
  await button.click();
  await expect.poll(()=>writes.length).toBe(3);
  expect(writes[2]).toEqual({...writes[1],confirmSameMinute:true});
 });
}
