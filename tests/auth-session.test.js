import assert from "node:assert/strict";
import { test } from "node:test";

import { onRequestGet as getMe } from "../functions/api/auth/me.js";
import { onRequestPost as logout } from "../functions/api/auth/logout.js";
import { sha256 } from "../functions/api/_lib/auth.js";

const USER = { id: "user-1", email: "user@example.test", full_name: "Test User" };
const TOKEN = "test-session-token";

function request(path, method = "GET", origin = "https://preview.example.test") {
  const headers = { Cookie: "__Host-ck_session=" + TOKEN };
  if (origin) headers.Origin = origin;
  return new Request("https://preview.example.test" + path, { method, headers });
}

function meDb({ user = USER, companies = [] } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      let values = [];
      const statement = {
        sql,
        bind(...args) { values = args; return statement; },
        async first() {
          calls.push({ kind: "first", sql, values });
          return sql.includes("FROM sessions s") ? user : null;
        },
        async all() {
          calls.push({ kind: "all", sql, values });
          return { results: companies };
        },
      };
      return statement;
    },
  };
}

test("auth/me returns only active company memberships for the authenticated user", async () => {
  const companies = [
    { companyId: "company-1", companyName: "Alpha Cleaning", role: "owner" },
    { companyId: "company-2", companyName: "Beta Cleaning", role: "executor" },
  ];
  const db = meDb({ companies });
  const response = await getMe({ request: request("/api/auth/me"), env: { DB: db } });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    authenticated: true,
    user: { id: USER.id, email: USER.email, fullName: USER.full_name },
    companies,
  });
  const membershipQuery = db.calls.find(call => call.kind === "all");
  assert.ok(membershipQuery.sql.includes("m.is_active = 1"));
  assert.ok(membershipQuery.sql.includes("WHERE m.user_id = ?"));
  assert.deepEqual(membershipQuery.values, [USER.id]);
});

test("auth/me returns an authenticated account with no active companies without inventing access", async () => {
  const response = await getMe({ request: request("/api/auth/me"), env: { DB: meDb({ companies: [] }) } });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.authenticated, true);
  assert.deepEqual(body.companies, []);
});

test("auth/me rejects missing or revoked sessions", async () => {
  const response = await getMe({ request: request("/api/auth/me"), env: { DB: meDb({ user: null }) } });

  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { authenticated: false });
});

test("logout revokes the current hashed session and clears the secure cookie", async () => {
  const writes = [];
  const db = {
    prepare(sql) {
      let values = [];
      const statement = {
        sql,
        bind(...args) { values = args; return statement; },
        async run() { writes.push({ sql, values }); return { success: true, meta: { changes: 1 } }; },
      };
      return statement;
    },
  };
  const response = await logout({ request: request("/api/auth/logout", "POST"), env: { DB: db } });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(writes.length, 1);
  assert.match(writes[0].sql, /UPDATE sessions SET revoked_at = unixepoch\(\)/);
  assert.equal(writes[0].values[0], await sha256(TOKEN));
  assert.match(response.headers.get("set-cookie"), /^__Host-ck_session=;/);
  assert.match(response.headers.get("set-cookie"), /Max-Age=0/);
});

test("logout rejects cross-origin requests without revoking a session", async () => {
  const writes = [];
  const db = { prepare() { throw new Error("database must not be accessed"); } };
  const response = await logout({
    request: request("/api/auth/logout", "POST", "https://attacker.example"),
    env: { DB: db },
  });

  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "invalid_origin" });
  assert.equal(writes.length, 0);
});
