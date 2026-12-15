import { createServer } from "node:http";
import { isIP } from "node:net";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openSqliteD1Database } from "./d1-adapter.js";

const ROOT = resolve(fileURLToPath(new URL("../", import.meta.url)));
const MAX_BODY_BYTES = 1024 * 1024;
const STATIC_FILES = new Set(["index.html", "landing.html", "auth.html", "quote.html"]);
const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

export const API_ROUTES = new Map([
  ["/api/auth/login", "../functions/api/auth/login.js"],
  ["/api/auth/logout", "../functions/api/auth/logout.js"],
  ["/api/auth/me", "../functions/api/auth/me.js"],
  ["/api/auth/register", "../functions/api/auth/register.js"],
  ["/api/auth/request-password-reset", "../functions/api/auth/request-password-reset.js"],
  ["/api/auth/resend-verification", "../functions/api/auth/resend-verification.js"],
  ["/api/auth/reset-password", "../functions/api/auth/reset-password.js"],
  ["/api/auth/verify", "../functions/api/auth/verify.js"],
  ["/api/calculations", "../functions/api/calculations.js"],
  ["/api/customers", "../functions/api/customers.js"],
  ["/api/health", "../functions/api/health.js"],
  ["/api/orders", "../functions/api/orders.js"],
  ["/api/orders/assignees", "../functions/api/orders/assignees.js"],
  ["/api/orders/events", "../functions/api/orders/events.js"],
  ["/api/payments", "../functions/api/payments.js"],
  ["/api/payments/reverse", "../functions/api/payments/reverse.js"],
  ["/api/quotes", "../functions/api/quotes/index.js"],
  ["/api/quotes/public", "../functions/api/quotes/public.js"],
  ["/api/quotes/revoke", "../functions/api/quotes/revoke.js"],
  ["/api/quotes/share", "../functions/api/quotes/share.js"],
  ["/api/settings", "../functions/api/settings.js"],
  ["/api/subscription", "../functions/api/subscription.js"],
  ["/api/subscription/events", "../functions/api/subscription/events.js"],
  ["/api/subscription/plans", "../functions/api/subscription/plans.js"],
  ["/api/subscription/quote", "../functions/api/subscription/quote.js"],
  ["/api/team/accept", "../functions/api/team/accept.js"],
  ["/api/team/invitations", "../functions/api/team/invitations.js"],
  ["/api/team/manage", "../functions/api/team/manage.js"],
  ["/api/team/members", "../functions/api/team/members.js"],
]);


function isCanonicalHttpsOrigin(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048 || value !== value.trim()) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password &&
      url.pathname === "/" && !url.search && !url.hash && url.origin === value;
  } catch {
    return false;
  }
}

export function validateProductionOrigins(env = process.env) {
  const publicOrigin = env.PUBLIC_ORIGIN;
  const appOrigin = env.APP_ORIGIN;
  if (!isCanonicalHttpsOrigin(publicOrigin) || !isCanonicalHttpsOrigin(appOrigin) ||
      publicOrigin !== appOrigin) {
    throw new Error("Production requires matching canonical HTTPS PUBLIC_ORIGIN and APP_ORIGIN values");
  }
  return publicOrigin;
}

function trustedClientIp(req) {
  const peer = req.socket.remoteAddress || "unknown";
  const normalizedPeer = peer.startsWith("::ffff:") ? peer.slice(7) : peer;
  // Only trust X-Real-IP when the TCP peer is the local reverse proxy.
  // Direct clients cannot choose the rate-limit identity by spoofing headers.
  if (normalizedPeer === "127.0.0.1" || normalizedPeer === "::1") {
    const forwarded = req.headers["x-real-ip"];
    if (typeof forwarded === "string" && isIP(forwarded)) return forwarded;
  }
  return peer;
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "cache-control": "no-store", ...headers });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error("request_body_too_large");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function serveStatic(pathname, res, method) {
  // The dispatcher already decoded and validated the pathname. Decoding again would turn
  // double-encoded traversal sequences into path segments.
    let relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  if (!relative || relative.includes("\\") || relative.split("/").some(part => part.startsWith("."))) {
    send(res, 404, "Not found");
    return;
  }
  if (!STATIC_FILES.has(relative) && !relative.startsWith("assets/")) {
    send(res, 404, "Not found");
    return;
  }
  const filePath = resolve(ROOT, relative);
  if (!filePath.startsWith(ROOT + sep)) {
    send(res, 404, "Not found");
    return;
  }
  try {
    const data = await readFile(filePath);
    send(res, 200, method === "HEAD" ? "" : data, {
      "content-type": MIME_TYPES[extname(filePath).toLowerCase()] || "application/octet-stream",
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
    });
  } catch (error) {
    send(res, error.code === "ENOENT" ? 404 : 500, "Not found");
  }
}

export function createAppServer({ db, env = process.env, publicOrigin } = {}) {
  const database = db || openSqliteD1Database(env.SQLITE_PATH || "./data/cleaningcalc.sqlite");
  const ownsDatabase = !db;
  // This marker is set by the trusted adapter, never accepted from process.env.
  // It enables the stronger Node-only password KDF without breaking Workers.
  const runtimeEnv = { ...env, DB: database, NODE_RUNTIME: "1" };
  const origin = publicOrigin || env.PUBLIC_ORIGIN || null;

  const server = createServer(async (req, res) => {
    try {
      const method = (req.method || "GET").toUpperCase();
      const requestUrl = new URL(req.url || "/", origin || `http://${req.headers.host || "localhost"}`);
      let pathname;
      try {
        pathname = decodeURIComponent(requestUrl.pathname).replace(/\/$/, "") || "/";
      } catch {
        send(res, 400, JSON.stringify({ error: "invalid_path_encoding" }), { "content-type": "application/json; charset=utf-8" });
        return;
      }
      if (pathname.startsWith("/api/")) {
        const modulePath = API_ROUTES.get(pathname);
        if (!modulePath) {
          send(res, 404, JSON.stringify({ error: "not_found" }), { "content-type": "application/json; charset=utf-8" });
          return;
        }
        const moduleUrl = new URL(modulePath, import.meta.url);
        const handlerModule = await import(pathToFileURL(fileURLToPath(moduleUrl)).href);
        // HTTP HEAD is defined as GET without a response body. Reuse the GET
        // handler so API consumers and reverse proxies receive correct metadata.
        const handlerMethod = method === "HEAD" ? "GET" : method;
        const handler = handlerModule[`onRequest${handlerMethod[0]}${handlerMethod.slice(1).toLowerCase()}`];
        if (typeof handler !== "function") {
          const allowed = ["GET", "POST", "PUT", "PATCH", "DELETE"]
            .filter(m => typeof handlerModule[`onRequest${m[0]}${m.slice(1).toLowerCase()}`] === "function");
          if (allowed.includes("GET")) allowed.push("HEAD");
          send(res, 405, JSON.stringify({ error: "method_not_allowed" }), {
            "content-type": "application/json; charset=utf-8",
            allow: allowed.join(", "),
          });
          return;
        }
        const body = ["GET", "HEAD"].includes(method) ? undefined : await readBody(req);
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers)) {
          if (Array.isArray(value)) headers.set(key, value.join(", "));
          else if (value !== undefined) headers.set(key, value);
        }
        // Pages handlers use CF-Connecting-IP for per-client throttling.
        // In the Node pilot, derive it from the socket or the loopback proxy.
        headers.set("CF-Connecting-IP", trustedClientIp(req));
        const request = new Request(requestUrl, {
          method,
          headers,
          body,
          ...(body ? { duplex: "half" } : {}),
        });
        const context = {
          request,
          env: runtimeEnv,
          params: {},
          waitUntil(promise) { Promise.resolve(promise).catch(error => console.error("waitUntil task failed", error)); },
          passThroughOnException() {},
        };
        const response = await handler(context);
        const responseHeaders = Object.fromEntries(response.headers.entries());
        res.writeHead(response.status, responseHeaders);
        if (method === "HEAD" || response.body === null) res.end();
        else res.end(Buffer.from(await response.arrayBuffer()));
        return;
      }
      if (!["GET", "HEAD"].includes(method)) {
        send(res, 405, "Method not allowed", { allow: "GET, HEAD" });
        return;
      }
      await serveStatic(pathname, res, method);
    } catch (error) {
      const status = Number.isInteger(error.status) ? error.status : 500;
      if (status >= 500) console.error("HTTP handler failed", error);
      if (!res.headersSent) send(res, status, JSON.stringify({ error: status === 413 ? "request_body_too_large" : "internal_error" }), { "content-type": "application/json; charset=utf-8" });
      else res.destroy();
    }
  });

  if (ownsDatabase) server.once("close", () => database.close());
  return server;
}

/**
 * Stop accepting new connections on SIGTERM/SIGINT and let in-flight requests
 * finish before forcing remaining sockets closed. The timeout is kept below
 * the example systemd TimeoutStopSec (30s).
 */
export function installGracefulShutdown(server, {
  processRef = process,
  timeoutMs = 25_000,
} = {}) {
  if (!server || typeof server.close !== "function") {
    throw new TypeError("installGracefulShutdown requires an HTTP server");
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new TypeError("timeoutMs must be a positive integer");
  }

  let shuttingDown = false;
  let forced = false;
  let timer;

  const cleanup = () => {
    if (timer) clearTimeout(timer);
    processRef.removeListener("SIGTERM", shutdown);
    processRef.removeListener("SIGINT", shutdown);
  };

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    timer = setTimeout(() => {
      forced = true;
      // closeAllConnections is available on supported Node.js releases and
      // does not close upgraded sockets; this app does not expose upgrades.
      server.closeAllConnections?.();
    }, timeoutMs);
    timer.unref?.();

    server.close((error) => {
      cleanup();
      processRef.exitCode = error || forced ? 1 : 0;
    });
    // Stop idle keep-alive sockets immediately; active requests are allowed
    // to finish until the bounded shutdown timer expires.
    server.closeIdleConnections?.();
  };

  processRef.on("SIGTERM", shutdown);
  processRef.on("SIGINT", shutdown);
  return cleanup;
}

export function startServer(options = {}) {
  const env = options.env || process.env;
  const host = options.host || env.HOST || "127.0.0.1";
  if (env.NODE_ENV === "production") validateProductionOrigins(env);
  const port = Number(options.port || env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be between 1 and 65535");
  const server = createAppServer({ ...options, env });
  server.listen(port, host, () => console.log(`КлинингКальк listening on http://${host}:${port}`));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const server = startServer();
  installGracefulShutdown(server);
}
