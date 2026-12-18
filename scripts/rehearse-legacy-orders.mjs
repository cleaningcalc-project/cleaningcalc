// Offline only. Input is a reviewed projection, never a raw production dump.
// Company/user/membership rows and quote breakdowns must be resolved separately.
// All application and staging tables are discarded on return, even after success.
import { stageWorkspace } from "./legacy-workspace.mjs";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";

function requireValue(ok, reason) {
  if (!ok) throw new Error(reason);
}

function timestamp(value) {
  const match = typeof value === "string" && /^(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d)(?:\.\d{1,3})?(Z|[+-]\d\d:\d\d)$/.exec(value);
  requireValue(match, "Date requires an explicit timezone");
  const wall = match[1] + "T" + match[2];
  const local = Date.parse(wall + "Z");
  requireValue(Number.isFinite(local) && new Date(local).toISOString().slice(0,19) === wall, "Invalid calendar date");
  const seconds = Date.parse(wall + match[3]) / 1000;
  requireValue(Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= 4102444800, "Invalid timestamp");
  return seconds;
}

function money(amount) {
  requireValue(Number.isSafeInteger(amount) && amount >= 0, "Expected whole nonnegative rubles");
  return amount;
}

function contact(value, limit) {
  if (value == null) return null;
  requireValue(typeof value === "string" && value.length <= limit, "Invalid text field");
  return value;
}

export function rehearseWorkspace({ companies, users, settings, members, customers, quotes, orders, currency }) {
  return simulate({ members, customers, quotes, orders, currency }, { companies, users, settings });
}

export function rehearse(input) {
  return simulate(input, null);
}

function simulate({ companies, members, customers, quotes, orders, currency }, workspace) {
  requireValue(currency === "RUB", "Confirm source currency");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys=ON");
    const dir = new URL("../migrations/", import.meta.url);
    for (const file of readdirSync(dir).filter(f => /^\d+_.*\.sql$/.test(f)).sort()) {
      db.exec(readFileSync(new URL(file, dir), "utf8"));
    }
    db.exec(`CREATE TEMP TABLE source_rows(
      kind TEXT, company_id TEXT, source_id TEXT, payload TEXT NOT NULL,
      PRIMARY KEY(kind,company_id,source_id)) STRICT`);
    db.exec("BEGIN IMMEDIATE");
    const run = (sql, ...args) => db.prepare(sql).run(...args);
    const stage = (kind, row) => {
      requireValue([row.id,row.company_id].every(v => typeof v === "string" && v.trim()), "Missing source identity");
      run("INSERT INTO source_rows VALUES (?,?,?,?)",kind,row.company_id,row.id,JSON.stringify(row));
    };
    let accounts = {};
    if (workspace) {
      accounts = stageWorkspace(db, workspace, members, timestamp);
    } else {
      for (const id of companies) {
        requireValue(typeof id === "string" && id.trim(), "Invalid company");
        run("INSERT INTO companies(id,name) VALUES (?, 'Rehearsal')", id);
      }
      const users = new Set();
      for (const m of members) {
        requireValue(typeof m.user_id === "string" && m.user_id.trim() && [0,1].includes(m.is_active), "Unresolved membership");
        if (!users.has(m.user_id)) {
          users.add(m.user_id);
          run("INSERT INTO users(id,email,password_hash) VALUES (?,?, 'disabled')", m.user_id, "fixture"+users.size+"@example.invalid");
        }
        run("INSERT INTO company_memberships(company_id,user_id,role,is_active) VALUES (?,?,?,?)",
          m.company_id,m.user_id,m.role,m.is_active);
      }
    }
    for (const c of customers) {
      stage("customer",c);
      const name = contact(c.name,100), phone = contact(c.phone,40);
      requireValue(name?.trim() || phone?.trim(), "Missing contact");
      run("INSERT INTO customers(id,company_id,name,phone,created_by,created_at,address,notes) VALUES (?,?,?,?,?,?,?,?)",
        c.id,c.company_id,name,phone,c.created_by,timestamp(c.created_at),contact(c.address,240),contact(c.notes,2000));
    }
    for (const q of quotes) {
      stage("quote",q);
      const b = q.breakdown;
      requireValue(q.currency === currency && b && money(b.base)+money(b.extras)+money(b.adjustment) === money(q.total),
        "Unresolved quote breakdown");
      requireValue(Number.isFinite(q.area) && q.area > 0 && [q.rooms,q.bathrooms,b.windows].every(x=>Number.isSafeInteger(x)&&x>=0),
        "Invalid quote dimensions");
      run(`INSERT INTO calculations(id,company_id,customer_id,created_by,created_at,cleaning_type,
        area,rooms,bathrooms,windows_count,base_amount,extras_amount,adjustment_amount,total_amount,details_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,q.id,q.company_id,q.customer_id??null,q.created_by,timestamp(q.created_at),
        b.type,q.area,q.rooms,q.bathrooms,b.windows,b.base,b.extras,b.adjustment,q.total,JSON.stringify(b.details??{}));
    }
    let total = 0;
    for (const o of orders) {
      stage("order",o);
      total = money(total + money(o.total));
      if (o.quote_id != null) {
        const q = db.prepare("SELECT customer_id,total_amount FROM calculations WHERE company_id=? AND id=?").get(o.company_id,o.quote_id);
        requireValue(q && q.customer_id === (o.customer_id??null) && q.total_amount === o.total,"Order and quote mismatch");
      }
      if (o.assigned_to != null) {
        const executor = db.prepare("SELECT 1 FROM company_memberships WHERE company_id=? AND user_id=? AND is_active=1 AND role='executor'").get(o.company_id,o.assigned_to);
        requireValue(executor,"Unresolved executor");
      } else requireValue(!["assigned","in_progress"].includes(o.status),"Missing executor");
      const created = timestamp(o.created_at), updated = timestamp(o.updated_at);
      requireValue(updated >= created,"Invalid order chronology");
      run(`INSERT INTO orders(id,company_id,customer_id,calculation_id,created_by,assigned_to,status,
        scheduled_at,address,notes,price_amount,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        o.id,o.company_id,o.customer_id??null,o.quote_id??null,o.created_by,o.assigned_to??null,o.status,
        o.scheduled_at==null?null:timestamp(o.scheduled_at),contact(o.address,240),contact(o.notes,2000),o.total,created,updated);
    }
    requireValue(!db.prepare("PRAGMA foreign_key_check").get(),"Unresolved links");
    const report = db.prepare(`SELECT (SELECT count(*) FROM customers) customers,
      (SELECT count(*) FROM calculations) quotes, count(*) orders, coalesce(sum(price_amount),0) total,
      (SELECT count(*) FROM source_rows) staged FROM orders`).get();
    requireValue(report.total===total && report.staged===customers.length+quotes.length+orders.length,"Reconciliation failed");
    // Verify that private fields survive conversion without mixing tenants.
    const source = db.prepare("SELECT address,notes FROM customers WHERE company_id=? AND id=?");
    for (const customer of customers) {
      const row = source.get(customer.company_id,customer.id);
      requireValue(row.address===(customer.address??null) && row.notes===(customer.notes??null),"Customer profile mismatch");
    }
    return { ...accounts, ...report, committed:false, customerProfilesWithPrivateFields:customers.filter(c=>c.address||c.notes).length };
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
    db.close();
  }
}
