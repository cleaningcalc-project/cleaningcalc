import { test, expect } from "@playwright/test";

const previewUrl = process.env.PREVIEW_URL || "https://integration-saas-order-harde.cleaningcalc.pages.dev";

test("guest calculator recalculates cleaning type, area and window quantity", async ({ page }) => {
  await page.goto(previewUrl, { waitUntil: "domcontentloaded" });

  const price = page.locator("#price");
  await expect(page.locator("#calculator")).toBeVisible();
  await expect(price).toContainText("4 950");

  await page.locator('[data-type="general"]').click();
  await expect(price).toContainText("8 800");

  await page.locator("#windowsCheck").check();
  await expect(page.locator("#windowsCountWrap")).toHaveClass(/visible/);
  await page.locator("#windowsCount").fill("4");
  await expect(price).toContainText("10 200");

  await page.locator("#area").fill("60");
  await expect(price).toContainText("11 000");

  await page.locator("#windowsCheck").uncheck();
  await expect(price).toContainText("9 600");
});
