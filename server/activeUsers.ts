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

/** Counts for the snapshot graph (everyone) */
export function activeCounts() {
  cleanup();
  const all = Array.from(active.values());
  return {
    total: all.length,
    admins: all.filter((s) => s.type === "admin").length,
    departments: all.filter((s) => s.type === "department").length,
    employees: all.filter((s) => s.type === "employee").length,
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
