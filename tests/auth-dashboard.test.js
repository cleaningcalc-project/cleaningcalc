import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const authHtml = readFileSync(new URL("../auth.html", import.meta.url), "utf8");
const appHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const authScript = authHtml.match(/<script>([\\s\\S]*)<\\/script>/)?.[1] || "";

test("authenticated users see an account dashboard instead of login and registration forms", () => {
  assert.match(authHtml, /id="authControls"/);
  assert.match(authHtml, /id="account" class="account hidden"/);
  assert.match(authScript, /async function loadAccount\\(\\)/);
  assert.match(authScript, /\$\\("authControls"\\)\\.classList\\.add\\("hidden"\\)/);
  assert.match(authScript, /Мой аккаунт/);
  assert.match(authScript, /Выйти из аккаунта/);
});

test("account dashboard offers calculator and company settings navigation", () => {
  assert.match(authScript, /calculatorLink\\.href = "\/"/);
  assert.match(authScript, /settingsLink\\.href = "\/\\?page=cabinet"/);
  assert.match(appHtml, /requestedPage==='cabinet'[\\s\\S]*showPage\\('cabinet'\\)/);
});

test("successful login and email verification remain on the account dashboard", () => {
  assert.doesNotMatch(authScript, /window\\.location\\.replace\\(["']\\/["']\\)/);
  const loginHandler = authScript.slice(
    authScript.indexOf('loginForm.addEventListener("submit"'),
    authScript.indexOf('registerForm.addEventListener("submit"')
  );
  assert.match(loginHandler, /await loadAccount\\(\\)/);
  const verifyHandler = authScript.slice(
    authScript.indexOf("async function verifyFromLink()"),
    authScript.indexOf("if (invitationToken)")
  );
  assert.match(verifyHandler, /await loadAccount\\(\\)/);
});
