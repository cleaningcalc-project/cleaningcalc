// Reviewed fields only. Credentials, invitations, and sessions never enter the rehearsal.
function check(ok, reason) {
  if (!ok) throw new Error(reason);
}

function text(value, limit, required = false) {
  if (value == null && !required) return null;
  check(typeof value === "string" && value.length <= limit && (!required || value.trim()), "Invalid profile field");
  return value;
}

function integer(value, low, high) {
  check(Number.isSafeInteger(value) && value >= low && value <= high, "Invalid tariff or validity period");
  return value;
}

function exactKeys(value, keys) {
  check(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value,key)),
    "Unmapped settings fields");
}

function prices(data, keys, minimum) {
  exactKeys(data, keys);
  return JSON.stringify(Object.fromEntries(keys.map(k => [k,integer(data[k],minimum,100000)])));
}

export function stageWorkspace(db, workspace, members, timestamp) {
  check(db.isTransaction && db.prepare("PRAGMA database_list").all().every(row => row.file === ""),
    "Workspace rehearsal requires an in-memory transaction");
  const { companies, users, settings } = workspace;
  check(Array.isArray(companies) && companies.length && Array.isArray(users) && Array.isArray(settings),
    "Incomplete workspace");
  const userIds = new Set(), emails = new Set();
  for (const company of companies) {
    check(company.status === "active", "Unresolved company status");
    const created = timestamp(company.created_at), updated = timestamp(company.updated_at);
    check(updated >= created, "Invalid profile chronology");
    db.prepare("INSERT INTO companies(id,name,city,phone,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .run(text(company.id,64,true),text(company.name,120,true),text(company.city,80),
        text(company.phone,40),created,updated);
  }
  for (const user of users) {
    const id = text(user.id,64,true);
    const email = text(user.email,254,true).trim().toLowerCase();
    check(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email), "Invalid account email");
    check(!userIds.has(id) && !emails.has(email), "Duplicate account identity");
    userIds.add(id);
    emails.add(email);
    const created = timestamp(user.created_at), updated = timestamp(user.updated_at);
    check(updated >= created,"Invalid profile chronology");
    // Placeholder only. No verification or login capability is transferred.
    db.prepare(`INSERT INTO users(id,email,full_name,password_hash,email_verified_at,created_at,updated_at)
      VALUES(?,?,?,'disabled',NULL,?,?)`).run(id,email,text(user.full_name,100),created,updated);
  }
  for (const row of settings) {
    let value;
    try { value = JSON.parse(row.settings_json); }
    catch { throw new Error("Unreadable company settings"); }
    exactKeys(value,["rates","extras","validDays"]);
    const rates = prices(value.rates,["regular","general","after"],1);
    const extras = prices(value.extras,["windows","fridge","oven","balcony","ironing","supplies"],0);
    db.prepare("INSERT INTO company_settings(company_id,rates_json,extras_json,valid_days,updated_at) VALUES(?,?,?,?,?)")
      .run(text(row.company_id,64,true),rates,extras,integer(value.validDays,1,90),timestamp(row.updated_at));
  }
  check(settings.length === companies.length, "Missing company tariffs");
  for (const row of settings) {
    const saved = db.prepare("SELECT rates_json,extras_json,valid_days FROM company_settings WHERE company_id=?").get(row.company_id);
    const input = JSON.parse(row.settings_json);
    for (const [data, encoded] of [[input.rates,saved.rates_json],[input.extras,saved.extras_json]]) {
      const actual = JSON.parse(encoded);
      check(Object.keys(data).every(key => data[key] === actual[key]), "Tariff mismatch");
    }
    check(saved.valid_days === input.validDays, "Validity mismatch");
  }
  for (const m of members) {
    check([0,1].includes(m.is_active) && userIds.has(m.user_id), "Unresolved membership");
    db.prepare("INSERT INTO company_memberships(company_id,user_id,role,is_active,created_at) VALUES(?,?,?,?,?)")
      .run(text(m.company_id,64,true),m.user_id,m.role,m.is_active,timestamp(m.created_at));
  }
  check(!db.prepare(`SELECT 1 FROM companies c WHERE NOT EXISTS (
    SELECT 1 FROM company_memberships m WHERE m.company_id=c.id AND m.role='owner' AND m.is_active=1
  )`).get(), "Company lacks active owner");
  check(!db.prepare("SELECT 1 FROM users u WHERE NOT EXISTS (SELECT 1 FROM company_memberships m WHERE m.user_id=u.id)").get(),
    "Account lacks company mapping");
  return { companies:companies.length, accounts:userIds.size, memberships:members.length,
    tariffs:settings.length, enabledLogins:0 };
}
