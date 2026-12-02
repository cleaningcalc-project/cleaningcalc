import { json, requireSameOrigin } from "../../_lib/http.js";
import { clearSessionCookie, sha256 } from "../../_lib/auth.js";
import { createDataAccess } from "../../_lib/data-access.js";
function getToken(request) {
  const item = (request.headers.get("Cookie") || "").split(";").map(part=>part.trim()).find(part=>part.startsWith("ck_session="));
  return item ? item.slice("ck_session=".length) : "";
}
export async function onRequestPost({request,env}) {
  if (!requireSameOrigin(request)) return json({error:"Invalid request origin"},403);
  try {
    const token=getToken(request);
    const data=env.DB?createDataAccess(env.DB):null;
    if (token && data) await data.execute("DELETE FROM sessions WHERE token_hash = ?", [await sha256(token)]);
    return json({ok:true},200,{"set-cookie":clearSessionCookie()});
  } catch {
    return json({error:"Logout failed"},500,{"set-cookie":clearSessionCookie()});
  }
}
