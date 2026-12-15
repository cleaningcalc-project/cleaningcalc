import assert from "node:assert/strict";
import { test } from "node:test";
import { onRequestGet as listAssignees } from "../functions/api/orders/assignees.js";

const USER = { id: "manager-1", email: "manager@example.test" };
const COMPANY = "company-1";

function makeDb({ role = "manager", membership = true, executors = [{ userId: "executor-1", fullName: "Executor", email: "executor@example.test" }] } = {}) {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...args) { values = args; return statement; },
        async first() {
          if (sql.includes("FROM sessions s")) return USER;
          if (sql.includes("FROM company_memberships")) return membership ? { role } : null;
          return null;
        },
        async all() {
          calls.push({ sql, values });
          return { results: executors };
        },
      };
      return statement;
    },
  };
}

function request(path) {
  return new Request("https://preview.example.test" + path, {
    headers: { Cookie: "__Host-ck_session=session" },
  });
}

test("owner, administrator and manager can list active executors for their company", async () => {
  for (const role of ["owner", "administrator", "manager"]) {
    const db = makeDb({ role });
    const response = await listAssignees({
      request: request("/api/orders/assignees?companyId=company-1"),
      env: { DB: db },
    });
    assert.equal(response.status, 200, role);
    assert.deepEqual((await response.json()).executors, [{ userId: "executor-1", fullName: "Executor", email: "executor@example.test" }]);
    assert.deepEqual(db.calls[0].values, [COMPANY, USER.id]);
    assert.match(db.calls[0].sql, /m\.company_id = \?/);
    assert.match(db.calls[0].sql, /m\.is_active = 1/);
    assert.match(db.calls[0].sql, /m\.role = 'executor'/);
  }
});

test("executors cannot retrieve the assignment roster", async () => {
  const db = makeDb({ role: "executor" });
  const response = await listAssignees({
    request: request("/api/orders/assignees?companyId=company-1"),
    env: { DB: db },
  });
  assert.equal(response.status, 403);
  assert.equal(db.calls.length, 0);
});

test("inactive or foreign memberships cannot retrieve the roster", async () => {
  const db = makeDb({ membership: false });
  const response = await listAssignees({
    request: request("/api/orders/assignees?companyId=company-1"),
    env: { DB: db },
  });
  assert.equal(response.status, 403);
  assert.equal(db.calls.length, 0);
});

test("assignee roster requires a company id", async () => {
  const db = makeDb();
  const response = await listAssignees({
    request: request("/api/orders/assignees"),
    env: { DB: db },
  });
  assert.equal(response.status, 400);
  assert.equal(db.calls.length, 0);
});

test("assignee roster requires an authenticated session", async () => {
  const db = {
    prepare() {
      const statement = {
        bind() { return statement; },
        async first() { return null; },
        async all() { assert.fail("unauthenticated request must not query roster"); },
      };
      return statement;
    },
  };
  const response = await listAssignees({
    request: request("/api/orders/assignees?companyId=company-1"),
    env: { DB: db },
  });
  assert.equal(response.status, 401);
});

test("assignee roster rejects missing database and oversized company identifiers", async () => {
  const unavailable = await listAssignees({
    request: request("/api/orders/assignees?companyId=company-1"),
    env: {},
  });
  assert.equal(unavailable.status, 503);

  const db = makeDb();
  const oversized = await listAssignees({
    request: request("/api/orders/assignees?companyId=" + "x".repeat(65)),
    env: { DB: db },
  });
  assert.equal(oversized.status, 400);
  assert.equal(db.calls.length, 0, "invalid company identifier must not query the roster");
});


test("assignee roster query rechecks active management membership", async () => {
  const db = makeDb({ role: "manager" });
  const response = await listAssignees({ request: request("/api/orders/assignees?companyId=company-1"), env: { DB: db } });
  assert.equal(response.status, 200);
  assert.match(db.calls[0].sql, /EXISTS \(\s*SELECT 1 FROM company_memberships actor_m[\s\S]*actor_m\.is_active = 1[\s\S]*actor_m\.role IN/);
  assert.deepEqual(db.calls[0].values, [COMPANY, USER.id]);
});
