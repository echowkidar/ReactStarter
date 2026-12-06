/**
 * Who is using the site right now (admin dashboard "Active Users").
 *
 * In memory only. Who a session belongs to is read from the server session,
 * never from what the browser says:
 *  - admins and departments send a heartbeat every minute while a page is open
 *  - employees (claim forms, pay slip) are counted whenever their session is used
 *
 * Super admins are shown only to super admins.
 */
import type { Request } from "express";
import { sql } from "drizzle-orm";
import { db } from "./db";

export type ActiveType = "admin" | "department" | "employee";

interface ActiveSession {
  key: string;
  sid: string;
  type: ActiveType;
  name: string;
  email?: string | null;
  role?: string | null;        // admin role / staff role
  detail?: string | null;      // department, staff person, designation...
  epid?: string | null;
  source?: string | null;      // employees: "Claim forms" / "Pay slip"
  superAdmin: boolean;
  ip: string;
  device: string;
  loginTime: Date;
  lastSeen: Date;
}

const active = new Map<string, ActiveSession>();
/** First time each (session, type) was seen, so moving between pages keeps the login time */
const firstSeen = new Map<string, Date>();

const STAFF_TIMEOUT = 2 * 60 * 1000;     // admins / departments heartbeat every minute
const EMPLOYEE_TIMEOUT = 5 * 60 * 1000;  // employees: last request within 5 minutes
const FIRST_SEEN_KEEP = 12 * 60 * 60 * 1000;

const isSuperRole = (role: unknown) => ["super", "super_admin", "superadmin"].includes(String(role || ""));
/** May this admin see super admins in the list? */
export const viewerIsSuper = (admin: any) =>
  !!admin && isSuperRole(admin.role) && String(admin.userCode ?? "").toUpperCase() !== "VEW";

function deviceOf(ua: string): string {
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\/|Opera/.test(ua) ? "Opera" : /SamsungBrowser/.test(ua) ? "Samsung Internet"
    : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad|iPod/.test(ua) ? "iOS" : /Windows/.test(ua) ? "Windows"
    : /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "";
  const mobile = /Mobi|Android|iPhone/.test(ua) ? " (mobile)" : "";
  return os ? `${browser} on ${os}${mobile}` : browser;
}

function cleanup() {
  const now = Date.now();
  for (const [key, s] of Array.from(active.entries())) {
    const limit = s.type === "employee" ? EMPLOYEE_TIMEOUT : STAFF_TIMEOUT;
    if (now - s.lastSeen.getTime() > limit) active.delete(key);
  }
  for (const [key, t] of Array.from(firstSeen.entries())) {
    if (!active.has(key) && now - t.getTime() > FIRST_SEEN_KEEP) firstSeen.delete(key);
  }
}
setInterval(cleanup, 60 * 1000).unref?.();

function touch(req: Request, key: string, info: Omit<ActiveSession, "key" | "sid" | "ip" | "device" | "loginTime" | "lastSeen">) {
  const now = new Date();
  if (!firstSeen.has(key)) firstSeen.set(key, now);
  active.set(key, {
    ...info,
    key,
    sid: req.sessionID,
    ip: String(req.ip || "").replace(/^::ffff:/, ""),
    device: deviceOf(String(req.headers["user-agent"] || "")),
    loginTime: firstSeen.get(key)!,
    lastSeen: now,
  });
}

/** Heartbeat of an admin or department page (identity from the session) */
export async function touchStaff(req: Request, admin: any | null, departmentId: number | null, staff: any | null) {
  if (!req.sessionID) return;
  if (admin) {
    touch(req, `admin:${req.sessionID}`, {
      type: "admin", name: String(admin.name || admin.email || "Admin"), email: admin.email || null,
      role: admin.role || null, detail: admin.userCode ? `Code ${admin.userCode}` : null, superAdmin: isSuperRole(admin.role),
    });
    return;
  }
  if (departmentId) {
    const d = (await db.execute(sql`SELECT name, email FROM departments WHERE id = ${departmentId}`)).rows[0] as any;
    touch(req, `department:${req.sessionID}`, {
      type: "department", name: String(d?.name || "Department"),
      email: staff?.email || d?.email || null,
      role: staff ? (staff.role || "staff") : null,
      detail: staff ? `Staff: ${staff.name}` : "Department login",
      superAdmin: false,
    });
  }
}

/** An employee's claim-form or pay-slip session was used */
export function touchEmployee(req: Request, source: "claim" | "slip", e: { epid?: any; name?: any; designation?: any; departmentName?: any }) {
  if (!req.sessionID) return;
  const designation = String(e.designation || "").trim();
  const dept = String(e.departmentName || "").trim();
  touch(req, `employee:${source}:${req.sessionID}`, {
    type: "employee", name: String(e.name || "Employee").trim(), epid: e.epid ? String(e.epid).trim() : null,
    detail: [designation, dept].filter(Boolean).join(", ") || null,
    source: source === "claim" ? "Claim forms" : "Pay slip",
    superAdmin: false,
  });
}

/** Logout: remove this browser session's entries (all, or one employee page) */
export function endActive(req: Request, which?: "claim" | "slip") {
  if (!req.sessionID) return;
  const keys = which ? [`employee:${which}:${req.sessionID}`]
    : [`admin:${req.sessionID}`, `department:${req.sessionID}`];
  for (const k of keys) { active.delete(k); firstSeen.delete(k); }
}

// ── History (graph) ──────────────────────────────────────────────────────────
// Every minute one row in active_user_snapshots: counts per type plus a short
// list of who was online. Counts are of people (two browsers of one admin = 1).

/** One person in a snapshot: t = type, n = name, x = extra (role / staff / EPID), s = super admin */
type SnapUser = { t: "a" | "d" | "e"; n: string; x: string | null; s?: 1 };

const ROLE_LABEL: Record<string, string> = { super: "Super Admin", super_admin: "Super Admin", superadmin: "Super Admin", salary: "Salary Admin", salary_admin: "Salary Admin" };

function snapUser(s: ActiveSession): SnapUser {
  if (s.type === "admin") {
    const role = s.role ? (ROLE_LABEL[s.role] || s.role) : null;
    const x = [role, s.detail].filter(Boolean).join(" · ") || null;
    return s.superAdmin ? { t: "a", n: s.name, x, s: 1 } : { t: "a", n: s.name, x };
  }
  if (s.type === "department") return { t: "d", n: s.name, x: s.detail || null };
  return { t: "e", n: s.name, x: [s.epid ? `EPID ${s.epid}` : null, s.source].filter(Boolean).join(" · ") || null };
}

/** Who is online now, for the minute snapshot (everyone, super admins flagged) */
export function activeSnapshot() {
  cleanup();
  const seen = new Map<string, SnapUser>();
  for (const s of Array.from(active.values())) {
    const u = snapUser(s);
    seen.set(`${u.t}|${u.n}|${u.x ?? ""}`, u);
  }
  const users = Array.from(seen.values()).sort((a, b) => a.t.localeCompare(b.t) || a.n.localeCompare(b.n));
  return {
    total: users.length,
    admins: users.filter((u) => u.t === "a").length,
    superAdmins: users.filter((u) => u.s).length,
    departments: users.filter((u) => u.t === "d").length,
    employees: users.filter((u) => u.t === "e").length,
    users,
  };
}

/** Additive columns for the per-type graph (old rows keep NULL there) */
export async function ensureSnapshotColumns() {
  await db.execute(sql`ALTER TABLE active_user_snapshots
    ADD COLUMN IF NOT EXISTS employee_count INTEGER,
    ADD COLUMN IF NOT EXISTS super_admin_count INTEGER,
    ADD COLUMN IF NOT EXISTS users JSONB`);
}

export async function saveSnapshot() {
  const s = activeSnapshot();
  await db.execute(sql`
    INSERT INTO active_user_snapshots (count, admin_count, department_count, employee_count, super_admin_count, users, timestamp)
    VALUES (${s.total}, ${s.admins}, ${s.departments}, ${s.employees}, ${s.superAdmins}, ${JSON.stringify(s.users)}::jsonb, NOW())`);
  await db.execute(sql`DELETE FROM active_user_snapshots WHERE timestamp < NOW() - INTERVAL '35 days'`);
}

const PERIODS: Record<string, { ms: number; step: number }> = {
  "1h": { ms: 60 * 60_000, step: 60 },
  "6h": { ms: 6 * 60 * 60_000, step: 60 },
  "24h": { ms: 24 * 60 * 60_000, step: 5 * 60 },
  "7d": { ms: 7 * 24 * 60 * 60_000, step: 30 * 60 },
};

/** Start of this month in India (IST, UTC+5:30), as a UTC Date */
function monthStartIst(): Date {
  const ist = new Date(Date.now() + 330 * 60_000);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1) - 330 * 60_000);
}

/**
 * Graph points for a period: per time bucket the highest count of each type
 * and who was online in it. Super admins are left out unless the viewer is one.
 */
export async function activeHistory(period: string, viewer: any) {
  const p = period === "current_month"
    ? { start: monthStartIst(), step: 2 * 60 * 60 }
    : (() => { const d = PERIODS[period] || PERIODS["6h"]; return { start: new Date(Date.now() - d.ms), step: d.step }; })();
  const hideSuper = !viewerIsSuper(viewer);
  const step = p.step;
  const start = p.start.toISOString();

  // Stored timestamps are UTC wall-clock (TIMESTAMP without zone), as before
  const counts = await db.execute(sql`
    WITH s AS (
      SELECT to_timestamp(floor(extract(epoch FROM timestamp AT TIME ZONE 'UTC') / ${step}::int) * ${step}::int) AS b,
             count, admin_count, department_count,
             COALESCE(employee_count, 0) AS emp,
             CASE WHEN ${hideSuper}::boolean THEN COALESCE(super_admin_count, 0) ELSE 0 END AS sup
      FROM active_user_snapshots
      WHERE timestamp AT TIME ZONE 'UTC' >= ${start}::timestamptz
    )
    SELECT b, MAX(count - sup) AS total, MAX(admin_count - sup) AS admins,
           MAX(department_count) AS departments, MAX(emp) AS employees
    FROM s GROUP BY b ORDER BY b`);

  const people = await db.execute(sql`
    WITH s AS (
      SELECT to_timestamp(floor(extract(epoch FROM timestamp AT TIME ZONE 'UTC') / ${step}::int) * ${step}::int) AS b, users
      FROM active_user_snapshots
      WHERE timestamp AT TIME ZONE 'UTC' >= ${start}::timestamptz AND users IS NOT NULL
    )
    SELECT s.b, jsonb_agg(DISTINCT u) AS users
    FROM s, jsonb_array_elements(s.users) u
    WHERE NOT ${hideSuper}::boolean OR COALESCE(u->>'s', '') <> '1'
    GROUP BY s.b`);

  const usersAt = new Map<number, SnapUser[]>();
  for (const r of people.rows as any[]) usersAt.set(new Date(r.b).getTime(), r.users || []);

  const n = (v: unknown) => Math.max(0, Number(v) || 0);
  return {
    stepSeconds: step,
    start,
    points: (counts.rows as any[]).map((r) => {
      const t = new Date(r.b).getTime();
      const users = (usersAt.get(t) || []).map(({ t: type, n: name, x }) => ({ t: type, n: name, x }));
      return {
        timestamp: new Date(t).toISOString(),
        total: n(r.total), admins: n(r.admins), departments: n(r.departments), employees: n(r.employees),
        users,
      };
    }),
  };
}

/** The list for the dashboard; super admins only for a super admin */
export function activeUsersFor(viewer: any) {
  cleanup();
  const showSuper = viewerIsSuper(viewer);
  const list = Array.from(active.values())
    .filter((s) => showSuper || !s.superAdmin)
    .sort((a, b) => b.lastSeen.getTime() - a.lastSeen.getTime());
  return {
    total: list.length,
    admins: list.filter((s) => s.type === "admin").length,
    departments: list.filter((s) => s.type === "department").length,
    employees: list.filter((s) => s.type === "employee").length,
    users: list.map((s) => ({
      type: s.type, name: s.name, email: s.email || null, role: s.role || null, detail: s.detail || null,
      epid: s.epid || null, source: s.source || null, superAdmin: s.superAdmin,
      ip: s.ip, device: s.device, loginTime: s.loginTime, lastSeen: s.lastSeen,
    })),
  };
}
