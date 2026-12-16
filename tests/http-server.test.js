import { EventEmitter } from "node:events";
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
    await run(`http://127.0.0.1:${address.port}`, db);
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
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.ok(response.headers.get("content-type")?.startsWith("application/json"));
    const body = await response.json();
    assert.deepEqual(body, { ok: true, database: "connected" });
    assert.deepEqual(Object.keys(body).sort(), ["database", "ok"]);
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


test("Node HTTP adapter derives distinct rate-limit client IPs from the loopback reverse proxy", async () => {
  await withServer(async (base, db) => {
    for (const ip of ["192.0.2.10", "192.0.2.11"]) {
      const response = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: {
          Origin: new URL(base).origin,
          "Content-Type": "application/json",
          "X-Real-IP": ip,
          "CF-Connecting-IP": "198.51.100.99",
        },
        body: JSON.stringify({ email: "same@example.test", password: "wrong-password" }),
      });
      assert.equal(response.status, 401);
    }
    const rows = db.prepare("SELECT COUNT(*) AS count FROM auth_rate_limits").first();
    assert.equal(rows.count, 3, "two distinct proxy IP buckets plus one shared account bucket must exist");
  });
});


test("Node runtime route registry covers every Pages API handler exactly once", async () => {
  const { API_ROUTES } = await import("../server/http-server.js");
  const apiRoot = resolve(process.cwd(), "functions/api");
  const expected = [];
  async function visit(directory, prefix = "") {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name === "_lib") continue;
      const absolute = resolve(directory, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await visit(absolute, relative);
      } else if (entry.isFile() && entry.name.endsWith(".js")) {
        const route = relative.endsWith("/index.js")
          ? relative.slice(0, -"/index.js".length)
          : relative.slice(0, -".js".length);
        expected.push(`/api/${route}`);
      }
    }
  }
  await visit(apiRoot);
  expected.sort();
  const actual = [...API_ROUTES.keys()].sort();
  assert.deepEqual(actual, expected, "every API handler must be explicitly reachable, with no stale or duplicate route mapping");
  for (const [route, modulePath] of API_ROUTES) {
    assert.ok(route.startsWith("/api/"));
    assert.ok(modulePath.startsWith("../functions/api/"));
  }
});


test("production runtime rejects missing or non-canonical public and email origins", async () => {
  const { validateProductionOrigins } = await import("../server/http-server.js");
  for (const env of [
    {},
    { PUBLIC_ORIGIN: "https://app.example.ru" },
    { PUBLIC_ORIGIN: "http://app.example.ru", APP_ORIGIN: "http://app.example.ru" },
    { PUBLIC_ORIGIN: "https://app.example.ru/path", APP_ORIGIN: "https://app.example.ru/path" },
    { PUBLIC_ORIGIN: "https://app.example.ru/", APP_ORIGIN: "https://app.example.ru/" },
    { PUBLIC_ORIGIN: "https://app.example.ru", APP_ORIGIN: "https://other.example.ru" },
    { PUBLIC_ORIGIN: "https://user:pass@app.example.ru", APP_ORIGIN: "https://user:pass@app.example.ru" },
  ]) {
    assert.throws(() => validateProductionOrigins(env), /canonical HTTPS/);
  }
  assert.equal(validateProductionOrigins({
    PUBLIC_ORIGIN: "https://app.example.ru",
    APP_ORIGIN: "https://app.example.ru",
  }), "https://app.example.ru");
});

test("production server startup fails before listening without trusted canonical origins", async () => {
  const { startServer } = await import("../server/http-server.js");
  assert.throws(() => startServer({
    env: { NODE_ENV: "production", HOST: "127.0.0.1", PORT: "0" },
  }), /canonical HTTPS/);
});


test("Node runtime drains active HTTP requests once on SIGTERM or SIGINT", async () => {
  const { installGracefulShutdown } = await import("../server/http-server.js");
  const processRef = new EventEmitter();
  const state = { closeCalls: 0, idleCalls: 0, forceCalls: 0, closeCallback: null };
  const server = {
    close(callback) { state.closeCalls += 1; state.closeCallback = callback; },
    closeIdleConnections() { state.idleCalls += 1; },
    closeAllConnections() { state.forceCalls += 1; },
  };
  const cleanup = installGracefulShutdown(server, { processRef, timeoutMs: 1000 });

  processRef.emit("SIGTERM");
  processRef.emit("SIGINT");
  assert.equal(state.closeCalls, 1, "repeated shutdown signals must not start a second close");
  assert.equal(state.idleCalls, 1, "idle keep-alive connections should close immediately");
  assert.equal(state.forceCalls, 0, "active connections should initially be allowed to drain");

  state.closeCallback();
  assert.equal(processRef.exitCode, 0);
  cleanup();
  assert.equal(processRef.listenerCount("SIGTERM"), 0);
  assert.equal(processRef.listenerCount("SIGINT"), 0);
});

test("Node runtime force-closes remaining connections after the graceful shutdown deadline", async () => {
  const { installGracefulShutdown } = await import("../server/http-server.js");
  const processRef = new EventEmitter();
  let closeCallback;
  let forceCalls = 0;
  const server = {
    close(callback) { closeCallback = callback; },
    closeIdleConnections() {},
    closeAllConnections() { forceCalls += 1; },
  };
  const cleanup = installGracefulShutdown(server, { processRef, timeoutMs: 10 });

  processRef.emit("SIGTERM");
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(forceCalls, 1, "remaining sockets should be closed at the configured deadline");

  closeCallback();
  assert.equal(processRef.exitCode, 1, "forced shutdown should be observable to the service manager");
  cleanup();
});
