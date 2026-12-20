import { namePattern } from "./_lib/contact-search.js";
import { json, sameOrigin, readJson, getSession, rateLimit } from "./_lib/auth.js";
import { checkOrderCreationEntitlement } from "./_lib/entitlements.js";

import {prepareLead,leadPrefix} from "./_lib/lead-order.js";

const MANAGERS = new Set(["owner", "administrator", "manager"]);
const ROLES = new Set([...MANAGERS, "executor"]);
const STATUSES = new Set(["new", "assigned", "in_progress", "completed", "cancelled"]);
const PAYMENT_STATUS = `CASE WHEN COALESCE(pay.paidAmount, 0) >= o.price_amount THEN 'paid'
                 WHEN COALESCE(pay.paidAmount, 0) > 0 THEN 'partial'
                 ELSE 'unpaid' END`;
// A shared random prefix groups visits while the suffix keeps each retry unique.
const SERIES_SQL = "CASE WHEN o.idempotency_key GLOB 's1:" + "[0-9a-f]".repeat(32) + ":*' THEN substr(o.idempotency_key,4,32) END";
const MAX_ADDRESS = 240;
const MAX_NOTES = 2000;
const MAX_SCHEDULE_TIMESTAMP = 4102444800;

async function access(request, env, companyId) {
  const user = await getSession(request, env.DB);
  if (!user) return { response: json({ error: "unauthorized" }, 401) };
  const member = await env.DB.prepare(
    "SELECT role FROM company_memberships WHERE company_id = ? AND user_id = ? AND is_active = 1 LIMIT 1"
  ).bind(companyId, user.id).first();
  if (!member || !ROLES.has(member.role)) return { response: json({ error: "forbidden" }, 403) };
  return { user, role: member.role };
}
function cleanText(value, max) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") return undefined;
  const result = value.trim();
  return result.length <= max ? (result || null) : undefined;
}
function validId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 64;
}
function actorMembershipGuard(role) {
  if (role === "executor") {
    return {
      sql: " AND EXISTS (SELECT 1 FROM company_memberships actor_m WHERE actor_m.company_id = orders.company_id AND actor_m.user_id = ? AND actor_m.is_active = 1 AND actor_m.role = 'executor')",
      values: (companyId, userId) => [userId],
    };
  }
  return {
    sql: " AND EXISTS (SELECT 1 FROM company_memberships actor_m WHERE actor_m.company_id = orders.company_id AND actor_m.user_id = ? AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator', 'manager'))",
    values: (companyId, userId) => [userId],
  };
}

function event(db, companyId, orderId, actorId, type, oldValue, newValue) {
  // The preceding conditional UPDATE is the source of truth. changes() prevents
  // a stale concurrent request from appending an event when its UPDATE lost the race.
  return db.prepare(
    "INSERT INTO order_events (id, company_id, order_id, actor_id, event_type, old_value, new_value) SELECT ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1"
  ).bind(crypto.randomUUID(), companyId, orderId, actorId, type, oldValue, newValue);
}

// The trigger is installed last. Older preview databases still serve local reminders.
async function supportsReminders(db) {
  return !!(await db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='reset_visit_reminder'").first());
}

async function markReminder(db, auth, companyId, orderId, body) {
  if (!MANAGERS.has(auth.role)) return json({ error: "forbidden" }, 403);
  const { sent, scheduledAt, durationMinutes, revision } = body;
  if (typeof sent !== "boolean" || !Number.isSafeInteger(scheduledAt) ||
      !(durationMinutes === null || Number.isSafeInteger(durationMinutes)) ||
      !Number.isSafeInteger(revision) || revision < 0) {
    return json({ error: "invalid_reminder" }, 400);
  }
  if (!(await supportsReminders(db))) return json({ error: "service_unavailable" }, 503);
  const guard = actorMembershipGuard(auth.role);
  const row = await db.prepare(
    `UPDATE orders SET reminder_sent_at = CASE WHEN ? THEN unixepoch() ELSE NULL END,
                       reminder_revision = reminder_revision + 1
      WHERE company_id = ? AND id = ? AND status IN ('new', 'assigned')
        AND scheduled_at = ? AND scheduled_at > unixepoch() AND duration_minutes IS ?
        AND reminder_revision = ?${guard.sql}
      RETURNING reminder_sent_at AS reminderSentAt, reminder_revision AS reminderRevision`
  ).bind(Number(sent), companyId, orderId, scheduledAt, durationMinutes, revision,
         ...guard.values(companyId, auth.user.id)).first();
  return row ? json(row) : json({ error: "order_changed_concurrently" }, 409);
}

// Both the preview and the guarded insert use the same half-open interval.
const seriesWorkerFree = `worker.is_active = 1 AND worker.role = 'executor'
  AND NOT EXISTS (
    SELECT 1 FROM orders busy
     WHERE busy.company_id = worker.company_id AND busy.assigned_to = worker.user_id
       AND busy.status IN ('assigned','in_progress')
       AND busy.scheduled_at >= slot_time.begins - 86400 AND busy.scheduled_at < slot_time.ends
       AND busy.scheduled_at + COALESCE(busy.duration_minutes,1440) * 60 > slot_time.begins
  )`;
async function seriesAvailability(db, url, companyId, actorId) {
  const values = url.searchParams.get("seriesTimes").split(",");
  const duration = Number(url.searchParams.get("seriesDuration"));
  const travel = Number(url.searchParams.get("seriesTravel") || 0);
  if (values.length > 12 || values.some(t=>!/^\d{1,10}$/.test(t) || Number(t)<=0 || Number(t)>MAX_SCHEDULE_TIMESTAMP) ||
      !Number.isInteger(duration) || duration<1 || duration>1440 ||
      !Number.isInteger(travel) || travel<0 || travel>90) return json({error:"invalid_series_visit"},400);
  const times = [...new Set(values.map(Number))];
  const rows = await db.prepare(
    `SELECT worker.user_id AS userId, u.full_name AS fullName, slot_time.visit AS scheduledAt
       FROM company_memberships worker JOIN users u ON u.id = worker.user_id
       CROSS JOIN (SELECT value AS visit, value - ? AS begins, value + ? AS ends FROM json_each(?)) slot_time
      WHERE worker.company_id = ? AND ${seriesWorkerFree}
        AND EXISTS (SELECT 1 FROM company_memberships actor_m WHERE actor_m.company_id = worker.company_id
          AND actor_m.user_id = ? AND actor_m.is_active = 1 AND actor_m.role IN ('owner','administrator','manager'))
      ORDER BY u.full_name, worker.user_id, slot_time.visit`
  ).bind(travel*60,(duration+travel)*60,JSON.stringify(times),companyId,actorId).all();
  return json({availability:rows.results||[]});
}

export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  const url = new URL(request.url);
  const companyId = url.searchParams.get("companyId") || "";
  if (!validId(companyId)) return json({ error: "company_id_required" }, 400);
  const auth = await access(request, env, companyId);
  if (auth.response) return auth.response;
  const executor = auth.role === "executor";
  if (url.searchParams.has("seriesTimes")) {
    if (!MANAGERS.has(auth.role)) return json({error:"forbidden"},403);
    return seriesAvailability(env.DB,url,companyId,auth.user.id);
  }
  const status = url.searchParams.get("status") || "";
  if (status && !STATUSES.has(status)) return json({ error: "invalid_status" }, 400);
  const limit = Math.max(1, Math.min(100, Math.trunc(Number(url.searchParams.get("limit"))) || 50));
  const scheduledFrom = url.searchParams.get("scheduledFrom");
  const scheduledTo = url.searchParams.get("scheduledTo");
  let scheduleFilter = "";
  const queryValues = [executor ? 1 : 0, executor ? 1 : 0, executor ? 1 : 0, executor ? 1 : 0, companyId, companyId, auth.user.id, auth.role, status, status, executor ? 1 : 0, auth.user.id];
  const seriesId = url.searchParams.get("seriesId");
  const recurring = url.searchParams.get("recurring");
  if (seriesId !== null || recurring !== null) {
    if (executor) return json({error:"forbidden"},403);
    if (seriesId !== null && !/^[0-9a-f]{32}$/.test(seriesId) || recurring !== null && recurring !== "1")
      return json({error:"invalid_series"},400);
    scheduleFilter += seriesId === null ? ` AND (${SERIES_SQL}) IS NOT NULL` : " AND o.idempotency_key GLOB ?";
    if (seriesId !== null) queryValues.push("s1:"+seriesId+":*");
  }
  if (scheduledFrom !== null || scheduledTo !== null) {
    const start = scheduledFrom === null ? NaN : Number(scheduledFrom);
    const end = scheduledTo === null ? NaN : Number(scheduledTo);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start) {
      return json({ error: "invalid_schedule_range" }, 400);
    }
    scheduleFilter += " AND o.scheduled_at >= ? AND o.scheduled_at < ?";
    queryValues.push(start, end);
  }
  const payment = url.searchParams.get("payment");
  if (payment !== null) {
    if (executor) return json({ error: "forbidden" }, 403);
    if (payment === "outstanding") {
      scheduleFilter += " AND o.status <> 'cancelled' AND COALESCE(pay.paidAmount, 0) < o.price_amount";
    } else {
      if (!["paid", "partial", "unpaid"].includes(payment)) return json({ error: "invalid_payment_filter" }, 400);
      scheduleFilter += ` AND (${PAYMENT_STATUS}) = ?`;
      queryValues.push(payment);
    }
  }
  const worker = url.searchParams.get("workerId");
  const unassigned = url.searchParams.get("unassigned");
  const unscheduled = url.searchParams.get("unscheduled");
  if (worker !== null || unassigned !== null) {
    if (executor) return json({error:"forbidden"},403);
    if (worker !== null && (!validId(worker) || unassigned !== null)) return json({error:"invalid_worker"},400);
    if (worker !== null) {
      scheduleFilter += " AND o.assigned_to = ?";
      queryValues.push(worker);
    } else if (unassigned === "1") {
      scheduleFilter += " AND o.assigned_to IS NULL";
    } else return json({error:"invalid_worker"},400);
  }
  if (unscheduled !== null) {
    if (unscheduled !== "1" || scheduledFrom !== null || scheduledTo !== null) return json({error:"invalid_schedule_range"},400);
    scheduleFilter += " AND o.scheduled_at IS NULL";
  }
  const customerId = url.searchParams.get("customerId");
  if (customerId !== null) {
    if (executor) return json({ error: "forbidden" }, 403);
    if (!validId(customerId)) return json({ error: "invalid_customer_id" }, 400);
    scheduleFilter += " AND o.customer_id = ?";
    queryValues.push(customerId);
  }
  const reminderOrderId = url.searchParams.get("reminderOrderId") ?? url.searchParams.get("orderId");
  if (reminderOrderId !== null) {
    if (executor) return json({ error: "forbidden" }, 403);
    if (!validId(reminderOrderId)) return json({ error: "invalid_order_id" }, 400);
    scheduleFilter += " AND o.id = ?";
    queryValues.push(reminderOrderId);
  }
  let search;
  try { search = decodeURIComponent(request.headers.get("X-Order-Search") || "").trim(); }
  catch { return json({error:"invalid_search"},400); }
  if (search.length > 100 || search.includes("\0")) return json({error:"invalid_search"},400);
  if (search) {
    const pattern = namePattern(search);
    const matches = ["c.name GLOB ?", "c.phone GLOB ?", "o.address GLOB ?", "u.full_name GLOB ?"];
    queryValues.push(pattern,pattern,pattern,pattern);
    const digits = search.replace(/[+()\s.‑–-]/g,"");
    if (/^\d{1,15}$/.test(digits)) {
      const compact = [" ","-","(",")","+",".","\u00a0","\u202f","‑","–"].reduce(
        (expr,ch) => "replace("+expr+",'"+ch+"','')","c.phone");
      matches.push("instr("+compact+",?)>0");
      queryValues.push(/^[78]\d{10}$/.test(digits) ? digits.slice(1) : digits);
    }
    scheduleFilter += " AND (" + matches.join(" OR ") + ")";
  }
  const cursor = url.searchParams.get("cursor");
  const paged = cursor !== null || url.searchParams.get("paged") === "1";
  if (cursor !== null && customerId !== null) {
    const parts = /^customer:(\d{1,12}):([\w-]{1,64})$/.exec(cursor);
    if (!parts) return json({ error: "invalid_cursor" }, 400);
    scheduleFilter += " AND (o.created_at, o.id) < (?, ?)";
    queryValues.push(Number(parts[1]), parts[2]);
  } else if (cursor !== null) {
    const parts = /^(none|\d{1,12}):(\d{1,12}):([\w-]{1,64})$/.exec(cursor);
    if (!parts) return json({ error: "invalid_cursor" }, 400);
    const unscheduled = parts[1] === "none";
    scheduleFilter += " AND (o.scheduled_at IS NULL, COALESCE(o.scheduled_at,0), -o.created_at, o.id) > (?, ?, ?, ?)";
    queryValues.push(unscheduled ? 1 : 0, unscheduled ? 0 : Number(parts[1]), -Number(parts[2]), parts[3]);
  }
  queryValues.push(paged ? limit + 1 : limit);
  const includeMarks = !executor && url.searchParams.get("reminders") === "1" && await supportsReminders(env.DB);
  const rows = await env.DB.prepare(
    `SELECT ${includeMarks ? "o.reminder_sent_at AS reminderSentAt, o.reminder_revision AS reminderRevision," : ""}
            ${customerId !== null || seriesId !== null ? "estimate.cleaning_type AS repeatType, estimate.area AS repeatArea, estimate.total_amount AS repeatTotal," : ""}
            ${!executor && (seriesId !== null || recurring || url.searchParams.get("includeSeries")==="1") ? SERIES_SQL+" AS seriesId," : ""}
            o.id, o.customer_id AS customerId, o.calculation_id AS calculationId,
            o.status, o.assigned_to AS assignedTo, o.scheduled_at AS scheduledAt, o.duration_minutes AS durationMinutes,
            o.address, o.notes, CASE WHEN ? = 1 THEN NULL ELSE o.price_amount END AS priceAmount,
            o.created_at AS createdAt, o.updated_at AS updatedAt,
            c.name AS customerName, c.phone AS customerPhone,
            u.full_name AS executorName,
            CASE WHEN ? = 1 THEN NULL ELSE COALESCE(pay.paidAmount, 0) END AS paidAmount,
            CASE WHEN ? = 1 THEN NULL ELSE MAX(0, o.price_amount - COALESCE(pay.paidAmount, 0)) END AS balanceAmount,
            CASE WHEN ? = 1 THEN NULL
                 ELSE ${PAYMENT_STATUS} END AS paymentStatus
       FROM orders o
       ${customerId !== null || seriesId !== null ? "LEFT JOIN calculations estimate ON estimate.company_id = o.company_id AND estimate.customer_id = o.customer_id AND estimate.id = o.calculation_id" : ""}
       LEFT JOIN (
         SELECT p.company_id, p.order_id, SUM(p.amount) AS paidAmount
           FROM order_payments p
           LEFT JOIN order_payment_reversals r ON r.company_id = p.company_id AND r.payment_id = p.id
          WHERE p.company_id = ? AND r.id IS NULL GROUP BY p.company_id, p.order_id
       ) pay ON pay.company_id = o.company_id AND pay.order_id = o.id
       LEFT JOIN customers c ON c.company_id = o.company_id AND c.id = o.customer_id
       LEFT JOIN company_memberships m ON m.company_id = o.company_id AND m.user_id = o.assigned_to
       LEFT JOIN users u ON u.id = m.user_id
      WHERE o.company_id = ?
        AND EXISTS (
          SELECT 1 FROM company_memberships actor_m
           WHERE actor_m.company_id = o.company_id AND actor_m.user_id = ?
             AND actor_m.is_active = 1 AND actor_m.role = ?
        )
        AND (? = '' OR o.status = ?)
        AND (? = 0 OR o.assigned_to = ?)
        ${scheduleFilter}
      ORDER BY ${customerId !== null ? "o.created_at DESC, o.id DESC" : "o.scheduled_at IS NULL, o.scheduled_at, o.created_at DESC, o.id"}
      LIMIT ?`
  ).bind(...queryValues).all();
  const orders = rows.results || [];
  if (!paged || orders.length <= limit) return json({ orders });
  const last = orders[limit - 1];
  const nextCursor = customerId !== null ? ["customer", last.createdAt, last.id].join(":") : [last.scheduledAt ?? "none", last.createdAt, last.id].join(":");
  return json({ orders: orders.slice(0, limit), nextCursor });
}

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  const body = await readJson(request);
  if (!body) return json({ error: "invalid_json" }, 400);
  const companyId = String(body.companyId || "");
  if (!validId(companyId)) return json({ error: "company_id_required" }, 400);
  const auth = await access(request, env, companyId);
  if (auth.response) return auth.response;
  if (!MANAGERS.has(auth.role)) return json({ error: "forbidden" }, 403);
  if (!(await rateLimit(env.DB, request, "orders-write", 60, 900, `company:${companyId}:user:${auth.user.id}`))) {
    return json({ error: "too_many_requests" }, 429);
  }
  const address = cleanText(body.address, MAX_ADDRESS);
  const notes = cleanText(body.notes, MAX_NOTES);
  const durationMinutes = body.durationMinutes ?? null;
  if (durationMinutes !== null && (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 1440)) {
    return json({ error: "invalid_duration" }, 400);
  }
  const scheduledAt = body.scheduledAt == null || body.scheduledAt === "" ? null : Number(body.scheduledAt);
  if (address === undefined || notes === undefined) return json({ error: "invalid_order" }, 400);
  if (scheduledAt !== null && (!Number.isSafeInteger(scheduledAt) || scheduledAt < 0 || scheduledAt > MAX_SCHEDULE_TIMESTAMP)) return json({ error: "invalid_schedule" }, 400);
  const lead=body.leadId==null?null:await prepareLead(request,env,companyId,auth.user.id,body.leadId);
  if(lead?.error)return lead.error;
  let customerId = lead?lead.customerId:body.customerId == null || body.customerId === "" ? null : String(body.customerId);
  const calculationId = lead?lead.calculationId:body.calculationId == null || body.calculationId === "" ? null : String(body.calculationId);
  const idempotencyKey = lead?lead.key:typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
  if ((!lead&&idempotencyKey.startsWith(leadPrefix))||idempotencyKey.length < 16 || idempotencyKey.length > 128) return json({ error: "invalid_idempotency_key" }, 400);
  if (!calculationId) return json({ error: "calculation_required" }, 400);
  if ((customerId && !validId(customerId)) || !validId(calculationId)) return json({ error: "invalid_order" }, 400);
  if (customerId && !lead) {
    const row = await env.DB.prepare("SELECT id FROM customers WHERE id = ? AND company_id = ?").bind(customerId, companyId).first();
    if (!row) return json({ error: "customer_not_found" }, 404);
  }
  let calculation = null;
  if (calculationId && !lead) {
    calculation = await env.DB.prepare("SELECT id, customer_id, total_amount FROM calculations WHERE id = ? AND company_id = ?").bind(calculationId, companyId).first();
    if (!calculation) return json({ error: "calculation_not_found" }, 404);
    if (customerId && calculation.customer_id !== customerId) return json({ error: "calculation_customer_mismatch" }, 400);
    if (!customerId) customerId = calculation.customer_id || null;
  }
  const id = crypto.randomUUID();
  const priceAmount = lead?lead.amount:Number(calculation.total_amount || 0);

  const series = body.seriesVisit === true;
  if (idempotencyKey.startsWith("s1:") && (!series || !/^s1:[a-f0-9]{32}:[a-f0-9-]{36}$/.test(idempotencyKey)))
    return json({error:"invalid_series"},400);
  const extendFrom = body.extendFrom ?? null;
  if (extendFrom !== null && (!validId(extendFrom) || !idempotencyKey.startsWith("s1:")))
    return json({error:"invalid_series"},400);
  const workerId = body.seriesWorker ?? null;
  const travel = body.seriesTravel ?? 0;
  if (workerId !== null && (!series || !validId(workerId))) return json({error:"invalid_assignee"},400);
  if (!Number.isInteger(travel) || travel<0 || travel>90) return json({error:"invalid_series_visit"},400);
  if (series && (lead || !customerId || !scheduledAt || !durationMinutes)) {
    return json({error:"invalid_series_visit"},400);
  }
  if (series && body.expectedAmount !== priceAmount) return json({error:"series_price_changed"},409);

  // Idempotent retries must return the original result even if the subscription
  // has since reached its quota or expired. This read is tenant-scoped and the
  // payload comparison below prevents a key from being reused for another order.
  const prior = await env.DB.prepare(
    "SELECT id, status, customer_id AS customerId, calculation_id AS calculationId, assigned_to AS assignedTo, created_by AS createdBy, scheduled_at AS scheduledAt, duration_minutes AS durationMinutes, address, notes, price_amount AS priceAmount FROM orders WHERE company_id = ? AND idempotency_key = ? LIMIT 1"
  ).bind(companyId, idempotencyKey).first();
  if (prior && lead)return json({error:"lead_unavailable"},409);
  if (prior) {
    const sameRequest = (!series || (prior.assignedTo ?? null) === workerId) && prior.customerId === customerId &&
      prior.calculationId === calculationId && prior.createdBy === auth.user.id &&
      prior.scheduledAt === scheduledAt && (prior.durationMinutes ?? null) === durationMinutes && prior.address === address &&
      prior.notes === notes && Number(prior.priceAmount) === priceAmount;
    if (!sameRequest) return json({ error: "idempotency_key_conflict" }, 409);
    return json({ ok: true, order: { id: prior.id, status: prior.status, ...(workerId ? {assignedTo:workerId} : {}) }, replayed: true }, 200);
  }

  const entitlement = await checkOrderCreationEntitlement(env.DB, companyId);
  if (!entitlement.allowed) {
    const status = entitlement.reason === "order_limit_reached" ? 409 : 403;
    return json({ error: entitlement.reason, ...(entitlement.limit === undefined ? {} : { limit: entitlement.limit }) }, status);
  }
  const checkDuplicate = body.checkActiveOrder === true;
  // Check again in the INSERT, since another manager may have scheduled the same slot.
  const slotGuard = series ? `AND NOT EXISTS (
    SELECT 1 FROM orders slot WHERE slot.company_id = ? AND slot.customer_id = ?
      AND slot.status != 'cancelled' AND slot.scheduled_at IS NOT NULL
      AND slot.scheduled_at < ? AND slot.scheduled_at + COALESCE(slot.duration_minutes, 1) * 60 > ?
  ) AND EXISTS (SELECT 1 FROM calculations priced WHERE priced.company_id = ?
    AND priced.id = ? AND priced.total_amount = ?)` : "";
  const slotBindings = series ? [companyId, customerId, scheduledAt + durationMinutes * 60,
    scheduledAt, companyId, calculationId, priceAmount] : [];
  // Check the source and customer in the same statement as creation.
  const prefix = idempotencyKey.startsWith("s1:") ? idempotencyKey.slice(0,36)+"*" : null;
  const groupGuard = prefix ? `AND NOT EXISTS (
    SELECT 1 FROM orders sibling WHERE sibling.company_id = ? AND sibling.idempotency_key GLOB ?
    AND sibling.customer_id IS NOT ?
  )` : "";
  const groupArgs = prefix ? [companyId,prefix,customerId] : [];
  const extensionGuard = extendFrom ? `AND EXISTS (
    SELECT 1 FROM orders original WHERE original.company_id = ? AND original.id = ?
      AND original.idempotency_key GLOB ? AND original.customer_id = ?
      AND original.calculation_id = ? AND original.price_amount = ?
      AND original.status != 'cancelled' AND original.scheduled_at < ?
  ) AND NOT EXISTS (
    SELECT 1 FROM orders later WHERE later.company_id = ? AND later.idempotency_key GLOB ?
      AND later.status != 'cancelled' AND (later.scheduled_at IS NULL OR later.scheduled_at >= ?)
  )` : "";
  const extensionArgs = extendFrom ? [companyId,extendFrom,prefix,customerId,calculationId,priceAmount,scheduledAt,
    companyId,prefix,scheduledAt] : [];
  const workerGuard = workerId ? `AND EXISTS (
    SELECT 1 FROM company_memberships worker
    CROSS JOIN (SELECT ? AS begins, ? AS ends) slot_time
    WHERE worker.company_id = ? AND worker.user_id = ? AND ${seriesWorkerFree}
  )` : "";
  const workerArgs = workerId ? [scheduledAt-travel*60,scheduledAt+(durationMinutes+travel)*60,companyId,workerId] : [];
  const duplicateGuard = checkDuplicate ? `AND NOT EXISTS (
    SELECT 1 FROM orders previous WHERE previous.company_id = ?
      AND previous.calculation_id = ? AND previous.status IN ('new','assigned','in_progress')
  )` : "";
  const statements = [
    env.DB.prepare(
      `INSERT INTO orders
        (id, company_id, customer_id, calculation_id, created_by, status,
         scheduled_at, address, notes, price_amount, idempotency_key, duration_minutes${workerId ? ", assigned_to" : ""})
       SELECT ?, ?, ?, ?, ?, ${workerId ? "'assigned'" : "'new'"}, ?, ?, ?, ?, ?, ?${workerId ? ", ?" : ""}
        WHERE (
          NOT EXISTS (SELECT 1 FROM company_subscriptions WHERE company_id = ?)
          OR EXISTS (
            SELECT 1
              FROM company_subscriptions s
              JOIN subscription_plans p ON p.id = s.plan_id
             WHERE s.company_id = ? AND p.is_active = 1
               AND (
                 (s.status = 'trialing' AND s.trial_ends_at > unixepoch())
                 OR (s.status = 'active' AND (s.current_period_ends_at IS NULL OR s.current_period_ends_at > unixepoch()))
                 OR (s.status = 'past_due' AND s.current_period_ends_at > unixepoch())
                 OR (s.status = 'canceled' AND s.cancel_at_period_end = 1 AND s.current_period_ends_at > unixepoch())
               )
               AND (
                 p.max_orders_per_period IS NULL
                 OR (
                   SELECT COUNT(*) FROM orders existing
                    WHERE existing.company_id = s.company_id
                      AND existing.created_at >= COALESCE(s.current_period_started_at, s.trial_started_at, unixepoch())
                      AND existing.status != 'cancelled'
                 ) < p.max_orders_per_period
               )
          )
        )
        AND EXISTS (
          SELECT 1 FROM company_memberships actor_m
           WHERE actor_m.company_id = ?
             AND actor_m.user_id = ? AND actor_m.is_active = 1
             AND actor_m.role IN ('owner', 'administrator', 'manager')
        )
        AND EXISTS (
          SELECT 1 FROM calculations c
           WHERE c.company_id = ? AND c.id = ? AND c.customer_id IS ?
        )
        AND (? IS NULL OR EXISTS (
          SELECT 1 FROM customers customer_row
           WHERE customer_row.company_id = ? AND customer_row.id = ?
        ))
       ${duplicateGuard}
       ${slotGuard}
       ${groupGuard}
       ${extensionGuard}
       ${workerGuard}
       ON CONFLICT(company_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`
    ).bind(id, companyId, customerId, calculationId, auth.user.id, scheduledAt, address, notes, priceAmount, idempotencyKey, durationMinutes, ...(workerId ? [workerId] : []), companyId, companyId, companyId, auth.user.id, companyId, calculationId, customerId, customerId, companyId, customerId, ...(checkDuplicate ? [companyId, calculationId] : []), ...slotBindings, ...groupArgs, ...extensionArgs, ...workerArgs),
    event(env.DB, companyId, id, auth.user.id, "created", null, workerId ? "assigned" : "new"),
    ...(workerId ? [event(env.DB,companyId,id,auth.user.id,"assigned",null,workerId)] : []),
    env.DB.prepare("SELECT id, status, customer_id AS customerId, calculation_id AS calculationId, assigned_to AS assignedTo, created_by AS createdBy, scheduled_at AS scheduledAt, duration_minutes AS durationMinutes, address, notes, price_amount AS priceAmount FROM orders WHERE company_id = ? AND idempotency_key = ? AND EXISTS (SELECT 1 FROM company_memberships actor_m WHERE actor_m.company_id = orders.company_id AND actor_m.user_id = ? AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator', 'manager')) LIMIT 1")
      .bind(companyId, idempotencyKey, auth.user.id),
  ];
  const results = lead ? (await env.DB.batch([...lead.before,...statements,...lead.after])).slice(lead.before.length) : await env.DB.batch(statements);
  const existing = results?.[workerId ? 3 : 2]?.results?.[0] || null;
  if (!existing) {
    // Re-evaluate after the atomic INSERT guard so concurrent order creation
    // cannot overshoot the plan limit or hide a subscription state transition.
    const latestEntitlement = await checkOrderCreationEntitlement(env.DB, companyId);
    if (!latestEntitlement.allowed) {
      const status = latestEntitlement.reason === "order_limit_reached" ? 409 : 403;
      return json({ error: latestEntitlement.reason,
        ...(latestEntitlement.limit === undefined ? {} : { limit: latestEntitlement.limit }) }, status);
    }
    if (lead)return json({error:"lead_unavailable"},409);
    if (series)return json({error:"series_slot_unavailable"},409);
    if (checkDuplicate) {
      const active = await env.DB.prepare(
        `SELECT o.status FROM orders o WHERE o.company_id = ? AND o.calculation_id = ?
          AND o.status IN ('new','assigned','in_progress')
          AND EXISTS (SELECT 1 FROM company_memberships m WHERE m.company_id = o.company_id
            AND m.user_id = ? AND m.is_active = 1 AND m.role IN ('owner','administrator','manager'))
          LIMIT 1`
      ).bind(companyId, calculationId, auth.user.id).first();
      if (active) return json({ error: "active_order_exists" }, 409);
    }
    return json({ error: "order_creation_failed" }, 500);
  }
  if(lead&&existing.calculationId!==calculationId)return json({error:"lead_unavailable"},409);
  const sameRequest = (!series || (existing.assignedTo ?? null) === workerId) && existing.customerId === customerId &&
    existing.calculationId === calculationId && existing.createdBy === auth.user.id &&
    existing.scheduledAt === scheduledAt && (existing.durationMinutes ?? null) === durationMinutes && existing.address === address &&
    existing.notes === notes && Number(existing.priceAmount) === priceAmount;
  if (!sameRequest) return json({ error: "idempotency_key_conflict" }, 409);
  const replayed = Number(results?.[0]?.meta?.changes || 0) !== 1;
  return json({ ok: true, order: { id: existing.id, status: existing.status, ...(workerId ? {assignedTo:workerId} : {}) }, replayed }, replayed ? 200 : 201);
}

export async function onRequestPatch({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  const body = await readJson(request);
  if (!body) return json({ error: "invalid_json" }, 400);
  const companyId = String(body.companyId || "");
  const orderId = String(body.orderId || "");
  if (!validId(companyId) || !validId(orderId)) return json({ error: "invalid_order_id" }, 400);
  const auth = await access(request, env, companyId);
  if (auth.response) return auth.response;
  if (!(await rateLimit(env.DB, request, "orders-write", 60, 900, `company:${companyId}:user:${auth.user.id}`))) {
    return json({ error: "too_many_requests" }, 429);
  }
  if (body.action === "visitReminder") return markReminder(env.DB, auth, companyId, orderId, body);
  const current = await env.DB.prepare(
    `SELECT o.id, o.status, o.assigned_to AS assignedTo, o.scheduled_at AS scheduledAt, o.duration_minutes AS durationMinutes,
            COALESCE((
              SELECT SUM(p.amount)
                FROM order_payments p
                LEFT JOIN order_payment_reversals r
                  ON r.company_id = p.company_id AND r.payment_id = p.id
               WHERE p.company_id = o.company_id AND p.order_id = o.id
                 AND r.id IS NULL
            ), 0) AS activePaidAmount
       FROM orders o
      WHERE o.id = ? AND o.company_id = ?
        AND EXISTS (
          SELECT 1 FROM company_memberships actor_m
           WHERE actor_m.company_id = o.company_id AND actor_m.user_id = ?
             AND actor_m.is_active = 1 AND actor_m.role = ?
        )`
  ).bind(orderId, companyId, auth.user.id, auth.role).first();
  if (!current) return json({ error: "order_not_found" }, 404);

  if (MANAGERS.has(auth.role) && ["completed", "cancelled"].includes(current.status) &&
      (body.assignedTo !== undefined || body.scheduledAt !== undefined ||
       body.address !== undefined || body.notes !== undefined)) {
    return json({ error: "order_closed" }, 409);
  }

  if (auth.role === "executor") {
    if (current.assignedTo !== auth.user.id || !["assigned", "in_progress"].includes(current.status)) return json({ error: "forbidden" }, 403);
    if (body.assignedTo !== undefined || body.address !== undefined || body.notes !== undefined || body.scheduledAt !== undefined) return json({ error: "forbidden" }, 403);
    const allowed = current.status === "assigned" ? ["in_progress", "cancelled"] : ["completed", "cancelled"];
    if (!allowed.includes(body.status)) return json({ error: "invalid_status_transition" }, 400);
  } else if (MANAGERS.has(auth.role)) {
    if (body.status !== undefined && !STATUSES.has(body.status)) return json({ error: "invalid_status" }, 400);
  } else return json({ error: "forbidden" }, 403);

  // The calendar edits one field at a time. Tie confirmation to the original slot.
  const slot = body.expectedSlot;
  const hasDuration = body.durationMinutes !== undefined;
  if (hasDuration && (!slot || body.scheduledAt === undefined ||
      (body.durationMinutes !== null && (!Number.isInteger(body.durationMinutes) ||
       body.durationMinutes < 1 || body.durationMinutes > 1440)))) {
    return json({ error: "invalid_duration" }, 400);
  }
  const duration = hasDuration ? body.durationMinutes : current.durationMinutes;
  let slotGuard = "";
  const slotArgs = [];
  let conflictArgs = null;
  const conflictSql = `SELECT 1 FROM orders other
    WHERE other.company_id = ? AND other.id <> ? AND other.assigned_to = ?
      AND other.status IN ('assigned','in_progress')
      AND other.scheduled_at < ? AND
      (other.scheduled_at - other.scheduled_at % 60) + COALESCE(other.duration_minutes, 1) * 60 > ?`;
  if (slot !== undefined) {
    if (!MANAGERS.has(auth.role)) return json({ error: "forbidden" }, 403);
    if (!slot || (body.assignedTo === undefined) === (body.scheduledAt === undefined) ||
        body.status !== undefined || body.address !== undefined || body.notes !== undefined) {
      return json({ error: "invalid_slot_change" }, 400);
    }
    if (slot.assignedTo !== current.assignedTo || slot.scheduledAt !== current.scheduledAt ||
        (slot.durationMinutes ?? null) !== (current.durationMinutes ?? null))
      return json({ error: "order_changed_concurrently" }, 409);
    slotGuard = " AND scheduled_at IS ? AND duration_minutes IS ?";
    slotArgs.push(current.scheduledAt, current.durationMinutes ?? null);
    const person = body.assignedTo === undefined ? current.assignedTo : String(body.assignedTo ?? "");
    const time = body.scheduledAt === undefined ? current.scheduledAt : body.scheduledAt;
    if (person && time != null && time !== "" && body.confirmSameMinute !== true &&
        (person !== current.assignedTo || Number(time) !== current.scheduledAt || duration !== current.durationMinutes)) {
      const start = Math.floor(Number(time) / 60) * 60;
      conflictArgs = [companyId, orderId, person, start + (duration ?? 1) * 60, start];
      slotGuard += " AND NOT EXISTS (" + conflictSql + ")";
      slotArgs.push(...conflictArgs);
    }
  }
  const statements = [];
  let stateChangeIndex = -1;
  const guardedUpdateIndexes = [];
  let writeStatus = current.status;
  let writeAssignedTo = current.assignedTo;
  if (body.assignedTo !== undefined) {
    if (!MANAGERS.has(auth.role)) return json({ error: "forbidden" }, 403);
    if (!["new", "assigned"].includes(current.status)) return json({ error: "invalid_assignment_transition" }, 400);
    const assignedTo = body.assignedTo === null || body.assignedTo === "" ? null : String(body.assignedTo);
    if (assignedTo && !validId(assignedTo)) return json({ error: "invalid_assignee" }, 400);
    if (assignedTo) {
      const member = await env.DB.prepare(
        "SELECT role FROM company_memberships WHERE company_id = ? AND user_id = ? AND is_active = 1"
      ).bind(companyId, assignedTo).first();
      if (!member || member.role !== "executor") return json({ error: "invalid_assignee" }, 400);
    }
    const nextStatus = assignedTo ? "assigned" : "new";
    stateChangeIndex = statements.length;
    statements.push(env.DB.prepare(
      "UPDATE orders SET assigned_to = ?, status = ?, updated_at = unixepoch() WHERE id = ? AND company_id = ? AND status = ? AND assigned_to IS ? AND (? IS NULL OR EXISTS (SELECT 1 FROM company_memberships m WHERE m.company_id = orders.company_id AND m.user_id = ? AND m.is_active = 1 AND m.role = 'executor')) AND EXISTS (SELECT 1 FROM company_memberships actor_m WHERE actor_m.company_id = orders.company_id AND actor_m.user_id = ? AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator', 'manager'))"
      + slotGuard
    ).bind(assignedTo, nextStatus, orderId, companyId, current.status, current.assignedTo, assignedTo, assignedTo, auth.user.id, ...slotArgs));
    writeStatus = nextStatus;
    writeAssignedTo = assignedTo;
    statements.push(event(env.DB, companyId, orderId, auth.user.id, "assigned", current.assignedTo, assignedTo));
    if (current.status !== nextStatus) statements.push(event(env.DB, companyId, orderId, auth.user.id, "status_changed", current.status, nextStatus));
  }
  if (body.status !== undefined && body.assignedTo === undefined && body.status !== current.status) {
    const managerTransitions = {
      new: ["cancelled"],
      assigned: ["new", "in_progress", "cancelled"],
      in_progress: ["assigned", "completed", "cancelled"],
      completed: [],
      cancelled: ["new"],
    };
    const executorTransitions = {
      assigned: ["in_progress", "cancelled"],
      in_progress: ["completed", "cancelled"],
    };
    const allowed = auth.role === "executor" ? executorTransitions[current.status] || [] : managerTransitions[current.status] || [];
    if (!allowed.includes(body.status)) return json({ error: "invalid_status_transition" }, 400);
    // Until a dedicated customer-refund workflow exists, never hide an order
    // with collected money by cancelling it. Erroneous entries may be reversed separately.
    if (body.status === "cancelled" && Number(current.activePaidAmount || 0) > 0) {
      return json({ error: "order_has_active_payments" }, 409);
    }
    if (body.status === "new" && current.assignedTo) {
      // Reopening an order into the unassigned queue must not leave a stale executor link.
      stateChangeIndex = statements.length;
      statements.push(env.DB.prepare(
        `UPDATE orders SET status = ?, assigned_to = NULL, updated_at = unixepoch() WHERE id = ? AND company_id = ? AND status = ? AND assigned_to IS ?${actorMembershipGuard(auth.role).sql}${statements.length ? " AND changes() = 1" : ""}`
      ).bind(body.status, orderId, companyId, current.status, current.assignedTo, ...actorMembershipGuard(auth.role).values(companyId, auth.user.id)));
      writeStatus = body.status;
      writeAssignedTo = null;
      statements.push(event(env.DB, companyId, orderId, auth.user.id, "assigned", current.assignedTo, null));
    } else {
      stateChangeIndex = statements.length;
      const paymentGuard = body.status === "cancelled"
        ? " AND NOT EXISTS (SELECT 1 FROM order_payments p LEFT JOIN order_payment_reversals r ON r.company_id = p.company_id AND r.payment_id = p.id WHERE p.company_id = orders.company_id AND p.order_id = orders.id AND r.id IS NULL)"
        : "";
      statements.push(env.DB.prepare(
        `UPDATE orders SET status = ?, updated_at = unixepoch() WHERE id = ? AND company_id = ? AND status = ? AND assigned_to IS ? ${paymentGuard}${actorMembershipGuard(auth.role).sql}${statements.length ? " AND changes() = 1" : ""}`
      ).bind(body.status, orderId, companyId, current.status, current.assignedTo, ...actorMembershipGuard(auth.role).values(companyId, auth.user.id)));
      writeStatus = body.status;
    }
    statements.push(event(env.DB, companyId, orderId, auth.user.id, "status_changed", current.status, body.status));
  }
  if (body.scheduledAt !== undefined) {
    if (!MANAGERS.has(auth.role)) return json({ error: "forbidden" }, 403);
    const scheduledAt = body.scheduledAt === null || body.scheduledAt === "" ? null : Number(body.scheduledAt);
    if (scheduledAt !== null && (!Number.isSafeInteger(scheduledAt) || scheduledAt < 0 || scheduledAt > MAX_SCHEDULE_TIMESTAMP)) return json({ error: "invalid_schedule" }, 400);
    guardedUpdateIndexes.push(statements.length);
    statements.push(env.DB.prepare(
      `UPDATE orders SET scheduled_at = ?, ${hasDuration ? "duration_minutes = ?, " : ""}updated_at = unixepoch() WHERE id = ? AND company_id = ? AND status = ? AND assigned_to IS ?${actorMembershipGuard(auth.role).sql}${statements.length ? " AND changes() = 1" : ""}`
      + slotGuard
    ).bind(scheduledAt, ...(hasDuration ? [duration] : []), orderId, companyId, writeStatus, writeAssignedTo, ...actorMembershipGuard(auth.role).values(companyId, auth.user.id), ...slotArgs));
    statements.push(event(env.DB, companyId, orderId, auth.user.id, "updated", current.scheduledAt == null ? null : String(current.scheduledAt), scheduledAt == null ? null : String(scheduledAt)));
  }
  if (body.address !== undefined || body.notes !== undefined) {
    if (!MANAGERS.has(auth.role)) return json({ error: "forbidden" }, 403);
    const address = body.address === undefined ? null : cleanText(body.address, MAX_ADDRESS);
    const notes = body.notes === undefined ? null : cleanText(body.notes, MAX_NOTES);
    if (address === undefined || notes === undefined) return json({ error: "invalid_order" }, 400);
    guardedUpdateIndexes.push(statements.length);
    statements.push(env.DB.prepare(
      `UPDATE orders SET address = CASE WHEN ? = 1 THEN ? ELSE address END, notes = CASE WHEN ? = 1 THEN ? ELSE notes END, updated_at = unixepoch() WHERE id = ? AND company_id = ? AND status = ? AND assigned_to IS ?${actorMembershipGuard(auth.role).sql}${statements.length ? " AND changes() = 1" : ""}`
    ).bind(body.address === undefined ? 0 : 1, address, body.notes === undefined ? 0 : 1, notes, orderId, companyId, writeStatus, writeAssignedTo, ...actorMembershipGuard(auth.role).values(companyId, auth.user.id)));
    statements.push(event(env.DB, companyId, orderId, auth.user.id, "updated", null, "details"));
  }
  if (!statements.length) return json({ ok: true, unchanged: true });
  const results = await env.DB.batch(statements);
  const guardedIndexes = [...(stateChangeIndex >= 0 ? [stateChangeIndex] : []), ...guardedUpdateIndexes];
  if (guardedIndexes.some(index =>
      !results?.[index]?.meta || Number(results[index].meta.changes || 0) !== 1)) {
    if (conflictArgs) {
      const conflict = await env.DB.prepare(conflictSql + `
        AND EXISTS (SELECT 1 FROM company_memberships m WHERE m.company_id = other.company_id
          AND m.user_id = ? AND m.is_active = 1 AND m.role IN ('owner','administrator','manager'))
        LIMIT 1`).bind(...conflictArgs, auth.user.id).first();
      if (conflict) return json({ error: "same_minute_visit" }, 409);
    }
    return json({ error: "order_changed_concurrently" }, 409);
  }
  return json({ ok: true });
}
