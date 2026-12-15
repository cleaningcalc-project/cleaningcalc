import { test } from "node:test";
import assert from "node:assert/strict";
import { rehearseWorkspace } from "../scripts/rehearse-legacy-orders.mjs";

const date = "2026-12-01T10:00:00+03:00";
const dates = { created_at:date, updated_at:date };

function fixture() {
  const companies = ["a","b"].map(id=>({id,name:"Company "+id,status:"active",...dates}));
  const users = ["u","v","w"].map(id=>({id,email:id+"@example.invalid",...dates}));
  const members = [["a","u","owner"],["b","v","owner"],["a","w","manager"],["b","w","executor"]]
    .map(([company_id,user_id,role])=>({company_id,user_id,role,is_active:1,created_at:date}));
  const settings = companies.map(({id},i)=>({company_id:id,updated_at:date,settings_json:JSON.stringify({
    rates:{regular:90+i,general:160,after:220},
    extras:{windows:350,fridge:700,oven:800,balcony:900,ironing:600,supplies:0},
    validDays:i?90:1
  })}));
  const customers = companies.map(({id},i)=>({company_id:id,id:"c"+i,name:"Client",
    address:"Private address "+i,notes:"Private notes "+i,created_by:i?"v":"u",created_at:date}));
  return {companies,users,members,settings,customers,orders:[],quotes:[],currency:"RUB"};
}

test("two workspaces keep separate prices and contacts, one employee can have distinct roles",()=>{
  const input = fixture();
  const original = structuredClone(input);
  const report = rehearseWorkspace(input);
  assert.deepEqual(report,{companies:2,accounts:3,memberships:4,tariffs:2,enabledLogins:0,
    customers:2,quotes:0,orders:0,total:0,staged:2,committed:false,customerProfilesWithPrivateFields:2});
  assert.deepEqual(input,original);
  assert.deepEqual(rehearseWorkspace(input),report);
});

function changeSettings(input, fn) {
  const item=input.settings[0];
  const data=JSON.parse(item.settings_json);
  fn(data);
  item.settings_json=JSON.stringify(data);
}

for (const [label,edit,reason] of [
  ["duplicate normalized email",x=>x.users[1].email=" U@example.invalid ",/Duplicate account/],
  ["missing account",x=>x.users.pop(),/Unresolved membership/],
  ["unlinked account",x=>x.members.splice(2),/lacks company/],
  ["inactive owner",x=>x.members[0].is_active=0,/active owner/],
  ["unknown role",x=>x.members[0].role="supervisor",/CHECK constraint/],
  ["unmapped company status",x=>x.companies[0].status="pending",/company status/],
  ["absent tariff",x=>x.settings.pop(),/Missing company tariffs/],
  ["another company's settings",x=>x.settings[0].company_id="unknown",/FOREIGN KEY/],
  ["broken JSON",x=>x.settings[0].settings_json="{",/Unreadable/],
  ["missing price",x=>changeSettings(x,v=>delete v.rates.after),/Unmapped/],
  ["extra service",x=>changeSettings(x,v=>v.extras.other=900),/Unmapped/],
  ["fractional rate",x=>changeSettings(x,v=>v.rates.regular=90.5),/Invalid tariff/],
  ["excessive validity",x=>changeSettings(x,v=>v.validDays=91),/Invalid tariff/],
  ["negative service price",x=>changeSettings(x,v=>v.extras.windows=-1),/Invalid tariff/]
]) test("workspace conversion blocks "+label,()=>{
  const input=fixture();
  edit(input);
  assert.throws(()=>rehearseWorkspace(input),reason);
});
