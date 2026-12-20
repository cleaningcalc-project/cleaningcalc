import { namePattern } from "./_lib/contact-search.js";
import { json, sameOrigin, readJson, getSession, rateLimit } from "./_lib/auth.js";

const MANAGERS = new Set(["owner", "administrator", "manager"]);
const METHODS = new Set(["cash", "card", "transfer", "other"]);
const MAX_NOTE = 500;

async function access(request, env, companyId) {
  const user = await getSession(request, env.DB);
  if (!user) return { response: json({ error: "unauthorized" }, 401) };
  const member = await env.DB.prepare(
    "SELECT role FROM company_memberships WHERE company_id = ? AND user_id = ? AND is_active = 1 LIMIT 1"
  ).bind(companyId, user.id).first();
  if (!member || !MANAGERS.has(member.role)) return { response: json({ error: "forbidden" }, 403) };
  return { user, role: member.role };
}
function validId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 64;
}
function monthRange(value) {
  if (!value) {
    const now = new Date();
    value = now.getUTCFullYear() + "-" + String(now.getUTCMonth() + 1).padStart(2, "0");
  }
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return null;
  const [year, month] = value.split("-").map(Number);
  // Date.UTC treats years 0–99 as 1900–1999; reject those ambiguous inputs.
  if (year < 1000) return null;
  const start = Math.floor(Date.UTC(year, month - 1, 1) / 1000);
  const end = Math.floor(Date.UTC(year, month, 1) / 1000);
  return { month: value, start, end };
}

export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  const url = new URL(request.url);
  const companyId = url.searchParams.get("companyId") || "";
  const orderId = url.searchParams.get("orderId") || "";
  const priorityOrderId = url.searchParams.get("priorityOrderId") || "";
  if (priorityOrderId && !validId(priorityOrderId)) return json({ error: "invalid_order_id" }, 400);
  if (orderId && !validId(orderId)) return json({ error: "invalid_order_id" }, 400);
  if (!validId(companyId)) return json({ error: "company_id_required" }, 400);
  const user = await getSession(request, env.DB);
  if (!user) return json({ error: "unauthorized" }, 401);
  const member = await env.DB.prepare(
    "SELECT role FROM company_memberships WHERE company_id = ? AND user_id = ? AND is_active = 1 LIMIT 1"
  ).bind(companyId, user.id).first();
  if (!member) return json({ error: "forbidden" }, 403);
  const range = monthRange(url.searchParams.get("month") || "");
  if (!range) return json({ error: "invalid_month" }, 400);
  // Payment amounts and payment history are restricted to management roles.
  // Executors receive operational order details, never financial records.
  if (!MANAGERS.has(member.role)) return json({ error: "forbidden" }, 403);
  const auth = { user, role: member.role };
  let reportSearch;
  try { reportSearch = decodeURIComponent(request.headers.get("X-Report-Search") || "").trim(); }
  catch { return json({error:"invalid_search"},400); }
  if (reportSearch.length > 100 || reportSearch.includes("\0")) return json({error:"invalid_search"},400);
  if (url.searchParams.get("customerDebts") === "1") {
    const page = url.searchParams.get("page") ?? "0";
    if (!/^\d{1,6}$/.test(page)) return json({error:"invalid_page"},400);
    const minimum = url.searchParams.get("minimum") ?? "0";
    const sort = url.searchParams.get("debtSort") ?? "balance";
    if (!/^\d{1,12}$/.test(minimum) || !["balance","orders"].includes(sort))
      return json({error:"invalid_debt_filter"},400);
    const params = [companyId,user.id];
    if (reportSearch) params.push(namePattern(reportSearch));
    const result = await env.DB.prepare(
      `WITH balances AS (
         SELECT o.id, c.id AS customerId, c.name AS customerName,
                o.price_amount - COALESCE(SUM(CASE WHEN r.id IS NULL THEN p.amount ELSE 0 END),0) AS due
           FROM orders o
           LEFT JOIN customers c ON c.company_id=o.company_id AND c.id=o.customer_id
           LEFT JOIN order_payments p ON p.company_id=o.company_id AND p.order_id=o.id
           LEFT JOIN order_payment_reversals r ON r.company_id=p.company_id AND r.payment_id=p.id
          WHERE o.company_id = ? AND o.status = 'completed'
            AND EXISTS (SELECT 1 FROM company_memberships actor_m WHERE actor_m.company_id = o.company_id AND actor_m.user_id = ? AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator', 'manager'))
            ${reportSearch ? "AND c.name GLOB ?" : ""}
          GROUP BY o.company_id, o.id
         HAVING due > 0
       )
       SELECT customerId, customerName, COUNT(*) AS orderCount, SUM(due) AS balance,
              COUNT(*) OVER () AS groupCount, SUM(COUNT(*)) OVER () AS orderTotal,
              SUM(SUM(due)) OVER () AS balanceTotal
         FROM balances GROUP BY customerId, customerName
       HAVING SUM(due) >= ?
        ORDER BY ${sort === "orders" ? "orderCount DESC," : ""} balance DESC, customerId ASC LIMIT 25 OFFSET ?`
    ).bind(...params,Number(minimum),Number(page)*25).all();
    const rows = result.results || [];
    return json({
      groups:rows.map(({customerId,customerName,orderCount,balance})=>({customerId,customerName,orderCount,balance})),
      groupCount:rows[0]?.groupCount ?? 0, orderTotal:rows[0]?.orderTotal ?? 0, balanceTotal:rows[0]?.balanceTotal ?? 0
    });
  }
  const reportCursor = url.searchParams.get("reportCursor");
  const position = reportCursor === null ? null : /^(\d{1,12}):([\w-]{1,64})$/.exec(reportCursor);
  if (reportCursor !== null && !position) return json({error:"invalid_report_cursor"},400);
  const onlyDue = url.searchParams.get("onlyDue") === "1";
  const reportCustomer = url.searchParams.get("reportCustomer") || "";
  const reportStatus = url.searchParams.get("reportStatus") || "";
  const reportPayment = url.searchParams.get("reportPayment") || "";
  if (reportCustomer && !validId(reportCustomer)) return json({error:"invalid_customer_id"},400);
  if (!["","new","assigned","in_progress","completed"].includes(reportStatus) ||
      !["","partial","unpaid","paid"].includes(reportPayment)) return json({error:"invalid_report_filter"},400);
  async function reportPage() {
    const pattern = reportSearch ? namePattern(reportSearch) : "";
    const restrictions = [], params = [];
    if (url.searchParams.get("reportUnlinked") === "1") restrictions.push("c.id IS NULL");
    if (reportCustomer) { restrictions.push("o.customer_id = ?"); params.push(reportCustomer); }
    if (reportStatus) { restrictions.push("o.status = ?"); params.push(reportStatus); }
    const having = [];
    if (onlyDue || reportPayment === "partial" || reportPayment === "unpaid") having.push("balanceAmount > 0");
    if (reportPayment === "partial") having.push("paidAmount > 0");
    if (reportPayment === "unpaid") having.push("paidAmount = 0");
    if (reportPayment === "paid") having.push("balanceAmount <= 0");
    const totals = !position && (onlyDue || reportSearch || reportCustomer || reportStatus || reportPayment || url.searchParams.get("reportOnly")==="1")
      ? ", COUNT(*) OVER () AS matchCount, SUM(MAX(0,balanceAmount)) OVER () AS totalDue" : "";
    const orderReport = await env.DB.prepare(
      `SELECT matched.*${totals} FROM (
       SELECT o.id AS orderId, o.created_at AS createdAt, o.price_amount AS orderAmount,
              COALESCE(SUM(CASE WHEN r.id IS NULL THEN p.amount ELSE 0 END), 0) AS paidAmount,
              o.price_amount - COALESCE(SUM(CASE WHEN r.id IS NULL THEN p.amount ELSE 0 END), 0) AS balanceAmount,
              c.name AS customerName, u.full_name AS executorName, o.address, o.status
         FROM orders o
         LEFT JOIN order_payments p ON p.company_id = o.company_id AND p.order_id = o.id
         LEFT JOIN order_payment_reversals r ON r.company_id = p.company_id AND r.payment_id = p.id
         LEFT JOIN customers c ON c.company_id = o.company_id AND c.id = o.customer_id
         LEFT JOIN company_memberships m ON m.company_id = o.company_id AND m.user_id = o.assigned_to
         LEFT JOIN users u ON u.id = m.user_id
        WHERE o.company_id = ? AND o.status != 'cancelled'
          AND EXISTS (SELECT 1 FROM company_memberships actor_m WHERE actor_m.company_id = o.company_id AND actor_m.user_id = ? AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator', 'manager'))
        ${restrictions.length ? "AND " + restrictions.join(" AND ") : ""}
        ${pattern ? "  AND (c.name GLOB ? OR o.address GLOB ? OR u.full_name GLOB ?)" : ""}
        ${position ? "  AND (o.created_at, o.id) < (?, ?)" : ""}
        GROUP BY o.company_id, o.id
        ${having.length ? "HAVING " + having.join(" AND ") : ""}
       ) matched ORDER BY createdAt DESC, orderId DESC LIMIT 101`
    ).bind(companyId, auth.user.id, ...params, ...(pattern ? [pattern, pattern, pattern] : []), ...(position ? [Number(position[1]),position[2]] : [])).all();
    const rows = orderReport.results || [];
    const end = rows[99];
    const reportTotals = totals ? {count:rows[0]?.matchCount ?? 0, balance:rows[0]?.totalDue ?? 0} : undefined;
    return { reportTotals, orderReport: rows.slice(0,100).map(({matchCount,totalDue,...row})=>row),
      nextReportCursor: rows.length > 100 ? end.createdAt + ":" + end.orderId : null };
  }
  if (position || url.searchParams.get("reportOnly") === "1") return json(await reportPage());
  const cursor = url.searchParams.get("paymentCursor");
  const after = cursor === null ? null : /^(\d{1,12}):([\w-]{1,64})$/.exec(cursor);
  if (cursor !== null && !after) return json({ error: "invalid_payment_cursor" }, 400);
  let search;
  try { search = decodeURIComponent(request.headers.get("X-Payment-Search") || "").trim(); }
  catch { return json({error:"invalid_search"},400); }
  if (search.length > 100 || search.includes("\0")) return json({error:"invalid_search"},400);
  const method = url.searchParams.get("method") || "";
  const state = url.searchParams.get("state") || "";
  if (method && !METHODS.has(method)) return json({error:"invalid_method"},400);
  if (!["","active","reversed"].includes(state)) return json({error:"invalid_state"},400);
  const listOnly = after || url.searchParams.get("listOnly") === "1";
  const terms = [];
  let filters = "";
  if (method) {
    filters += " AND p.payment_method = ?";
    terms.push(method);
  }
  if (state) filters += state === "active" ? " AND r.id IS NULL" : " AND r.id IS NOT NULL";
  if (search) {
    const pattern = namePattern(search);
    filters += " AND (c.name GLOB ? OR u.full_name GLOB ? OR p.note GLOB ? OR r.reason GLOB ?)";
    terms.push(pattern,pattern,pattern,pattern);
  }
  const summary = listOnly ? null : await env.DB.prepare(
    `SELECT COALESCE(SUM(amount), 0) AS receivedAmount,
            COUNT(*) AS paymentCount
       FROM order_payments p
      LEFT JOIN order_payment_reversals r ON r.company_id = p.company_id AND r.payment_id = p.id
      WHERE p.company_id = ? AND p.paid_at >= ? AND p.paid_at < ? AND r.id IS NULL
        AND EXISTS (SELECT 1 FROM company_memberships actor_m WHERE actor_m.company_id = p.company_id AND actor_m.user_id = ? AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator', 'manager'))`
  ).bind(companyId, range.start, range.end, auth.user.id).first();
  const outstanding = listOnly ? null : await env.DB.prepare(
    `SELECT COALESCE(SUM(o.price_amount - COALESCE(p.paid, 0)), 0) AS outstandingAmount,
            COUNT(*) AS outstandingOrders
       FROM orders o
       LEFT JOIN (
         SELECT p.company_id, p.order_id, SUM(p.amount) AS paid
           FROM order_payments p
           LEFT JOIN order_payment_reversals r ON r.company_id = p.company_id AND r.payment_id = p.id
          WHERE p.company_id = ? AND r.id IS NULL GROUP BY p.company_id, p.order_id
       ) p ON p.company_id = o.company_id AND p.order_id = o.id
      WHERE o.company_id = ? AND o.status != 'cancelled'
        AND EXISTS (SELECT 1 FROM company_memberships actor_m WHERE actor_m.company_id = o.company_id AND actor_m.user_id = ? AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator', 'manager'))
        AND o.price_amount > COALESCE(p.paid, 0)`
  ).bind(companyId, companyId, auth.user.id).first();
  // Window aggregates see all matches before LIMIT. Later pages keep the first snapshot.
  const includeTotals = !after && Boolean(filters);
  const aggregates = includeTotals ? `,
            COUNT(*) OVER () AS matchCount,
            SUM(CASE WHEN r.id IS NULL THEN p.amount ELSE 0 END) OVER () AS activeSum,
            COUNT(r.id) OVER () AS reversedCount,
            SUM(CASE WHEN r.id IS NOT NULL THEN p.amount ELSE 0 END) OVER () AS reversedSum` : "";
  const rows = await env.DB.prepare(
    `SELECT p.id, p.order_id AS orderId, p.amount, p.payment_method AS paymentMethod,
            p.note, p.paid_at AS paidAt, o.price_amount AS orderAmount,
            c.name AS customerName, u.full_name AS receivedBy,
            r.reason AS reversalReason, r.reversed_at AS reversedAt${aggregates}
       FROM order_payments p
       JOIN orders o ON o.company_id = p.company_id AND o.id = p.order_id
       LEFT JOIN customers c ON c.company_id = o.company_id AND c.id = o.customer_id
       LEFT JOIN users u ON u.id = p.received_by
       LEFT JOIN order_payment_reversals r ON r.company_id = p.company_id AND r.payment_id = p.id
      WHERE p.company_id = ? AND (? = '' OR p.order_id = ?)
        AND (? = 1 OR (p.paid_at >= ? AND p.paid_at < ?))
        AND EXISTS (SELECT 1 FROM company_memberships actor_m WHERE actor_m.company_id = p.company_id AND actor_m.user_id = ? AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator', 'manager'))
        ${filters}
        ${after ? "AND (p.paid_at, p.id) < (?, ?)" : ""}
      ORDER BY p.paid_at DESC, p.id DESC LIMIT 101`
  ).bind(companyId, orderId, orderId, orderId ? 1 : 0, range.start, range.end, auth.user.id,
         ...terms, ...(after ? [Number(after[1]), after[2]] : [])).all();
  const page = (rows.results || []).slice(0, 100);
  const first = page[0];
  const ledgerTotals = includeTotals ? {
    count: first?.matchCount ?? 0, received: first?.activeSum ?? 0,
    reversedCount: first?.reversedCount ?? 0, reversed: first?.reversedSum ?? 0
  } : undefined;
  const payments = includeTotals
    ? page.map(({matchCount, activeSum, reversedCount, reversedSum, ...payment}) => payment)
    : page;
  const last = payments.at(-1);
  const nextPaymentCursor = rows.results?.length > 100 ? last.paidAt + ":" + last.id : null;
  if (listOnly) return json({ payments, nextPaymentCursor, ledgerTotals });
  const balances = await env.DB.prepare(
    `SELECT o.id AS orderId, o.price_amount AS orderAmount,
            COALESCE(SUM(CASE WHEN r.id IS NULL THEN p.amount ELSE 0 END), 0) AS paidAmount,
            o.price_amount - COALESCE(SUM(CASE WHEN r.id IS NULL THEN p.amount ELSE 0 END), 0) AS balanceAmount,
            c.name AS customerName, o.status
       FROM orders o
       LEFT JOIN order_payments p ON p.company_id = o.company_id AND p.order_id = o.id
       LEFT JOIN order_payment_reversals r ON r.company_id = p.company_id AND r.payment_id = p.id
       LEFT JOIN customers c ON c.company_id = o.company_id AND c.id = o.customer_id
      WHERE o.company_id = ? AND o.status != 'cancelled'
        AND EXISTS (SELECT 1 FROM company_memberships actor_m WHERE actor_m.company_id = o.company_id AND actor_m.user_id = ? AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator', 'manager'))
      GROUP BY o.company_id, o.id
     HAVING balanceAmount > 0
      ORDER BY (o.id = ?) DESC, o.created_at DESC, o.id LIMIT 100`
  ).bind(companyId, auth.user.id, priorityOrderId).all();
  const employeeReport = await env.DB.prepare(
    `SELECT u.full_name AS employeeName, u.email AS employeeEmail,
            SUM(p.amount) AS receivedAmount, COUNT(*) AS paymentCount
       FROM order_payments p
       LEFT JOIN order_payment_reversals r ON r.company_id = p.company_id AND r.payment_id = p.id
       LEFT JOIN users u ON u.id = p.received_by
      WHERE p.company_id = ? AND p.paid_at >= ? AND p.paid_at < ? AND r.id IS NULL
        AND EXISTS (SELECT 1 FROM company_memberships actor_m WHERE actor_m.company_id = p.company_id AND actor_m.user_id = ? AND actor_m.is_active = 1 AND actor_m.role IN ('owner', 'administrator', 'manager'))
      GROUP BY p.received_by ORDER BY receivedAmount DESC LIMIT 100`
  ).bind(companyId, range.start, range.end, auth.user.id).all();
  return json({ month: range.month, summary: summary || { receivedAmount: 0, paymentCount: 0 },
    outstanding: outstanding || { outstandingAmount: 0, outstandingOrders: 0 },
    payments, nextPaymentCursor, ledgerTotals, balances: balances.results || [],
    employeeReport: employeeReport.results || [], ...await reportPage() });
}

export async function onRequestPost({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  if (!sameOrigin(request)) return json({ error: "invalid_origin" }, 403);
  const body = await readJson(request);
  if (!body) return json({ error: "invalid_json" }, 400);
  const companyId = String(body.companyId || "");
  const orderId = String(body.orderId || "");
  if (!validId(companyId) || !validId(orderId)) return json({ error: "invalid_payment" }, 400);
  const auth = await access(request, env, companyId);
  if (auth.response) return auth.response;
  if (!(await rateLimit(env.DB, request, "payments-write", 60, 900, `company:${companyId}:user:${auth.user.id}`))) {
    return json({ error: "too_many_requests" }, 429);
  }
  const amount = body.amount;
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 100000000) return json({ error: "invalid_amount" }, 400);
  const method = body.paymentMethod;
  if (!METHODS.has(method)) return json({ error: "invalid_payment_method" }, 400);
  const note = body.note === undefined || body.note === null || body.note === "" ? null : body.note;
  if (note !== null && (typeof note !== "string" || note.trim().length > MAX_NOTE)) return json({ error: "invalid_note" }, 400);
  const idempotencyKey = typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
  if (idempotencyKey.length < 16 || idempotencyKey.length > 128) return json({ error: "invalid_idempotency_key" }, 400);
  const normalizedNote = note === null ? null : note.trim();
  const id = crypto.randomUUID();
  const insert = env.DB.prepare(
    `INSERT INTO order_payments (id, company_id, order_id, received_by, amount, payment_method, note, idempotency_key)
     SELECT ?, ?, o.id, ?, ?, ?, ?, ?
       FROM orders o
      WHERE o.id = ? AND o.company_id = ? AND o.status != 'cancelled'
        AND EXISTS (
          SELECT 1 FROM company_memberships actor_m
           WHERE actor_m.company_id = o.company_id AND actor_m.user_id = ?
             AND actor_m.is_active = 1
             AND actor_m.role IN ('owner', 'administrator', 'manager')
        )
        AND (SELECT COALESCE(SUM(p.amount), 0)
               FROM order_payments p
               LEFT JOIN order_payment_reversals r
                 ON r.company_id = p.company_id AND r.payment_id = p.id
              WHERE p.company_id = o.company_id AND p.order_id = o.id
                AND r.id IS NULL) + ? <= o.price_amount
     ON CONFLICT(company_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`
  ).bind(id, companyId, auth.user.id, amount, method, normalizedNote, idempotencyKey, orderId, companyId, auth.user.id, amount);
  const lookup = env.DB.prepare(
    `SELECT p.id, p.order_id AS orderId, p.amount,
            p.payment_method AS paymentMethod, p.note,
            p.received_by AS receivedBy, r.reason AS reversalReason,
            r.reversed_at AS reversedAt
       FROM order_payments p
       LEFT JOIN order_payment_reversals r
         ON r.company_id = p.company_id AND r.payment_id = p.id
      WHERE p.company_id = ? AND p.idempotency_key = ?
        AND EXISTS (
          SELECT 1 FROM company_memberships actor_m
           WHERE actor_m.company_id = p.company_id AND actor_m.user_id = ?
             AND actor_m.is_active = 1
             AND actor_m.role IN ('owner', 'administrator', 'manager')
        )
      LIMIT 1`
  ).bind(companyId, idempotencyKey, auth.user.id);
  const results = await env.DB.batch([insert, lookup]);
  const changeCount = results?.[0]?.meta?.changes;
  if (!Number.isInteger(changeCount) || changeCount < 0 || changeCount > 1) {
    return json({ error: "payment_write_unconfirmed" }, 409);
  }
  const payment = results?.[1]?.results?.[0] || results?.[1]?.[0] || null;
  const inserted = changeCount === 1;
  if (payment) {
    const sameRequest = payment.orderId === orderId && payment.amount === amount &&
      payment.paymentMethod === method && payment.note === normalizedNote &&
      payment.receivedBy === auth.user.id;
    if (!sameRequest) return json({ error: "idempotency_key_conflict" }, 409);
    // An idempotent retry must not present a previously reversed payment as
    // currently applied to the order balance.
    if (payment.reversedAt != null) {
      return json({ error: "payment_already_reversed", paymentId: payment.id,
        reversalReason: payment.reversalReason }, 409);
    }
    return json(
      { ok: true, payment: { id: payment.id, orderId, amount, paymentMethod: method }, replayed: !inserted },
      inserted ? 201 : 200
    );
  }
  if (!inserted) return json({ error: "payment_exceeds_balance_or_order_unavailable" }, 409);
  return json({ error: "payment_write_unconfirmed" }, 409);
}
