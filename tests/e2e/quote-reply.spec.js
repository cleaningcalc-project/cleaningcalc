import {test,expect} from "@playwright/test";
import {readFileSync} from "node:fs";
const html=readFileSync(new URL("../../quote.html",import.meta.url),"utf8");
for(const width of [320,390,1440]){
 test("Prepare private quote reply at "+width,async({page})=>{
  const writes=[];
  await page.setViewportSize({width,height:800});
  await page.addInitScript(()=>Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>{
   if(window.blocked)throw new Error();
   window.copied=text;
  }}}));
  await page.route("**/*",route=>{
   if(route.request().method()!=="GET")writes.push(route.request().method());
   return route.request().resourceType()==="document"?route.fulfill({contentType:"text/html; charset=utf-8",body:html}):
    route.fulfill({json:{company:{name:"Demo"},client:{name:"PrivateName"},quote:{area:50,totalAmount:4500,expiresAt:2100000000}}});
  });
  await page.goto("https://example.test/quote.html?t=privateToken");
  await page.getByText("Предложить дату уборки").click();
  const copy=page.getByRole("button",{name:"Скопировать ответ"});
  const day=page.getByLabel("Желаемая дата");
  await expect(copy).toBeDisabled();
  await day.fill("2000-01-01");
  await expect(copy).toBeDisabled();
  await day.fill("2099-12-25");
  await page.getByLabel("Время по месту").fill("12:30");
  await page.getByLabel("Пожелания").fill("Без ароматизаторов");
  await copy.click();
  const value=await page.evaluate(()=>window.copied);
  expect(value).toContain("25.12.2099 в 12:30");
  expect(value).toContain("Без ароматизаторов");
  expect(value).not.toMatch(/PrivateName|privateToken/);
  await page.evaluate(()=>window.blocked=true);
  await copy.click();
  await expect(page.locator(".reply").getByRole("status")).toContainText("Текст выделен");
  await page.emulateMedia({media:"print"});
  await expect(page.locator(".reply")).toBeHidden();
  await expect(page.locator(".decision")).toBeHidden();
  expect(writes).toEqual([]);
 });
}
test("Preview serves the current public quote page",async({request})=>{
 test.skip((process.env.GITHUB_HEAD_REF||process.env.GITHUB_REF_NAME)!=="integration/saas-release-candidate");
 test.setTimeout(100000);
 await expect.poll(async()=>{
  const response=await request.get("https://integration-saas-release-can.cleaningcalc.pages.dev/quote.html?check="+Date.now(),{timeout:10000});
  return (await response.text()).trim()===html.trim();
 },{timeout:85000,intervals:[3000,6000,10000]}).toBe(true);
});
