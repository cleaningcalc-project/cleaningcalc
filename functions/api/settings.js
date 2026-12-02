import { json, readJson, requireSameOrigin } from "../_lib/http.js";
import { createDataAccess } from "../_lib/data-access.js";
import { requireSession, hasRole, forbidden, audit } from "../_lib/permissions.js";

function validSettings(value) {
  if (!value || typeof value!=="object" || Array.isArray(value)) return false;
  const rates=value.rates, extras=value.extras, profile=value.profile;
  if (!rates || !extras || !profile || typeof rates!=="object" || Array.isArray(rates) || typeof extras!=="object" || Array.isArray(extras) || typeof profile!=="object" || Array.isArray(profile)) return false;
  for (const key of ["regular","general","after"]) {
    if (typeof rates[key]!=="number" || !Number.isFinite(rates[key]) || rates[key]<=0 || rates[key]>100000) return false;
  }
  for (const key of ["windows","fridge","oven","balcony","ironing","supplies"]) {
    if (typeof extras[key]!=="number" || !Number.isFinite(extras[key]) || extras[key]<0 || extras[key]>100000) return false;
  }
  if (typeof profile.company!=="string" || profile.company.length>80) return false;
  if (typeof profile.phone!=="string" || profile.phone.length>40) return false;
  if (typeof profile.city!=="string" || profile.city.length>50) return false;
  if (typeof profile.validDays!=="number" || !Number.isInteger(profile.validDays) || profile.validDays<1 || profile.validDays>90) return false;
  return true;
}
export async function onRequestGet({request,env}) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  const auth=await requireSession(request,env);
  if (auth.response) return auth.response;
  try {
    const data=createDataAccess(env.DB);
    const row=await data.fetchOne("SELECT settings_json,updated_at FROM company_settings WHERE company_id=?", [auth.session.company_id]);
    let settings={};
    if (row?.settings_json) { try { settings=JSON.parse(row.settings_json); } catch { return json({error:"Stored company settings are invalid"},500); } }
    return json({settings,updatedAt:row?.updated_at||null});
  } catch {
    return json({error:"Unable to load company settings"},500);
  }
}
export async function onRequestPut({request,env}) {
  if (!env.DB) return json({error:"Database is not configured"},503);
  if (!requireSameOrigin(request)) return json({error:"Invalid request origin"},403);
  const auth=await requireSession(request,env);
  if (auth.response) return auth.response;
  if (!hasRole(auth.session,["owner","admin"])) return forbidden();
  try {
    const body=await readJson(request);
    if (!validSettings(body.settings)) return json({error:"Invalid calculator settings"},400);
    const serialized=JSON.stringify(body.settings);
    const data=createDataAccess(env.DB);
    await data.execute(
      "INSERT INTO company_settings (company_id,settings_json,updated_by) VALUES (?,?,?) ON CONFLICT(company_id) DO UPDATE SET settings_json=excluded.settings_json,updated_by=excluded.updated_by,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')",
      [auth.session.company_id,serialized,auth.session.user_id]
    );
    await audit(env,auth.session,"company.settings_updated","company",auth.session.company_id);
    return json({ok:true});
  } catch {
    return json({error:"Unable to save company settings"},400);
  }
}
