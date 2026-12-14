import { test, expect } from "@playwright/test";

const PREVIEW_URL = process.env.PREVIEW_URL || "https://integration-saas-release-can.cleaningcalc.pages.dev";

test("marketing landing page is responsive and opens registration", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${PREVIEW_URL}/landing.html`);

  await expect(page.locator("h1")).toContainText("Больше порядка в клининге");
  await expect(page.locator("#heroRegister")).toBeVisible();
  await expect(page.locator("#features")).toBeVisible();

  const hasHorizontalOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth
  );
  expect(hasHorizontalOverflow).toBe(false);

  await page.locator("#heroRegister").click();
  await expect(page).toHaveURL(/\/auth\.html\?mode=register$/);
  await expect(page.locator("#registerForm")).toBeVisible();
  await expect(page.locator("#registerTab")).toHaveClass(/active/);
});
