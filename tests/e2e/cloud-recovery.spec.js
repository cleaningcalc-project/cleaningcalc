import {test,expect} from "@playwright/test";
import {readFileSync} from "node:fs";
const html=readFileSync(new URL("../../index.html",import.meta.url),"utf8");

for(const width of [320,1440]){
 test("Recover interrupted session and pricing without losing draft at "+width,async({page})=>{
  let sessions=0,prices=0;
  const writes=[];
  await page.setViewportSize({width,height:820});
  await page.route("**/*",route=>{
   const request=route.request(),path=new URL(request.url()).pathname;
   if(request.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
   if(request.method()!=="GET")writes.push(path);
   if(path==="/api/auth/me"){
    sessions++;
    if(sessions===1)return route.fulfill({status:404,body:"Unavailable"});
    if(sessions===2)return route.fulfill({status:200,contentType:"text/html",body:"<html></html>"});
    return route.fulfill({json:{user:{id:"u"},companies:[{companyId:"a",role:"manager",companyName:"Demo"}]}});
   }
   if(path==="/api/settings"){
    if(++prices===1)return route.fulfill({status:503,json:{}});
    return route.fulfill({json:{company:{name:"Demo"},settings:{
     rates:{regular:100,general:160,after:220},
     extras:{windows:350,fridge:700,oven:800,balcony:900,ironing:600,supplies:400}
    }}});
   }
   return route.fulfill({json:{orders:[],customers:[],calculations:[],executors:[]}});
  });
  await page.goto("https://example.test");
  const retry=page.locator("#retryCloud");
  await expect(retry).toBeVisible();
  await page.locator("#area").fill("72");
  await page.locator("#client").fill("Анна");
  await retry.click();
  await expect(retry).toBeEnabled();
  await expect(page.locator("#cloudMessage")).toContainText("только в этом браузере");
  await retry.click();
  await expect(page.locator("#cloudMessage")).toContainText("тарифы");
  await expect(page.locator("#saveSettings")).toBeDisabled();
  await expect(page.locator("#save")).toBeDisabled();
  await retry.click();
  await expect(retry).toBeHidden();
  await expect(page.locator("#save")).toBeEnabled();
  await expect(page.locator("#area")).toHaveValue("72");
  await expect(page.locator("#client")).toHaveValue("Анна");
  await expect(page.locator("#s-total")).toHaveText(/7\s*200/);
  expect([sessions,prices]).toEqual([3,2]);
  expect(writes).toEqual([]);
 });
}

test("A signed-out retry clears the outage warning and preserves guest input",async({page})=>{
 let attempts=0;
 await page.route("**/*",route=>{
  if(route.request().resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
  if(new URL(route.request().url()).pathname==="/api/auth/me")
   return route.fulfill({status:++attempts===1?503:401,json:{authenticated:false}});
  return route.fulfill({json:{}});
 });
 await page.goto("https://example.test");
 await expect(page.locator("#retryCloud")).toBeVisible();
 await page.locator("#area").fill("88");
 await page.locator("#retryCloud").click();
 await expect(page.locator("#cloudRecovery")).toBeHidden();
 await expect(page.locator("#storageNotice")).toContainText("локальная");
 await expect(page.locator("#area")).toHaveValue("88");
 await expect(page.locator("#authLink")).toContainText("Вход");
 expect(attempts).toBe(2);
});
