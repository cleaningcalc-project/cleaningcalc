import { readFileSync } from "node:fs";
import { test, expect } from "@playwright/test";

const url = process.env.PREVIEW_URL || "https://integration-saas-release-can.cleaningcalc.pages.dev";

test("mobile drawer restores focus and preserves calculator inputs across History", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url);
  const menu = page.locator("#menuToggle");
  await page.locator('[data-type="general"]').click();
  await page.locator("#windowsCheck").check();
  await page.locator("#windowsCount").fill("4");
  await expect(page.locator("#price")).toContainText("10 200");
  await menu.click();
  await expect(page.locator("#menuClose")).toBeFocused();
  await expect(page.locator("main")).toHaveJSProperty("inert", true);
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();
  for (const section of ["history", "calculator"]) {
    await menu.click();
    await page.locator('[data-page="' + section + '"]').click();
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await expect(page.locator("main")).toHaveJSProperty("inert", false);
    await expect(page.locator("#" + section)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  }
  await expect(page.locator("#windowsCount")).toHaveValue("4");
  await expect(page.locator("#price")).toContainText("10 200");
});

for (const source of ["candidate","preview"]) for (const width of [390, 1440]) {
  test(source + " payment requires matching receipt and retries safely at width " + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const keys = [];
    if (source === "candidate") {
      const body = readFileSync(new URL("../../index.html", import.meta.url), "utf8");
      await page.route(new URL(url).href, route => route.fulfill({ contentType: "text/html; charset=utf-8", body }));
    }
    await page.route("**/api/**", async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      if (path === "/api/payments" && req.method() === "POST") {
        const body = req.postDataJSON();
        keys.push(body.idempotencyKey);
        return route.fulfill({ json: keys.length === 1 ? {} : {
          ok: true, replayed: true, payment: { id: "p", orderId: body.orderId, paymentMethod: body.paymentMethod, amount: body.amount }
        } });
      }
      if (req.method() !== "GET") return route.abort();
      const data = {
        "/api/auth/me": { authenticated: true, user: { id: "u", fullName: "Tester" },
          companies: [{ companyId: "c", companyName: "Demo", role: "manager" }] },
        "/api/settings": { company: { name: "Demo" }, settings: {
          rates: { regular: 90, general: 160, after: 220 },
          extras: { windows: 350, fridge: 700, oven: 800, balcony: 900, ironing: 600, supplies: 400 }
        } },
        "/api/payments": { balances: [{ orderId: "ord", balanceAmount: 100, orderAmount: 100 }] }
      };
      return route.fulfill({ json: data[path] || { orders: [], customers: [], calculations: [], executors: [], links: [] } });
    });
    await page.goto(url);
    if (width < 800) await page.locator("#menuToggle").click();
    await page.locator("#financeTab").click();
    await page.locator("#paymentOrder").selectOption("ord");
    const amount = page.locator("#paymentAmount");
    await amount.fill("50");
    await page.locator("#recordPayment").click();
    await expect(page.locator("#paymentStatus")).toContainText("Не удалось подтвердить");
    await expect(amount).toHaveValue("50");
    await page.locator("#recordPayment").click();
    const confirmed = page.locator("#paymentStatus");
    if (source === "candidate") await expect(confirmed).toHaveText("Оплата записана ранее.");
    else await expect(confirmed).toHaveText(/^(Платёж был записан ранее|Оплата записана ранее)\.$/);
    await expect(amount).toHaveValue("");
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
  });
}
