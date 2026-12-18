import {test,expect} from "@playwright/test";
import {readFileSync} from "node:fs";
const html=readFileSync(new URL("../../index.html",import.meta.url),"utf8");
for(const width of [320,390,1440]){
 test("Editable quote message, fallback and native share "+width,async({page})=>{
  await page.setViewportSize({width,height:740});
  await page.route("**/*",route=>route.request().resourceType()==="document"
   ?route.fulfill({contentType:"text/html; charset=utf-8",body:html})
   :route.fulfill({status:401,json:{error:"unauthorized"}}));
  await page.addInitScript(()=>{
   Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>{
    if(window.deny)throw new Error("disabled");
    window.copied=text;
   }}});
   Object.defineProperty(navigator,"share",{value:async data=>{window.shared=data;}});
  });
  await page.goto("https://example.test");
  const url="https://example.test/quote.html?t=test";
  await page.evaluate(url=>window.presentQuote({url}),url);
  const draft=page.locator("#quoteMessage");
  await expect(draft).toHaveValue(/Здравствуйте/);
  await draft.fill("Ваша смета");
  await page.locator("#quoteCopyMessage").click();
  const expected="Ваша смета\n\n"+url;
  expect(await page.evaluate(()=>window.copied)).toBe(expected);
  await page.locator("#quoteSend").click();
  expect(await page.evaluate(()=>window.shared)).toMatchObject({text:"Ваша смета",url});
  await page.evaluate(()=>{window.deny=true;});
  await page.locator("#quoteCopyMessage").click();
  await expect(page.locator("#quoteManual")).toHaveValue(expected);
  await draft.fill("");
  await expect(page.locator("#quoteManual")).toBeHidden();
  await page.locator("#quoteSend").click();
  expect(await page.evaluate(()=>window.shared)).toEqual({title:"Смета на уборку",url});
  await page.locator("#quoteClose").click();
  await expect(page.locator("#quoteAddress")).toHaveValue("");
  await expect(page.locator("#quoteManual")).toHaveValue("");
 });
}
