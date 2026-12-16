import {leadMode} from "./lead-mode.js";
import {json} from "./auth.js";

export const leadPrefix="calculator-lead:";

export async function prepareLead(request,env,companyId,userId,leadId){
 if(!leadMode(request,env)||!Number.isSafeInteger(leadId)||leadId<1)return {error:json({error:"invalid_lead"},400)};
 const db=env.DB,key=leadPrefix+leadId;
 const row=await db.prepare(`SELECT l.contact_name,l.phone,l.details,l.amount,l.handled_at,
  s.rates_json,s.extras_json,o.id AS orderId
  FROM calculator_leads l JOIN company_settings s ON s.company_id=l.company_id
  LEFT JOIN orders o ON o.company_id=l.company_id AND o.idempotency_key=?
  WHERE l.company_id=? AND l.id=?`).bind(key,companyId,leadId).first();
 if(!row||row.handled_at!==null||row.orderId)return {error:json({error:"lead_unavailable"},409)};
 const d=JSON.parse(row.details),prices=JSON.parse(row.extras_json);
 const base=d.area*JSON.parse(row.rates_json)[d.type];
 const adjust=250*Math.max(0,d.rooms-2)+350*Math.max(0,d.baths-1);
 const extras=d.extraKeys.map(k=>{
  const quantity=k==="windows"?d.windowsCount:1;
  return {key:k,unitPrice:prices[k],quantity,amount:prices[k]*quantity};
 });
 const extra=extras.reduce((sum,item)=>sum+item.amount,0);
 if(base+extra+adjust!==row.amount)return {error:json({error:"lead_price_changed"},409)};
 const customerId=crypto.randomUUID(),calculationId=crypto.randomUUID();
 const before=[
  db.prepare(`INSERT INTO customers(id,company_id,name,phone,created_by)
   SELECT ?,l.company_id,l.contact_name,l.phone,? FROM calculator_leads l
   JOIN company_settings s ON s.company_id=l.company_id
   WHERE l.company_id=? AND l.id=? AND l.handled_at IS NULL
   AND s.rates_json=? AND s.extras_json=?
   AND EXISTS(SELECT 1 FROM company_memberships m WHERE m.company_id=l.company_id AND m.user_id=?
     AND m.is_active=1 AND m.role IN ('owner','administrator','manager'))
   AND NOT EXISTS(SELECT 1 FROM orders o WHERE o.company_id=l.company_id AND o.idempotency_key=?)`)
   .bind(customerId,userId,companyId,leadId,row.rates_json,row.extras_json,userId,key),
  db.prepare(`INSERT INTO calculations(id,company_id,created_by,customer_id,cleaning_type,area,rooms,bathrooms,
   windows_count,base_amount,extras_amount,adjustment_amount,total_amount,details_json,client_name_snapshot,client_phone_snapshot)
   SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE changes()=1`)
   .bind(calculationId,companyId,userId,customerId,d.type,d.area,d.rooms,d.baths,d.windowsCount,
    base,extra,adjust,row.amount,JSON.stringify({extras}),row.contact_name,row.phone)
 ];
 // These statements run in the same transaction as the quota-guarded order insert.
 const after=[
  db.prepare(`UPDATE calculator_leads SET handled_at=unixepoch() WHERE company_id=? AND id=?
   AND EXISTS(SELECT 1 FROM orders WHERE company_id=? AND calculation_id=? AND idempotency_key=?)`)
   .bind(companyId,leadId,companyId,calculationId,key),
  db.prepare(`DELETE FROM calculations WHERE company_id=? AND id=? AND NOT EXISTS
   (SELECT 1 FROM orders WHERE company_id=? AND calculation_id=?)`).bind(companyId,calculationId,companyId,calculationId),
  db.prepare(`DELETE FROM customers WHERE company_id=? AND id=? AND NOT EXISTS
   (SELECT 1 FROM calculations WHERE company_id=? AND customer_id=?)`).bind(companyId,customerId,companyId,customerId)
 ];
 return {before,after,customerId,calculationId,key,amount:row.amount};
}
