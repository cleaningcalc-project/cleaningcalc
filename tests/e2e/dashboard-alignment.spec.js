import {test,expect} from "@playwright/test";
import {readFileSync} from "node:fs";
const html=readFileSync(new URL("../../index.html",import.meta.url),"utf8");
for(const width of [320,375,393,430,768,1440]){
 test("Aligned dashboard controls and readable subscription at "+width,async({page})=>{
  await page.setViewportSize({width,height:844});
  await page.route("**/*",route=>{
   const req=route.request(),path=new URL(req.url()).pathname;
   if(req.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
   let json={ok:true,orders:[],calculations:[],customers:[],executors:[],members:[],invitations:[]};
   if(path==="/api/auth/me")json={user:{id:"u"},companies:[{companyId:"a",role:"owner",companyName:"Demo"}]};
   if(path==="/api/settings")json={company:{name:"Demo"},settings:{
    rates:{regular:90,general:160,after:220},
    extras:{windows:350,fridge:700,oven:800,balcony:900,ironing:600,supplies:400}
   }};
   if(path==="/api/subscription")json={legacy:true,usage:{seatsReserved:2}};
   return route.fulfill({json});
  });
  await page.goto("https://example.test/?page=cabinet");
  await expect(page.locator("#inviteRole")).toBeVisible();
  const status=page.locator("#billingOverview .record > strong").first();
  await expect(status).toHaveText("Действует без тарифа");
  const controls=await page.locator("#cabinet .grid2").evaluateAll(grids=>grids.map(grid=>
   [...grid.querySelectorAll("input,select")].map(node=>{
    const rect=node.getBoundingClientRect();
    return {left:rect.left,top:rect.top,height:rect.height,width:rect.width,right:rect.right};
   })));
  const clipped=await page.locator("#cabinet .grid2 label").evaluateAll(labels=>labels.filter(el=>el.scrollWidth>el.clientWidth+1).map(el=>el.textContent));
  expect(clipped).toEqual([]);
  expect(controls.flat()).toHaveLength(15);
  for(const rows of controls){
   for(const [i,field] of rows.entries()){
    expect(field.height).toBe(48);
    expect(field.right).toBeLessThanOrEqual(width);
    expect(Math.abs(field.width-rows[0].width)).toBeLessThan(1);
    if(i&&field.left>rows[i-1].left)expect(field.top).toBe(rows[i-1].top);
   }
  }
  if(width<581){
   expect(controls[0][0].left).toBe(controls[0][1].left);
   expect(controls[3][0].left).toBe(controls[3][1].left);
   expect(await status.evaluate(el=>el.clientWidth)).toBeGreaterThan(200);
  }
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  expect(await page.locator(".step-heading .section-title").first().evaluate(el=>getComputedStyle(el,"::before").content)).toBe("none");
  expect(await page.locator("#cabinet .card h2").first().evaluate(el=>getComputedStyle(el).color)).toBe("rgb(20, 43, 77)");
  if(await page.locator("#menuToggle").isVisible())await page.locator("#menuToggle").click();
  await page.locator("#ordersTab").click();
  await expect(page.locator("#weekWorker")).toBeVisible();
  const nav=page.locator(".calendar-nav button");
  const boxes=await nav.evaluateAll(nodes=>nodes.map(el=>{
   const r=el.getBoundingClientRect();
   return {y:r.y,w:r.width,h:r.height,overflow:el.scrollWidth-el.clientWidth};
  }));
  expect(boxes).toHaveLength(3);
  for(const b of boxes){
   expect(b.y).toBe(boxes[0].y);
   expect(Math.abs(b.w-boxes[0].w)).toBeLessThan(1);
   expect(b.h).toBe(48);
   expect(b.overflow).toBeLessThanOrEqual(1);
  }
  const filters=await page.locator(".calendar-filters select").evaluateAll(nodes=>nodes.map(el=>[el.offsetWidth,el.offsetHeight]));
  expect(filters[0]).toEqual(filters[1]);
  expect(filters[0][1]).toBe(48);
  const label=page.locator("#calendarWeekLabel");
  const initial=await label.innerText();
  await page.locator("#calendarNext").click();
  await expect(label).not.toHaveText(initial);
  await page.locator("#calendarPrev").click();
  await expect(label).toHaveText(initial);
 });
}
