import {test, expect} from "@playwright/test";
import {readFileSync} from "node:fs";

const html=readFileSync(new URL("../../index.html",import.meta.url),"utf8");
for(const width of [320,390,1440]){
 test("Prepare an order from an existing estimate without repricing it at "+width,async({page})=>{
  const origin="https://example.test";
  const orders=[];let recalculated=0;
  const record={id:"saved",customerId:"customer-one",client:"Мария",area:72,rooms:3,bathrooms:1,totalAmount:8000,cleaningType:"regular",createdAt:1700000000};
  await page.setViewportSize({width,height:820});
  await page.route("**/*",route=>{
   const req=route.request(), path=new URL(req.url()).pathname;
   if(req.resourceType()==="document")return route.fulfill({contentType:"text/html; charset=utf-8",body:html});
   let json={ok:true};
   if(path==="/api/auth/me")Object.assign(json,{user:{fullName:"Tester"},companies:[{companyId:"company",role:"owner",companyName:"Demo"}]});
   if(path==="/api/settings")Object.assign(json,{company:{name:"Demo"},settings:{
    rates:{regular:90,general:160,after:220},
    extras:{windows:350,fridge:700,oven:800,balcony:900,ironing:600,supplies:400},validDays:7
   }});
   if(path==="/api/calculations"){
    if(req.method()==="POST")recalculated++;
    json.calculations=[record];
   }
   if(path==="/api/orders"){
    json.orders=[];
    if(req.method()==="POST"){
     orders.push(req.postDataJSON());
     if(orders.length>2 && orders.at(-1).checkActiveOrder)return route.fulfill({status:409,json:{error:"active_order_exists"}});
     if(orders.length===1)return route.fulfill({status:503,json:{error:"temporary"}});
    }
   }
   return route.fulfill({json});
  });
  await page.goto(origin);
  await expect(page.locator("#brandTitle")).toHaveText("Demo");
  if(await page.locator("#menuToggle").isVisible())await page.locator("#menuToggle").click();
  await page.locator('button[data-page="history"]').click({timeout:5000});
  const prepare=page.locator("#historyList").getByRole("button",{name:"В заказ",exact:true});
  await prepare.click();
  await expect(page.locator("#orderSourceNote")).toContainText("8 000");
  await expect(page.locator("#orderCustomerLabel")).toContainText("Мария");
  await page.locator("#orderAddress").fill("Тестовый адрес");
  await page.locator("#orderSourceReset").click();
  await expect(page.locator("#orderAddress")).toHaveValue("");
  await expect(page.locator("#area")).toHaveValue("55");
  if(await page.locator("#menuToggle").isVisible())await page.locator("#menuToggle").click();
  await page.locator('button[data-page="history"]').click();
  await prepare.click();
  await expect(page.locator("#orderAddress")).toHaveValue("Тестовый адрес");
  expect(orders).toHaveLength(0);
  await page.locator("#createOrder").click();
  await expect(page.locator("#orderCreateStatus")).toContainText("Не удалось создать заказ");
  await expect(page.locator("#orderAddress")).toHaveValue("Тестовый адрес");
  await page.locator("#createOrder").click();
  await expect(page.locator("#orderCreateStatus")).toContainText("Заказ создан");
  expect(orders).toHaveLength(2);
  expect(orders[0].idempotencyKey).toBeTruthy();
  expect(orders[1]).toEqual(orders[0]);
  expect(orders[0]).toMatchObject({calculationId:"saved",customerId:"customer-one",address:"Тестовый адрес"});
  expect(orders[0].checkActiveOrder).toBe(true);
  await page.locator("#orderAddress").fill("Второй выезд");
  page.once("dialog",dialog=>dialog.dismiss());
  await page.locator("#createOrder").click();
  await expect(page.locator("#orderCreateStatus")).toContainText("Новый заказ не создан");
  expect(orders).toHaveLength(3);
  await expect(page.locator("#orderAddress")).toHaveValue("Второй выезд");
  page.once("dialog",dialog=>dialog.accept());
  await page.locator("#createOrder").click();
  await expect(page.locator("#orderCreateStatus")).toContainText("Заказ создан");
  expect(orders).toHaveLength(5);
  expect(orders[4]).toEqual({...orders[3],checkActiveOrder:false});
  expect(recalculated).toBe(0);
 });
}
