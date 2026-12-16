import {test,expect} from "@playwright/test";
import {readFileSync} from "node:fs";
const html=readFileSync(new URL("../../quote.html",import.meta.url),"utf8");
test.use({timezoneId:"Europe/Moscow"});
for(const width of [320,390,1440]){
 test("Customer quote layout, expiry and recovery at "+width,async({page})=>{
  await page.setViewportSize({width,height:820});
  let status=503;
  await page.route("**/*",route=>{
   if(route.request().resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
   if(status!==200)return route.fulfill({status,json:{error:status===404?"quote_not_found":"temporary"}});
   return route.fulfill({json:{
    company:{name:"Компания".repeat(12),phone:width===320?"нет номера":"+7 (999) 123-45-67"},
    client:{name:"Клиент".repeat(14),city:"Санкт-Петербург"},
    quote:{type:"general",area:55,rooms:2,bathrooms:1,totalAmount:8800,baseAmount:8800,expiresAt:Date.UTC(2030,0,1,12,35)/1000}
   }});
  });
  await page.goto("https://example.test/quote.html?t=fixture");
  const retry=page.getByRole("button",{name:"Повторить загрузку"});
  await expect(retry).toBeVisible();
  status=200;
  await retry.click();
  await expect(page.locator(".deadline")).toContainText("15:35");
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  const call=page.locator('a[href^="tel:"]');
  if(width===320)await expect(call).toHaveCount(0);
  else await expect(call).toHaveAttribute("href","tel:+79991234567");
  await page.emulateMedia({media:"print"});
  await expect(page.locator(".actions")).toBeHidden();
  await expect(page.locator(".deadline")).toBeVisible();
  await page.emulateMedia({media:"screen"});
  status=404;
  await page.reload();
  await expect(page.getByRole("alert")).toContainText("отозвана");
  await expect(retry).toHaveCount(0);
  await expect(page.locator(".total")).toHaveCount(0);
 });
}
