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