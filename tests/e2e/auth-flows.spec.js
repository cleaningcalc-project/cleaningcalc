import { test, expect } from "@playwright/test";

const previewUrl = process.env.PREVIEW_URL || "https://integration-saas-release-can.cleaningcalc.pages.dev";
const authUrl = new URL("/auth.html", previewUrl).toString();

async function openGuestAuth(page, suffix = "") {
  await page.route("**/api/auth/me", async (route) => {
    await route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({ authenticated: false }),
    });
  });
  await page.goto(authUrl + suffix, { waitUntil: "domcontentloaded" });
  await expect(page.locator("#authControls")).toBeVisible();
}

test("registration form submits company details and displays the email verification state", async ({ page }) => {
  await openGuestAuth(page);
  let submitted;

  await page.route("**/api/auth/register", async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({
      status: 202,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        verificationEmailSent: true,
        message: "Проверьте почту и подтвердите адрес, чтобы активировать аккаунт.",
      }),
    });
  });

  await page.locator("#registerTab").click();
  await page.locator('#registerForm input[name="fullName"]').fill("Тестовый владелец");
  await page.locator('#registerForm input[name="companyName"]').fill("Тестовая клининговая компания");
  await page.locator('#registerForm input[name="email"]').fill("owner@example.test");
  await page.locator('#registerForm input[name="city"]').fill("Санкт-Петербург");
  await page.locator('#registerForm input[name="phone"]').fill("+7 999 000-00-00");
  await page.locator('#registerForm input[name="password"]').fill("Secure-test-password-2026");
  await page.locator('#registerForm button[type="submit"]').click();

  await expect(page.locator("#message")).toContainText("подтвердите адрес");
  expect(submitted).toMatchObject({
    fullName: "Тестовый владелец",
    companyName: "Тестовая клининговая компания",
    email: "owner@example.test",
    city: "Санкт-Петербург",
    phone: "+7 999 000-00-00",
    password: "Secure-test-password-2026",
  });
});

test("unverified login offers a resend action for the same email address", async ({ page }) => {
  await openGuestAuth(page);
  let resentEmail = null;

  await page.route("**/api/auth/login", async (route) => {
    await route.fulfill({
      status: 403,
      contentType: "application/json",
      body: JSON.stringify({ error: "email_not_verified" }),
    });
  });
  await page.route("**/api/auth/resend-verification", async (route) => {
    resentEmail = route.request().postDataJSON().email;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, message: "Если аккаунт существует, письмо будет отправлено." }),
    });
  });

  await page.locator('#loginForm input[name="email"]').fill("owner@example.test");
  await page.locator('#loginForm input[name="password"]').fill("Secure-test-password-2026");
  await page.locator('#loginForm button[type="submit"]').click();
  await expect(page.locator("#message")).toContainText("подтвердите электронную почту");
  await expect(page.locator("#resendButton")).toBeVisible();
  await page.locator("#resendButton").click();

  await expect(page.locator("#message")).toContainText("письмо будет отправлено");
  expect(resentEmail).toBe("owner@example.test");
});

test("password recovery request and reset form use separate API steps", async ({ page }) => {
  await openGuestAuth(page);
  let requestedEmail = null;
  let resetPayload = null;

  await page.route("**/api/auth/request-password-reset", async (route) => {
    requestedEmail = route.request().postDataJSON().email;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, message: "Если аккаунт существует, письмо со ссылкой будет отправлено." }),
    });
  });
  await page.locator("#forgotPasswordButton").click();
  await page.locator('#resetRequestForm input[name="email"]').fill("owner@example.test");
  await page.locator('#resetRequestForm button[type="submit"]').click();
  await expect(page.locator("#message")).toContainText("письмо со ссылкой");
  expect(requestedEmail).toBe("owner@example.test");

  await page.goto(authUrl + "?reset_password=" + "r".repeat(43), { waitUntil: "domcontentloaded" });
  await page.route("**/api/auth/reset-password", async (route) => {
    resetPayload = route.request().postDataJSON();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, message: "Пароль изменён. Теперь войдите с новым паролем." }),
    });
  });
  await expect(page.locator("#resetPasswordForm")).toBeVisible();
  await page.locator('#resetPasswordForm input[name="password"]').fill("New-secure-password-2026");
  await page.locator('#resetPasswordForm button[type="submit"]').click();

  await expect(page.locator("#loginForm")).toBeVisible();
  await expect(page.locator("#message")).toContainText("Пароль изменён");
  expect(resetPayload).toMatchObject({
    password: "New-secure-password-2026",
    token: "r".repeat(43),
  });
});

test("invitation registration hides company creation and submits the invitation token", async ({ page }) => {
  await openGuestAuth(page, "?invite=" + "i".repeat(43));
  let submitted = null;

  await page.route("**/api/auth/register", async (route) => {
    submitted = route.request().postDataJSON();
    await route.fulfill({
      status: 202,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, message: "Проверьте почту и подтвердите адрес." }),
    });
  });

  await expect(page.locator("#companyField")).toBeHidden();
  await expect(page.locator("#registerForm")).toBeVisible();
  await page.locator('#registerForm input[name="fullName"]').fill("Приглашённый сотрудник");
  await page.locator('#registerForm input[name="email"]').fill("staff@example.test");
  await page.locator('#registerForm input[name="password"]').fill("Secure-test-password-2026");
  await page.locator('#registerForm button[type="submit"]').click();

  await expect(page.locator("#message")).toContainText("подтвердите адрес");
  expect(submitted).toMatchObject({
    fullName: "Приглашённый сотрудник",
    email: "staff@example.test",
    password: "Secure-test-password-2026",
    invitationToken: "i".repeat(43),
  });
  expect(submitted.companyName).toBeUndefined();
});
