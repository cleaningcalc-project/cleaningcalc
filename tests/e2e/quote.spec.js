import { test, expect } from "@playwright/test";

const previewUrl = process.env.PREVIEW_URL || "https://integration-saas-order-harde.cleaningcalc.pages.dev";

test("public quote renders customer data as text and exposes only company contact", async ({ page }) => {
  await page.route("**/api/quotes/public?*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        quote: {
          id: "quote-1", type: "general", area: 60, rooms: 3, bathrooms: 1,
          windowsCount: 2, baseAmount: 9600, extrasAmount: 700,
          adjustmentAmount: 250, totalAmount: 10550,
          extras: [{ key: "windows", quantity: 2, amount: 700 }],
          createdAt: 1760000000, expiresAt: Math.floor(Date.now() / 1000) + 86400,
        },
        company: { name: "<img src=x onerror=alert(1)>", city: "Санкт-Петербург", phone: "+7 999 000-00-00" },
        client: { name: "<script>window.quoteXss=1</script>", city: "Санкт-Петербург" },
      }),
    });
  });

  await page.goto(previewUrl + "/quote.html?t=" + "a".repeat(43), { waitUntil: "domcontentloaded" });
  await expect(page.getByText("10 550 ₽").or(page.getByText("10 550 ₽"))).toBeVisible();
  await expect(page.getByText("<script>window.quoteXss=1</script>")).toBeVisible();
  await expect(page.locator("img[src=x]")).toHaveCount(0);
  await expect(page.locator("script")).toHaveCount(1);
  await expect(page.locator('a[href^="tel:"]')).toHaveAttribute("href", "tel:+79990000000");
  expect(await page.evaluate(() => window.quoteXss || 0)).toBe(0);
});

test("expired or revoked public quote displays a clear unavailable message", async ({ page }) => {
  await page.route("**/api/quotes/public?*", async (route) => {
    await route.fulfill({
      status: 404,
      contentType: "application/json",
      body: JSON.stringify({ error: "quote_not_found" }),
    });
  });

  await page.goto(previewUrl + "/quote.html?t=" + "b".repeat(43), { waitUntil: "domcontentloaded" });
  await expect(page.getByText(/Смета не найдена, срок действия ссылки истёк или ссылка была отозвана/)).toBeVisible();
});
