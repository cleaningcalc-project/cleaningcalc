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
const companyA = `preview-quote-a-${suffix}`;
const companyB = `preview-quote-b-${suffix}`;
const identities = Object.fromEntries(["ownerA", "administratorA", "managerA", "executorA", "ownerB"].map((key) => {
  const userId = `preview-quote-user-${key}-${suffix}`;
  const token = randomBytes(32).toString("base64url");
  return [key, { userId, email: `preview-quote-${key}-${suffix}@example.test`, token, tokenHash: sha256(token) }];
}));
const calculationA = `preview-quote-calc-a-${suffix}`;
const calculationB = `preview-quote-calc-b-${suffix}`;
let primaryError;

try {
  const setupStatements = [
    `INSERT INTO companies (id, name, city, phone) VALUES (${sqlLiteral(companyA)}, 'Preview Quote Fixture A', 'Preview City A', '+79990000001')`,
    `INSERT INTO companies (id, name, city, phone) VALUES (${sqlLiteral(companyB)}, 'Preview Quote Fixture B', 'Preview City B', '+79990000003')`,
    ...Object.values(identities).map((identity) =>
      `INSERT INTO users (id, email, password_hash, full_name, email_verified_at) VALUES (${sqlLiteral(identity.userId)}, ${sqlLiteral(identity.email)}, 'preview-fixture-not-a-login-hash', 'Preview Quote Test', unixepoch())`
    ),
    ...["ownerA", "administratorA", "managerA", "executorA"].map((key) =>
      `INSERT INTO company_memberships (company_id, user_id, role, is_active) VALUES (${sqlLiteral(companyA)}, ${sqlLiteral(identities[key].userId)}, ${sqlLiteral(({ ownerA: "owner", administratorA: "administrator", managerA: "manager", executorA: "executor" })[key])}, 1)`
    ),
    `INSERT INTO company_memberships (company_id, user_id, role, is_active) VALUES (${sqlLiteral(companyB)}, ${sqlLiteral(identities.ownerB.userId)}, 'owner', 1)`,
    `INSERT INTO company_settings (company_id) VALUES (${sqlLiteral(companyA)})`,
    `INSERT INTO company_settings (company_id) VALUES (${sqlLiteral(companyB)})`,
    `INSERT INTO calculations (id, company_id, created_by, cleaning_type, area, rooms, bathrooms, windows_count, base_amount, extras_amount, adjustment_amount, total_amount, details_json, client_name_snapshot, client_phone_snapshot, client_city_snapshot) VALUES (${sqlLiteral(calculationA)}, ${sqlLiteral(companyA)}, ${sqlLiteral(identities.ownerA.userId)}, 'regular', 50, 2, 1, 0, 4500, 0, 0, 4500, '{"extras":[]}', 'Preview Quote Client A', '+79990000002', 'Preview City A')`,
    `INSERT INTO calculations (id, company_id, created_by, cleaning_type, area, rooms, bathrooms, windows_count, base_amount, extras_amount, adjustment_amount, total_amount, details_json, client_name_snapshot, client_phone_snapshot, client_city_snapshot) VALUES (${sqlLiteral(calculationB)}, ${sqlLiteral(companyB)}, ${sqlLiteral(identities.ownerB.userId)}, 'regular', 60, 2, 1, 0, 5400, 0, 0, 5400, '{"extras":[]}', 'Preview Quote Client B', '+79990000004', 'Preview City B')`,
    ...Object.values(identities).map((identity) =>
      `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (${sqlLiteral(identity.tokenHash)}, ${sqlLiteral(identity.userId)}, unixepoch() + 3600)`
    ),
  ];
  executePreviewSql(setupStatements.join(";\n"));

  async function apiPost(path, identity, body) {
    return await fetch(`${origin}${path}`, {
      method: "POST",
      headers: {
        Cookie: `__Host-ck_session=${identity.token}`,
        Origin: origin,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  }
  async function createShare(identity, companyId, calculationId) {
    const response = await apiPost("/api/quotes/share", identity, { companyId, calculationId });
    const body = await responseJson(response, "quote share");
    assert.equal(response.status, 201, "Owner, administrator and manager should create public quote links");
    assert.equal(body.ok, true);
    assert.ok(body.id);
    assert.ok(body.url);
    assert.equal(new URL(body.url).origin, origin, "Public quote link must use the Preview origin");
    const token = new URL(body.url).searchParams.get("t");
    assert.match(token, /^[A-Za-z0-9_-]{43}$/, "Public token must use the expected 32-byte base64url format");
    return { id: body.id, url: body.url, token };
  }
  async function revokeShare(identity, companyId, linkId) {
    return await apiPost("/api/quotes/revoke", identity, { companyId, linkId });
  }

  // Owner: create, open, confirm the public projection and revoke.
  const active = await createShare(identities.ownerA, companyA, calculationA);
  const opened = await fetch(`${origin}/api/quotes/public?t=${encodeURIComponent(active.token)}`);
  const quoteBody = await responseJson(opened, "active public quote");
  assert.equal(opened.status, 200, "A new public quote link should open against live Preview D1");
  assert.equal(quoteBody.quote.totalAmount, 4500);
  assert.equal(quoteBody.client.name, "Preview Quote Client A");
  assert.equal(quoteBody.company.name, "Preview Quote Fixture A");
  assert.equal(Object.hasOwn(quoteBody.client, "phone"), false, "Public quote response must not expose the customer's phone");
  const ownerRevoke = await revokeShare(identities.ownerA, companyA, active.id);
  const ownerRevokeBody = await responseJson(ownerRevoke, "owner quote revoke");
  assert.equal(ownerRevoke.status, 200);
  assert.equal(ownerRevokeBody.revoked, true);
  await expectNotFound(`${origin}/api/quotes/public?t=${encodeURIComponent(active.token)}`, "revoked public quote");

  // Administrator and manager have quote-management permissions in their own company.
  const adminLink = await createShare(identities.administratorA, companyA, calculationA);
  const adminRevoke = await revokeShare(identities.administratorA, companyA, adminLink.id);
  assert.equal(adminRevoke.status, 200, "Administrator should revoke a quote link");
  const managerLink = await createShare(identities.managerA, companyA, calculationA);
  const managerRevoke = await revokeShare(identities.managerA, companyA, managerLink.id);
  assert.equal(managerRevoke.status, 200, "Manager should revoke a quote link");

  // Executor has no quote-sharing or revocation permission.
  const executorShare = await apiPost("/api/quotes/share", identities.executorA, { companyId: companyA, calculationId: calculationA });
  assert.equal(executorShare.status, 403, "Executor must not create public quote links");
  const protectedLink = await createShare(identities.ownerA, companyA, calculationA);
  const executorRevoke = await revokeShare(identities.executorA, companyA, protectedLink.id);
  assert.equal(executorRevoke.status, 403, "Executor must not revoke public quote links");
  const ownerCleanupRevoke = await revokeShare(identities.ownerA, companyA, protectedLink.id);
  assert.equal(ownerCleanupRevoke.status, 200);

  // A manager from company A must not share or revoke company B's quote.
  const crossTenantShare = await apiPost("/api/quotes/share", identities.managerA, { companyId: companyB, calculationId: calculationB });
  assert.equal(crossTenantShare.status, 403, "A manager from another company must not share its calculation");
  const companyBLink = await createShare(identities.ownerB, companyB, calculationB);
  const crossTenantRevoke = await revokeShare(identities.managerA, companyB, companyBLink.id);
  assert.equal(crossTenantRevoke.status, 403, "A manager from another company must not revoke its quote");
  const companyBPublic = await fetch(`${origin}/api/quotes/public?t=${encodeURIComponent(companyBLink.token)}`);
  const companyBBody = await responseJson(companyBPublic, "company B public quote");
  assert.equal(companyBPublic.status, 200);
  assert.equal(companyBBody.company.name, "Preview Quote Fixture B");
  const ownerBRevoke = await revokeShare(identities.ownerB, companyB, companyBLink.id);
  assert.equal(ownerBRevoke.status, 200);

  // Expiry is enforced by the deployed public endpoint and the real Preview D1 row.
  const expired = await createShare(identities.ownerA, companyA, calculationA);
  executePreviewSql(
    `UPDATE public_quote_links SET expires_at = unixepoch() - 1 WHERE id = ${sqlLiteral(expired.id)} AND company_id = ${sqlLiteral(companyA)}`
  );
  await expectNotFound(`${origin}/api/quotes/public?t=${encodeURIComponent(expired.token)}`, "expired public quote");

  console.log("Live Preview D1 quote checks passed: owner/admin/manager/executor permissions, cross-company denial, public retrieval, phone exclusion, revoke and expiry.");
} catch (error) {
  primaryError = error;
  throw error;
} finally {
  const sessionHashes = Object.values(identities).map((identity) => sqlLiteral(identity.tokenHash)).join(", ");
  const userIds = Object.values(identities).map((identity) => sqlLiteral(identity.userId)).join(", ");
  const cleanupSql = [
    `DELETE FROM public_quote_links WHERE company_id IN (${sqlLiteral(companyA)}, ${sqlLiteral(companyB)})`,
    `DELETE FROM calculations WHERE id IN (${sqlLiteral(calculationA)}, ${sqlLiteral(calculationB)})`,
    `DELETE FROM sessions WHERE token_hash IN (${sessionHashes})`,
    `DELETE FROM company_settings WHERE company_id IN (${sqlLiteral(companyA)}, ${sqlLiteral(companyB)})`,
    `DELETE FROM company_memberships WHERE company_id IN (${sqlLiteral(companyA)}, ${sqlLiteral(companyB)})`,
    `DELETE FROM users WHERE id IN (${userIds})`,
    `DELETE FROM companies WHERE id IN (${sqlLiteral(companyA)}, ${sqlLiteral(companyB)})`,
  ].join(";\n");
  try {
    executePreviewSql(cleanupSql);
  } catch (cleanupError) {
    if (!primaryError) throw cleanupError;
    console.error(`Preview quote test fixture cleanup failed for isolated fixtures ${companyA} and ${companyB}.`);
  }
}
