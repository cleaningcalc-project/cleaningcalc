import {namePattern} from "../_lib/contact-search.js";
import { json, getSession, sameOrigin, readJson } from "../_lib/auth.js";

const MANAGERS = new Set(["owner", "administrator", "manager"]);

export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({ error: "service_unavailable" }, 503);
  const user = await getSession(request, env.DB);
  if (!user) return json({ error: "unauthorized" }, 401);
  const url = new URL(request.url);
  const companyId = url.searchParams.get("companyId") || "";
  if (!companyId || companyId.length > 64) return json({ error: "company_id_required" }, 400);
  const member = await env.DB.prepare(
    "SELECT role FROM company_memberships WHERE company_id = ? AND user_id = ? AND is_active = 1 LIMIT 1"
  ).bind(companyId, user.id).first();
  if (!member || !MANAGERS.has(member.role)) return json({ error: "forbidden" }, 403);

  const inbox = url.searchParams.get("inbox");
  if (inbox === "summary") {
    const row = await env.DB.prepare(
      `SELECT COUNT(*) FILTER (WHERE seen.link_id IS NULL) AS unread,
              COUNT(*) FILTER (WHERE work.finished=0 AND work.user_id=?) AS mine,
              COUNT(*) FILTER (WHERE COALESCE(work.finished,0)=0 AND worker.user_id IS NULL) AS free
         FROM public_quote_links q
         JOIN quote_responses r ON r.link_id=q.id
         JOIN calculations c ON c.company_id=q.company_id AND c.id=q.calculation_id
         LEFT JOIN quote_response_reads seen ON seen.link_id=q.id AND seen.user_id=?
         LEFT JOIN quote_response_owners work ON work.link_id=q.id
         LEFT JOIN company_memberships worker ON worker.company_id=q.company_id AND worker.user_id=work.user_id
           AND worker.is_active=1 AND worker.role IN ('owner','administrator','manager')
        WHERE q.company_id=? AND EXISTS (SELECT 1 FROM company_memberships m
          WHERE m.company_id=q.company_id AND m.user_id=? AND m.is_active=1
            AND m.role IN ('owner','administrator','manager'))`
    ).bind(user.id,user.id,companyId,user.id).first();
    return json({unread:row.unread,mine:row.mine,free:row.free});
  }
  const responseFor = url.searchParams.get("responseFor");
  if (responseFor !== null) {
    if (!/^[\w-]{1,128}$/.test(responseFor)) return json({error:"invalid_link"},400);
    const row = await env.DB.prepare(
      `SELECT q.id AS linkId,r.decision,c.id,c.customer_id AS customerId,c.cleaning_type AS type,
              c.area,c.rooms,c.bathrooms AS baths,c.windows_count AS windowsCount,c.details_json AS details,
              c.total_amount AS total,c.created_at AS createdAt,c.client_name_snapshot AS client,
              c.client_phone_snapshot AS phone,c.client_city_snapshot AS city
         FROM public_quote_links q
         JOIN quote_responses r ON r.link_id=q.id
         JOIN calculations c ON c.company_id=q.company_id AND c.id=q.calculation_id
        WHERE q.company_id=? AND q.id=? AND q.revoked_at IS NULL AND q.expires_at>unixepoch()
          AND EXISTS (SELECT 1 FROM company_memberships m WHERE m.company_id=q.company_id
            AND m.user_id=? AND m.is_active=1 AND m.role IN ('owner','administrator','manager'))`
    ).bind(companyId,responseFor,user.id).first();
    if (!row) return json({error:"response_unavailable"},404);
    const {details,...estimate} = row;
    if (row.decision === "changes") {
      try {
        const items = JSON.parse(details).extras;
        if (!Array.isArray(items)) throw Error();
        estimate.extraKeys = items.map(item=>item.key);
      } catch { return json({error:"invalid_saved_extras"},409); }
    }
    return json({estimate});
  }

  const cursor = url.searchParams.get("cursor");
  const position = cursor === null ? null : /^(\d{1,12}):([a-zA-Z0-9_-]{1,128})$/.exec(cursor);
  if (cursor !== null && !position) return json({ error: "invalid_cursor" }, 400);
  const boundary = position ? "AND (q.created_at, q.id) < (?, ?)" : "";
  const args = position ? [Number(position[1]), position[2]] : [];

  const responses = await env.DB.prepare("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='quote_response_reads') AS hasReads, EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='quote_response_owners') AS hasOwners FROM sqlite_master WHERE type='table' AND name='quote_responses'").first();
  const owners = !!responses?.hasOwners;
  const workFilter = url.searchParams.get("work") || "";
  const filters = {
    free: "COALESCE(work.finished,0)=0 AND worker.user_id IS NULL",
    busy: "work.finished=0 AND worker.user_id IS NOT NULL",
    mine: "work.finished=0 AND worker.user_id=?",
    done: "work.finished=1"
  };
  if (workFilter && !Object.hasOwn(filters,workFilter)) return json({error:"invalid_work_filter"},400);
  if (workFilter && !owners) return json({error:"inbox_unavailable"},503);
  const decision = url.searchParams.get("decision") || "";
  const status = url.searchParams.get("status") || "";
  const states = {
    active:"q.revoked_at IS NULL AND q.expires_at>unixepoch()",
    expired:"q.revoked_at IS NULL AND q.expires_at<=unixepoch()",
    revoked:"q.revoked_at IS NOT NULL"
  };
  if (status && !Object.hasOwn(states,status)) return json({error:"invalid_status"},400);
  if (decision && !["pending","interested","changes"].includes(decision)) return json({error:"invalid_decision"},400);
  if (decision && !responses) return json({error:"inbox_unavailable"},503);
  const conditions=[],values=[];
  if (status) conditions.push(states[status]);
  if (decision==="pending") conditions.push("r.link_id IS NULL");
  else if (decision) {conditions.push("r.decision=?");values.push(decision);}
  let query;
  try {query=decodeURIComponent(request.headers.get("X-Quote-Search")||"").trim();}
  catch {return json({error:"invalid_search"},400);}
  if(query.length>100||query.includes("\0"))return json({error:"invalid_search"},400);
  if(query){
    const digits=query.replace(/[+()\s.‑–-]/g,"");
    const pattern=namePattern(query);
    const matches=["c.client_name_snapshot GLOB ?","c.client_city_snapshot GLOB ?"];
    values.push(pattern,pattern);
    if(/^\d{1,15}$/.test(digits)){
      const compact=[" ","-","(",")","+",".","\u00a0","\u202f","‑","–"].reduce(
        (expr,ch)=>"replace("+expr+",'"+ch+"','')","c.client_phone_snapshot");
      matches.push("instr("+compact+",?)>0");
      values.push(/^[78]\d{10}$/.test(digits)?digits.slice(1):digits);
    }
    conditions.push("("+matches.join(" OR ")+")");
  }
  const track = !!responses?.hasReads;
  if (inbox === "unread" && !track) return json({error:"inbox_unavailable"},503);
  const rows = await env.DB.prepare(
    `SELECT q.id, q.calculation_id AS calculationId, q.created_at AS createdAt,
            q.expires_at AS expiresAt, q.revoked_at AS revokedAt,
            ${responses ? "r.decision AS decision, r.responded_at AS respondedAt," : ""}
            ${track ? "(r.link_id IS NOT NULL AND seen.link_id IS NULL) AS unread," : ""}
            ${owners ? `CASE WHEN work.finished=1 THEN 'done' WHEN worker.user_id IS NULL THEN 'free' ELSE 'busy' END AS workState,
             work.revision AS workRevision, worker.user_id=? AS mine, person.full_name AS workerName,` : ""}
            c.total_amount AS totalAmount, c.client_name_snapshot AS clientName,
            c.client_phone_snapshot AS clientPhone, c.client_city_snapshot AS clientCity
       FROM public_quote_links q
       JOIN calculations c ON c.id = q.calculation_id AND c.company_id = q.company_id
       ${responses ? "LEFT JOIN quote_responses r ON r.link_id = q.id" : ""}
       ${track ? "LEFT JOIN quote_response_reads seen ON seen.link_id=q.id AND seen.user_id=?" : ""}
       ${owners ? `LEFT JOIN quote_response_owners work ON work.link_id=q.id
       LEFT JOIN company_memberships worker ON worker.company_id=q.company_id AND worker.user_id=work.user_id
         AND worker.is_active=1 AND worker.role IN ('owner','administrator','manager')
       LEFT JOIN users person ON person.id=worker.user_id` : ""}
      WHERE q.company_id = ?
        ${inbox === "unread" ? "AND r.link_id IS NOT NULL AND seen.link_id IS NULL" : ""}
        AND EXISTS (
          SELECT 1 FROM company_memberships actor_m
           WHERE actor_m.company_id = q.company_id AND actor_m.user_id = ?
             AND actor_m.is_active = 1
             AND actor_m.role IN ('owner', 'administrator', 'manager')
        )
      ${workFilter ? "AND r.link_id IS NOT NULL AND "+filters[workFilter] : ""}
      ${conditions.length?"AND "+conditions.join(" AND "):""}
      ${boundary}
      ORDER BY q.created_at DESC, q.id DESC
      LIMIT 101`
  ).bind(...(owners ? [user.id] : []),...(track ? [user.id] : []),companyId, user.id, ...(workFilter==="mine"?[user.id]:[]), ...values,...args).all();
  const results = rows.results || [];
  const links = results.slice(0, 100);
  if (results.length <= 100) return json({ links });
  const last = links[links.length - 1];
  return json({ links, nextCursor: `${last.createdAt}:${last.id}` });
}

export async function onRequestPatch({request,env}) {
  if (!sameOrigin(request)) return json({error:"invalid_origin"},403);
  if (!env.DB) return json({error:"service_unavailable"},503);
  const user = await getSession(request,env.DB);
  if (!user) return json({error:"unauthorized"},401);
  const body = await readJson(request);
  if (typeof body?.companyId !== "string" || !body.companyId || body.companyId.length>64 ||
      typeof body.linkId !== "string" || !/^[\w-]{1,128}$/.test(body.linkId) ||
      (typeof body.read !== "boolean" && !body.action)) return json({error:"invalid_request"},400);
  const allowed = `SELECT r.link_id FROM quote_responses r
    JOIN public_quote_links q ON q.id=r.link_id
    JOIN company_memberships m ON m.company_id=q.company_id
    WHERE q.company_id=? AND r.link_id=? AND m.user_id=? AND m.is_active=1
      AND m.role IN ('owner','administrator','manager')`;
  if (body.action !== undefined) {
    const {action,revision}=body;
    if (body.read!==undefined || !["claim","release","finish","reopen"].includes(action) ||
        (action!=="claim" && (typeof revision!=="string" || !/^[a-f0-9-]{36}$/.test(revision)))) {
      return json({error:"invalid_action"},400);
    }
    const access=[body.companyId,body.linkId,user.id];
    const next=crypto.randomUUID();
    let result;
    if (action==="claim") {
      // Only replace an unfinished assignment when the previous worker lost access.
      result=await env.DB.prepare(
        `INSERT INTO quote_response_owners(link_id,user_id,revision)
         SELECT link_id,?,? FROM (${allowed}) WHERE 1
         ON CONFLICT(link_id) DO UPDATE SET user_id=excluded.user_id, revision=excluded.revision
         WHERE finished=0 AND NOT EXISTS (
           SELECT 1 FROM company_memberships prior WHERE prior.company_id=?
            AND prior.user_id=quote_response_owners.user_id AND prior.is_active=1
            AND prior.role IN ('owner','administrator','manager'))
         RETURNING link_id`
      ).bind(user.id,next,...access,body.companyId).first();
    } else {
      const expected=action==="reopen"?1:0;
      const mutation=action==="release"?"DELETE FROM quote_response_owners":
        "UPDATE quote_response_owners SET finished=?, revision=?";
      const args=action==="release"?[]:[1-expected,next];
      result=await env.DB.prepare(
        `${mutation} WHERE user_id=? AND revision=? AND finished=? AND link_id IN (${allowed}) RETURNING link_id`
      ).bind(...args,user.id,revision,expected,...access).first();
    }
    return result ? json({ok:true,revision:next}) : json({error:"refresh_response"},409);
  }
  const sql = body.read
    ? `INSERT INTO quote_response_reads(user_id,link_id)
        SELECT ?,link_id FROM (${allowed}) WHERE 1
        ON CONFLICT(user_id,link_id) DO UPDATE SET read_at=read_at RETURNING link_id`
    : `DELETE FROM quote_response_reads WHERE user_id=? AND link_id IN (${allowed}) RETURNING link_id`;
  const row=await env.DB.prepare(sql).bind(user.id,body.companyId,body.linkId,user.id).first();
  return row ? json({ok:true}) : json({error:"response_unavailable"},404);
}
