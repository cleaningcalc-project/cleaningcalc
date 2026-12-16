import {test, expect} from "@playwright/test";
import {readFileSync} from "node:fs";

const html=readFileSync(new URL("../../index.html",import.meta.url),"utf8");
for(const width of [320,390,1440]){
 test("Client reminder privacy and editing at "+width,async({page})=>{
  const origin="https://example.test";
  const writes=[];
  let userId="owner1",offset=0,shared=null;
  const record={id:"first",customerName:"Мария",status:"new",priceAmount:8000,createdAt:1700000000};
  await page.setViewportSize({width,height:820});
  await page.addInitScript(()=>{
   Object.defineProperty(navigator,'share',{value:async payload=>{window.shared=payload;}});
   Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{if(window.blocked)throw Error();window.copied=text;}}});
  });
  let earlyVisit;
  await page.route("**/*",async route=>{
   const req=route.request(), path=new URL(req.url()).pathname;
   if(req.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
   let json={ok:true};
   if(path==="/api/auth/me")Object.assign(json,{user:{id:userId,fullName:"Tester"},companies:[{companyId:"company",role:"owner",companyName:"Demo"}]});
   if(path==="/api/settings")Object.assign(json,{company:{name:"Demo"},settings:{
    rates:{regular:90,general:160,after:220},
    extras:{windows:350,fridge:700,oven:800,balcony:900,ironing:600,supplies:400},validDays:7
   }});
   if(path==="/api/orders"){
    if(req.method()==="PATCH"&&shared){
     const payload=req.postDataJSON();
     expect(payload.action).toBe("visitReminder");
     expect(payload.orderId).toBe("early");
     if(payload.revision!==shared.reminderRevision)return route.fulfill({status:409,json:{error:"order_changed_concurrently"}});
     shared={reminderRevision:payload.revision+1,reminderSentAt:payload.sent?1700000000:null};
     return route.fulfill({json:shared});
    }
    if(req.method()!=="GET")writes.push(req.method());
    const params=new URL(req.url()).searchParams;
    if(params.get('reminderOrderId')==='early')return route.fulfill({json:{orders:[{...earlyVisit,...shared}]}});
    const end=Number(params.get('scheduledTo'));
    if(end&&end-Number(params.get('scheduledFrom'))<=172800){
     const upcoming={...record,scheduledAt:end-3600,...(params.has("reminders")?shared:null)};
     earlyVisit={...upcoming,id:"early",customerName:"Алина",scheduledAt:end-7200+offset};
     return route.fulfill({json:params.has('cursor')?{orders:[{...upcoming,id:"early",customerName:"Алина",scheduledAt:end-7200+offset},upcoming]}:
       {orders:[upcoming,{...upcoming,id:"cancelled",status:"cancelled"},{...upcoming,id:"later",scheduledAt:end}],nextCursor:"second"}});
    }
    const scheduledAt=new Date(2099,1,1,23,30).getTime()/1000;
    json.orders=[{...record,scheduledAt,durationMinutes:90,address:"Лесная 7",notes:"SECRET"},
      {...record,id:"past",scheduledAt:1700000000},{...record,id:"cancel",scheduledAt,status:"cancelled"}];
   }
   return route.fulfill({json});
  });
  await page.goto(origin);
  await expect(page.locator("#brandTitle")).toHaveText("Demo");
  if(await page.locator("#menuToggle").isVisible())await page.locator("#menuToggle").click();
  await page.locator("#ordersTab").click();
  await page.locator("#reminderQueue summary").click();
  const queue=page.locator("#reminderList .record");
  await expect(queue).toHaveCount(2);
  await expect(queue.first()).toContainText("Алина");
  await queue.first().getByRole("button").click();
  await expect(page.locator("#reminderRecipient")).toContainText("Алина");
  await page.locator("#reminderClose").click();
  await expect(page.locator("#reminderCount")).toContainText("2 из 2");
  await queue.first().getByRole("checkbox").check();
  await expect(page.locator("#reminderCount")).toContainText("1 из 2");
  await page.locator("#reloadReminders").click();
  await expect(queue.first().getByRole("checkbox")).toBeChecked();
  const pending=page.locator("#pendingReminders");
  await pending.check();
  await expect(queue.first()).toBeHidden();
  await expect(queue.last()).toBeVisible();
  await pending.uncheck();
  async function reopen(){
   await page.reload();
   await expect(page.locator("#brandTitle")).toHaveText("Demo");
   if(await page.locator("#menuToggle").isVisible())await page.locator("#menuToggle").click();
   await page.locator("#ordersTab").click();
   if(!await page.locator("#reloadReminders").isVisible())await page.locator("#reminderQueue summary").click();
   await expect(queue).toHaveCount(2);
  }
  await reopen();
  await expect(queue.first().getByRole("checkbox")).toBeChecked();
  if(width===390){
   userId="owner2";await reopen();
   await expect(queue.first().getByRole("checkbox")).not.toBeChecked();
   userId="owner1";await reopen();
   await expect(queue.first().getByRole("checkbox")).toBeChecked();
   offset=600;
   await page.locator("#reloadReminders").click();
   await expect(queue.first().getByRole("checkbox")).not.toBeChecked();
   await queue.first().getByRole("checkbox").check();
  }
  await queue.first().getByRole("checkbox").uncheck();
  await expect(page.locator("#reminderCount")).toContainText("2 из 2");
  const open=page.locator("#ordersList").getByRole("button",{name:"Напомнить клиенту"});
  await expect(open).toHaveCount(1);
  await open.click();
  const draft=page.locator("#reminderText");
  await expect(draft).toHaveValue(/23:30.*01:00.*2 фев/);
  await expect(draft).not.toHaveValue(/Лесная|SECRET|8000/);
  await page.locator("#reminderAddress").click();
  await expect(draft).toHaveValue(/Лесная 7/);
  await draft.fill("Проверка");
  await page.locator("#reminderCopy").click();
  expect(await page.evaluate(()=>window.copied)).toBe("Проверка");
  await page.locator("#reminderShare").click();
  expect(await page.evaluate(()=>window.shared)).toEqual({text:"Проверка"});
  await page.evaluate(()=>{window.blocked=true;});
  await page.locator("#reminderCopy").click();
  await expect(page.locator("#reminderFeedback")).toContainText("выделен");
  await page.locator("#reminderClose").click();
  await expect(draft).toHaveValue("");
  await page.locator("#ordersList .visitDuration").first().fill("45");
  await open.click();
  await expect(page.locator("#reminderDialog")).not.toBeVisible();
  shared={reminderRevision:0,reminderSentAt:null};
  await reopen();
  const mark=queue.first().getByRole("checkbox");
  await expect(page.locator("#reminderStorage")).toContainText("общие");
  await mark.click();
  await expect(page.locator("#reminderCount")).toContainText("1 из 2");
  userId="owner2";
  await reopen();
  await expect(mark).toBeChecked();
  shared={reminderRevision:2,reminderSentAt:null};
  await mark.click();
  await expect(queue.first()).toContainText("изменились");
  await expect(mark).toBeDisabled();
  await page.locator("#reloadReminders").click();
  await expect(mark).toBeEnabled();
  await expect(mark).not.toBeChecked();
  shared={reminderRevision:3,reminderSentAt:1700000000};
  const dialog=page.waitForEvent('dialog');
  const prepare=queue.first().getByRole('button').click();
  const warning=await dialog;
  expect(warning.message()).toContain("Подготовить повторно");
  await warning.dismiss();
  await prepare;
  await expect(mark).toBeChecked();
  await expect(page.locator("#reminderDialog")).not.toBeVisible();
  expect(writes).toEqual([]);
 });
}
