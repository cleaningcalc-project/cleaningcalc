import {test, expect} from "@playwright/test";
import {readFileSync} from "node:fs";

const html=readFileSync(new URL("../../index.html",import.meta.url),"utf8");
for(const width of [320,390,1440]){
 test("Search and revoke a single estimate at "+width,async({page})=>{
  const origin="https://example.test";
  const now=Math.floor(Date.now()/1000);
  const links=["Семён","Анна","Ольга"].map((clientName,i)=>({
    id:String(i),clientName,clientCity:i?"Москва":"Сертолово",clientPhone:i?"":"+7 (999) 123-45-67",
    totalAmount:9500,createdAt:now-1000,expiresAt:i===1?now-10:now+3600,revokedAt:i===2?now-20:null
  }));
  await page.setViewportSize({width,height:820});
  let attempts=0;
  const searches=[];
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
   if(path==="/api/quotes"){
    const params=new URL(req.url()).searchParams,cursor=params.get("cursor");
    const query=decodeURIComponent(req.headers()["x-quote-search"]||"");
    searches.push({query,status:params.get("status"),url:req.url()});
    if(query==="Ирина"&&cursor===null){
     json.links=[{...links[0],id:"old",clientName:"Ирина",revokedAt:null}];
     json.nextCursor="1000:abc";
    }
    else if(cursor===null){json.links=links;json.nextCursor="1000:abc";}
    else if(cursor==="1000:abc"){
     if(++attempts===1)return route.fulfill({status:503,json:{error:"temporary"}});
     json.links=[{...links[0],id:"older",clientName:"Ирина",revokedAt:null}];
    }else return route.fulfill({status:400,json:{error:"invalid_cursor"}});
   }
   if(path==="/api/quotes/revoke")links.find(l=>l.id===req.postDataJSON().linkId).revokedAt=now;
   return route.fulfill({json});
  });
  await page.goto(origin);
  await expect(page.locator("#brandTitle")).toHaveText("Demo");
  if(await page.locator("#menuToggle").isVisible())await page.locator("#menuToggle").click();
  await page.locator('button[data-page="history"]').click({timeout:5000});
  const search=page.locator("#quoteSearch"),status=page.locator("#quoteStatus");
  const rows=page.locator("#quoteLinksList .record:visible");
  await expect(rows).toHaveCount(3);
  for(const query of ["семен","999 123","8 (999) 123-45-67","СЕРТОЛОВО"]){
   await search.fill(query);
   await expect(rows).toHaveCount(1);
   await expect(rows).toContainText("Семён");
  }
  await status.selectOption("Срок истёк");
  await expect(page.locator("#quoteCount")).toContainText("Нет совпадений");
  await page.locator("#quoteReset").click();
  await status.selectOption("Действует");
  await expect(rows).toHaveCount(1);
  let prompt="";
  page.once("dialog",async d=>{prompt=d.message();await d.accept();});
  await rows.getByRole("button").click();
  expect(prompt).toContain("Семён");
  await expect(page.locator("#quoteCount")).toContainText("Нет совпадений");
  await status.selectOption("Отозвана");
  await expect(rows).toHaveCount(2);
  await expect(rows.getByRole("button")).toHaveCount(0);
  await status.selectOption("Действует");
  await search.fill("Ирина");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("Ирина");
  const more=page.locator("#quoteMore");
  await more.click();
  await expect(page.locator("#quoteMoreNotice")).toContainText("повторно");
  await expect(page.locator("#quoteLinksList .record")).toHaveCount(1);
  await more.click();
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("Ирина");
  const requests=searches.filter(item=>item.query==="Ирина");
  expect(requests).toHaveLength(3);
  for(const item of requests){
   expect(item.status).toBe("active");
   expect(item.url).not.toContain(encodeURIComponent("Ирина"));
  }
  await expect(more).toBeHidden();
  await expect(search).toHaveValue("Ирина");
  await expect(status).toHaveValue("Действует");
  await page.locator("#quoteReset").click();
  await expect(rows).toHaveCount(3);
 });
}
