import {test,expect} from "@playwright/test";
import {readFileSync} from "node:fs";
const html=readFileSync(new URL("../../auth.html",import.meta.url),"utf8");

test("Published Preview serves guest session JSON and the account form",async({page,request})=>{
 const origin="https://integration-saas-release-can.cleaningcalc.pages.dev";
 test.skip(process.env.PREVIEW_URL?.replace(/\/$/,"")!==origin,"Only for the integration preview");
 const session=page.waitForResponse(r=>r.url()===origin+"/api/auth/me");
 await page.goto(origin+"/auth.html?account=1");
 const response=await session;
 console.log("Published account session status",response.status());
 expect(response.status()).toBe(401);
 const guest=await request.get(origin+"/api/auth/me",{timeout:8000});
 expect(guest.status()).toBe(401);
 expect(await guest.json()).toMatchObject({authenticated:false});
 await expect(page.locator("#loginForm")).toBeVisible();
 await expect(page.locator("#registerTab")).toBeVisible();
});

for (const width of [320,1440]) {
 test("Retry session without replaying password at "+width,async({page})=>{
  await page.setViewportSize({width,height:820});
  let reads=0;
  const posts=[];
  await page.route("**/*",route=>{
   const req=route.request(),path=new URL(req.url()).pathname;
   if(req.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
   if(req.method()==="POST"){
    posts.push(path);
    return route.fulfill({json:{ok:true}});
   }
   if(path==="/api/auth/me"){
    reads++;
    if(reads===1)return route.fulfill({status:404,body:"Unavailable"});
    if(reads===2)return route.fulfill({status:401,json:{authenticated:false}});
    if(reads===3)return route.fulfill({contentType:"text/html",body:"<html></html>"});
    return route.fulfill({json:{user:{id:"u",fullName:"Анна"},companies:[]}});
   }
   return route.fulfill({json:{}});
  });
  await page.goto("https://example.test/auth.html?account=1");
  const retry=page.locator("#retrySession");
  await expect(retry).toBeVisible();
  const email=page.locator("#loginForm input[name=email]");
  await email.fill("demo@example.test");
  await retry.click();
  await expect(retry).toBeHidden();
  await expect(email).toHaveValue("demo@example.test");
  await page.locator("#loginForm input[name=password]").fill("Example-value-123");
  await page.locator("#loginForm button[type=submit]").click();
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(page.locator("#account")).toContainText("Анна");
  await expect(page.locator("#loginForm")).toBeHidden();
  expect(posts).toEqual(["/api/auth/login"]);
  expect(reads).toBe(4);
 });
}

test("A session retry does not submit a pending team invitation",async({page})=>{
 let reads=0;
 const writes=[];
 await page.route("**/*",route=>{
  const req=route.request();
  if(req.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
  if(req.method()!=="GET")writes.push(new URL(req.url()).pathname);
  if(new URL(req.url()).pathname==="/api/auth/me"){
   if(++reads===1)return route.fulfill({status:503,json:{}});
   return route.fulfill({json:{user:{id:"u",fullName:"Анна"},companies:[]}});
  }
  return route.fulfill({json:{ok:true}});
 });
 await page.goto("https://example.test/auth.html?invite=example");
 await page.locator("#retrySession").click();
 const resume=page.getByRole("button",{name:"Продолжить принятие приглашения"});
 await expect(resume).toBeVisible();
 expect(writes).toEqual([]);
 await resume.click();
 await expect.poll(()=>writes).toEqual(["/api/team/accept"]);
});
