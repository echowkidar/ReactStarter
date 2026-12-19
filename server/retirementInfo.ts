/**
 * Retirement Check data and guard (rules: shared/retirementCheck.ts).
 *  - The retirement dates and re-employed value come from the latest payroll master fetch
 *    (oracle_snapshots); nothing is copied into the employees table. Read once per fetch and kept in memory.
 *  - POST /api/attendance/retirement-info: the values for the attendance form (a department only for its own
 *    employees).
 *  - retirementGuard(): run when an attendance entry is saved. For a department login it stops days after a
 *    non-re-employed employee's retirement (and days after it without a covering term for a re-employed one),
 *    and keeps the Dues / No Dues remark in the retirement month. The Salary Section (admin) is not stopped.
 *  - Switch: app_settings "attendance_retirement_check" ("false" = off).
 */
import type { Express, Request, Response } from "express";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { sessionAdmin, sessionDepartmentId } from "./auth";
import { isLetterEpid } from "../shared/employeeKind";
import {
  checkRetirement, retirementDateOf, reEmployedOf, withDuesRemark, duesRemarkPeriodIndex, issueMessage, dmyShort,
  type RetireInfo,
} from "../shared/retirementCheck";

type MasterInfo = { retireDate: string | null; reEmployed: boolean | null };
let cache: { snapshotId: number; byEcode: Map<string, MasterInfo> } | null = null;

/** ECODE → retirement date / re-employed, from the latest fetch (empty map when there is none) */
export async function masterRetirementInfo(): Promise<Map<string, MasterInfo>> {
  const latest = (await db.execute(sql`SELECT id FROM oracle_snapshots ORDER BY id DESC LIMIT 1`)).rows[0] as any;
  if (!latest) return new Map();
  const id = Number(latest.id);
  if (cache?.snapshotId === id) return cache.byEcode;
  const r = await db.execute(sql`
    SELECT TRIM(x->>'ecode') AS ecode, x->>'retire_date' AS retire_date, x->>'actual_retire_date' AS actual_retire_date,
           (x ? 're_emp') AS has_re_emp, x->>'re_emp' AS re_emp
    FROM oracle_snapshots s, jsonb_array_elements(s.rows) x
    WHERE s.id = ${id}
      AND (COALESCE(x->>'retire_date', '') <> '' OR COALESCE(x->>'actual_retire_date', '') <> '')`);
  const byEcode = new Map<string, MasterInfo>();
  for (const row of r.rows as any[]) {
    if (!row.ecode) continue;
    byEcode.set(String(row.ecode), {
      retireDate: retirementDateOf(row.actual_retire_date, row.retire_date),
      reEmployed: reEmployedOf(!!row.has_re_emp, row.re_emp),
    });
  }
  cache = { snapshotId: id, byEcode };
  return byEcode;
}

export async function retirementCheckOn(): Promise<boolean> {
  const r = (await db.execute(sql`SELECT value FROM app_settings WHERE key = 'attendance_retirement_check'`)).rows[0] as any;
  return r?.value !== "false";
}

/** The check's data for one employee (null: not checked — letter EPID, no retirement date) */
function infoFor(emp: { epid?: string | null; termExpiry?: unknown; term_expiry?: unknown }, master: Map<string, MasterInfo>): RetireInfo | null {
  const epid = String(emp.epid ?? "").trim();
  if (!epid || isLetterEpid(epid)) return null;
  const m = master.get(epid);
  if (!m?.retireDate) return null;
  const term = emp.termExpiry ?? emp.term_expiry;
  return { retireDate: m.retireDate, reEmployed: m.reEmployed, termExpiry: term ? String(term).slice(0, 10) : null };
}

/**
 * Saving an attendance entry: { ok: false, message } stops a department; otherwise the periods may get the
 * Dues / No Dues remark (department only). `periods` is changed in place.
 */
export async function retirementGuard(req: Request, employee: { epid?: string | null; termExpiry?: unknown } | null | undefined,
  periods: Array<{ fromDate: string; toDate: string; remarks?: string }>): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!employee || !(await retirementCheckOn())) return { ok: true };
  if (await sessionAdmin(req).catch(() => null)) return { ok: true }; // the Salary Section is not stopped
  const info = infoFor(employee, await masterRetirementInfo());
  if (!info) return { ok: true };
  const res = checkRetirement(info, periods);
  if (res.issue) return { ok: false, message: `${(employee as any).name || employee.epid}: ${issueMessage(res.issue, dmyShort)}` };
  if (res.lastPayment && res.retireDate) {
    const i = duesRemarkPeriodIndex(periods, res.retireDate);
    if (i >= 0) periods[i].remarks = withDuesRemark(periods[i].remarks);
  }
  return { ok: true };
}

/** Remarks of one saved period (row) by a department: the dues remark stays in the retirement month */
export async function keepDuesRemark(req: Request, employee: { epid?: string | null; termExpiry?: unknown } | null | undefined,
  period: { fromDate: string; toDate: string }, remarks: string): Promise<string> {
  if (!employee || !(await retirementCheckOn())) return remarks;
  if (await sessionAdmin(req).catch(() => null)) return remarks;
  const info = infoFor(employee, await masterRetirementInfo());
  if (!info) return remarks;
  const res = checkRetirement(info, [period]);
  return res.lastPayment ? withDuesRemark(remarks) : remarks;
}

export function registerRetirementInfoRoutes(app: Express) {
  // { on, employees: { [employeeId]: { retireDate, reEmployed, termExpiry } } } — only employees with a retirement date
  app.post("/api/attendance/retirement-info", async (req: Request, res: Response) => {
    try {
      const admin = await sessionAdmin(req).catch(() => null);
      const deptId = admin ? null : await sessionDepartmentId(req).catch(() => null);
      if (!admin && !deptId) return res.status(401).json({ message: "Please log in" });
      const ids = (Array.isArray(req.body?.employeeIds) ? req.body.employeeIds : [])
        .map(Number).filter((n: number) => Number.isInteger(n) && n > 0).slice(0, 5000);
      const on = await retirementCheckOn();
      if (!on || !ids.length) return res.json({ on, blocks: !admin, employees: {} });
      const rows = (await db.execute(sql`
        SELECT id, epid, term_expiry::text AS term_expiry FROM employees
        WHERE id IN (${sql.join(ids.map((n: number) => sql`${n}`), sql`, `)})
          ${deptId ? sql`AND department_id = ${deptId}` : sql``}`)).rows as any[];
      const master = await masterRetirementInfo();
      const employees: Record<number, RetireInfo> = {};
      for (const e of rows) {
        const info = infoFor({ epid: e.epid, termExpiry: e.term_expiry }, master);
        if (info) employees[Number(e.id)] = info;
      }
      res.json({ on, blocks: !admin, employees });
    } catch (e) {
      console.error("[retirement-info]", e);
      res.status(500).json({ message: "Could not read the retirement dates" });
    }
  });
}
