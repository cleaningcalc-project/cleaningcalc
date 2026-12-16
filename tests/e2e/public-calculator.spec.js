import {test,expect} from "@playwright/test";
import {readFileSync} from "node:fs";
const html=readFileSync(new URL("../../estimate.html",import.meta.url),"utf8");
const profile={name:"Чистый дом",city:"Санкт-Петербург",phone:"+7 900 000 00 00",
 rates:{regular:90,general:160,after:220},extras:{windows:350,fridge:700,oven:800,balcony:900,ironing:600,supplies:400}};
for(const width of [320,1440])test("Public estimate at "+width,async({page})=>{
 const key="x".repeat(43);
 let active=true;
 await page.setViewportSize({width,height:820});
 await page.route("**/*",route=>{
  const r=route.request();
  if(r.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
  expect(r.headers()["x-calculator-key"]).toBe(key);
  expect(r.method()).toBe("GET");
  return route.fulfill(active?{json:profile}:{status:404,json:{}});
 });
 await page.goto("https://example.test/estimate.html#"+key);
 await expect(page.locator("#total")).toHaveText(/4\s*950/);
 await page.locator("#type").selectOption("general");
 await page.locator("#rooms").fill("3");
 await page.locator("#baths").fill("2");
 await page.locator("#windows").check();
 await page.locator("#count").fill("3");
 await expect(page.locator("#total")).toHaveText(/10\s*450/);
 await expect(page.locator("#call")).toHaveAttribute("href","tel:+79000000000");
 expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
 await page.locator("#area").fill("0");
 await expect(page.locator("#copy")).toBeDisabled();
 active=false;
 await page.reload();
 await expect(page.locator("#state")).toContainText("недоступна");
 await expect(page.locator("#app")).toBeHidden();
});
test("Owner creates and disables a link from the mobile cabinet",async({page})=>{
 const app=readFileSync(new URL("../../index.html",import.meta.url),"utf8");
 let key=null;
 const writes=[];
 await page.setViewportSize({width:390,height:844});
 page.on("dialog",dialog=>dialog.accept());
 await page.route("**/*",route=>{
  const req=route.request(),path=new URL(req.url()).pathname;
  if(req.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:app});
  let json={ok:true,orders:[],calculations:[],customers:[],executors:[],members:[],invitations:[]};
  if(path==="/api/auth/me")json={user:{id:"u"},companies:[{companyId:"a",role:"owner",companyName:profile.name}]};
  if(path==="/api/settings")json={company:{name:profile.name},settings:profile};
  if(path==="/api/calculator"){
   if(req.method()==="POST"){
    const body=req.postDataJSON();
    writes.push(body.action);
    expect(body.companyId).toBe("a");
    if(body.action==="revoke")expect(body.linkKey).toBe(key);
    key=body.action==="publish"?"x".repeat(43):null;
   }
   json={linkKey:key,name:profile.name,phone:profile.phone};
  }
  return route.fulfill({json});
 });
 await page.goto("https://example.test/?page=cabinet");
 await page.locator("#publicCalc summary").click();
 await page.locator("#manageCalcLink").click();
 await expect(page.locator("#calcLink")).toHaveValue("https://example.test/estimate.html#"+"x".repeat(43));
 await page.locator("#manageCalcLink").click();
 await expect(page.locator("#manageCalcLink")).toHaveText("Создать ссылку");
 await expect(page.locator("#calcLink")).toHaveValue("");
 expect(writes).toEqual(["publish","revoke"]);
});
