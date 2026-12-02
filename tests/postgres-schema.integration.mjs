import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import pg from "pg";
import { createPostgresD1Adapter } from "../functions/_lib/postgres-d1-adapter.js";
import { createDataAccess } from "../functions/_lib/data-access.js";

const { Pool } = pg;
const connectionString = process.env.PG_TEST_URL;
if (!connectionString) throw new Error("PG_TEST_URL is required for PostgreSQL schema integration tests");
const pool = new Pool({ connectionString, max: 8 });

test("draft schema installs and enforces core SaaS constraints in real PostgreSQL", async (t) => {
  const ddl = await readFile(new URL("../postgres/drafts/0001_preview_schema_draft.sql", import.meta.url), "utf8");
  await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
  await pool.query(ddl);
  t.after(async () => {
    await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public");
    await pool.end();
  });

  const db = createPostgresD1Adapter(pool);
  const data = createDataAccess(db);
  assert.equal(await data.checkSchema({ companies: ["id", "name", "slug"], users: ["id", "email"] }), true);
  assert.equal(await data.checkSchema({ companies: ["id", "column_that_does_not_exist"] }), false);
  const contractMissing = await data.fetchOne("SELECT id FROM companies WHERE id=?", ["missing"]);
  assert.equal(contractMissing, null);
  const contractInsert = await data.execute(
    "INSERT INTO companies(id,name,slug) VALUES (?,?,?)",
    ["contract-company", "Contract Company", "contract-company"]
  );
  assert.equal(contractInsert.meta.changes, 1);
  const contractRows = await data.fetchMany("SELECT id,name FROM companies WHERE id=?", ["contract-company"]);
  assert.equal(contractRows[0].name, "Contract Company");
  await data.executeBatch([
    { sql: "UPDATE companies SET city=? WHERE id=?", params: ["Moscow", "contract-company"] },
    { sql: "UPDATE companies SET city=? WHERE id=?", params: ["SPb", "contract-company"] }
  ]);
  const contractUpdated = await data.fetchOne("SELECT city FROM companies WHERE id=?", ["contract-company"]);
  assert.equal(contractUpdated.city, "SPb");
  await pool.query("DELETE FROM companies WHERE id=$1", ["contract-company"]);
  const missing = await db.prepare("SELECT id FROM companies WHERE id=?").bind("missing").first();
  assert.equal(missing, null);
  const batchResult = await db.batch([
    db.prepare("INSERT INTO companies(id,name,slug) VALUES (?,?,?)").bind("adapter-company","Adapter Company","adapter-company"),
    db.prepare("UPDATE companies SET city=? WHERE id=?").bind("Moscow","adapter-company")
  ]);
  assert.equal(batchResult[0].meta.changes, 1);
  assert.equal(batchResult[1].meta.changes, 1);
  await pool.query("DELETE FROM companies WHERE id=$1", ["adapter-company"]);
  const tables = await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public'");
  const names = new Set(tables.rows.map(row => row.table_name));
  for (const name of ["companies","users","company_members","invitations","customers","quotes","orders","sessions","audit_logs","auth_rate_limits","company_settings","password_reset_tokens"]) {
    assert.ok(names.has(name), "missing table " + name);
  }
  for (const [table, column] of [["invitations","claim_nonce"],["password_reset_tokens","claim_nonce"]]) {
    const claimColumn = await pool.query(
      "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 AND column_name=$2",
      [table, column]
    );
    assert.equal(claimColumn.rowCount, 1, table + " must contain " + column);
  }

  const cols = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='quotes'");
  const quoteColumns = new Set(cols.rows.map(row => row.column_name));
  assert.ok(quoteColumns.has("area"));
  assert.ok(quoteColumns.has("area_m2"));

  await pool.query("INSERT INTO companies(id,name,slug) VALUES ('c1','Company One','company-one')");
  await pool.query("INSERT INTO users(id,email,password_hash,full_name) VALUES ('u1','Test@Example.test','hash','User One')");
  await assert.rejects(
    () => pool.query("INSERT INTO users(id,email,password_hash,full_name) VALUES ('u2','test@example.test','hash','User Two')"),
    error => error.code === "23505"
  );

  await pool.query("INSERT INTO company_members(id,company_id,user_id,role) VALUES ('m1','c1','u1','owner')");
  await pool.query("INSERT INTO customers(id,company_id,name,created_by) VALUES ('cu1','c1','Customer','u1')");
  await pool.query("INSERT INTO quotes(id,company_id,customer_id,created_by,area,area_m2,amount_rub) VALUES ('q1','c1','cu1','u1',45,45,4500)");
  await pool.query("INSERT INTO orders(id,company_id,quote_id,customer_id,assigned_to,created_by) VALUES ('o1','c1','q1','cu1','m1','u1')");

  const order = await pool.query("SELECT assigned_to FROM orders WHERE id='o1' AND company_id='c1'");
  assert.equal(order.rows[0].assigned_to, "m1");
  const isolated = await pool.query("SELECT id FROM customers WHERE company_id='another-company'");
  assert.equal(isolated.rowCount, 0);

  await pool.query("DELETE FROM customers WHERE id='cu1'");
  const nulledRefs = await pool.query("SELECT customer_id FROM orders WHERE id='o1'");
  assert.equal(nulledRefs.rows[0].customer_id, null);

  await pool.query("INSERT INTO password_reset_tokens(id,user_id,token_hash,expires_at) VALUES ('r1','u1','token-hash',CURRENT_TIMESTAMP + INTERVAL '30 minutes')");
  const claimReset = async (nonce) => pool.query(
    "UPDATE password_reset_tokens SET used_at=CURRENT_TIMESTAMP,claim_nonce=$1 WHERE id='r1' AND used_at IS NULL AND claim_nonce IS NULL AND expires_at>CURRENT_TIMESTAMP RETURNING id,claim_nonce",
    [nonce]
  );
  const resetClaims = await Promise.all([claimReset("reset-claim-a"), claimReset("reset-claim-b")]);
  assert.equal(resetClaims.reduce((sum, result) => sum + result.rowCount, 0), 1);
  const winningResetNonce = resetClaims.find(result => result.rowCount === 1).rows[0].claim_nonce;
  assert.ok(["reset-claim-a","reset-claim-b"].includes(winningResetNonce));
  const resetOwners = await pool.query("SELECT id FROM password_reset_tokens WHERE id='r1' AND claim_nonce=$1", [winningResetNonce]);
  assert.equal(resetOwners.rowCount, 1);

  await pool.query("INSERT INTO invitations(id,company_id,email,role,token_hash,expires_at) VALUES ('i1','c1','invite@example.test','cleaner','invite-hash',CURRENT_TIMESTAMP + INTERVAL '1 day')");
  const claimInvite = async (nonce) => pool.query(
    "UPDATE invitations SET accepted_at=CURRENT_TIMESTAMP,claim_nonce=$1 WHERE id='i1' AND accepted_at IS NULL AND claim_nonce IS NULL AND expires_at>CURRENT_TIMESTAMP RETURNING id,claim_nonce",
    [nonce]
  );
  const inviteClaims = await Promise.all([claimInvite("invite-claim-a"), claimInvite("invite-claim-b")]);
  assert.equal(inviteClaims.reduce((sum, result) => sum + result.rowCount, 0), 1);
  const winningInviteNonce = inviteClaims.find(result => result.rowCount === 1).rows[0].claim_nonce;
  assert.ok(["invite-claim-a","invite-claim-b"].includes(winningInviteNonce));
  const inviteOwners = await pool.query("SELECT id FROM invitations WHERE id='i1' AND claim_nonce=$1", [winningInviteNonce]);
  assert.equal(inviteOwners.rowCount, 1);

  const incrementRate = () => pool.query(
    "INSERT INTO auth_rate_limits(rate_key,window_started_at,attempts) VALUES ('concurrent-rk',EXTRACT(EPOCH FROM CURRENT_TIMESTAMP)::bigint,1) ON CONFLICT(rate_key) DO UPDATE SET attempts=auth_rate_limits.attempts+1"
  );
  await Promise.all(Array.from({ length: 12 }, incrementRate));
  const concurrentRate = await pool.query("SELECT attempts FROM auth_rate_limits WHERE rate_key='concurrent-rk'");
  assert.equal(concurrentRate.rows[0].attempts, 12);
  await pool.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES ('s1','u1','session-hash',CURRENT_TIMESTAMP + INTERVAL '1 day')");
  const resetPasswordTransaction = async (newHash) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const claimNonce = crypto.randomUUID();
      const claim = await client.query("UPDATE password_reset_tokens SET used_at=CURRENT_TIMESTAMP, claim_nonce=$1 WHERE id='r1' AND used_at IS NULL AND expires_at>CURRENT_TIMESTAMP RETURNING user_id, claim_nonce", [claimNonce]);
      if (claim.rowCount !== 1 || claim.rows[0].claim_nonce !== claimNonce) { await client.query('ROLLBACK'); return false; }
      await client.query("UPDATE users SET password_hash=$1 WHERE id=$2 AND EXISTS (SELECT 1 FROM password_reset_tokens WHERE id='r1' AND claim_nonce=$3)", [newHash, claim.rows[0].user_id, claimNonce]);
      await client.query("DELETE FROM sessions WHERE user_id=$1 AND EXISTS (SELECT 1 FROM password_reset_tokens WHERE id='r1' AND claim_nonce=$2)", [claim.rows[0].user_id, claimNonce]);
      await client.query('COMMIT');
      return true;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  };
  await pool.query("UPDATE password_reset_tokens SET used_at=NULL, claim_nonce=NULL WHERE id='r1'");
  const resets = await Promise.all([resetPasswordTransaction('hash-a'), resetPasswordTransaction('hash-b')]);
  assert.equal(resets.filter(Boolean).length, 1);
  const password = await pool.query("SELECT password_hash FROM users WHERE id='u1'");
  assert.ok(['hash-a','hash-b'].includes(password.rows[0].password_hash));
  const remainingSessions = await pool.query("SELECT id FROM sessions WHERE user_id='u1'");
  assert.equal(remainingSessions.rowCount, 0);

  await pool.query("INSERT INTO invitations(id,company_id,email,role,token_hash,expires_at) VALUES ('i2','c1','second@example.test','manager','invite-hash-2',CURRENT_TIMESTAMP + INTERVAL '1 day')");
  const acceptInvitationTransaction = async (memberId, userId) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const claimNonce = crypto.randomUUID();
      const claim = await client.query("UPDATE invitations SET accepted_at=CURRENT_TIMESTAMP, claim_nonce=$1 WHERE id='i2' AND accepted_at IS NULL AND expires_at>CURRENT_TIMESTAMP RETURNING company_id,role,claim_nonce", [claimNonce]);
      if (claim.rowCount !== 1 || claim.rows[0].claim_nonce !== claimNonce) { await client.query('ROLLBACK'); return false; }
      await client.query("INSERT INTO company_members(id,company_id,user_id,role,status) SELECT $1,$2,$3,$4,'active' WHERE EXISTS (SELECT 1 FROM invitations WHERE id='i2' AND claim_nonce=$5)", [memberId, claim.rows[0].company_id, userId, claim.rows[0].role, claimNonce]);
      await client.query('COMMIT');
      return true;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  };
  await pool.query("INSERT INTO users(id,email,password_hash,full_name) VALUES ('u2','second@example.test','hash','User Two')");
  const inviteRaces = await Promise.all([acceptInvitationTransaction('m2a','u2'), acceptInvitationTransaction('m2b','u2')]);
  assert.equal(inviteRaces.filter(Boolean).length, 1);
  const invitationMembers = await pool.query("SELECT id FROM company_members WHERE user_id='u2' AND company_id='c1'");
  assert.equal(invitationMembers.rowCount, 1);
  await pool.query("INSERT INTO auth_rate_limits(rate_key,window_started_at,attempts) VALUES ('rk',EXTRACT(EPOCH FROM CURRENT_TIMESTAMP)::bigint,1) ON CONFLICT(rate_key) DO UPDATE SET attempts=auth_rate_limits.attempts+1");
  const rate = await pool.query("SELECT attempts FROM auth_rate_limits WHERE rate_key='rk'");
  assert.equal(rate.rows[0].attempts, 1);
});
