import { test, expect } from "@playwright/test";

const previewUrl = process.env.PREVIEW_URL || "https://integration-saas-release-can.cleaningcalc.pages.dev";

test("manager can review and revoke a customer quote link from company history", async ({ page }) => {
  let revoked = false;

  await page.route("**/api/auth/me", async (route) => {
    // Keep the session unresolved long enough to reproduce a user opening History immediately.
    await new Promise((resolve) => setTimeout(resolve, 350));
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        authenticated: true,
        user: { id: "manager-1", email: "manager@example.test", fullName: "Test Manager" },
        companies: [{ companyId: "company-1", companyName: "Test Cleaning", role: "manager" }],
      }),
    });
  });
  await page.route("**/api/settings?*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        company: { id: "company-1", name: "Test Cleaning", city: "Санкт-Петербург", phone: "+79990000000" },
        settings: {
          rates: { regular: 90, general: 160, after: 220 },
          extras: { windows: 350, fridge: 700, oven: 800, balcony: 900, ironing: 600, supplies: 400 },
          validDays: 7,
        },
      }),
    });
  });
  await page.route("**/api/calculations?*", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ calculations: [] }) });
  });
  await page.route("**/api/customers?*", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ customers: [] }) });
  });
  await page.route("**/api/orders/assignees?*", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ executors: [] }) });
  });
  await page.route("**/api/orders?*", async (route) => {
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ orders: [] }) });
  });
  await page.route("**/api/quotes?*", async (route) => {
    const link = {
      id: "quote-link-1",
      clientName: "Клиент тест",
      totalAmount: 5200,
      createdAt: 1760000000,
      expiresAt: Math.floor(Date.now() / 1000) + 86400,
      revokedAt: revoked ? Math.floor(Date.now() / 1000) : null,
    };
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ links: [link] }),
    });
  });
  await page.route("**/api/quotes/revoke", async (route) => {
    revoked = true;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, revoked: true }),
    });
  });
  page.on("dialog", (dialog) => dialog.accept());

  await page.goto(previewUrl, { waitUntil: "domcontentloaded" });
  // Open History before the delayed session request resolves.
  await page.locator('button.tab[data-page="history"]').click();
  await expect(page.locator("#history")).toHaveClass(/active/);
  await expect(page.locator("#ordersTab")).toBeVisible();
  await expect(page.locator("#quoteLinksCard")).toBeVisible();

  console.log("history class:", await page.locator("#history").getAttribute("class"));
  console.log("quote card html:", await page.locator("#quoteLinksCard").evaluate((element) => element.outerHTML));
  console.log("quote title style:", await page.locator("#quoteLinksCard strong").evaluate((element) => { const style = getComputedStyle(element); const rect = element.getBoundingClientRect(); return { display: style.display, visibility: style.visibility, opacity: style.opacity, rect: { width: rect.width, height: rect.height }, parentDisplay: getComputedStyle(element.parentElement).display, cardDisplay: getComputedStyle(document.querySelector("#quoteLinksCard")).display }; }));
  console.log("visibility trace:", await page.locator("#quoteLinksList strong").evaluate((element) => { const result=[]; let node=element; while(node){ const style=getComputedStyle(node); const rect=node.getBoundingClientRect(); result.push({tag:node.tagName,id:node.id,className:node.className,display:style.display,visibility:style.visibility,opacity:style.opacity,width:rect.width,height:rect.height}); node=node.parentElement; } return result; }));
  await expect(page.getByText("Клиент тест")).toBeVisible();
  await expect(page.getByRole("button", { name: "Отозвать ссылку" })).toBeVisible();
  await page.getByRole("button", { name: "Отозвать ссылку" }).click();

  await expect(page.getByText(/Отозвана/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Отозвать ссылку" })).toHaveCount(0);
});
