import {DatabaseSync} from "node:sqlite";
import {createInterface} from "node:readline/promises";
import {randomToken,sha256} from "../functions/api/_lib/auth.js";
import {deliverMail,mailConfigured} from "../functions/api/_lib/mail-delivery.js";
import {verifyPilot} from "../server/pilot-db.js";
import {validateProductionOrigins} from "../server/http-server.js";

const env={...process.env,NODE_RUNTIME:"1"};
const [action,...extra]=process.argv.slice(2);
if (!["issue","send","status","revoke"].includes(action) || extra.length)
  throw Error("Usage: node scripts/pilot-invite.mjs issue|send|status|revoke");
if (env.OWNER_SIGNUP!=="invite") throw Error("Set OWNER_SIGNUP=invite for the private pilot");
const origin=validateProductionOrigins(env);
verifyPilot(env);
if (action==="send" && !mailConfigured(env)) throw Error("Configure mail before sending");
const input=createInterface({input:process.stdin,output:process.stderr});
let email;
try { email=(await input.question("Почта владельца: ")).trim().toLowerCase(); }
finally { input.close(); }
if (email.length>254 || !/^[^\s@,;<>\x00-\x1f]+@[^\s@,;<>\x00-\x1f]+\.[^\s@,;<>\x00-\x1f]+$/.test(email))
  throw Error("Invalid email address");

const db=new DatabaseSync(env.SQLITE_PATH);
db.exec("PRAGMA busy_timeout=5000");
try {
  const revoke=`UPDATE owner_invitations SET revoked_at=unixepoch()
    WHERE email=? AND used_at IS NULL AND revoked_at IS NULL`;
  if (action==="revoke") {
    const row=db.prepare(revoke+" AND expires_at>unixepoch()").run(email);
    console.log(row.changes ? "Приглашение отозвано." : "Активного приглашения нет.");
  } else if (action==="status") {
    const row=db.prepare(`SELECT CASE WHEN used_at IS NOT NULL THEN 'used'
      WHEN revoked_at IS NOT NULL THEN 'revoked' WHEN expires_at<=unixepoch() THEN 'expired'
      ELSE 'pending' END AS status,expires_at AS expiresAt FROM owner_invitations WHERE email=?`).get(email);
    console.log(JSON.stringify(row || {status:"missing"}));
  } else {
    const token=randomToken(), hash=await sha256(token);
    const url=new URL("/auth.html",origin);
    url.hash="owner_invite="+token;
    const issued=db.prepare(`INSERT INTO owner_invitations(email,token_hash,expires_at)
      SELECT ?,?,unixepoch()+259200 WHERE NOT EXISTS (SELECT 1 FROM users WHERE email=? COLLATE NOCASE)
      ON CONFLICT(email) DO UPDATE SET token_hash=excluded.token_hash,issued_at=excluded.issued_at,
        expires_at=excluded.expires_at,revoked_at=NULL WHERE owner_invitations.used_at IS NULL
      RETURNING expires_at`).get(email,hash,email);
    if (!issued) throw Error("This address is already registered. Use sign-in or resend verification.");
    if (action==="issue") console.log(url.href);
    else {
      const accepted=await deliverMail(env,{
        to:[email],subject:"КлинингКальк — приглашение для владельца компании",
        text:"Для регистрации компании откройте ссылку и укажите адрес, на который пришло письмо. Ссылка действует 72 часа. После регистрации подтвердите почту отдельным письмом.\n\n"+url.href
      });
      if (!accepted) {
        db.prepare(revoke+" AND token_hash=?").run(email,hash);
        throw Error("Provider did not confirm delivery. This invitation was invalidated.");
      }
      console.log("Почтовый сервис принял приглашение. Проверьте доставку отдельно.");
    }
  }
} finally { db.close(); }
