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
      if (path==="/api/auth/me") return route.fulfill({status:401,json:{}});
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
    expect(body).toMatchObject({...fields,ownerInviteToken:token});
    expect(urls.every(u=>!u.includes(token))).toBe(true);
  });
}
