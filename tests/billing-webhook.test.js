import test from "node:test";
import assert from "node:assert/strict";
import { verifyTimestampedHmacWebhook } from "../functions/api/_lib/billing-webhook.js";

async function signature(body, timestamp, secret) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const bytes = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${body}`));
  const hex = Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, "0")).join("");
  return `t=${timestamp},v1=${hex}`;
}

const SECRET = "test-webhook-secret-at-least-16";
const NOW = 1_800_000_000;
const BODY = '{"id":"evt_test","type":"subscription.updated"}';

test("timestamped webhook HMAC accepts an authentic raw-body signature", async () => {
  const header = await signature(BODY, NOW, SECRET);
  assert.equal(await verifyTimestampedHmacWebhook({
    rawBody: BODY, signatureHeader: header, secret: SECRET, nowSeconds: NOW,
  }), true);
});

test("webhook HMAC rejects a modified body", async () => {
  const header = await signature(BODY, NOW, SECRET);
  assert.equal(await verifyTimestampedHmacWebhook({
    rawBody: BODY + " ", signatureHeader: header, secret: SECRET, nowSeconds: NOW,
  }), false);
});

test("webhook HMAC rejects an invalid secret", async () => {
  const header = await signature(BODY, NOW, SECRET);
  assert.equal(await verifyTimestampedHmacWebhook({
    rawBody: BODY, signatureHeader: header, secret: "another-secret-at-least-16",
    nowSeconds: NOW,
  }), false);
});

test("webhook HMAC rejects stale and future timestamps outside tolerance", async () => {
  const stale = await signature(BODY, NOW - 301, SECRET);
  const future = await signature(BODY, NOW + 301, SECRET);
  for (const header of [stale, future]) {
    assert.equal(await verifyTimestampedHmacWebhook({
      rawBody: BODY, signatureHeader: header, secret: SECRET, nowSeconds: NOW,
    }), false);
  }
});

test("webhook HMAC rejects malformed headers and short secrets", async () => {
  assert.equal(await verifyTimestampedHmacWebhook({
    rawBody: BODY, signatureHeader: "v1=invalid", secret: SECRET, nowSeconds: NOW,
  }), false);
  const header = await signature(BODY, NOW, SECRET);
  assert.equal(await verifyTimestampedHmacWebhook({
    rawBody: BODY, signatureHeader: header, secret: "short", nowSeconds: NOW,
  }), false);
});

test("webhook HMAC accepts any valid v1 signature among multiple signatures", async () => {
  const header = await signature(BODY, NOW, SECRET);
  const valid = header.slice(header.indexOf("v1=") + 3);
  assert.equal(await verifyTimestampedHmacWebhook({
    rawBody: BODY, signatureHeader: `t=${NOW},v1=${"0".repeat(64)},v1=${valid}`,
    secret: SECRET, nowSeconds: NOW,
  }), true);
});


test("webhook HMAC rejects ambiguous duplicate timestamps", async () => {
  const valid = await signature(BODY, NOW, SECRET);
  assert.equal(await verifyTimestampedHmacWebhook({
    rawBody: BODY, signatureHeader: `t=${NOW},${valid}`,
    secret: SECRET, nowSeconds: NOW,
  }), false);
});

test("webhook HMAC rejects malformed v1 entries even beside a valid signature", async () => {
  const valid = await signature(BODY, NOW, SECRET);
  assert.equal(await verifyTimestampedHmacWebhook({
    rawBody: BODY, signatureHeader: `${valid},v1=not-a-digest`,
    secret: SECRET, nowSeconds: NOW,
  }), false);
});
