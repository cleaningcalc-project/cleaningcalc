import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { createAppServer } from "../server/http-server.js";
import { openSqliteD1Database } from "../server/d1-adapter.js";

async function withServer(run) {
  const db = openSqliteD1Database();
  const migrationDir = resolve(process.cwd(), "migrations");
  const migrations = (await readdir(migrationDir)).filter(name => name.endsWith(".sql")).sort();
  for (const migration of migrations) db.exec(await readFile(resolve(migrationDir, migration), "utf8"));
  const server = createAppServer({ db, env: {} });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
    db.close();
  }
}

test("Node HTTP adapter serves the calculator shell", async () => {
  await withServer(async base => {
    const response = await fetch(base);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/html/);
    assert.match(await response.text(), /КлинингКальк|КлинингКальк/);
  });
});

test("Node HTTP adapter dispatches allowlisted API routes to Pages handlers", async () => {
  await withServer(async base => {
    const response = await fetch(`${base}/api/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, database: "connected" });
  });
});

test("Node HTTP adapter serves API HEAD requests through GET handlers without a body", async () => {
  await withServer(async base => {
    const response = await fetch(`${base}/api/health`, { method: "HEAD" });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /^application\/json(?:;|$)/);
    assert.equal(await response.text(), "");
  });
});

test("Node HTTP adapter does not expose internal modules or arbitrary files", async () => {
  await withServer(async base => {
    const internal = await fetch(`${base}/api/_lib/auth`);
    const file = await fetch(`${base}/package.json`);
    assert.equal(internal.status, 404);
    assert.equal(file.status, 404);
  });
});

test("Node HTTP adapter rejects oversized API request bodies", async () => {
  await withServer(async base => {
    const response = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(1024 * 1024 + 1),
    });
    assert.equal(response.status, 413);
    assert.deepEqual(await response.json(), { error: "request_body_too_large" });
  });
});


test("Node HTTP adapter does not double-decode encoded static paths", async () => {
  await withServer(async base => {
    const response = await fetch(`${base}/assets/%252e%252e%252fpackage.json`);
    assert.equal(response.status, 404);
    assert.equal(await response.text(), "Not found");
  });
});

test("Node HTTP adapter rejects malformed percent-encoding without an internal error", async () => {
  await withServer(async base => {
    const response = await fetch(`${base}/%E0%A4%A`);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invalid_path_encoding" });
  });
});
