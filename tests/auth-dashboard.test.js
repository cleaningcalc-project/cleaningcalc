import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const authHtml = readFileSync(new URL("../auth.html", import.meta.url), "utf8");
const appHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const scriptStart = authHtml.lastIndexOf("<script>");
const scriptEnd = authHtml.lastIndexOf("</script>");
const authScript = authHtml.slice(scriptStart + "<script>".length, scriptEnd);

test("authenticated users are redirected from the auth page to the calculator homepage", () => {
  assert.ok(authScript.includes('location.replace("/")'));
  assert.ok(authScript.includes('async function loadAccount()'));
  assert.ok(authScript.includes('fetch("/api/auth/me"'));
  assert.ok(authScript.includes('if (response.status === 401)'));
});

test("successful login and email verification return users to the calculator", () => {
  assert.ok(authScript.includes('location.replace("/")'));
  const loginStart = authScript.indexOf('loginForm.addEventListener("submit"');
  const loginEnd = authScript.indexOf('registerForm.addEventListener("submit"');
  const loginHandler = authScript.slice(loginStart, loginEnd);
  assert.ok(loginHandler.includes("await loadAccount();"));
  assert.ok(authScript.includes('await api("/api/auth/verify", { token });\n    await loadAccount();'));
});

test("calculator is the default application page and company settings remain available", () => {
  assert.ok(appHtml.includes('class="page active" id="calculator"'));
  assert.ok(appHtml.includes("requestedPage==='cabinet'"));
  assert.ok(appHtml.includes("showPage('cabinet')"));
});
