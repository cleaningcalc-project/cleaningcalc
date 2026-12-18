import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const candidate = "integration/saas-release-candidate";
const origin = "https://integration-saas-release-can.cleaningcalc.pages.dev";
const fingerprint = html => createHash("sha256").update(html.replace(/\r\n/g, "\n")).digest("hex");

test("UI fingerprint detects stale HTML and tolerates checkout line endings", () => {
  expect(fingerprint("A\r\n")).toBe(fingerprint("A\n"));
  expect(fingerprint("A")).not.toBe(fingerprint("B"));
});

test("Published Preview serves the release candidate index.html", async ({ request }) => {
  test.skip((process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME) !== candidate,
    "The shared Preview tracks only the release candidate");
  test.setTimeout(150000);
  const expected = fingerprint(readFileSync(new URL("../../index.html", import.meta.url), "utf8"));
  await expect.poll(async () => {
    try {
      const response = await request.get(origin + "/?ui_check=" + Date.now(), {
        headers: { "Cache-Control": "no-cache" }, timeout: 10000, maxRedirects: 0
      });
      try {
        if (response.status() !== 200) return "HTTP " + response.status();
        return fingerprint(await response.text());
      } finally {
        await response.dispose();
      }
    } catch (error) {
      return error.name;
    }
  }, { timeout: 120000, intervals: [3000, 5000, 10000],
    message: "Published HTML must match the candidate checkout" }).toBe(expected);
  console.log("Preview index.html verified SHA-256 " + expected);
});
