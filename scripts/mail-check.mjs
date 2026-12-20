import { deliverMail, mailConfigured } from "../functions/api/_lib/mail-delivery.js";
import { getEmailOrigin } from "../functions/api/_lib/email.js";

const env={...process.env,NODE_RUNTIME:"1"};
const args=process.argv.slice(2);
if (args.length && (args.length!==1 || args[0]!=="--send-test")) {
  throw Error("Use mail-check.mjs without arguments for offline checks or --send-test for one message");
}
if (!env.APP_ORIGIN || env.APP_ORIGIN!==env.PUBLIC_ORIGIN || !getEmailOrigin(null,env)) {
  throw Error("Expected matching canonical HTTPS APP_ORIGIN and PUBLIC_ORIGIN");
}
if (!mailConfigured(env)) throw Error("Mail provider configuration is incomplete");
if (!args.length) {
  console.log("Mail configuration accepted locally. Credentials and delivery have not been tested.");
} else {
  const ref=crypto.randomUUID().slice(0,8);
  const accepted=await deliverMail(env,{
    to:[env.MAIL_TEST_RECIPIENT],
    subject:"КлинингКальк. Проверка почты "+ref,
    text:"Тест почтового канала КлинингКальк. Номер проверки "+ref+". Вход в аккаунт не требуется."
  });
  if (!accepted) throw Error("Test message not confirmed. Check recipient, sender and provider settings");
  console.log("Provider accepted test "+ref+". Confirm receipt separately in the test mailbox.");
}
