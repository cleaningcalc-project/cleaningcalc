import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

for (const width of [390,1440]) {
  test("customer address and private notes round trip at "+width, async ({page})=>{
    await page.setViewportSize({width,height:844});
    const url="https://customer-preview.invalid/";
    let customer;
    await page.route("**/*",route=>{
      const req=route.request();
      if(req.url()===url) return route.fulfill({contentType:"text/html; charset=utf-8",body:readFileSync("index.html","utf8")});
      const path=new URL(req.url()).pathname;
      if(path==="/api/customers"){
        if(req.method()==="GET")return route.fulfill({json:{customers:customer?[customer]:[]}});
        customer={...customer,...req.postDataJSON(),id:"c"};
        return route.fulfill({json:{ok:true,customer}});
      }
      const data={
        "/api/auth/me":{authenticated:true,user:{id:"u",fullName:"Tester"},companies:[{companyId:"a",companyName:"Demo",role:"manager"}]},
        "/api/settings":{company:{name:"Demo"},settings:{rates:{regular:90,general:160,after:220},extras:{},validDays:7}}
      };
      return route.fulfill({json:data[path]||{customers:[],orders:[],calculations:[],executors:[],links:[]}});
    });
    await page.goto(url);
    if(width<800)await page.locator("#menuToggle").click();
    await page.locator("#customersTab").click();
    await page.locator("#customerName").fill("Тест");
    await page.locator("#customerAddress").fill("Дом 12");
    await page.locator("#customerNotes").fill("Заметка\n<b>текст</b>");
    await page.locator("#createCustomer").click();
    const card=page.locator("#customerList .record");
    await expect(card).toContainText("Дом 12");
    await card.locator("summary").click();
    await expect(card.locator("details p")).toContainText("<b>текст</b>");
    await expect(card.locator("details b")).toHaveCount(0);
    await card.getByText("Изменить",{exact:true}).click();
    await expect(card.locator("textarea")).toHaveValue("Заметка\n<b>текст</b>");
    await card.locator("textarea").fill("Обновлено");
    await card.getByText("Сохранить",{exact:true}).click();
    await card.locator("summary").click();
    await expect(card.locator("details p")).toHaveText("Обновлено");
    await expect(card).toContainText("Дом 12");
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}
