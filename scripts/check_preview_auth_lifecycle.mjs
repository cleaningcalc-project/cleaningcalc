import assert from "node:assert/strict";
import { createHash, pbkdf2Sync, randomBytes, randomUUID } from "node:crypto";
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
assert.notEqual(productionDb?.database_id, PREVIEW_DATABASE_ID, "Auth test must never target Production D1");

const origin = new URL(PREVIEW_URL).origin;
const sqlLiteral = (value) => "'" + String(value).replace(/'/g, "''") + "'";
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(32).toString("base64url");
const passwordHash = (password) => {
  const salt = randomBytes(16);
  const digest = pbkdf2Sync(password, salt, 100000, 32, "sha256");
  return `pbkdf2-sha256$100000$${salt.toString("base64url")}$${digest.toString("base64url")}`;
};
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
async function responseJson(response, label) {
  const raw = await response.text();
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${label} returned non-JSON (HTTP ${response.status})`);
  }
}
function sessionCookie(response) {
  const header = response.headers.get("set-cookie") || "";
  const pair = header.split(";", 1)[0];
  assert.match(pair, /^__Host-ck_session=[A-Za-z0-9_-]+$/, "Expected secure application session cookie");
  return pair;
}
function headers(cookie) {
  return {
    Cookie: cookie,
    Origin: origin,
    "Content-Type": "application/json",
  };
}

const suffix = randomUUID();
const companyId = `preview-auth-company-${suffix}`;
const otherCompanyId = `preview-auth-other-${suffix}`;
const ownerId = `preview-auth-owner-${suffix}`;
const staffId = `preview-auth-staff-${suffix}`;
const ownerEmail = `preview-auth-owner-${suffix}@example.test`;
const staffEmail = `preview-auth-staff-${suffix}@example.test`;
const ownerPassword = "Preview-owner-password-2026";
const newOwnerPassword = "Preview-owner-new-password-2026";
const staffPassword = "Preview-staff-password-2026";
const ownerVerifyToken = token();
const staffVerifyToken = token();
const resetToken = token();
const invitationToken = token();
const invitationId = `preview-auth-invite-${suffix}`;
const ownerHash = passwordHash(ownerPassword);
const staffHash = passwordHash(staffPassword);
let primaryError;

try {
  const setupSql = [
    `INSERT INTO companies (id, name, city, phone) VALUES (${sqlLiteral(companyId)}, 'Preview Auth Lifecycle Fixture', 'Preview City', '+79990000001')`,
    `INSERT INTO companies (id, name, city, phone) VALUES (${sqlLiteral(otherCompanyId)}, 'Preview Auth Isolation Fixture', 'Other City', '+79990000003')`,
    `INSERT INTO users (id, email, password_hash, full_name) VALUES (${sqlLiteral(ownerId)}, ${sqlLiteral(ownerEmail)}, ${sqlLiteral(ownerHash)}, 'Preview Owner')`,
    `INSERT INTO users (id, email, password_hash, full_name) VALUES (${sqlLiteral(staffId)}, ${sqlLiteral(staffEmail)}, ${sqlLiteral(staffHash)}, 'Preview Invited Staff')`,
    `INSERT INTO company_memberships (company_id, user_id, role, is_active) VALUES (${sqlLiteral(companyId)}, ${sqlLiteral(ownerId)}, 'owner', 1)`,
    `INSERT INTO company_memberships (company_id, user_id, role, is_active) VALUES (${sqlLiteral(companyId)}, ${sqlLiteral(staffId)}, 'manager', 0)`,
    `INSERT INTO company_settings (company_id) VALUES (${sqlLiteral(companyId)})`,
    `INSERT INTO company_settings (company_id) VALUES (${sqlLiteral(otherCompanyId)})`,
    `INSERT INTO invitations (id, company_id, email, role, token_hash, invited_by, expires_at) VALUES (${sqlLiteral(invitationId)}, ${sqlLiteral(companyId)}, ${sqlLiteral(staffEmail)}, 'manager', ${sqlLiteral(sha256(invitationToken))}, ${sqlLiteral(ownerId)}, unixepoch() + 3600)`,
    `INSERT INTO email_verification_tokens (token_hash, user_id, expires_at, invitation_id) VALUES (${sqlLiteral(sha256(ownerVerifyToken))}, ${sqlLiteral(ownerId)}, unixepoch() + 1800, NULL)`,
    `INSERT INTO email_verification_tokens (token_hash, user_id, expires_at, invitation_id) VALUES (${sqlLiteral(sha256(staffVerifyToken))}, ${sqlLiteral(staffId)}, unixepoch() + 1800, ${sqlLiteral(invitationId)})`,
    `INSERT INTO password_reset_tokens (token_hash, user_id, expires_at) VALUES (${sqlLiteral(sha256(resetToken))}, ${sqlLiteral(ownerId)}, unixepoch() + 1800)`,
  ].join(";\n");
  executePreviewSql(setupSql);

  const ownerVerify = await fetch(`${origin}/api/auth/verify`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ token: ownerVerifyToken }),
  });
  const ownerVerifyBody = await responseJson(ownerVerify, "owner email verification");
  assert.equal(ownerVerify.status, 200, "Owner verification must activate the account");
  assert.equal(ownerVerifyBody.ok, true);
  let ownerCookie = sessionCookie(ownerVerify);

  const ownerMe = await fetch(`${origin}/api/auth/me`, { headers: { Cookie: ownerCookie } });
  const ownerMeBody = await responseJson(ownerMe, "owner session");
  assert.equal(ownerMe.status, 200);
  assert.equal(ownerMeBody.authenticated, true);
  assert.equal(ownerMeBody.companies.some((company) => company.companyId === companyId && company.role === "owner"), true);

  const reset = await fetch(`${origin}/api/auth/reset-password`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ token: resetToken, password: newOwnerPassword }),
  });
  const resetBody = await responseJson(reset, "password reset");
  assert.equal(reset.status, 200, "A valid reset token must update the password");
  assert.equal(resetBody.ok, true);

  const revokedOwnerMe = await fetch(`${origin}/api/auth/me`, { headers: { Cookie: ownerCookie } });
  assert.equal(revokedOwnerMe.status, 401, "Password reset must revoke existing sessions");

  const oldLogin = await fetch(`${origin}/api/auth/login`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ email: ownerEmail, password: ownerPassword }),
  });
  assert.equal(oldLogin.status, 401, "Old password must stop working after reset");

  const newLogin = await fetch(`${origin}/api/auth/login`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ email: ownerEmail, password: newOwnerPassword }),
  });
  const newLoginBody = await responseJson(newLogin, "owner login after reset");
  assert.equal(newLogin.status, 200, "New password must authenticate against live Preview D1");
  assert.equal(newLoginBody.ok, true);
  ownerCookie = sessionCookie(newLogin);

  const logout = await fetch(`${origin}/api/auth/logout`, {
    method: "POST",
    headers: headers(ownerCookie),
    body: "{}",
  });
  assert.equal(logout.status, 200);
  const afterLogout = await fetch(`${origin}/api/auth/me`, { headers: { Cookie: ownerCookie } });
  assert.equal(afterLogout.status, 401, "Logout must revoke the live session");

  const staffVerify = await fetch(`${origin}/api/auth/verify`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ token: staffVerifyToken }),
  });
  const staffVerifyBody = await responseJson(staffVerify, "invited staff verification");
  assert.equal(staffVerify.status, 200, "Invited staff verification must activate the account");
  assert.equal(staffVerifyBody.ok, true);
  const staffCookie = sessionCookie(staffVerify);

  const staffMe = await fetch(`${origin}/api/auth/me`, { headers: { Cookie: staffCookie } });
  const staffMeBody = await responseJson(staffMe, "invited staff session");
  assert.equal(staffMe.status, 200);
  assert.equal(staffMeBody.companies.some((company) => company.companyId === companyId && company.role === "manager"), true);

  const ownCompanySettings = await fetch(`${origin}/api/settings?companyId=${encodeURIComponent(companyId)}`, {
    headers: { Cookie: staffCookie },
  });
  assert.equal(ownCompanySettings.status, 200, "Invited manager must access their own company settings");

  const otherCompanySettings = await fetch(`${origin}/api/settings?companyId=${encodeURIComponent(otherCompanyId)}`, {
    headers: { Cookie: staffCookie },
  });
  assert.equal(otherCompanySettings.status, 403, "A user must not read another company's settings");

  const inviteState = await fetch(`${origin}/api/auth/me`, { headers: { Cookie: staffCookie } });
  assert.equal(inviteState.status, 200);
  console.log("Live Preview auth lifecycle passed: owner verification, login, password reset, session revocation, logout, invited staff verification and tenant isolation.");
} catch (error) {
  primaryError = error;
  throw error;
} finally {
  const cleanupSql = [
    `DELETE FROM email_verification_tokens WHERE user_id IN (${sqlLiteral(ownerId)}, ${sqlLiteral(staffId)})`,
    `DELETE FROM password_reset_tokens WHERE user_id = ${sqlLiteral(ownerId)}`,
    `DELETE FROM sessions WHERE user_id IN (${sqlLiteral(ownerId)}, ${sqlLiteral(staffId)})`,
    `DELETE FROM invitations WHERE id = ${sqlLiteral(invitationId)}`,
    `DELETE FROM company_memberships WHERE company_id IN (${sqlLiteral(companyId)}, ${sqlLiteral(otherCompanyId)})`,
    `DELETE FROM company_settings WHERE company_id IN (${sqlLiteral(companyId)}, ${sqlLiteral(otherCompanyId)})`,
    `DELETE FROM users WHERE id IN (${sqlLiteral(ownerId)}, ${sqlLiteral(staffId)})`,
    `DELETE FROM companies WHERE id IN (${sqlLiteral(companyId)}, ${sqlLiteral(otherCompanyId)})`,
  ].join(";\n");
  try {
    executePreviewSql(cleanupSql);
  } catch (cleanupError) {
    if (!primaryError) throw cleanupError;
    console.error(`Preview auth test fixture cleanup failed for isolated fixture ${suffix}.`);
  }
}
