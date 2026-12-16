import {test,expect} from "@playwright/test";
import {readFileSync} from "node:fs";
const html=readFileSync(new URL("../../estimate.html",import.meta.url),"utf8");
const profile={name:"Чистый дом",city:"Санкт-Петербург",phone:"+7 900 000 00 00",
 rates:{regular:90,general:160,after:220},extras:{windows:350,fridge:700,oven:800,balcony:900,ironing:600,supplies:400}};

test("Mobile customer retries one callback and manager opens the estimate",async({page})=>{
 const app=readFileSync(new URL("../../index.html",import.meta.url),"utf8");
 const key="x".repeat(43),posts=[];
 let handled=false;
 await page.setViewportSize({width:393,height:844});
 page.on("dialog",dialog=>dialog.accept());
 await page.route("**/*",route=>{
  const req=route.request(),url=new URL(req.url()),path=url.pathname;
  if(req.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:path==="/estimate.html"?html:app});
  let json={ok:true,orders:[],calculations:[],customers:[],executors:[]};
  if(path==="/api/calculator")json={...profile,leadMode:"preview"};
  if(path==="/api/auth/me")json={user:{id:"u"},companies:[{companyId:"a",role:"manager",companyName:profile.name}]};
  if(path==="/api/settings")json={company:{name:profile.name},settings:profile};
  if(path==="/api/leads"){
   if(req.method()==="POST"){
    expect(req.headers()["x-calculator-key"]).toBe(key);
    posts.push(req.postDataJSON());
    if(posts.length===1)return route.fulfill({status:503,json:{}});
    json={accepted:true};
   }else if(req.method()==="PATCH"){
    handled=req.postDataJSON().handled;
   }else{
    const p=posts[0];
    json={enabled:true,leads:handled===(url.searchParams.get("handled")==="1")?
     [{id:1,name:p.name,phone:p.phone,details:p,createdAt:1700000000,amount:p.amount}]:[]};
   }
  }
  return route.fulfill({json});
 });
 await page.goto("https://example.test/estimate.html#"+key);
 await page.locator("#windows").check();
 await page.locator("#count").fill("3");
 await page.locator("#leadName").fill("Тест");
 await page.locator("#leadPhone").fill("+70000000000");
 await page.locator("#leadConsent").check();
 await page.locator("#leadSubmit").click();
 await expect(page.locator("#leadFeedback")).toContainText("Нет подтверждения");
 await page.locator("#leadSubmit").click();
 await expect(page.locator("#leadFeedback")).toContainText("принята");
 expect(posts).toHaveLength(2);
 expect(posts[0]).toEqual(posts[1]);
 expect(posts[0].amount).toBe(6000);
 await page.goto("https://example.test/");
 await expect(page.locator("#brandTitle")).toHaveText(profile.name);
 async function customers(){
  if(await page.locator("#menuToggle").isVisible())await page.locator("#menuToggle").click();
  await page.locator("#customersTab").click();
 }
 await customers();
 await page.locator("#leadRows").getByText("Открыть расчёт").click();
 await expect(page.locator("#client")).toHaveValue("Тест");
 await expect(page.locator("#windowsCount")).toHaveValue("3");
 await expect(page.locator("#s-total")).toHaveText(/6\s*000/);
 await customers();
 await page.locator("#leadRows").getByText("Отметить обработанной").click();
 await expect(page.locator("#leadState")).toContainText("Новых заявок пока нет");
 await page.locator("#handledLeads").check();
 await expect(page.locator("#leadRows")).toContainText("Вернуть в новые");
 expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(393);
});
