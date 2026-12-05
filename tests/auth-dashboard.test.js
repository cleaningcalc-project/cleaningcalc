import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const authHtml = readFileSync(new URL("../auth.html", import.meta.url), "utf8");
const appHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const scriptStart = authHtml.lastIndexOf("<script>");
const scriptEnd = authHtml.lastIndexOf("</script>");
const authScript = authHtml.slice(scriptStart + "<script>".length, scriptEnd);

test("authenticated users see an account dashboard instead of login and registration forms", () => {
  assert.ok(authHtml.includes('id="authControls"'));
  assert.ok(authHtml.includes('id="account" class="account hidden"'));
  assert.ok(authScript.includes("async function loadAccount()"));
  assert.ok(authScript.includes('$("authControls").classList.add("hidden")'));
  assert.ok(authScript.includes('heading.textContent = "Мой аккаунт"'));
  assert.ok(authScript.includes('logout.textContent = "Выйти из аккаунта"'));
});

test("account dashboard offers calculator and company settings navigation", () => {
  assert.ok(authScript.includes('calculatorLink.href = "/"'));
  assert.ok(authScript.includes('settingsLink.href = "/?page=cabinet"'));
  assert.ok(appHtml.includes("requestedPage==='cabinet'"));
  assert.ok(appHtml.includes("showPage('cabinet')"));
});

test("successful login and email verification remain on the account dashboard", () => {
  assert.ok(!authScript.includes('window.location.replace("/")'));
  const loginStart = authScript.indexOf('loginForm.addEventListener("submit"');
  const loginEnd = authScript.indexOf('registerForm.addEventListener("submit"');
  const loginHandler = authScript.slice(loginStart, loginEnd);
  assert.ok(loginHandler.includes("await loadAccount();"));
  const verifyStart = authScript.indexOf("async function verifyFromLink()");
  const verifyEnd = authScript.indexOf("if (invitationToken)");
  const verifyHandler = authScript.slice(verifyStart, verifyEnd);
  assert.ok(verifyHandler.includes("await loadAccount();"));
});
