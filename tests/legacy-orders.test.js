import { test } from "node:test";
import assert from "node:assert/strict";
import { rehearse } from "../scripts/rehearse-legacy-orders.mjs";

function fixture() {
  const base = {company_id:"a",created_by:"u",created_at:"2026-12-01T10:00:00+03:00"};
  return {
    currency:"RUB",companies:["a","b"],
    members:[{company_id:"a",user_id:"u",role:"owner",is_active:1},
      {company_id:"b",user_id:"v",role:"owner",is_active:1},
      {company_id:"a",user_id:"w",role:"executor",is_active:1}],
    customers:[{...base,id:"c",name:"Тест",address:"Дом 1",notes:"Тестовая запись"},
      {...base,id:"d",company_id:"b",created_by:"v",name:"Тест 2"}],
    quotes:[{...base,id:"q",customer_id:"c",currency:"RUB",total:5300,area:55,rooms:2,bathrooms:1,
      breakdown:{type:"regular",base:4950,extras:350,adjustment:0,windows:1}}],
    orders:[{...base,id:"o",customer_id:"c",quote_id:"q",assigned_to:"w",status:"assigned",
      total:5300,updated_at:"2026-12-01T07:01:00Z",scheduled_at:"2026-12-02T10:00:00+03:00"}]
  };
}

test("legacy rehearsal reconciles two tenants without persisting or logging contact fields", () => {
  const input = fixture();
  for (let i=0;i<2;i++) assert.deepEqual(rehearse(input), {
    customers:2,quotes:1,orders:1,total:5300,staged:4,committed:false,customerProfilesWithPrivateFields:1
  });
});

for (const [label, mutate, reason] of [
  ["fractional rubles", d=>d.orders[0].total=5300.5,/whole nonnegative/],
  ["unknown currency", d=>d.currency="EUR",/currency/],
  ["missing quote breakdown", d=>delete d.quotes[0].breakdown,/breakdown/],
  ["different quote amount", d=>d.orders[0].total=5301,/quote mismatch/],
  ["customer from another tenant", d=>{d.orders[0].quote_id=null;d.orders[0].customer_id="d";},/FOREIGN KEY/],
  ["unrelated author", d=>d.customers[0].created_by="v",/FOREIGN KEY/],
  ["inactive executor", d=>d.members[2].is_active=0,/executor/],
  ["missing timezone", d=>d.orders[0].created_at="2026-12-01 10:00:00",/timezone/],
  ["invalid date", d=>d.orders[0].scheduled_at="2026-02-30T12:00:00Z",/calendar/],
  ["reversed chronology", d=>d.orders[0].updated_at="2026-12-01T06:59:59Z",/chronology/],
  ["duplicate source", d=>d.orders.push({...d.orders[0]}),/UNIQUE/]
]) test("legacy rehearsal blocks "+label, () => {
  const input=fixture();
  mutate(input);
  assert.throws(()=>rehearse(input),reason);
});
