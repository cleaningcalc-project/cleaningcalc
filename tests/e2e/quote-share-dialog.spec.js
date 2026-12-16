import {test, expect} from "@playwright/test";
import {readFileSync} from "node:fs";

const html=readFileSync(new URL("../../index.html",import.meta.url),"utf8");
for(const width of [320,390,1440]){
 test("Share a quote without reissuing the link at "+width,async({page})=>{
  const origin="https://example.test", url=origin+"/quote.html?t=fixture";
  let issued=0;
  await page.setViewportSize({width,height:820});
  await page.addInitScript(w=>{
   Object.defineProperty(navigator,"clipboard",{value:{writeText:async value=>{
    if(w===320)throw Error("denied");
    window.copied=value;
   }}});
   Object.defineProperty(navigator,"share",{value:w===320?undefined:async data=>{window.sent=data.url;}});
  },width);
  await page.route("**/*",route=>{
   const req=route.request(), path=new URL(req.url()).pathname;
   if(req.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
   let json={ok:true};
   if(path==="/api/auth/me")Object.assign(json,{user:{fullName:"Tester"},companies:[{companyId:"company",role:"owner",companyName:"Demo"}]});
   if(path==="/api/settings")Object.assign(json,{company:{name:"Demo"},settings:{
    rates:{regular:90,general:160,after:220},
    extras:{windows:350,fridge:700,oven:800,balcony:900,ironing:600,supplies:400},validDays:7
   }});
   if(path==="/api/calculations")json.calculation={id:"calc"};
   if(path==="/api/quotes/share"){issued++;Object.assign(json,{url,expiresAt:1900000000});}
   return route.fulfill({json});
  });
  await page.goto(origin);
  await expect(page.locator("#brandTitle")).toHaveText("Demo");
  await page.locator("#shareQuote").click({timeout:5000});
  const dialog=page.locator("#quoteDialog");
  await expect(dialog).toBeVisible();
  await expect(page.locator("#quoteAddress")).toHaveValue(url);
  await expect(page.locator("#quoteDeadline")).toContainText("Действует до");
  expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  await page.locator("#quoteCopy").click();
  if(width===320){
   await expect(page.locator("#quoteFeedback")).toContainText("выделена");
   await expect(page.locator("#quoteSend")).toBeHidden();
  }else{
   expect(await page.evaluate(()=>window.copied)).toBe(url);
   await page.locator("#quoteSend").click();
   expect(await page.evaluate(()=>window.sent)).toBe(url);
  }
  await page.locator("#quoteClose").click();
  await expect(page.locator("#quoteAddress")).toHaveValue("");
  expect(issued).toBe(1);
 });
}
