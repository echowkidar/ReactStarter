/**
 * Dealing assistants of the Accounts / Bill / Students sections (admins.section_role = 'assistant'):
 * they change only the employees and attendance of the departments the section admin gave them
 * (section_dept_assistants). Reading stays as for the section (like the Salary Section's assistants);
 * every change outside their departments is refused here, before the route runs.
 * Payroll routes (/api/admin/payroll/*) check this themselves (wagePayroll.ts actor / mayDept).
 */
import type { Request } from "express";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { sectionOfAdmin, sectionRoleOf } from "../shared/sections";

export const isSectionAssistant = (admin: any) => sectionRoleOf(admin) === "assistant";

/** Departments given to this assistant in their section */
export async function departmentsOfAssistant(admin: any): Promise<Set<number>> {
  const section = sectionOfAdmin(admin?.userCode);
  const r = await db.execute(sql`
    SELECT department_id FROM section_dept_assistants WHERE section = ${section} AND admin_id = ${Number(admin?.id)}`);
  return new Set((r.rows as any[]).map((x) => Number(x.department_id)));
}

const ids = (list: unknown): number[] =>
  (Array.isArray(list) ? list : []).map((x: any) => Number(typeof x === "object" && x ? x.id : x)).filter((n) => Number.isInteger(n) && n > 0);

async function deptsOf(query: ReturnType<typeof sql>): Promise<number[]> {
  return ((await db.execute(query)).rows as any[]).map((r) => Number(r.department_id));
}
const employeeDepts = (list: number[]) =>
  list.length ? deptsOf(sql`SELECT department_id FROM employees WHERE id IN (${sql.join(list.map((i) => sql`${i}`), sql`, `)})`) : Promise.resolve([]);
const reportDepts = (list: number[]) =>
  list.length ? deptsOf(sql`SELECT department_id FROM attendance_reports WHERE id IN (${sql.join(list.map((i) => sql`${i}`), sql`, `)})`) : Promise.resolve([]);
const entryDepts = (list: number[]) =>
  list.length ? deptsOf(sql`
    SELECT ar.department_id FROM attendance_entries ae JOIN attendance_reports ar ON ar.id = ae.report_id
    WHERE ae.id IN (${sql.join(list.map((i) => sql`${i}`), sql`, `)})`) : Promise.resolve([]);

const NOT_YOURS = "This department is not given to you. Ask the section admin (Payroll → Settings → Dealing assistants).";
const ADMIN_WORK = (what: string) => `${what} is done by the section admin.`;

/**
 * null = allowed; otherwise the reason to refuse. Only writes are checked; only called for assistants.
 */
export async function assistantRefusal(req: Request, admin: any): Promise<string | null> {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return null;
  const p = req.path;
  if (p.startsWith("/api/admin/payroll/")) return null; // checked by the payroll routes
  if (p.startsWith("/api/email/") || p === "/api/user-email") return null;
  if (/^\/api\/(?:documents|tickets|notices|admin\/department-contacts)(?:\/|$)/.test(p)) return null; // adding is allowed as for the section
  const body: any = req.body || {};
  const mine = await departmentsOfAssistant(admin);
  const all = (list: number[]) => list.length > 0 && list.every((d) => mine.has(d));
  const bodyDept = body.departmentId != null && body.departmentId !== "" ? Number(body.departmentId) : null;
  let m: RegExpMatchArray | null;

  // whole-section work
  if (p === "/api/admin/fund-employees/import") return ADMIN_WORK("Importing employees from Excel");
  if (p === "/api/admin/attendance/bulk-export-date") return ADMIN_WORK("Changing the export date of the whole month");
  if (p === "/api/admin/attendance-toggle-all") return ADMIN_WORK("This switch");

  // employees
  if (p === "/api/admin/employees" && req.method === "POST") {
    return bodyDept !== null && mine.has(bodyDept) ? null : NOT_YOURS;
  }
  if (p === "/api/admin/employees/reorder") {
    const list = ids(body.updates);
    return all(await employeeDepts(list)) ? null : NOT_YOURS;
  }
  if ((m = p.match(/^\/api\/(?:employees|admin\/fund-employees|employee-profile)\/(\d+)(?:\/|$)/))) {
    if (!all(await employeeDepts([Number(m[1])]))) return NOT_YOURS;
    if (bodyDept !== null && !mine.has(bodyDept)) return NOT_YOURS; // moving to a department that is not theirs
    return null;
  }

  // department-scoped routes (its employees, transfers, permits)
  if ((m = p.match(/^\/api\/departments\/(\d+)(?:\/|$)/))) {
    return mine.has(Number(m[1])) ? null : NOT_YOURS;
  }

  // attendance entries
  if (p === "/api/attendance/entries/bulk-verify" || p === "/api/admin/attendance/mark-exported") {
    return all(await entryDepts(ids(body.entryIds))) ? null : NOT_YOURS;
  }
  if ((m = p.match(/^\/api\/(?:attendance\/entries|admin\/attendance\/entry)\/(\d+)(?:\/|$)/))) {
    return all(await entryDepts([Number(m[1])])) ? null : NOT_YOURS;
  }
  // attendance reports
  if ((m = p.match(/^\/api\/(?:admin\/)?attendance\/(\d+)(?:\/|$)/))) {
    return all(await reportDepts([Number(m[1])])) ? null : NOT_YOURS;
  }
  return null;
}
