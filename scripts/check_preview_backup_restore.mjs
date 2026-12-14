import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";

const ACCOUNT_ID = "81ba1de7120a8a8d7fd3fd1f31d42110";
const PREVIEW_DATABASE_ID = "96778c5f-91bb-42ef-ba82-c03cb024cf5a";
const PREVIEW_DATABASE_NAME = "cleaningcalc-v2-preview";
const token = process.env.CLOUDFLARE_API_TOKEN;
assert.equal(process.env.CLOUDFLARE_ACCOUNT_ID, ACCOUNT_ID, "Unexpected Cloudflare account");
assert.ok(token, "CLOUDFLARE_API_TOKEN is required for the isolated Preview D1 backup/restore drill");

const config = JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
const previewDb = config.env?.preview?.d1_databases?.find((entry) => entry.binding === "DB");
const productionDb = config.env?.production?.d1_databases?.find((entry) => entry.binding === "DB");
assert.equal(previewDb?.database_name, PREVIEW_DATABASE_NAME, "Preview D1 name mismatch");
assert.equal(previewDb?.database_id, PREVIEW_DATABASE_ID, "Preview D1 ID mismatch");
assert.notEqual(productionDb?.database_id, PREVIEW_DATABASE_ID, "Backup/restore drill must never target Production D1");

const suffix = randomUUID().replace(/-/g, "").slice(0, 8);
const runSuffix = String(process.env.GITHUB_RUN_ID || "local").slice(-8).replace(/[^A-Za-z0-9]/g, "");
const restoreDbName = `cc-restore-${runSuffix}-${suffix}`.slice(0, 32);
const probeCompanyId = `preview-restore-probe-${randomUUID()}`;
const exportPath = `/tmp/${restoreDbName}.sql`;
const restoreConfigPath = `/tmp/${restoreDbName}.jsonc`;
let restoreDatabaseCreated = false;
let primaryError;

function runWrangler(args, options = {}) {
  return execFileSync("npx", ["wrangler", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env,
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
}
function sqlLiteral(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}
function parseWranglerJson(output) {
  const start = Math.min(...["[", "{"].map((marker) => {
    const index = output.indexOf(marker);
    return index < 0 ? Number.POSITIVE_INFINITY : index;
  }));
  if (!Number.isFinite(start)) throw new Error("Wrangler did not return JSON for the restore verification query");
  const end = Math.max(output.lastIndexOf("]"), output.lastIndexOf("}"));
  return JSON.parse(output.slice(start, end + 1));
}
function collectObjects(value, output = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectObjects(item, output);
  } else if (value && typeof value === "object") {
    output.push(value);
    for (const item of Object.values(value)) collectObjects(item, output);
  }
  return output;
}
function executeOnRestoreDb(command) {
  const output = runWrangler([
    "d1", "execute", restoreDbName, "--remote", "--config", restoreConfigPath,
    "--command", command, "--json",
  ]);
  return collectObjects(parseWranglerJson(output));
}

try {
  // Seed one uniquely named Preview row so the copied database can prove that
  // both schema and live data survived the export/import round trip.
  runWrangler([
    "d1", "execute", PREVIEW_DATABASE_NAME, "--remote", "--env", "preview",
    "--command",
    `INSERT INTO companies (id, name, city, phone) VALUES (${sqlLiteral(probeCompanyId)}, 'Isolated Backup Restore Probe', 'Preview', NULL); INSERT INTO company_settings (company_id) VALUES (${sqlLiteral(probeCompanyId)});`,
  ]);

  runWrangler([
    "d1", "export", PREVIEW_DATABASE_NAME, "--remote", "--env", "preview",
    `--output=${exportPath}`,
  ]);
  assert.ok(statSync(exportPath).size > 0, "Preview D1 export must create a non-empty SQL backup");

  const createOutput = runWrangler([
    "d1", "create", restoreDbName, "--location", "weur", "--update-config=false",
  ]);
  const databaseIdMatch = createOutput.match(/"database_id"\s*:\s*"([0-9a-f-]{36})"/i);
  assert.ok(databaseIdMatch, "Wrangler must return the isolated restore database ID");
  const restoreDatabaseId = databaseIdMatch[1];
  restoreDatabaseCreated = true;

  writeFileSync(restoreConfigPath, JSON.stringify({
    name: "cleaningcalc-restore-drill",
    compatibility_date: "2026-12-02",
    d1_databases: [{
      binding: "DB",
      database_name: restoreDbName,
      database_id: restoreDatabaseId,
    }],
  }, null, 2));

  // Import the export into a separate temporary D1 database; the source Preview
  // database is never overwritten or restored in place.
  runWrangler([
    "d1", "execute", restoreDbName, "--remote", "--config", restoreConfigPath,
    `--file=${exportPath}`,
  ]);

  const tables = executeOnRestoreDb(
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE '_cf_%' ORDER BY name"
  );
  const tableNames = new Set(tables.map((row) => row.name).filter((name) => typeof name === "string"));
  for (const requiredTable of ["companies", "users", "company_memberships", "company_settings", "calculations", "orders", "payments", "public_quote_links"]) {
    assert.ok(tableNames.has(requiredTable), `Restored backup is missing required table: ${requiredTable}`);
  }

  const probe = executeOnRestoreDb(
    `SELECT id, name FROM companies WHERE id = ${sqlLiteral(probeCompanyId)}`
  );
  assert.ok(probe.some((row) => row.id === probeCompanyId && row.name === "Isolated Backup Restore Probe"),
    "The uniquely seeded Preview company row must exist in the restored D1 database");

  const foreignKeyCheck = executeOnRestoreDb("SELECT COUNT(*) AS violations FROM pragma_foreign_key_check");
  const violationCount = foreignKeyCheck.find((row) => Object.hasOwn(row, "violations"))?.violations;
  assert.equal(Number(violationCount), 0, "Restored D1 database must pass SQLite foreign-key checks");

  console.log(`Isolated D1 backup/restore passed: ${tableNames.size} tables, seeded Preview row recovered, foreign-key violations 0. Temporary restore database: ${restoreDbName}.`);
} catch (error) {
  primaryError = error;
  throw error;
} finally {
  try {
    runWrangler([
      "d1", "execute", PREVIEW_DATABASE_NAME, "--remote", "--env", "preview",
      "--command",
      `DELETE FROM company_settings WHERE company_id = ${sqlLiteral(probeCompanyId)}; DELETE FROM companies WHERE id = ${sqlLiteral(probeCompanyId)};`,
    ]);
  } catch (cleanupError) {
    if (!primaryError) throw cleanupError;
    console.error("Preview backup/restore probe cleanup failed; inspect only the unique preview-restore-probe fixture.");
  }

  if (restoreDatabaseCreated) {
    try {
      runWrangler(["d1", "delete", restoreDbName, "--skip-confirmation", "--config", restoreConfigPath]);
      console.log("Temporary isolated restore database deleted.");
    } catch (cleanupError) {
      if (!primaryError) throw cleanupError;
      console.error(`Temporary restore database cleanup failed: ${restoreDbName}. Delete only this isolated test database after inspection.`);
    }
  }

  for (const path of [exportPath, restoreConfigPath]) {
    try { unlinkSync(path); } catch {}
  }
}
