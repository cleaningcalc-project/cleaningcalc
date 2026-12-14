import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const PREVIEW_URL = process.env.PREVIEW_URL || "";
const EXPECTED_PREVIEW_URL = "https://integration-saas-release-can.cleaningcalc.pages.dev";
const ACCOUNT_ID = "81ba1de7120a8a8d7fd3fd1f31d42110";
const PREVIEW_DATABASE_ID = "96778c5f-91bb-42ef-ba82-c03cb024cf5a";
const PREVIEW_DATABASE_NAME = "cleaningcalc-v2-preview";

assert.equal(PREVIEW_URL.replace(/\/$/, ""), EXPECTED_PREVIEW_URL, "Refusing to run outside the release-candidate Preview URL");
assert.equal(process.env.CLOUDFLARE_ACCOUNT_ID, ACCOUNT_ID, "Unexpected Cloudflare account");
assert.ok(process.env.CLOUDFLARE_API_TOKEN, "CLOUDFLARE_API_TOKEN is required for the isolated Preview D1 test");

const config = JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
const previewDb = config.env?.preview?.d1_databases?.find((entry) => entry.binding === "DB");
const productionDb = config.env?.production?.d1_databases?.find((entry) => entry.binding === "DB");
assert.equal(previewDb?.database_name, PREVIEW_DATABASE_NAME, "Preview D1 name mismatch");
assert.equal(previewDb?.database_id, PREVIEW_DATABASE_ID, "Preview D1 ID mismatch");
assert.notEqual(productionDb?.database_id, PREVIEW_DATABASE_ID, "Preview test must never target Production D1");

const origin = new URL(PREVIEW_URL).origin;
const sqlLiteral = (value) => "'" + String(value).replace(/'/g, "''") + "'";
function executePreviewSql(sql) {
  execFileSync("npx", [
    "wrangler", "d1", "execute", PREVIEW_DATABASE_NAME,
    "--remote", "--env", "preview", "--command", sql, "--json",
  ], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
    maxBuffer: 2 * 1024 * 1024,
  });
}
function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}
async function responseJson(response, label) {
  const raw = await response.text();
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${label} returned non-JSON (HTTP ${response.status})`);
  }
}
async function expectNotFound(url, label) {
  const response = await fetch(url);
  const body = await responseJson(response, label);
  assert.equal(response.status, 404, `${label} should be unavailable`);
  assert.equal(body.error, "quote_not_found", `${label} should return the generic not-found response`);
}

const suffix = randomUUID();
const companyId = `preview-quote-${suffix}`;
const userId = `preview-quote-user-${suffix}`;
const calculationId = `preview-quote-calc-${suffix}`;
const email = `preview-quote-${suffix}@example.test`;
const sessionToken = randomBytes(32).toString("base64url");
const sessionHash = sha256(sessionToken);
let primaryError;

try {
  const setupSql = [
    `INSERT INTO companies (id, name, city, phone) VALUES (${sqlLiteral(companyId)}, 'Preview Quote Lifecycle Fixture', 'Preview City', '+79990000001')`,
    `INSERT INTO users (id, email, password_hash, full_name, email_verified_at) VALUES (${sqlLiteral(userId)}, ${sqlLiteral(email)}, 'preview-fixture-not-a-login-hash', 'Preview Quote Test', unixepoch())`,
    `INSERT INTO company_memberships (company_id, user_id, role, is_active) VALUES (${sqlLiteral(companyId)}, ${sqlLiteral(userId)}, 'owner', 1)`,
    `INSERT INTO company_settings (company_id) VALUES (${sqlLiteral(companyId)})`,
    `INSERT INTO calculations (id, company_id, created_by, cleaning_type, area, rooms, bathrooms, windows_count, base_amount, extras_amount, adjustment_amount, total_amount, details_json, client_name_snapshot, client_phone_snapshot, client_city_snapshot) VALUES (${sqlLiteral(calculationId)}, ${sqlLiteral(companyId)}, ${sqlLiteral(userId)}, 'regular', 50, 2, 1, 0, 4500, 0, 0, 4500, '{"extras":[]}', 'Preview Quote Client', '+79990000002', 'Preview City')`,
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (${sqlLiteral(sessionHash)}, ${sqlLiteral(userId)}, unixepoch() + 3600)`,
  ].join(";\n");
  executePreviewSql(setupSql);

  const sessionHeaders = {
    Cookie: `__Host-ck_session=${sessionToken}`,
    Origin: origin,
    "Content-Type": "application/json",
  };
  async function createShare() {
    const response = await fetch(`${origin}/api/quotes/share`, {
      method: "POST",
      headers: sessionHeaders,
      body: JSON.stringify({ companyId, calculationId }),
    });
    const body = await responseJson(response, "quote share");
    assert.equal(response.status, 201, "Authenticated owner should create a public quote link");
    assert.equal(body.ok, true);
    assert.ok(body.id);
    assert.ok(body.url);
    assert.equal(new URL(body.url).origin, origin, "Public quote link must use the Preview origin");
    return { id: body.id, url: body.url, token: new URL(body.url).searchParams.get("t") };
  }

  const active = await createShare();
  assert.match(active.token, /^[A-Za-z0-9_-]{43}$/, "Public token must use the expected 32-byte base64url format");
  const opened = await fetch(`${origin}/api/quotes/public?t=${encodeURIComponent(active.token)}`);
  const quoteBody = await responseJson(opened, "active public quote");
  assert.equal(opened.status, 200, "A new public quote link should open against live Preview D1");
  assert.equal(quoteBody.quote.totalAmount, 4500);
  assert.equal(quoteBody.client.name, "Preview Quote Client");
  assert.equal(quoteBody.company.name, "Preview Quote Lifecycle Fixture");
  assert.equal(Object.hasOwn(quoteBody.client, "phone"), false, "Public quote response must not expose the customer's phone");

  const revokeResponse = await fetch(`${origin}/api/quotes/revoke`, {
    method: "POST",
    headers: sessionHeaders,
    body: JSON.stringify({ companyId, linkId: active.id }),
  });
  const revokeBody = await responseJson(revokeResponse, "quote revoke");
  assert.equal(revokeResponse.status, 200, "Authenticated owner should revoke the public quote link");
  assert.equal(revokeBody.revoked, true);
  await expectNotFound(`${origin}/api/quotes/public?t=${encodeURIComponent(active.token)}`, "revoked public quote");

  const expired = await createShare();
  executePreviewSql(
    `UPDATE public_quote_links SET expires_at = unixepoch() - 1 WHERE id = ${sqlLiteral(expired.id)} AND company_id = ${sqlLiteral(companyId)}`
  );
  await expectNotFound(`${origin}/api/quotes/public?t=${encodeURIComponent(expired.token)}`, "expired public quote");

  console.log("Live Preview D1 quote lifecycle passed: create, public retrieval, customer-phone exclusion, revoke and expiry.");
} catch (error) {
  primaryError = error;
  throw error;
} finally {
  const cleanupSql = [
    `DELETE FROM public_quote_links WHERE company_id = ${sqlLiteral(companyId)}`,
    `DELETE FROM calculations WHERE id = ${sqlLiteral(calculationId)}`,
    `DELETE FROM sessions WHERE token_hash = ${sqlLiteral(sessionHash)}`,
    `DELETE FROM company_settings WHERE company_id = ${sqlLiteral(companyId)}`,
    `DELETE FROM company_memberships WHERE company_id = ${sqlLiteral(companyId)} AND user_id = ${sqlLiteral(userId)}`,
    `DELETE FROM users WHERE id = ${sqlLiteral(userId)}`,
    `DELETE FROM companies WHERE id = ${sqlLiteral(companyId)}`,
  ].join(";\n");
  try {
    executePreviewSql(cleanupSql);
  } catch (cleanupError) {
    if (!primaryError) throw cleanupError;
    console.error(`Preview quote test fixture cleanup failed for isolated fixture ${companyId}.`);
  }
}
