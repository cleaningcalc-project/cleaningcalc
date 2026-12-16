import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../../auth.html", import.meta.url), "utf8");
for (const width of [320, 390, 1440]) {
  test("Recovery tracks corrected email and invitation is distinct at " + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 820 });
    await page.route("**/*", route => route.request().resourceType() === "document"
      ? route.fulfill({ contentType: "text/html; charset=utf-8", body: html })
      : route.fulfill({ status: 401, json: { error: "unauthorized" } }));
    const url = "https://example.test/auth.html";
    await page.goto(url);
    const recovery = page.locator("#resetRequestForm input");
    for (const address of ["first@example.test", "corrected@example.test", ""]) {
      await page.locator("#loginForm input[type=email]").fill(address);
      await page.locator("#forgotPasswordButton").click();
      await expect(recovery).toHaveValue(address);
      await expect(recovery).toBeFocused();
      await expect(page.locator("#registrationNote")).toBeHidden();
      await expect(page.locator(".tabs .active")).toHaveCount(0);
      await page.locator("#backToLogin").click();
    }
    await page.locator("#registerTab").click();
    await expect(page.locator("#registrationNote")).toBeVisible();
    await expect(page.locator("#companyField")).toBeVisible();
    await page.goto(url + "?invite=fixture");
    await expect(page.locator("#companyField")).toBeHidden();
    await expect(page.locator("#registerForm button[type=submit]")).toHaveText("Создать аккаунт сотрудника");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}
