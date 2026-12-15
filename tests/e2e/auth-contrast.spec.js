import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const url = process.env.PREVIEW_URL || "https://integration-saas-release-can.cleaningcalc.pages.dev";
for (const width of [390, 1440]) {
  test("blue sign-in, registration and legible calculator labels at " + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    // The branch preview can lag behind CI. Render the exact HTML under review.
    await page.route("**/api/**", route => route.fulfill({ status: 401, json: { authenticated: false } }));
    for (const file of ["auth.html", "index.html"]) {
      const target = new URL("/" + file, url).href;
      await page.route(target, route => route.fulfill({
        contentType: "text/html; charset=utf-8", body: readFileSync(file, "utf8")
      }));
      await page.goto(target);
      if (file === "auth.html") {
        await expect(page.locator("header .logo svg")).toBeVisible();
        for (const mode of ["login", "register"]) {
          await page.locator("#" + mode + "Tab").click();
          const form = page.locator("#" + mode + "Form");
          await expect(form).toBeVisible();
          await expect(form.locator("input[type=email]")).toHaveCSS("font-size", "16px");
          await expect(form.locator("button[type=submit]")).toHaveCSS("background-image", /rgb\(23, 102, 215\)/);
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        }
      } else {
        const labels = page.locator(".intro-points span");
        await expect(labels).toHaveCount(3);
        for (const label of await labels.all()) {
          await expect(label).toBeVisible();
          await expect(label).toHaveCSS("color", "rgb(32, 63, 102)");
          await expect(label).toHaveCSS("font-size", width === 390 ? "13px" : "14px");
        }
      }
    }
  });
}
