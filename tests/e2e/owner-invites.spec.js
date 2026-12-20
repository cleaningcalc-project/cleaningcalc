import {test,expect} from "@playwright/test";
import {readFileSync} from "node:fs";

const html=readFileSync(new URL("../../auth.html",import.meta.url),"utf8");
for (const width of [320,1440]) {
  test("Owner invitation opens registration and clears fragment at "+width,async({page})=>{
    const token="a".repeat(43),urls=[];
    let body;
    await page.setViewportSize({width,height:820});
    await page.route("**/*",route=>{
      const req=route.request(),path=new URL(req.url()).pathname;
      urls.push(req.url());
      if (req.resourceType()==="document") return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
      if (path==="/api/auth/me") return route.fulfill({status:401,json:{ownerSignup:"invite"}});
      if (path==="/api/auth/register"){
        body=req.postDataJSON();
        return route.fulfill({status:202,json:{message:"Проверьте почту."}});
      }
      return route.abort();
    });
    const url="https://example.test/auth.html";
    await page.goto(url+"#owner_invite="+token);
    await expect(page).toHaveURL(url);
    await expect(page.locator("#authHint")).toContainText("пригласили");
    const form=page.locator("#registerForm");
    const fields={fullName:"Анна",companyName:"Тест",email:"owner@example.test",password:"synthetic-passphrase"};
    for (const [name,value] of Object.entries(fields)) await form.locator('input[name="'+name+'"]').fill(value);
    await form.locator('button[type="submit"]').click();
    await expect(page.getByText("Проверьте почту.",{exact:true})).toBeVisible();
    await expect(form.locator("input[name=password]")).toHaveValue("");
    await expect(form.locator("button[type=submit]")).toBeHidden();
    await expect(page.locator("#resendRegistrationButton")).toBeVisible();
    expect(body).toMatchObject({...fields,ownerInviteToken:token});
    expect(urls.every(u=>!u.includes(token))).toBe(true);
  });
}

for(const mode of ["invite","closed"]){
  test("Restricted signup explains "+mode+" and keeps verification available",async({page})=>{
    const writes=[];
    await page.setViewportSize({width:320,height:820});
    await page.route("**/*",route=>{
      const req=route.request(),path=new URL(req.url()).pathname;
      if(req.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
      if(path==="/api/auth/me")return route.fulfill({status:401,json:{ownerSignup:mode}});
      if(req.method()==="POST")writes.push([path,req.postDataJSON()]);
      return route.fulfill({status:202,json:{message:"Запрос принят."}});
    });
    const url="https://example.test/auth.html?mode=register";
    await page.goto(url);
    await expect(page.locator("#authHint")).toContainText(mode==="invite"?"по приглашению":"приостановлена");
    await expect(page.locator("#registerForm input:visible")).toHaveCount(1);
    await page.locator("#registerForm input[name=email]").fill("owner@example.test");
    await page.locator("#resendRegistrationButton").click();
    await expect(page.getByText("Запрос принят.",{exact:true})).toBeVisible();
    expect(writes).toEqual([["/api/auth/resend-verification",{email:"owner@example.test"}]]);
    await page.locator("#loginTab").click();
    await expect(page.locator("#loginForm")).toBeVisible();
    await page.goto(url+"&invite="+"t".repeat(43));
    await expect(page.locator("#registerForm button[type=submit]")).toBeVisible();
    await expect(page.locator("#companyField")).toBeHidden();
    await expect(page.locator("#registerForm input[name=password]")).toBeVisible();
  });
}
