// Wages payroll for wage / fund staff (letter EPIDs) — Accounts, Bill and Students sections.
// Calculation rules: shared/wagePayroll.ts. Data: wage_rolls / wage_roll_lines / wage_roll_log /
// fund_payment_heads (server/migrations.ts) and the new employee columns.
//
// Who may use it:
//  • a section login (role salary, code ACC / BIL / STU) — only its own section; the section is
//    taken from the login, never from the request
//  • the Super Admin — any fund section, named in the request (?section= or body.section)
//  • nobody else (Salary Section, view-only, departments) → 403
//
// Roll life cycle: draft (editable) → finalised (locked, Muster Roll printed) → passed (page no.
// entered; final, wage slips visible to the employee). A finalised roll can be reopened to draft
// with a reason; a passed roll never changes.
import type { Express, Request, Response } from "express";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { sessionAdmin, sessionDepartmentId } from "./auth";
import { sectionOfAdmin, sectionCodes, sectionLabel, sectionLoginCode, sectionRoleOf, fundWorkMonth, type SectionKey } from "../shared/sections";
import {
  calculateLine, categoryFromDesignation, inForceOn, monthStart, sortSets, defaultHeadName,
  validateStatutory, validateWageRates, DEFAULT_STATUTORY, DEFAULT_WAGE_RATES, WAGE_CATEGORIES, REVENUE_STAMP, recoveryLabel,
  type StatutorySet, type RevenueStamp, type WageCategory, type WageRateSet,
} from "../shared/wagePayroll";

import { createRequire } from "module";
import { PDFDocument } from "@cantoo/pdf-lib";
import { buildMusterRollPdf, buildWageSlipPdf, buildBankAdvicePdf } from "./wagePayrollPdf";
import { slipOfLine, sendPdf, branchKeyOf, chequeJoinSql } from "./wageSlipPublic";

const XLSX: any = createRequire(import.meta.url)("xlsx");

/** Workbook from [sheet name, rows] pairs, sent as a download */
/** A sheet is a list of rows (json), or a ready worksheet (letter-style sheets with heading lines) */
function sendXlsx(res: Response, sheets: [string, Record<string, unknown>[] | { ws: any }][], filename: string) {
  const wb = XLSX.utils.book_new();
  for (const [name, rows] of sheets) {
    const ws = !Array.isArray(rows) ? rows.ws : XLSX.utils.json_to_sheet(rows.length ? rows : [{ "": "No data for this month" }]);
    XLSX.utils.book_append_sheet(wb, ws, name.slice(0, 31));
  }
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.send(buf);
}

/** ECR member name: capitals, letters / spaces / dots only, max 85 */
const ecrName = (n: unknown) => String(n ?? "").toUpperCase().replace(/[^A-Z .]/g, " ").replace(/\s+/g, " ").trim().slice(0, 85);
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const fmtDmy = (iso: string) => String(iso).slice(0, 10).split("-").reverse().join("-");
const isoDate = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d ?? "").slice(0, 10));
const nowIst = () => new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });

export type FundSection = Exclude<SectionKey, "salary">;
const FUND_SECTIONS: FundSection[] = ["accounts", "bill", "students"];
export const LETTER = sql`e.epid ~ '^[A-Za-z]'`;

// ── Settings (app_settings) ────────────────────────────────────────────────

async function readSetting<T>(key: string, fallback: T): Promise<T> {
  const r = await db.execute(sql`SELECT value FROM app_settings WHERE key = ${key}`);
  const raw = (r.rows[0] as any)?.value;
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}
async function writeSetting(key: string, value: unknown) {
  await db.execute(sql`
    INSERT INTO app_settings (key, value) VALUES (${key}, ${JSON.stringify(value)})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
}
export const wageRates = () => readSetting<WageRateSet[]>("wage_rates", DEFAULT_WAGE_RATES);
export const statutoryRates = () => readSetting<StatutorySet[]>("wage_statutory", DEFAULT_STATUTORY);
/** Revenue stamp switch of each section (₹1 on a payment above ₹5,000), decided by the section */
type StampSwitch = { on: boolean; by?: string; at?: string };
const stampSwitches = () => readSetting<Partial<Record<FundSection, StampSwitch>>>("wage_revenue_stamp", {});
const stampOf = async (section: string): Promise<RevenueStamp | null> =>
  (await stampSwitches())[section as FundSection]?.on ? REVENUE_STAMP : null;

// ── Who is asking ──────────────────────────────────────────────────────────

/**
 * isAssistant: a dealing assistant of the section — works only on the departments given to them
 * (depts; null = every department) and does not pass rolls, enter payments, release or change settings.
 */
export type Actor = { section: FundSection; name: string; isSuper: boolean; adminId: number | null; isAssistant: boolean; depts: Set<number> | null };
const isSuperRole = (a: any) => ["super", "super_admin", "superadmin"].includes(a?.role) && String(a?.userCode ?? "").toUpperCase() !== "VEW";

/** Departments given to a dealing assistant in a section */
async function assistantDepts(adminId: number, section: string): Promise<Set<number>> {
  const r = await db.execute(sql`SELECT department_id FROM section_dept_assistants WHERE section = ${section} AND admin_id = ${adminId}`);
  return new Set((r.rows as any[]).map((x) => Number(x.department_id)));
}

/** The acting admin and the section they work on, or null after sending 403 */
export async function actor(req: Request, res: Response, wanted?: unknown): Promise<Actor | null> {
  const a = await sessionAdmin(req).catch(() => null);
  const name = String(a?.name || a?.email || "admin");
  if (a && ["salary", "salary_admin"].includes(a.role)) {
    const s = sectionOfAdmin(a.userCode);
    if (s !== "salary") {
      const isAssistant = sectionRoleOf(a) === "assistant";
      return { section: s, name, isSuper: false, adminId: Number(a.id), isAssistant, depts: isAssistant ? await assistantDepts(Number(a.id), s) : null };
    }
  } else if (isSuperRole(a)) {
    const s = String(wanted ?? "");
    if ((FUND_SECTIONS as string[]).includes(s)) return { section: s as FundSection, name, isSuper: true, adminId: Number(a.id), isAssistant: false, depts: null };
    res.status(400).json({ message: "Choose the Accounts, Bill or Students section first." });
    return null;
  }
  res.status(403).json({ message: "Payroll is only for the Accounts, Bill and Students sections and the Super Admin." });
  return null;
}
/** The dealing assistant (id, name) of each department in a section */
async function assistantNames(section: string): Promise<Map<number, { id: number; name: string }>> {
  const r = await db.execute(sql`
    SELECT a.department_id, ad.id, COALESCE(NULLIF(TRIM(ad.name), ''), ad.email) AS name
    FROM section_dept_assistants a JOIN admins ad ON ad.id = a.admin_id AND ad.section_role = 'assistant'
      AND UPPER(TRIM(COALESCE(ad.user_code, ''))) = ${sectionLoginCode(section as FundSection)}
    WHERE a.section = ${section}`);
  return new Map((r.rows as any[]).map((x) => [Number(x.department_id), { id: Number(x.id), name: String(x.name) }]));
}
/** "AND <alias>.department_id IN (...)" for a dealing assistant's departments; empty for everyone else */
export function deptCond(depts: Set<number> | null, alias: string) {
  if (!depts) return sql``;
  if (!depts.size) return sql`AND false`;
  return sql`AND ${sql.raw(alias)}.department_id IN (${sql.join([...depts].map((d) => sql`${d}`), sql`, `)})`;
}
/** What the browser needs to know about the actor (to show / hide the admin's controls) */
const meOf = (who: Actor) => ({ isAssistant: who.isAssistant, departmentIds: who.depts ? [...who.depts] : null });

/** Work of the section admin (and Super Admin) only; sends 403 to a dealing assistant */
export function adminOnly(who: Actor, res: Response, what: string): boolean {
  if (!who.isAssistant) return true;
  res.status(403).json({ message: `${what} is done by the section admin. A dealing assistant can only see it.` });
  return false;
}
/** May this actor work on this department? (a dealing assistant: only the departments given to them) */
export const mayDept = (who: Actor, departmentId: unknown) => !who.depts || who.depts.has(Number(departmentId));
export const NOT_YOUR_DEPT = "This department is not given to you. Ask the section admin (Payroll → Settings → Dealing assistants).";

/** Wage rates (shared by all sections): the Super Admin or the Accounts Section admin (not a dealing assistant) */
const mayEditWageRates = (a: any) => isSuperRole(a) || (sectionOfAdmin(a?.userCode) === "accounts" && sectionRoleOf(a) === "admin");

async function superOnly(req: Request, res: Response): Promise<boolean> {
  const a = await sessionAdmin(req).catch(() => null);
  if (isSuperRole(a)) return true;
  res.status(403).json({ message: "Only the Super Admin can change payroll rates." });
  return false;
}

const wrap = (fn: (req: Request, res: Response) => Promise<any>) => (req: Request, res: Response) =>
  fn(req, res).catch((e) => {
    console.error("[WagePayroll]", e);
    if (!res.headersSent) res.status(500).json({ message: "Something went wrong. Nothing was saved." });
  });

const int = (v: unknown) => { const n = Number(v); return Number.isInteger(n) ? n : NaN; };
const validMonth = (m: number, y: number) => m >= 1 && m <= 12 && y >= 2020 && y <= 2100;
const daysInMonth = (m: number, y: number) => new Date(y, m, 0).getDate();
export const codesSql = (s: FundSection) => sql.join(sectionCodes(s).map((c) => sql`${c}`), sql`, `);

// ── Attendance → days per employee for a wage month ───────────────────────

/** "DD-MM-YY" / "DD-MM-YYYY" / "YYYY-MM-DD" → [day, month, year] */
function parseDate(s: string): [number, number, number] | null {
  const t = String(s || "").trim();
  let m = t.match(/^(\d{1,2})-(\d{1,2})-(\d{2}|\d{4})$/);
  if (m) { const y = +m[3]; return [+m[1], +m[2], y < 100 ? 2000 + y : y]; }
  m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return [+m[3], +m[2], +m[1]];
  return null;
}

/**
 * Days worked in the wage month per employee, from the department's received (sent)
 * Wages / Fund Staff reports. Periods are counted in the month their From date falls in
 * (periods are split at month starts when saved, so a period never spans two months).
 */
async function attendanceDays(departmentId: number, month: number, year: number): Promise<Map<number, number>> {
  const r = await db.execute(sql`
    SELECT ae.employee_id, ae.periods, ae.days, ae.from_date
    FROM attendance_entries ae
    JOIN attendance_reports ar ON ar.id = ae.report_id
    WHERE ar.department_id = ${departmentId}
      AND COALESCE(ar.report_type, 'regular') = 'fund'
      AND ar.status IN ('sent', 'cancel_requested')`);
  const days = new Map<number, number>();
  for (const row of r.rows as any[]) {
    let periods: any[] = [];
    try { periods = JSON.parse(row.periods || "[]"); } catch { periods = []; }
    if (!Array.isArray(periods) || periods.length === 0) periods = [{ fromDate: row.from_date, days: row.days }];
    for (const p of periods) {
      const d = parseDate(p?.fromDate);
      if (!d || d[1] !== month || d[2] !== year) continue;
      const n = Number(p?.days) || 0;
      if (n > 0) days.set(Number(row.employee_id), (days.get(Number(row.employee_id)) || 0) + n);
    }
  }
  return days;
}

// ── Roll building ──────────────────────────────────────────────────────────

// stamp: the section's revenue stamp rule when the roll was built / the switch last applied (null = none)
type RatesSnapshot = { wage: WageRateSet; statutory: StatutorySet; stamp?: RevenueStamp | null };

async function ratesFor(month: number, year: number, section?: string): Promise<RatesSnapshot> {
  const date = monthStart(month, year);
  return {
    wage: inForceOn(await wageRates(), date) ?? DEFAULT_WAGE_RATES[0],
    statutory: inForceOn(await statutoryRates(), date) ?? DEFAULT_STATUTORY[0],
    stamp: section ? await stampOf(section) : null,
  };
}

type LineRow = Record<string, any>;

/** Name of a line's recovery head (Other Deduction); lines with an amount and no head count as "Other Recovery" */
const REC_HEAD = sql`(SELECT rh.name FROM wage_recovery_heads rh WHERE rh.id = l.other_ded_head_id) AS other_ded_head`;

/** Compute the money columns of a line from its inputs and the roll's rates */
function computeLine(line: LineRow, rates: RatesSnapshot): LineRow {
  const r = calculateLine({
    basic: Number(line.basic), vda: Number(line.vda), days: Number(line.days),
    monthlyFixed: line.monthly_fixed == null ? null : Number(line.monthly_fixed), daysInMonth: Number(line.days_in_month) || undefined,
    epf: !!line.epf_on, esi: !!line.esi_on, esiCovered: !!line.esi_covered, mas: !!line.mas_on,
    revenueStamp: rates.stamp ?? null, otherDeduction: Number(line.other_ded) || 0,
  }, rates.statutory);
  return {
    ...line,
    gross: r.gross, epf_base: r.epfBase, epf: r.epf, esi_base: r.esiBase, esi: r.esi, mas: r.mas, rev_stamp: r.stamp, other_ded: r.other, net: r.net,
    er_eps: r.erEps, er_epf: r.erEpf, er_edli: r.erEdli, er_admin: r.erAdmin, er_epf_total: r.erEpfTotal, er_esi: r.erEsi,
  };
}

/** Rate columns of a new line: the employee's fixed monthly wages, else the category's day rate */
function rateColumns(e: any, rates: RatesSnapshot, month: number, year: number) {
  const fixed = Number(e.wage_monthly_fixed) || 0;
  const category = e.wage_category || categoryFromDesignation(e.designation);
  if (fixed > 0) return { category, basic: 0, vda: 0, monthly_fixed: fixed, days_in_month: daysInMonth(month, year) };
  const rate = rateOf(category, rates);
  return { category, basic: rate.basic, vda: rate.vda, monthly_fixed: null, days_in_month: daysInMonth(month, year) };
}

function rateOf(category: string | null, rates: RatesSnapshot) {
  if (!category || !(WAGE_CATEGORIES as readonly string[]).includes(category)) return { basic: 0, vda: 0 };
  return rates.wage[category as WageCategory];
}

// ── Revolving funds (Payment Codes) ────────────────────────────────────────

export type Fund = { id: number; deptCode: string; fundName: string; paymentCode: string; headName: string; paidFrom?: string | null };
/** dept_code of a fund that staff of any department may be paid from (e.g. the Development Fund) */
export const ALL_DEPTS = "ALL";

/** The department code (department list) of an app department, matched by name */
const DEPT_CODE_OF = (deptIdSql: any) => sql`(
  SELECT UPPER(TRIM(dn.dept_code)) FROM department_names dn, departments d
  WHERE d.id = ${deptIdSql} AND UPPER(TRIM(dn.dept_name)) = UPPER(TRIM(d.name)) AND dn.dept_code IS NOT NULL
  ORDER BY dn.id LIMIT 1)`;

/** Active funds of a department, and the funds open to every department (dept code ALL) */
export async function fundsOfDepartment(departmentId: number): Promise<Fund[]> {
  const r = await db.execute(sql`
    SELECT id, dept_code, fund_name, payment_code, head_name, paid_from FROM revolving_funds
    WHERE is_active AND (UPPER(TRIM(dept_code)) = ${DEPT_CODE_OF(departmentId)} OR UPPER(TRIM(dept_code)) = ${ALL_DEPTS})
    ORDER BY (UPPER(TRIM(dept_code)) = ${ALL_DEPTS}), fund_name`);
  return (r.rows as any[]).map((f) => ({ id: Number(f.id), deptCode: f.dept_code, fundName: f.fund_name, paymentCode: f.payment_code, headName: f.head_name, paidFrom: f.paid_from || null }));
}
/** A fund by its Payment Code, whatever its department (for the head name when the code is another department's) */
async function fundByCode(code: string): Promise<Fund | null> {
  if (!code) return null;
  const f = (await db.execute(sql`SELECT id, dept_code, fund_name, payment_code, head_name, paid_from FROM revolving_funds
    WHERE UPPER(payment_code) = ${code.toUpperCase()} LIMIT 1`)).rows[0] as any;
  return f ? { id: Number(f.id), deptCode: f.dept_code, fundName: f.fund_name, paymentCode: f.payment_code, headName: f.head_name, paidFrom: f.paid_from || null } : null;
}

/** The fund an employee is paid from: their own Payment Code, or the department's only fund */
export function effectiveFund(e: { fund_code?: string | null }, funds: Fund[]): Fund | null {
  const own = String(e.fund_code ?? "").trim().toUpperCase();
  if (own) return funds.find((f) => f.paymentCode.toUpperCase() === own) ?? { id: 0, deptCode: "", fundName: own, paymentCode: own, headName: `Revolving Fund (${own})` };
  const deptOwn = funds.filter((f) => String(f.deptCode).toUpperCase() !== ALL_DEPTS);
  return deptOwn.length === 1 ? deptOwn[0] : null;
}
const fundKey = (f: Fund | null) => (f ? f.paymentCode : "");

/** Lines for a roll from the current attendance and employee records (one fund: fundCode, "" = fund not set) */
// assumeEpf: for the "not prepared" estimate only — counts EPF for everyone
async function buildLines(departmentId: number, section: FundSection, fundCode: string, month: number, year: number, rates: RatesSnapshot, assumeEpf = false) {
  const days = await attendanceDays(departmentId, month, year);
  const ids = [...days.keys()];
  if (!ids.length) return [];
  const funds = await fundsOfDepartment(departmentId);
  const emps = (await db.execute(sql`
    SELECT e.* FROM employees e
    WHERE e.id IN (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})
      AND ${LETTER}
      AND UPPER(TRIM(COALESCE(e.salary_asstt, ''))) IN (${codesSql(section)})
    ORDER BY e.sort_order, e.epid`)).rows as any[];
  return emps.filter((e) => fundKey(effectiveFund(e, funds)) === fundCode).map((e, i) => {
    const d = days.get(Number(e.id)) || 0;
    return computeLine({
      employee_id: Number(e.id), sno: i + 1, epid: e.epid, name: e.name, designation: e.designation,
      ...rateColumns(e, rates, month, year), days: d, attendance_days: d, adjust_reason: null,
      epf_on: assumeEpf || e.epf_applicable === true, esi_on: e.esi_applicable === true, esi_covered: e.esi_covered === true,
      mas_on: e.mas_applicable === true,
      uan_no: e.uan_no || null, esi_no: e.esi_no || null,
      bank_account: e.bank_account || null, bank_name: e.bank_name || null, ifsc: e.ifsc || null,
      bank_branch: e.bank_branch || null,
    }, rates);
  });
}

async function insertLines(tx: any, rollId: number, lines: LineRow[]) {
  for (const l of lines) {
    await tx.execute(sql`
      INSERT INTO wage_roll_lines (roll_id, employee_id, sno, epid, name, designation, category, basic, vda, days,
        attendance_days, adjust_reason, epf_on, esi_on, esi_covered, mas_on, gross, epf_base, epf, esi_base, esi, mas, net,
        er_eps, er_epf, er_edli, er_admin, er_epf_total, er_esi, uan_no, esi_no, bank_account, bank_name, ifsc, bank_branch,
        monthly_fixed, days_in_month, rev_stamp, other_ded, other_ded_note, other_ded_head_id)
      VALUES (${rollId}, ${l.employee_id}, ${l.sno}, ${l.epid}, ${l.name}, ${l.designation}, ${l.category}, ${l.basic}, ${l.vda},
        ${l.days}, ${l.attendance_days}, ${l.adjust_reason}, ${l.epf_on}, ${l.esi_on}, ${l.esi_covered}, ${l.mas_on},
        ${l.gross}, ${l.epf_base}, ${l.epf}, ${l.esi_base}, ${l.esi}, ${l.mas}, ${l.net},
        ${l.er_eps}, ${l.er_epf}, ${l.er_edli}, ${l.er_admin}, ${l.er_epf_total}, ${l.er_esi},
        ${l.uan_no}, ${l.esi_no}, ${l.bank_account}, ${l.bank_name}, ${l.ifsc}, ${l.bank_branch ?? null},
        ${l.monthly_fixed ?? null}, ${l.days_in_month ?? null}, ${l.rev_stamp ?? 0}, ${l.other_ded ?? 0}, ${l.other_ded_note ?? null}, ${l.other_ded_head_id ?? null})`);
  }
}

const TOTAL_KEYS = ["days", "gross", "epf", "esi", "mas", "rev_stamp", "other_ded", "net", "er_epf_total", "er_esi", "er_eps", "er_epf", "er_edli", "er_admin"] as const;
function totalsOf(lines: LineRow[]) {
  const t: Record<string, number> = { employees: lines.length };
  for (const k of TOTAL_KEYS) t[k] = lines.reduce((s, l) => s + (Number(l[k]) || 0), 0);
  return t;
}
async function saveTotals(tx: any, rollId: number) {
  const r = await tx.execute(sql`SELECT * FROM wage_roll_lines WHERE roll_id = ${rollId}`);
  await tx.execute(sql`UPDATE wage_rolls SET totals = ${JSON.stringify(totalsOf(r.rows as any[]))}::jsonb WHERE id = ${rollId}`);
}
async function log(tx: any, rollId: number, action: string, by: string, detail?: string) {
  await tx.execute(sql`INSERT INTO wage_roll_log (roll_id, action, detail, by_user) VALUES (${rollId}, ${action}, ${detail ?? null}, ${by})`);
}

/**
 * An employee is paid in one roll a month. After a fund (Payment Code) change, a new / rebuilt roll takes the
 * employee: they are taken out of the section's other DRAFT rolls of that month (logged there).
 */
async function takeFromOtherDrafts(tx: any, roll: { id: number; section: string; month: number; year: number }, employeeIds: number[], by: string) {
  if (!employeeIds.length) return;
  const r = await tx.execute(sql`
    DELETE FROM wage_roll_lines l USING wage_rolls w
    WHERE l.roll_id = w.id AND w.id <> ${roll.id} AND w.status = 'draft' AND w.kind = 'main'
      AND w.section = ${roll.section} AND w.month = ${roll.month} AND w.year = ${roll.year}
      AND l.employee_id IN (${sql.join(employeeIds.map((i) => sql`${i}`), sql`, `)})
    RETURNING l.roll_id, l.epid`);
  const byRoll = new Map<number, string[]>();
  for (const x of r.rows as any[]) byRoll.set(Number(x.roll_id), [...(byRoll.get(Number(x.roll_id)) || []), x.epid]);
  const to = (await tx.execute(sql`SELECT COALESCE(payment_code, fund_code, '') AS code FROM wage_rolls WHERE id = ${roll.id}`)).rows[0] as any;
  for (const [id, epids] of byRoll) {
    await saveTotals(tx, id);
    await log(tx, id, "moved", by, `${epids.join(", ")} moved to the roll of ${to?.code || "fund not set"} (Payment Code changed)`);
  }
}

/** Lines of this roll whose employee is also in another roll of the section and month: employee id → that roll */
async function alsoInOtherRolls(roll: { id: number; section: string; month: number; year: number }) {
  const r = await db.execute(sql`
    SELECT l.employee_id, w.status, COALESCE(NULLIF(w.payment_code, ''), NULLIF(w.fund_code, ''), 'fund not set') AS code
    FROM wage_roll_lines l JOIN wage_rolls w ON w.id = l.roll_id
    WHERE w.id <> ${roll.id} AND w.section = ${roll.section} AND w.month = ${roll.month} AND w.year = ${roll.year}
      AND l.employee_id IN (SELECT employee_id FROM wage_roll_lines WHERE roll_id = ${roll.id})`);
  return new Map((r.rows as any[]).map((x) => [Number(x.employee_id), `${x.code} (${x.status})`]));
}
const dupWarning = (where: string) => ({ code: "in_other_roll", block: true,
  text: `Also in the roll of ${where} — an employee is paid in one roll only. Rebuild this roll (or the other one) after fixing the Payment Code.` });

/** Lines of this roll whose employee is no longer active: employee id → the check for that line.
 *  Disabled with effect from a date in this month: only the days before that date may be paid;
 *  disabled from the 1st of the month or earlier (or with no date): the employee must not be in the roll. */
async function inactiveInRoll(roll: { id: number; month: number; year: number }) {
  const r = await db.execute(sql`
    SELECT l.employee_id, l.days, e.is_active, e.disable_wef_date::text AS wef
    FROM wage_roll_lines l JOIN employees e ON e.id = l.employee_id
    WHERE l.roll_id = ${roll.id} AND LOWER(COALESCE(e.is_active, 'active')) <> 'active'`);
  const first = `${roll.year}-${String(roll.month).padStart(2, "0")}-01`;
  const out = new Map<number, { code: string; text: string; block?: boolean }>();
  for (const x of r.rows as any[]) {
    const wef = x.wef ? String(x.wef).slice(0, 10) : "";
    const shown = wef ? wef.split("-").reverse().join("-") : "";
    const inMonth = wef > first && wef.slice(0, 7) === first.slice(0, 7);
    const payable = inMonth ? Number(wef.slice(8, 10)) - 1 : wef > first ? Infinity : 0;
    if (Number(x.days) <= payable) {
      out.set(Number(x.employee_id), { code: "inactive", text: `Employee disabled w.e.f. ${shown} — check that only the days before that date are paid` });
    } else {
      out.set(Number(x.employee_id), { code: "inactive", block: true, text: payable > 0
        ? `Employee disabled w.e.f. ${shown} — at most ${payable} day(s) can be paid this month. Fix the days, or remove the employee from the attendance and rebuild.`
        : `Employee is disabled${shown ? ` w.e.f. ${shown}` : ""} — remove the employee from the attendance and rebuild the roll, or make the employee active again if this is a mistake.` });
    }
  }
  return out;
}

/** UAN / ESI number of a roll line: the employee record's current one (filled in or corrected after the roll
 *  was built — no rebuild needed), else the one the line was built with. roll_uan_no / roll_esi_no keep the
 *  line's own number, to warn when the record's differs. Use with LINE_IDS_JOIN. */
export const LINE_IDS = sql`COALESCE(NULLIF(TRIM(ue.uan_no), ''), NULLIF(TRIM(l.uan_no), '')) AS uan_no,
  COALESCE(NULLIF(TRIM(ue.esi_no), ''), NULLIF(TRIM(l.esi_no), '')) AS esi_no,
  NULLIF(TRIM(l.uan_no), '') AS roll_uan_no, NULLIF(TRIM(l.esi_no), '') AS roll_esi_no`;
/** The line's UAN / ESI number differs from the employee record's (corrected after the roll was built) */
export const idsChanged = (l: LineRow) => ({
  uan: !!l.roll_uan_no && !!l.uan_no && l.roll_uan_no !== l.uan_no,
  esi: !!l.roll_esi_no && !!l.esi_no && l.roll_esi_no !== l.esi_no,
});
export const LINE_IDS_JOIN = sql`LEFT JOIN employees ue ON ue.id = l.employee_id`;

/** Checks shown on the roll. `block` ones stop Finalise. */
function lineWarnings(l: LineRow, month: number, year: number, rates: RatesSnapshot) {
  const w: { code: string; text: string; block?: boolean }[] = [];
  if (!l.category && !(Number(l.monthly_fixed) > 0)) w.push({ code: "no_category", text: "Wage category missing — set it in the employee record", block: true });
  if (Number(l.days) > daysInMonth(month, year)) w.push({ code: "too_many_days", text: "More days than the month has", block: true });
  if (Number(l.days) !== Number(l.attendance_days ?? l.days) && !String(l.adjust_reason || "").trim())
    w.push({ code: "no_reason", text: "Days differ from the attendance — give a reason", block: true });
  if (l.epf_on && !l.uan_no) w.push({ code: "no_uan", text: "EPF applies but the UAN is missing" });
  if (l.esi_on && !l.esi_no) w.push({ code: "no_esi_no", text: "ESI applies but the ESI number is missing" });
  const ch = idsChanged(l);
  if (ch.uan) w.push({ code: "uan_changed", text: `UAN changed in the employee record: ${l.roll_uan_no} → ${l.uan_no}. The new UAN is used in the files and pay slip — check it is right.` });
  if (ch.esi) w.push({ code: "esi_no_changed", text: `ESI number changed in the employee record: ${l.roll_esi_no} → ${l.esi_no}. The new number is used in the files and pay slip — check it is right.` });
  if (l.esi_on && !l.esi_covered && Number(l.gross) > rates.statutory.esiCeiling)
    w.push({ code: "esi_above_ceiling", text: `Gross above ₹${rates.statutory.esiCeiling} — ESI not deducted (tick "covered" if still covered)` });
  if (Number(l.net) < 0) w.push({ code: "net_negative", text: `Deductions are more than the gross wages (net ₹${l.net}) — lower the other deduction`, block: true });
  if (!l.bank_account) w.push({ code: "no_bank", text: "Bank account missing" });
  else if (!branchKeyOf(l)) w.push({ code: "no_ifsc", text: "IFSC or bank branch missing" });
  return w;
}

async function loadRoll(id: number) {
  const r = await db.execute(sql`
    SELECT w.*, d.name AS department_name FROM wage_rolls w LEFT JOIN departments d ON d.id = w.department_id
    WHERE w.id = ${id}`);
  return (r.rows[0] as any) || null;
}

/** Employees of the month held out of their main roll: on a supplementary roll of the section (any stage) */
async function heldIds(section: string, month: number, year: number): Promise<Set<number>> {
  const r = await db.execute(sql`
    SELECT DISTINCT l.employee_id FROM wage_roll_lines l JOIN wage_rolls w ON w.id = l.roll_id
    WHERE w.kind = 'supplementary' AND w.section = ${section} AND w.month = ${month} AND w.year = ${year}`);
  return new Set((r.rows as any[]).map((x) => Number(x.employee_id)));
}

/**
 * Attendance that came after a main roll was finalised / passed (e.g. a Supplementary Attendance Report):
 * add = employees of this roll's fund in the received attendance who are on NO roll of the section this month
 *       (they can go to a supplementary roll; staff already paid, e.g. in batch 1, are never taken again);
 * moreDays = employees already on a roll of the month whose received attendance days are now more than the days on their rolls.
 */
async function lateAttendance(roll: any, rates: RatesSnapshot) {
  const built = await buildLines(Number(roll.department_id), roll.section, String(roll.fund_code || ""), Number(roll.month), Number(roll.year), rates);
  const onRolls = new Map<number, number>();
  for (const r of (await db.execute(sql`
    SELECT l.employee_id, SUM(COALESCE(l.attendance_days, l.days))::float AS days FROM wage_roll_lines l JOIN wage_rolls w ON w.id = l.roll_id
    WHERE w.section = ${roll.section} AND w.month = ${roll.month} AND w.year = ${roll.year}
    GROUP BY l.employee_id`)).rows as any[]) onRolls.set(Number(r.employee_id), Number(r.days) || 0);
  const add = built.filter((l) => !onRolls.has(Number(l.employee_id)));
  const moreDays = built.filter((l) => onRolls.has(Number(l.employee_id)) && Number(l.attendance_days) > (onRolls.get(Number(l.employee_id)) || 0))
    .map((l) => ({ epid: String(l.epid), name: String(l.name), onRolls: onRolls.get(Number(l.employee_id)) || 0, attendance: Number(l.attendance_days) }));
  return { add, moreDays };
}

/** Apply a revenue stamp rule to every line of a roll: only the stamp and the net change (gross, EPF, ESI, MAS
 *  and the employer's share stay exactly as they are). The rule is kept in the roll's rates for later edits. */
async function stampRoll(tx: any, rollId: number, stamp: RevenueStamp | null) {
  const lines = (await tx.execute(sql`SELECT id, gross, epf, esi, mas, other_ded, rev_stamp, net FROM wage_roll_lines WHERE roll_id = ${rollId}`)).rows as any[];
  let changed = 0;
  for (const l of lines) {
    const before = Number(l.gross) - Number(l.epf) - Number(l.esi) - Number(l.mas) - (Number(l.other_ded) || 0);
    const st = stamp && before > stamp.above ? Math.round(stamp.amount) : 0;
    if (st === Number(l.rev_stamp) && before - st === Number(l.net)) continue;
    changed++;
    await tx.execute(sql`UPDATE wage_roll_lines SET rev_stamp = ${st}, net = ${before - st} WHERE id = ${l.id}`);
  }
  await tx.execute(sql`UPDATE wage_rolls SET rates = jsonb_set(COALESCE(rates, '{}'::jsonb), '{stamp}', ${JSON.stringify(stamp)}::jsonb) WHERE id = ${rollId}`);
  await saveTotals(tx, rollId);
  return changed;
}

/** The roll, if this actor may see it (sends 403/404 otherwise) */
async function rollFor(req: Request, res: Response): Promise<{ roll: any; who: Actor } | null> {
  const id = int(req.params.id);
  const roll = Number.isInteger(id) ? await loadRoll(id) : null;
  if (!roll) { res.status(404).json({ message: "Roll not found" }); return null; }
  const who = await actor(req, res, roll.section);
  if (!who) return null;
  if (who.section !== roll.section) { res.status(403).json({ message: `This roll belongs to the ${sectionLabel(roll.section)}.` }); return null; }
  if (!mayDept(who, roll.department_id)) { res.status(403).json({ message: NOT_YOUR_DEPT }); return null; }
  return { roll, who };
}

// ── Routes ─────────────────────────────────────────────────────────────────

/**
 * Muster Roll figures of a department's Revolving Funds attendance report (report_type 'fund'),
 * for the department's own print (Finance Officer's circular: the department submits the
 * Muster Roll / Wages Calculation Sheet). One block per section (payment head).
 * Same calculation as the section's payroll roll; nothing is saved.
 */
export async function musterOfReport(reportId: number) {
  const rep = (await db.execute(sql`
    SELECT ar.id, ar.department_id, ar.month, ar.year, COALESCE(ar.report_type, 'regular') AS report_type, d.name AS department_name
    FROM attendance_reports ar LEFT JOIN departments d ON d.id = ar.department_id WHERE ar.id = ${reportId}`)).rows[0] as any;
  if (!rep || rep.report_type !== "fund") return null;
  const entries = (await db.execute(sql`
    SELECT ae.employee_id, ae.periods, ae.days FROM attendance_entries ae WHERE ae.report_id = ${reportId} ORDER BY ae.id`)).rows as any[];
  const days = new Map<number, number>();
  for (const row of entries) {
    let periods: any[] = [];
    try { periods = JSON.parse(row.periods || "[]"); } catch { periods = []; }
    const n = Array.isArray(periods) && periods.length ? periods.reduce((s, p) => s + (Number(p?.days) || 0), 0) : Number(row.days) || 0;
    days.set(Number(row.employee_id), (days.get(Number(row.employee_id)) || 0) + n);
  }
  const ids = [...days.keys()];
  const rates = await ratesFor(Number(rep.month), Number(rep.year));
  const emps = ids.length ? (await db.execute(sql`
    SELECT e.* FROM employees e WHERE e.id IN (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})
    ORDER BY e.sort_order, e.epid`)).rows as any[] : [];
  const funds = await fundsOfDepartment(Number(rep.department_id));
  const blocks = new Map<string, any>();
  for (const e of emps) {
    const section = sectionOfAdmin(String(e.salary_asstt || "").trim().toUpperCase() === "OTH" ? "ACC" : e.salary_asstt);
    const sKey = section === "salary" ? "unassigned" : section;
    const fund = effectiveFund(e, funds);
    const key = `${sKey}|${fundKey(fund)}`; // one Muster Roll per section + fund (Payment Code)
    const line = computeLine({
      epid: e.epid, name: e.name, designation: e.designation, ...rateColumns(e, rates, Number(rep.month), Number(rep.year)),
      days: days.get(Number(e.id)) || 0, epf_on: e.epf_applicable === true, esi_on: e.esi_applicable === true,
      esi_covered: e.esi_covered === true, mas_on: e.mas_applicable === true,
    }, rates);
    const b = blocks.get(key) || {
      section: sKey, sectionLabel: sKey === "unassigned" ? "Section not set" : sectionLabel(sKey as FundSection),
      headName: fund?.headName || "", paymentCode: fund?.paymentCode || "", fundName: fund?.fundName || "", lines: [] as any[],
    };
    b.lines.push({
      sno: b.lines.length + 1, epid: line.epid, name: line.name, designation: line.designation,
      category: line.category, basic: Number(line.basic), vda: Number(line.vda), days: line.days,
      monthlyFixed: line.monthly_fixed ?? null,
      gross: line.gross, epf: line.epf, esi: line.esi, mas: line.mas, net: line.net,
      // employer's share (paid from the fund, over and above the wages)
      er_epf_total: line.er_epf_total, er_esi: line.er_esi,
      missingCategory: !line.category && !line.monthly_fixed,
    });
    blocks.set(key, b);
  }
  const out = [...blocks.values()].map((b) => ({ ...b, totals: totalsOf(b.lines) }));
  return {
    reportId: rep.id, departmentId: Number(rep.department_id), departmentName: rep.department_name,
    month: Number(rep.month), year: Number(rep.year), blocks: out,
  };
}

export function registerWagePayrollRoutes(app: Express) {
  const base = "/api/admin/payroll";

  // Funds (Payment Codes) of a department, for the employee forms: that department or any admin
  app.get("/api/departments/:departmentId/funds", wrap(async (req, res) => {
    const departmentId = int(req.params.departmentId);
    if (!Number.isInteger(departmentId)) return res.status(400).json({ message: "Invalid department" });
    const admin = await sessionAdmin(req).catch(() => null);
    const deptId = admin ? null : await sessionDepartmentId(req).catch(() => null);
    if (!admin && deptId !== departmentId) return res.status(403).json({ message: "Not your department" });
    res.json((await fundsOfDepartment(departmentId)).map((f) => ({ paymentCode: f.paymentCode, fundName: f.fundName, headName: f.headName })));
  }));

  // Funds of a department given by its department-list id (admin employee form) — any admin
  app.get(`${base}/funds-of-department-name/:id`, wrap(async (req, res) => {
    const id = int(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ message: "Invalid department" });
    const r = await db.execute(sql`
      SELECT f.fund_name, f.payment_code, f.head_name FROM revolving_funds f
      JOIN department_names dn ON UPPER(TRIM(dn.dept_code)) = UPPER(TRIM(f.dept_code))
      WHERE dn.id = ${id} AND f.is_active ORDER BY f.fund_name`);
    res.json((r.rows as any[]).map((f) => ({ paymentCode: f.payment_code, fundName: f.fund_name, headName: f.head_name })));
  }));

  // Muster Roll figures of a Revolving Funds attendance report: the department that owns it, or any admin
  app.get("/api/attendance/:reportId/muster", wrap(async (req, res) => {
    const reportId = int(req.params.reportId);
    if (!Number.isInteger(reportId)) return res.status(400).json({ message: "Invalid report" });
    const data = await musterOfReport(reportId);
    if (!data) return res.status(404).json({ message: "Not a Revolving Funds attendance report" });
    const admin = await sessionAdmin(req).catch(() => null);
    const deptId = admin ? null : await sessionDepartmentId(req).catch(() => null);
    if (!admin && deptId !== data.departmentId) return res.status(403).json({ message: "Not your report" });
    res.json(data);
  }));

  // Settings: wage rates + EPF / ESI / MAS. Read: any payroll user.
  // Change: wage rates — Super Admin or the Accounts Section admin; EPF / ESI / MAS — Super Admin.
  app.get(`${base}/settings`, wrap(async (req, res) => {
    if (!(await actor(req, res, req.query.section ?? "accounts"))) return;
    const a = await sessionAdmin(req).catch(() => null);
    res.json({ wageRates: sortSets(await wageRates()), statutory: sortSets(await statutoryRates()), canEditWage: mayEditWageRates(a) });
  }));
  app.put(`${base}/settings/wage-rates`, wrap(async (req, res) => {
    const a = await sessionAdmin(req).catch(() => null);
    if (!mayEditWageRates(a)) return res.status(403).json({ message: "Only the Super Admin or the Accounts Section admin can change wage rates." });
    const sets = req.body?.sets;
    const err = validateWageRates(sets);
    if (err) return res.status(400).json({ message: err });
    await writeSetting("wage_rates", sortSets(sets));
    console.log(`[WagePayroll] wage rates changed by ${a?.name || a?.email}`);
    res.json({ wageRates: sortSets(sets) });
  }));
  app.put(`${base}/settings/statutory`, wrap(async (req, res) => {
    if (!(await superOnly(req, res))) return;
    const sets = req.body?.sets;
    const err = validateStatutory(sets);
    if (err) return res.status(400).json({ message: err });
    await writeSetting("wage_statutory", sortSets(sets));
    res.json({ statutory: sortSets(sets) });
  }));

  // ── Revolving funds (Payment Codes) — shared by all sections ─────────────
  // List: every fund with its department (if that department is in the app) and staff counts
  app.get(`${base}/funds`, wrap(async (req, res) => {
    const who = await actor(req, res, req.query.section);
    if (!who) return;
    const r = await db.execute(sql`
      SELECT f.id, f.dept_code, f.fund_name, f.payment_code, f.head_name, f.is_active, f.updated_by, f.paid_from,
             d.id AS department_id, d.name AS department_name,
             (SELECT COUNT(*)::int FROM employees e WHERE e.is_active = 'active' AND e.epid ~ '^[A-Za-z]'
                AND UPPER(TRIM(COALESCE(e.fund_code, ''))) = UPPER(f.payment_code)) AS employees
      FROM revolving_funds f
      LEFT JOIN department_names dn ON UPPER(TRIM(dn.dept_code)) = UPPER(TRIM(f.dept_code))
      LEFT JOIN departments d ON UPPER(TRIM(d.name)) = UPPER(TRIM(dn.dept_name))
      ORDER BY f.fund_name`);
    const seen = new Set<number>();
    res.json((r.rows as any[]).filter((x) => !seen.has(Number(x.id)) && seen.add(Number(x.id))).map((x) => ({
      id: Number(x.id), deptCode: x.dept_code, fundName: x.fund_name, paymentCode: x.payment_code, headName: x.head_name, paidFrom: x.paid_from || "",
      isActive: x.is_active, departmentId: x.department_id ? Number(x.department_id) : null,
      departmentName: x.department_name || null, employees: x.employees, updatedBy: x.updated_by,
    })));
  }));

  // Add / change one fund
  app.put(`${base}/funds`, wrap(async (req, res) => {
    const who = await actor(req, res, req.body?.section);
    if (!who || !adminOnly(who, res, "Changing the funds")) return;
    const deptCode = String(req.body?.deptCode ?? "").trim().toUpperCase();
    const fundName = String(req.body?.fundName ?? "").replace(/\s+/g, " ").trim().slice(0, 150);
    const paymentCode = String(req.body?.paymentCode ?? "").replace(/\s+/g, "").toUpperCase();
    const headName = String(req.body?.headName ?? "").replace(/\s+/g, " ").trim().slice(0, 150) || defaultHeadName(fundName);
    const isActive = req.body?.isActive !== false;
    // the bank account its wages are paid from; empty = AMU Deposit account (one cheque per branch per account)
    const paidFrom = String(req.body?.paidFrom ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
    if (!/^[A-Z0-9]{2,10}$/.test(deptCode)) return res.status(400).json({ message: "Enter the department code (e.g. PAT)." });
    if (!fundName) return res.status(400).json({ message: "Enter the fund name." });
    if (!/^[A-Z0-9/-]{3,20}$/.test(paymentCode)) return res.status(400).json({ message: "Enter the Payment Code (e.g. 4DE09665)." });
    await db.execute(sql`
      INSERT INTO revolving_funds (dept_code, fund_name, payment_code, head_name, is_active, paid_from, updated_by, updated_at)
      VALUES (${deptCode}, ${fundName}, ${paymentCode}, ${headName}, ${isActive}, ${paidFrom || null}, ${who.name}, NOW())
      ON CONFLICT (payment_code) DO UPDATE SET dept_code = EXCLUDED.dept_code, fund_name = EXCLUDED.fund_name,
        head_name = EXCLUDED.head_name, is_active = EXCLUDED.is_active, paid_from = EXCLUDED.paid_from, updated_by = EXCLUDED.updated_by, updated_at = NOW()`);
    // the printed head follows the fund on every roll of this code not yet released (draft, finalised or passed)
    const rolls = await db.execute(sql`
      UPDATE wage_rolls SET head_name = ${headName}
      WHERE UPPER(COALESCE(payment_code, '')) = ${paymentCode} AND released_at IS NULL AND head_name IS DISTINCT FROM ${headName}
      RETURNING id`);
    for (const r of rolls.rows as any[]) await log(db, Number(r.id), "head", who.name, `Payment head from the fund: ${headName}`);
    res.json({ deptCode, fundName, paymentCode, headName, isActive, paidFrom, rollsUpdated: rolls.rows.length });
  }));

  // ── Recovery heads of a section (Other Deduction is entered under one; each head is credited / paid separately) ──
  app.get(`${base}/recovery-heads`, wrap(async (req, res) => {
    const who = await actor(req, res, req.query.section);
    if (!who) return;
    const r = await db.execute(sql`
      SELECT h.id, h.name, h.is_active, h.updated_by, h.updated_at::text AS updated_at,
             (SELECT COUNT(*)::int FROM wage_roll_lines l WHERE l.other_ded_head_id = h.id) AS used
      FROM wage_recovery_heads h WHERE h.section = ${who.section} ORDER BY h.is_active DESC, h.name`);
    res.json((r.rows as any[]).map((h) => ({ id: Number(h.id), name: h.name, isActive: !!h.is_active, used: Number(h.used) || 0,
      updatedBy: h.updated_by, updatedAt: h.updated_at })));
  }));

  // Add (no id) or rename / switch on-off a head. Heads are never deleted (rolls keep pointing to them).
  app.put(`${base}/recovery-heads`, wrap(async (req, res) => {
    const who = await actor(req, res, req.body?.section);
    if (!who || !adminOnly(who, res, "Changing the recovery heads")) return;
    const name = String(req.body?.name ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
    const isActive = req.body?.isActive !== false;
    const id = req.body?.id == null ? null : int(req.body.id);
    if (name.length < 3) return res.status(400).json({ message: "Enter the name of the recovery head (e.g. Advance Recovery)." });
    const clash = (await db.execute(sql`SELECT id FROM wage_recovery_heads WHERE section = ${who.section} AND UPPER(name) = UPPER(${name})
      ${id != null ? sql`AND id <> ${id}` : sql``}`)).rows[0];
    if (clash) return res.status(409).json({ message: `There is already a recovery head named ${name}.` });
    if (id != null) {
      const r = await db.execute(sql`UPDATE wage_recovery_heads SET name = ${name}, is_active = ${isActive}, updated_by = ${who.name}, updated_at = NOW()
        WHERE id = ${id} AND section = ${who.section} RETURNING id`);
      if (!r.rows.length) return res.status(404).json({ message: "Recovery head not found." });
      return res.json({ id, name, isActive });
    }
    const r = await db.execute(sql`INSERT INTO wage_recovery_heads (section, name, is_active, updated_by) VALUES (${who.section}, ${name}, ${isActive}, ${who.name}) RETURNING id`);
    res.json({ id: Number((r.rows[0] as any).id), name, isActive });
  }));

  // Import from the department list (columns DEPT, DEPT_NAME, DEPT_CODE_NO; rows without a code are skipped).
  // dryRun → what would happen; otherwise new funds are added and changed ones updated (head name kept if edited).
  // Dealing assistants of the section and the departments given to each (section admin assigns; an assistant sees own)
  app.get(`${base}/assistants`, wrap(async (req, res) => {
    const who = await actor(req, res, req.query.section);
    if (!who) return;
    const assistants = (await db.execute(sql`
      SELECT id, COALESCE(NULLIF(TRIM(name), ''), email) AS name FROM admins
      WHERE role IN ('salary', 'salary_admin') AND section_role = 'assistant'
        AND UPPER(TRIM(COALESCE(user_code, ''))) = ${sectionLoginCode(who.section)}
      ORDER BY 2`)).rows as any[];
    const ids = new Set(assistants.map((a) => Number(a.id)));
    const depts = (await db.execute(sql`
      SELECT d.id, d.name, COUNT(e.id)::int AS staff, MAX(a.admin_id) AS admin_id, MAX(a.updated_by) AS updated_by, MAX(a.updated_at) AS updated_at
      FROM departments d
      LEFT JOIN employees e ON e.department_id = d.id AND e.is_active = 'active' AND ${LETTER}
        AND UPPER(TRIM(COALESCE(e.salary_asstt, ''))) IN (${codesSql(who.section)})
      LEFT JOIN section_dept_assistants a ON a.section = ${who.section} AND a.department_id = d.id
      GROUP BY d.id, d.name
      HAVING COUNT(e.id) > 0 OR MAX(a.admin_id) IS NOT NULL
      ORDER BY d.name`)).rows as any[];
    // work of the month (default: the month the section works on): rolls per stage of each department
    const wm = fundWorkMonth();
    const month = validMonth(int(req.query.month), int(req.query.year)) ? int(req.query.month) : wm.month;
    const year = validMonth(int(req.query.month), int(req.query.year)) ? int(req.query.year) : wm.year;
    const stages = new Map<number, { draft: number; finalised: number; passed: number }>();
    for (const r of (await db.execute(sql`
      SELECT department_id, status, COUNT(*)::int AS n FROM wage_rolls
      WHERE section = ${who.section} AND month = ${month} AND year = ${year} GROUP BY 1, 2`)).rows as any[]) {
      const s = stages.get(Number(r.department_id)) || { draft: 0, finalised: 0, passed: 0 };
      if (r.status in s) (s as any)[r.status] += Number(r.n);
      stages.set(Number(r.department_id), s);
    }
    const departments = depts
      .filter((d) => mayDept(who, d.id))
      .map((d) => {
        const adminId = d.admin_id != null && ids.has(Number(d.admin_id)) ? Number(d.admin_id) : null;
        return { departmentId: Number(d.id), name: d.name, staff: Number(d.staff), adminId,
          updatedBy: adminId ? d.updated_by : null, updatedAt: adminId ? d.updated_at : null,
          rolls: stages.get(Number(d.id)) || { draft: 0, finalised: 0, passed: 0 } };
      });
    const sum = (list: typeof departments) => list.reduce((t, d) => ({ draft: t.draft + d.rolls.draft, finalised: t.finalised + d.rolls.finalised, passed: t.passed + d.rolls.passed }), { draft: 0, finalised: 0, passed: 0 });
    res.json({
      me: meOf(who), month, year,
      assistants: assistants.map((a) => {
        const mine = departments.filter((d) => d.adminId === Number(a.id));
        return { id: Number(a.id), name: String(a.name), departments: mine.length, rolls: sum(mine) };
      }),
      unassigned: { departments: departments.filter((d) => !d.adminId).length, rolls: sum(departments.filter((d) => !d.adminId)) },
      departments,
    });
  }));

  // Give departments to a dealing assistant (adminId null = take back to the section admin)
  app.put(`${base}/assistants`, wrap(async (req, res) => {
    const who = await actor(req, res, req.body?.section);
    if (!who || !adminOnly(who, res, "Giving departments to dealing assistants")) return;
    const list = Array.isArray(req.body?.departmentIds) ? req.body.departmentIds : [req.body?.departmentId];
    const deptIds = [...new Set(list.map((x: unknown) => int(x)).filter((x: number) => Number.isInteger(x) && x > 0))] as number[];
    if (!deptIds.length || deptIds.length > 500) return res.status(400).json({ message: "Choose the departments." });
    const adminId = req.body?.adminId == null || req.body?.adminId === "" ? null : int(req.body.adminId);
    if (adminId !== null) {
      const ok = (await db.execute(sql`
        SELECT 1 FROM admins WHERE id = ${adminId} AND role IN ('salary', 'salary_admin') AND section_role = 'assistant'
          AND UPPER(TRIM(COALESCE(user_code, ''))) = ${sectionLoginCode(who.section)}`)).rows.length;
      if (!ok) return res.status(400).json({ message: "Choose a dealing assistant of this section." });
    }
    const known = (await db.execute(sql`SELECT id FROM departments WHERE id IN (${sql.join(deptIds.map((i) => sql`${i}`), sql`, `)})`)).rows.length;
    if (known !== deptIds.length) return res.status(400).json({ message: "Department not found." });
    await db.transaction(async (tx) => {
      for (const d of deptIds) {
        if (adminId === null) {
          await tx.execute(sql`DELETE FROM section_dept_assistants WHERE section = ${who.section} AND department_id = ${d}`);
        } else {
          await tx.execute(sql`
            INSERT INTO section_dept_assistants (section, department_id, admin_id, updated_by, updated_at)
            VALUES (${who.section}, ${d}, ${adminId}, ${who.name}, NOW())
            ON CONFLICT (section, department_id) DO UPDATE SET admin_id = EXCLUDED.admin_id, updated_by = EXCLUDED.updated_by, updated_at = NOW()`);
        }
      }
    });
    console.log(`[WagePayroll] ${who.section}: ${deptIds.length} department(s) ${adminId ? `given to assistant #${adminId}` : "taken back"} by ${who.name}`);
    res.json({ ok: true, departments: deptIds.length });
  }));

  app.post(`${base}/funds/import`, wrap(async (req, res) => {
    const who = await actor(req, res, req.body?.section);
    if (!who || !adminOnly(who, res, "Importing the funds")) return;
    const rows: any[] = Array.isArray(req.body?.rows) ? req.body.rows.slice(0, 5000) : [];
    if (!rows.length) return res.status(400).json({ message: "The file has no rows." });
    const dryRun = req.body?.dryRun !== false;
    const existing = new Map(((await db.execute(sql`SELECT * FROM revolving_funds`)).rows as any[]).map((f) => [String(f.payment_code).toUpperCase(), f]));
    const appDepts = new Map(((await db.execute(sql`
      SELECT UPPER(TRIM(dn.dept_code)) AS code, d.name FROM department_names dn
      JOIN departments d ON UPPER(TRIM(d.name)) = UPPER(TRIM(dn.dept_name)) WHERE dn.dept_code IS NOT NULL`)).rows as any[]).map((x) => [x.code, x.name]));
    const seen = new Set<string>();
    const results = rows.map((r, i) => {
      const deptCode = String(r?.deptCode ?? "").trim().toUpperCase();
      const fundName = String(r?.fundName ?? "").replace(/\s+/g, " ").trim().slice(0, 150);
      const paymentCode = String(r?.paymentCode ?? "").replace(/\s+/g, "").toUpperCase();
      const out: any = { row: i + 2, deptCode, fundName, paymentCode, departmentName: appDepts.get(deptCode) || null };
      if (!paymentCode) return { ...out, status: "skip" };
      if (!/^[A-Z0-9]{2,10}$/.test(deptCode)) return { ...out, status: "error", error: "Department code missing or not valid" };
      if (!fundName) return { ...out, status: "error", error: "Department / fund name missing" };
      if (!/^[A-Z0-9/-]{3,20}$/.test(paymentCode)) return { ...out, status: "error", error: "Payment Code not valid" };
      if (seen.has(paymentCode)) return { ...out, status: "error", error: "Same Payment Code twice in the file" };
      seen.add(paymentCode);
      const ex = existing.get(paymentCode);
      if (!ex) return { ...out, status: "new" };
      const same = String(ex.dept_code).toUpperCase() === deptCode && String(ex.fund_name) === fundName;
      return { ...out, status: same ? "same" : "update" };
    });
    if (!dryRun) {
      await db.transaction(async (tx) => {
        for (const r of results) {
          if (r.status !== "new" && r.status !== "update") continue;
          const ex = existing.get(r.paymentCode);
          // keep a head name that was edited by hand; otherwise follow the fund name
          const head = ex && ex.head_name !== defaultHeadName(ex.fund_name) ? ex.head_name : defaultHeadName(r.fundName);
          await tx.execute(sql`
            INSERT INTO revolving_funds (dept_code, fund_name, payment_code, head_name, updated_by, updated_at)
            VALUES (${r.deptCode}, ${r.fundName}, ${r.paymentCode}, ${head}, ${who.name}, NOW())
            ON CONFLICT (payment_code) DO UPDATE SET dept_code = EXCLUDED.dept_code, fund_name = EXCLUDED.fund_name,
              head_name = EXCLUDED.head_name, is_active = true, updated_by = EXCLUDED.updated_by, updated_at = NOW()`);
        }
      });
    }
    const count = (s: string) => results.filter((r) => r.status === s).length;
    res.json({ dryRun, total: results.length, new: count("new"), update: count("update"), same: count("same"), skip: count("skip"), errors: count("error"),
      notInApp: results.filter((r) => (r.status === "new" || r.status === "update" || r.status === "same") && !r.departmentName).length,
      results: results.filter((r) => r.status !== "skip") });
  }));

  // Month overview: departments with this section's wage staff or attendance, and their roll
  // Find an employee of the section in this month's payroll: the roll they are in, or their department if in none
  app.get(`${base}/find`, wrap(async (req, res) => {
    const who = await actor(req, res, req.query.section);
    if (!who) return;
    const month = int(req.query.month), year = int(req.query.year);
    if (!validMonth(month, year)) return res.status(400).json({ message: "Choose a month" });
    const q = String(req.query.q ?? "").trim().slice(0, 40);
    if (q.length < 2) return res.json({ results: [] });
    const like = `%${q.replace(/[\\%_]/g, (m) => "\\" + m)}%`;
    const inRolls = (await db.execute(sql`
      SELECT l.employee_id, l.epid, l.name, l.days, l.net, w.id AS roll_id, w.status,
             COALESCE(NULLIF(w.payment_code, ''), NULLIF(w.fund_code, ''), '') AS code, d.name AS department_name
      FROM wage_roll_lines l JOIN wage_rolls w ON w.id = l.roll_id LEFT JOIN departments d ON d.id = w.department_id
      WHERE w.section = ${who.section} AND w.month = ${month} AND w.year = ${year} ${deptCond(who.depts, "w")}
        AND (l.epid ILIKE ${like} OR l.name ILIKE ${like})
      ORDER BY l.epid LIMIT 30`)).rows as any[];
    const seen = new Set(inRolls.map((x) => Number(x.employee_id)));
    const notIn = (await db.execute(sql`
      SELECT e.id, e.epid, e.name, e.is_active, d.name AS department_name
      FROM employees e LEFT JOIN departments d ON d.id = e.department_id
      WHERE ${LETTER} AND UPPER(TRIM(COALESCE(e.salary_asstt, ''))) IN (${codesSql(who.section)}) ${deptCond(who.depts, "e")}
        AND (e.epid ILIKE ${like} OR e.name ILIKE ${like})
      ORDER BY e.epid LIMIT 30`)).rows as any[];
    res.json({ results: [
      ...inRolls.map((x) => ({ epid: x.epid, name: x.name, departmentName: x.department_name || "", rollId: Number(x.roll_id),
        status: x.status, code: x.code, days: Number(x.days), net: Number(x.net) })),
      ...notIn.filter((e) => !seen.has(Number(e.id))).map((e) => ({ epid: e.epid, name: e.name, departmentName: e.department_name || "",
        rollId: null, status: null, code: "", inactive: String(e.is_active || "active").toLowerCase() !== "active" })),
    ].slice(0, 30) });
  }));

  app.get(`${base}/month`, wrap(async (req, res) => {
    const who = await actor(req, res, req.query.section);
    if (!who) return;
    const month = int(req.query.month), year = int(req.query.year);
    if (!validMonth(month, year)) return res.status(400).json({ message: "Choose a month" });
    // This section's staff, grouped per department + fund (Payment Code)
    const staff = (await db.execute(sql`
      SELECT e.id, e.department_id, e.fund_code, d.name AS department_name
      FROM employees e JOIN departments d ON d.id = e.department_id
      WHERE e.is_active = 'active' AND ${LETTER}
        AND UPPER(TRIM(COALESCE(e.salary_asstt, ''))) IN (${codesSql(who.section)})`)).rows as any[];
    const fundsBy = new Map<number, Fund[]>();
    for (const id of new Set(staff.map((s) => Number(s.department_id)))) fundsBy.set(id, await fundsOfDepartment(id));
    const groups = new Map<string, { departmentId: number; departmentName: string; fund: Fund | null; staff: number }>();
    for (const s of staff) {
      const deptId = Number(s.department_id);
      const fund = effectiveFund(s, fundsBy.get(deptId) || []);
      const k = `${deptId}|${fundKey(fund)}`;
      const g = groups.get(k) || { departmentId: deptId, departmentName: s.department_name, fund, staff: 0 };
      g.staff++;
      groups.set(k, g);
    }
    // a Payment Code of another department's fund: show that fund's name and head (not just the code)
    for (const g of groups.values()) if (g.fund && g.fund.id === 0) g.fund = (await fundByCode(g.fund.paymentCode)) ?? g.fund;
    // Received = a sent report holds this section's staff (another section's paper entry does not count);
    // paper = this section's own paper entry of the month (with or without the scanned copy)
    const reports = await db.execute(sql`
      SELECT ar.department_id, COUNT(*)::int AS n,
             BOOL_OR(ar.status IN ('sent','cancel_requested') AND (COALESCE(ar.entry_source, '') <> 'paper' OR ar.entered_section = ${who.section})
               AND EXISTS (SELECT 1 FROM attendance_entries ae JOIN employees e ON e.id = ae.employee_id
                           WHERE ae.report_id = ar.id AND UPPER(TRIM(COALESCE(e.salary_asstt, ''))) IN (${codesSql(who.section)}))) AS received,
             BOOL_OR(ar.status IN ('draft','submitted')) AS pending,
             MAX(CASE WHEN ar.entry_source = 'paper' AND ar.entered_section = ${who.section} THEN ar.id END) AS paper_id,
             BOOL_OR(ar.entry_source = 'paper' AND ar.entered_section = ${who.section} AND COALESCE(ar.file_url, '') <> '') AS paper_scan,
             BOOL_OR(COALESCE(ar.entry_source, '') <> 'paper') AS online
      FROM attendance_reports ar
      WHERE COALESCE(ar.report_type, 'regular') = 'fund' AND ar.month = ${month} AND ar.year = ${year}
        AND ar.status <> 'cancelled'
      GROUP BY ar.department_id`);
    const allRolls = (await db.execute(sql`
      SELECT w.id, w.department_id, COALESCE(w.fund_code, '') AS fund_code, w.status, w.totals, w.page_no, w.kind,
             w.head_name, w.payment_code, w.pay_batch, d.name AS department_name
      FROM wage_rolls w LEFT JOIN departments d ON d.id = w.department_id
      WHERE w.section = ${who.section} AND w.month = ${month} AND w.year = ${year}
      ORDER BY w.id`)).rows as any[];
    const rolls = allRolls.filter((r) => r.kind === "main");
    // supplementary rolls (staff held out of the main roll, paid later): shown under their department + fund
    const suppBy = new Map<string, any[]>();
    for (const r of allRolls.filter((x) => x.kind === "supplementary")) {
      const k = `${r.department_id}|${r.fund_code}`;
      suppBy.set(k, [...(suppBy.get(k) || []), r]);
    }
    const repBy = new Map((reports.rows as any[]).map((r) => [Number(r.department_id), r]));
    const rollBy = new Map(rolls.map((r) => [`${r.department_id}|${r.fund_code}`, r]));
    // rolls whose group has no staff any more still show
    for (const r of allRolls) {
      const k = `${r.department_id}|${r.fund_code}`;
      if (!groups.has(k)) groups.set(k, { departmentId: Number(r.department_id), departmentName: r.department_name || "",
        fund: r.fund_code ? { id: 0, deptCode: "", fundName: r.head_name || r.fund_code, paymentCode: r.fund_code, headName: r.head_name || "" } : null, staff: 0 });
    }
    // Disabled employees: in a roll of the month (any stage), or — where no roll is made yet — in the received attendance
    type Off = { epid: string; name: string; wef: string | null };
    const offBy = new Map<string, Off[]>();
    const addOff = (k: string, x: any) => {
      const list = offBy.get(k) || [];
      if (!list.some((o) => o.epid === x.epid)) list.push({ epid: x.epid, name: x.name, wef: x.wef ? String(x.wef).slice(0, 10) : null });
      offBy.set(k, list);
    };
    if (rolls.length) {
      const offLines = (await db.execute(sql`
        SELECT l.roll_id, l.epid, l.name, e.disable_wef_date::text AS wef
        FROM wage_roll_lines l JOIN employees e ON e.id = l.employee_id
        WHERE l.roll_id IN (${sql.join(rolls.map((r) => sql`${r.id}`), sql`, `)})
          AND LOWER(COALESCE(e.is_active, 'active')) <> 'active'`)).rows as any[];
      const rollKey = new Map(rolls.map((r) => [Number(r.id), `${r.department_id}|${r.fund_code}`]));
      for (const x of offLines) addOff(rollKey.get(Number(x.roll_id))!, x);
    }
    const offAtt = (await db.execute(sql`
      SELECT DISTINCT ar.department_id, e.id, e.epid, e.name, e.fund_code, e.disable_wef_date::text AS wef
      FROM attendance_entries ae JOIN attendance_reports ar ON ar.id = ae.report_id JOIN employees e ON e.id = ae.employee_id
      WHERE COALESCE(ar.report_type, 'regular') = 'fund' AND ar.month = ${month} AND ar.year = ${year}
        AND ar.status IN ('sent', 'cancel_requested') AND ${LETTER}
        AND UPPER(TRIM(COALESCE(e.salary_asstt, ''))) IN (${codesSql(who.section)})
        AND LOWER(COALESCE(e.is_active, 'active')) <> 'active'`)).rows as any[];
    for (const x of offAtt) {
      const deptId = Number(x.department_id);
      if (!fundsBy.has(deptId)) fundsBy.set(deptId, await fundsOfDepartment(deptId));
      const k = `${deptId}|${fundKey(effectiveFund(x, fundsBy.get(deptId) || []))}`;
      if (rollBy.has(k)) continue; // the roll's own lines decide
      if (!groups.has(k)) continue;
      addOff(k, x);
    }

    // Estimate for groups with received attendance but no roll yet: the attendance days x the rates,
    // EPF counted for everyone, ESI as in the employee record. Not saved; only an estimate.
    type Est = { employees: number; gross: number; employer: number; missing: number; missingAmount: number };
    const estBy = new Map<string, Est>();
    const estRates = await ratesFor(month, year, who.section);
    for (const [k, g] of groups) {
      if (rollBy.has(k) || !repBy.get(g.departmentId)?.received) continue;
      const lines = await buildLines(g.departmentId, who.section, fundKey(g.fund), month, year, estRates, true);
      if (!lines.length) continue;
      const t = totalsOf(lines);
      estBy.set(k, { employees: lines.length, gross: Math.round(t.gross), employer: Math.round(t.er_epf_total + t.er_esi), missing: 0, missingAmount: 0 });
    }
    // ...plus this section's active staff whose attendance has not come yet (not in a received report, not on a roll
    // of the month): counted for the full month, EPF for everyone — their report is expected to come.
    const seenIds = new Set<number>();
    for (const r of (await db.execute(sql`
      SELECT DISTINCT ae.employee_id FROM attendance_entries ae JOIN attendance_reports ar ON ar.id = ae.report_id
      WHERE COALESCE(ar.report_type, 'regular') = 'fund' AND ar.month = ${month} AND ar.year = ${year}
        AND ar.status IN ('sent', 'cancel_requested')
      UNION
      SELECT DISTINCT l.employee_id FROM wage_roll_lines l JOIN wage_rolls w ON w.id = l.roll_id
      WHERE w.section = ${who.section} AND w.month = ${month} AND w.year = ${year}`)).rows as any[]) seenIds.add(Number(r.employee_id));
    const awaitedIds = staff.map((x) => Number(x.id)).filter((id) => !seenIds.has(id));
    if (awaitedIds.length) {
      const emps = (await db.execute(sql`SELECT e.* FROM employees e WHERE e.id IN (${sql.join(awaitedIds.map((i) => sql`${i}`), sql`, `)})`)).rows as any[];
      const full = daysInMonth(month, year);
      for (const e of emps) {
        const deptId = Number(e.department_id);
        const k = `${deptId}|${fundKey(effectiveFund(e, fundsBy.get(deptId) || []))}`;
        if (!groups.has(k)) continue;
        const l = computeLine({
          employee_id: Number(e.id), sno: 0, epid: e.epid, name: e.name, designation: e.designation,
          ...rateColumns(e, estRates, month, year), days: full, attendance_days: full, adjust_reason: null,
          epf_on: true, esi_on: e.esi_applicable === true, esi_covered: e.esi_covered === true, mas_on: e.mas_applicable === true,
          uan_no: null, esi_no: null, bank_account: null, bank_name: null, ifsc: null, bank_branch: null,
        }, estRates);
        const amt = Math.round((Number(l.gross) || 0) + (Number(l.er_epf_total) || 0) + (Number(l.er_esi) || 0));
        const est = estBy.get(k) || { employees: 0, gross: 0, employer: 0, missing: 0, missingAmount: 0 };
        est.missing++;
        est.missingAmount += amt;
        estBy.set(k, est);
      }
    }

    const daBy = await assistantNames(who.section);
    const out = [...groups.entries()].filter(([, g]) => mayDept(who, g.departmentId)).map(([k, g]) => {
      const rep: any = repBy.get(g.departmentId);
      const roll: any = rollBy.get(k);
      return {
        departmentId: g.departmentId, departmentName: g.departmentName || `Department ${g.departmentId}`, staff: g.staff,
        assistant: daBy.get(g.departmentId) ?? null,
        fundCode: g.fund?.paymentCode || "", fundName: g.fund?.fundName || "",
        headName: g.fund?.headName || "", paymentCode: g.fund?.paymentCode || "",
        attendance: rep ? (rep.received ? "received" : rep.pending ? "pending" : "none") : "none",
        // attendance entered by this section from the paper copy (null = none); online = the department's own report exists
        paper: rep?.paper_id ? { id: Number(rep.paper_id), scan: !!rep.paper_scan } : null,
        online: !!rep?.online,
        roll: roll ? { id: Number(roll.id), status: roll.status, totals: roll.totals, pageNo: roll.page_no, payBatch: roll.pay_batch ?? null } : null,
        supplementary: (suppBy.get(k) || []).map((r) => ({ id: Number(r.id), status: r.status, totals: r.totals, pageNo: r.page_no, payBatch: r.pay_batch ?? null })),
        disabled: offBy.get(k) || [],
        estimate: estBy.get(k) || null,
      };
    }).sort((a, b) => a.departmentName.localeCompare(b.departmentName) || a.fundName.localeCompare(b.fundName));
    const sw = (await stampSwitches())[who.section];
    res.json({ section: who.section, month, year, departments: out, me: meOf(who), remittance: await monthRemittance(who.section, month, year),
      revenueStamp: { on: !!sw?.on, amount: REVENUE_STAMP.amount, above: REVENUE_STAMP.above, by: sw?.by ?? null, at: sw?.at ?? null } });
  }));

  // Create a draft roll from the received attendance
  app.post(`${base}/rolls`, wrap(async (req, res) => {
    const who = await actor(req, res, req.body?.section);
    if (!who) return;
    const departmentId = int(req.body?.departmentId), month = int(req.body?.month), year = int(req.body?.year);
    const fundCode = String(req.body?.fundCode ?? "").replace(/\s+/g, "").toUpperCase(); // "" = fund not set
    if (!Number.isInteger(departmentId) || !validMonth(month, year)) return res.status(400).json({ message: "Choose the department and month" });
    if (!mayDept(who, departmentId)) return res.status(403).json({ message: NOT_YOUR_DEPT });
    const exists = await db.execute(sql`
      SELECT id FROM wage_rolls WHERE department_id = ${departmentId} AND section = ${who.section}
        AND COALESCE(fund_code, '') = ${fundCode} AND month = ${month} AND year = ${year} AND kind = 'main'`);
    if (exists.rows.length) return res.status(409).json({ message: "A roll for this fund and month already exists.", id: Number((exists.rows[0] as any).id) });
    const rates = await ratesFor(month, year, who.section);
    const held = await heldIds(who.section, month, year);
    const lines = (await buildLines(departmentId, who.section, fundCode, month, year, rates))
      .filter((l) => !held.has(Number(l.employee_id))).map((l, i): LineRow => ({ ...l, sno: i + 1 }));
    if (!lines.length) return res.status(400).json({ message: "No received Revolving Funds or Other Similar Funds attendance for this section's employees of this fund in this month." });
    const fund = fundCode ? (await fundsOfDepartment(departmentId)).find((f) => f.paymentCode === fundCode) ?? await fundByCode(fundCode) : null;
    let id = 0;
    await db.transaction(async (tx) => {
      const ins = await tx.execute(sql`
        INSERT INTO wage_rolls (department_id, section, month, year, kind, status, head_name, payment_code, fund_code, rates, created_by)
        VALUES (${departmentId}, ${who.section}, ${month}, ${year}, 'main', 'draft', ${fund?.headName ?? null}, ${fund?.paymentCode ?? (fundCode || null)},
          ${fundCode || null}, ${JSON.stringify(rates)}::jsonb, ${who.name})
        RETURNING id`);
      id = Number((ins.rows[0] as any).id);
      await insertLines(tx, id, lines);
      await saveTotals(tx, id);
      await log(tx, id, "created", who.name, `${lines.length} employee(s)`);
      await takeFromOtherDrafts(tx, { id, section: who.section, month, year }, lines.map((l) => Number(l.employee_id)), who.name);
    });
    res.status(201).json({ id });
  }));

  // One roll with its lines, checks and history
  app.get(`${base}/rolls/:id`, wrap(async (req, res) => {
    const got = await rollFor(req, res);
    if (!got) return;
    const { roll } = got;
    const lines = (await db.execute(sql`SELECT l.*, ${LINE_IDS}, ${REC_HEAD} FROM wage_roll_lines l ${LINE_IDS_JOIN} WHERE l.roll_id = ${roll.id} ORDER BY l.sno, l.id`)).rows as any[];
    const history = (await db.execute(sql`SELECT action, detail, by_user, at FROM wage_roll_log WHERE roll_id = ${roll.id} ORDER BY id`)).rows;
    const rates: RatesSnapshot = roll.rates;
    // Section staff of this roll's fund with no attendance this month (information only);
    // staff paid from the department's other funds belong to those rolls, not this one
    const candidates = (await db.execute(sql`
      SELECT e.id, e.epid, e.name, e.fund_code FROM employees e
      WHERE e.department_id = ${roll.department_id} AND e.is_active = 'active' AND ${LETTER}
        AND UPPER(TRIM(COALESCE(e.salary_asstt, ''))) IN (${codesSql(roll.section)})
        AND e.id NOT IN (SELECT employee_id FROM wage_roll_lines WHERE roll_id = ${roll.id})
      ORDER BY e.epid`)).rows as any[];
    const deptFunds = await fundsOfDepartment(Number(roll.department_id));
    const withAttendance = await attendanceDays(Number(roll.department_id), Number(roll.month), Number(roll.year));
    const noAttendance = { rows: roll.kind === "supplementary" ? [] : candidates
      .filter((e) => fundKey(effectiveFund(e, deptFunds)) === String(roll.fund_code ?? ""))
      .filter((e) => !withAttendance.has(Number(e.id)))
      .map((e) => ({ epid: e.epid, name: e.name })) };
    const dup = await alsoInOtherRolls(roll);
    const off = await inactiveInRoll(roll);
    const withChecks = lines.map((l) => ({ ...l, warnings: [
      ...(dup.has(Number(l.employee_id)) ? [dupWarning(dup.get(Number(l.employee_id))!)] : []),
      ...(off.has(Number(l.employee_id)) ? [off.get(Number(l.employee_id))!] : []),
      ...lineWarnings(l, roll.month, roll.year, rates)] }));
    res.json({
      roll: { ...roll, sectionLabel: sectionLabel(roll.section), slipsReleased: !!roll.released_at,
        // main roll: its supplementary roll(s); supplementary roll: its main roll (for links)
        related: ((await db.execute(sql`
          SELECT id, kind, status FROM wage_rolls WHERE id <> ${roll.id} AND department_id = ${roll.department_id} AND section = ${roll.section}
            AND COALESCE(fund_code, '') = ${String(roll.fund_code ?? "")} AND month = ${roll.month} AND year = ${roll.year} ORDER BY id`)).rows as any[])
          .map((r) => ({ id: Number(r.id), kind: r.kind, status: r.status })) },
      lines: withChecks,
      blocking: withChecks.some((l) => l.warnings.some((w: any) => w.block)),
      noAttendance: noAttendance.rows,
      // main roll no longer a draft: attendance received after it (new names → supplementary roll; more days → information)
      late: roll.kind === "main" && roll.status !== "draft"
        ? await lateAttendance(roll, await ratesFor(Number(roll.month), Number(roll.year), roll.section)).then((x) => ({
            add: x.add.map((l) => ({ epid: String(l.epid), name: String(l.name), days: Number(l.attendance_days) })), moreDays: x.moreDays }))
        : { add: [], moreDays: [] },
      history,
    });
  }));

  // Edit one line (draft only): days (+ reason), EPF / ESI / covered / MAS for this month
  app.patch(`${base}/rolls/:id/lines/:lineId`, wrap(async (req, res) => {
    const got = await rollFor(req, res);
    if (!got) return;
    const { roll, who } = got;
    if (roll.status !== "draft") return res.status(409).json({ message: "Only a draft roll can be changed. Reopen it first." });
    const lineId = int(req.params.lineId);
    const cur = (await db.execute(sql`SELECT * FROM wage_roll_lines WHERE id = ${lineId} AND roll_id = ${roll.id}`)).rows[0] as any;
    if (!cur) return res.status(404).json({ message: "Line not found" });
    const b = req.body || {};
    const next: LineRow = { ...cur };
    const changes: string[] = [];
    if (b.days !== undefined) {
      const d = int(b.days);
      if (!Number.isInteger(d) || d < 0 || d > daysInMonth(roll.month, roll.year)) return res.status(400).json({ message: `Days must be 0 to ${daysInMonth(roll.month, roll.year)}` });
      if (d !== Number(cur.days)) changes.push(`days ${cur.days} → ${d}`);
      next.days = d;
    }
    if (b.adjustReason !== undefined) {
      next.adjust_reason = String(b.adjustReason ?? "").trim().slice(0, 200) || null;
      if ((next.adjust_reason || "") !== (cur.adjust_reason || "")) changes.push(`reason "${next.adjust_reason || ""}"`);
    }
    for (const [k, col] of [["epfOn", "epf_on"], ["esiOn", "esi_on"], ["esiCovered", "esi_covered"], ["masOn", "mas_on"]] as const) {
      if (b[k] !== undefined) {
        const v = b[k] === true;
        if (v !== cur[col]) changes.push(`${k} ${v ? "on" : "off"}`);
        next[col] = v;
      }
    }
    if (b.otherDeduction !== undefined || b.otherDeductionNote !== undefined || b.otherDeductionHead !== undefined) {
      const raw = String(b.otherDeduction ?? cur.other_ded ?? "").replace(/[,\s₹]/g, "");
      const amt = raw === "" ? 0 : Number(raw);
      if (!Number.isInteger(amt) || amt < 0 || amt > 1000000) return res.status(400).json({ message: "Other deduction must be a whole amount in rupees (0 or more)." });
      const note = amt > 0 ? String(b.otherDeductionNote ?? cur.other_ded_note ?? "").replace(/\s+/g, " ").trim().slice(0, 200) : "";
      if (amt > 0 && !note) return res.status(400).json({ message: "Write what the other deduction is for (e.g. advance recovery)." });
      // the recovery head it is credited to (one of the section's heads)
      let headId: number | null = null, headName = "";
      if (amt > 0) {
        const want = int(b.otherDeductionHead ?? cur.other_ded_head_id);
        const h = Number.isInteger(want) ? (await db.execute(sql`SELECT id, name, is_active FROM wage_recovery_heads WHERE id = ${want} AND section = ${roll.section}`)).rows[0] as any : null;
        if (!h) return res.status(400).json({ message: "Choose the recovery head of the other deduction." });
        if (!h.is_active && Number(h.id) !== Number(cur.other_ded_head_id)) return res.status(400).json({ message: `The recovery head ${h.name} is switched off.` });
        headId = Number(h.id); headName = h.name;
      }
      if (amt !== (Number(cur.other_ded) || 0) || note !== (cur.other_ded_note || "") || headId !== (cur.other_ded_head_id == null ? null : Number(cur.other_ded_head_id)))
        changes.push(`other deduction ₹${amt}${headName ? ` ${headName}` : ""}${note ? ` (${note})` : ""}`);
      next.other_ded = amt;
      next.other_ded_note = note || null;
      next.other_ded_head_id = headId;
    }
    const calc = computeLine(next, roll.rates);
    if (calc.net < 0) return res.status(400).json({ message: `Deductions are more than the gross wages (net would be ₹${calc.net}). Lower the other deduction.` });
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        UPDATE wage_roll_lines SET days = ${calc.days}, adjust_reason = ${calc.adjust_reason},
          other_ded = ${calc.other_ded}, other_ded_note = ${calc.other_ded_note ?? null}, other_ded_head_id = ${calc.other_ded_head_id ?? null},
          epf_on = ${calc.epf_on}, esi_on = ${calc.esi_on}, esi_covered = ${calc.esi_covered}, mas_on = ${calc.mas_on},
          gross = ${calc.gross}, epf_base = ${calc.epf_base}, epf = ${calc.epf}, esi_base = ${calc.esi_base}, esi = ${calc.esi},
          mas = ${calc.mas}, rev_stamp = ${calc.rev_stamp}, net = ${calc.net}, er_eps = ${calc.er_eps}, er_epf = ${calc.er_epf}, er_edli = ${calc.er_edli},
          er_admin = ${calc.er_admin}, er_epf_total = ${calc.er_epf_total}, er_esi = ${calc.er_esi}
        WHERE id = ${lineId}`);
      await saveTotals(tx, roll.id);
      if (changes.length) await log(tx, roll.id, "line", who.name, `${cur.epid}: ${changes.join(", ")}${calc.adjust_reason ? ` (${calc.adjust_reason})` : ""}`);
    });
    res.json({ ...calc, warnings: lineWarnings(calc, roll.month, roll.year, roll.rates) });
  }));

  // Hold an employee out of a draft main roll (an issue to sort out): the line moves to the department's
  // supplementary roll of the month (made when needed), passed and released later in another batch.
  app.post(`${base}/rolls/:id/lines/:lineId/hold`, wrap(async (req, res) => {
    const got = await rollFor(req, res);
    if (!got) return;
    const { roll, who } = got;
    if (roll.kind !== "main") return res.status(409).json({ message: "Only a line of the main roll can be held." });
    if (roll.status !== "draft") return res.status(409).json({ message: "Only a draft roll can be changed. Reopen it first." });
    const reason = String(req.body?.reason ?? "").trim().slice(0, 200);
    if (!reason) return res.status(400).json({ message: "Give the reason for holding this employee's payment." });
    const line = (await db.execute(sql`SELECT * FROM wage_roll_lines WHERE id = ${int(req.params.lineId)} AND roll_id = ${roll.id}`)).rows[0] as any;
    if (!line) return res.status(404).json({ message: "Line not found" });
    let suppId = 0;
    await db.transaction(async (tx) => {
      const open = (await tx.execute(sql`
        SELECT id FROM wage_rolls WHERE kind = 'supplementary' AND status = 'draft' AND department_id = ${roll.department_id}
          AND section = ${roll.section} AND COALESCE(fund_code, '') = ${String(roll.fund_code ?? "")}
          AND month = ${roll.month} AND year = ${roll.year} ORDER BY id LIMIT 1`)).rows[0] as any;
      if (open) suppId = Number(open.id);
      else {
        const ins = await tx.execute(sql`
          INSERT INTO wage_rolls (department_id, section, month, year, kind, status, head_name, payment_code, fund_code, rates, created_by, hold_of)
          VALUES (${roll.department_id}, ${roll.section}, ${roll.month}, ${roll.year}, 'supplementary', 'draft', ${roll.head_name}, ${roll.payment_code},
            ${roll.fund_code}, ${JSON.stringify(roll.rates)}::jsonb, ${who.name}, ${roll.id})
          RETURNING id`);
        suppId = Number((ins.rows[0] as any).id);
        await log(tx, suppId, "created", who.name, `supplementary roll for staff held out of roll #${roll.id}`);
      }
      const sno = Number(((await tx.execute(sql`SELECT COALESCE(MAX(sno), 0) + 1 AS n FROM wage_roll_lines WHERE roll_id = ${suppId}`)).rows[0] as any).n);
      // the supplementary roll's own rates (revenue stamp etc.) apply to the moved line
      const supp = (await tx.execute(sql`SELECT rates FROM wage_rolls WHERE id = ${suppId}`)).rows[0] as any;
      await tx.execute(sql`UPDATE wage_roll_lines SET roll_id = ${suppId}, sno = ${sno} WHERE id = ${line.id}`);
      await stampRoll(tx, suppId, supp.rates?.stamp ?? null);
      await tx.execute(sql`
        UPDATE wage_roll_lines l SET sno = x.n FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY sno, id) AS n FROM wage_roll_lines WHERE roll_id = ${roll.id}) x
        WHERE l.id = x.id`);
      await saveTotals(tx, roll.id);
      await log(tx, roll.id, "held", who.name, `${line.epid} held, moved to the supplementary roll #${suppId}: ${reason}`);
      await log(tx, suppId, "held", who.name, `${line.epid} held from roll #${roll.id}: ${reason}`);
    });
    res.json({ id: roll.id, supplementaryId: suppId });
  }));

  // Attendance received after the main roll was finalised / passed (a Supplementary Attendance Report): its new names
  // (on no roll of the month) go to the department's draft supplementary roll, made when needed; it is passed and
  // released later in its own batch. Staff already on a roll (e.g. paid in batch 1) are never added again.
  app.post(`${base}/rolls/:id/add-late`, wrap(async (req, res) => {
    const got = await rollFor(req, res);
    if (!got) return;
    const { roll, who } = got;
    if (roll.kind !== "main") return res.status(409).json({ message: "Open the main roll of this fund to add the staff." });
    if (roll.status === "draft") return res.status(409).json({ message: "This roll is a draft: use Rebuild to take in the new attendance." });
    let suppId = 0, added: string[] = [];
    await db.transaction(async (tx) => {
      // one at a time per roll (a second click waits here and then finds nobody left to add)
      await tx.execute(sql`SELECT id FROM wage_rolls WHERE id = ${roll.id} FOR UPDATE`);
      const open = (await tx.execute(sql`
        SELECT id, rates FROM wage_rolls WHERE kind = 'supplementary' AND status = 'draft' AND department_id = ${roll.department_id}
          AND section = ${roll.section} AND COALESCE(fund_code, '') = ${String(roll.fund_code ?? "")}
          AND month = ${roll.month} AND year = ${roll.year} ORDER BY id LIMIT 1`)).rows[0] as any;
      const rates: RatesSnapshot = open?.rates?.wage ? open.rates : await ratesFor(Number(roll.month), Number(roll.year), roll.section);
      const { add } = await lateAttendance(roll, rates);
      if (!add.length) throw Object.assign(new Error("Nobody to add: every employee in the received attendance of this fund is already on a roll of the month."), { status: 400 });
      if (open) suppId = Number(open.id);
      else {
        const ins = await tx.execute(sql`
          INSERT INTO wage_rolls (department_id, section, month, year, kind, status, head_name, payment_code, fund_code, rates, created_by, hold_of)
          VALUES (${roll.department_id}, ${roll.section}, ${roll.month}, ${roll.year}, 'supplementary', 'draft', ${roll.head_name}, ${roll.payment_code},
            ${roll.fund_code}, ${JSON.stringify(rates)}::jsonb, ${who.name}, ${roll.id})
          RETURNING id`);
        suppId = Number((ins.rows[0] as any).id);
        await log(tx, suppId, "created", who.name, `supplementary roll for attendance received after roll #${roll.id} was ${roll.status}`);
      }
      const start = Number(((await tx.execute(sql`SELECT COALESCE(MAX(sno), 0) AS n FROM wage_roll_lines WHERE roll_id = ${suppId}`)).rows[0] as any).n);
      await insertLines(tx, suppId, add.map((l, i): LineRow => ({ ...l, sno: start + i + 1 })));
      await saveTotals(tx, suppId);
      added = add.map((l) => String(l.epid));
      await log(tx, suppId, "late_added", who.name, `${added.join(", ")}: attendance received after roll #${roll.id} was ${roll.status}`);
      await log(tx, roll.id, "late_added", who.name, `${added.join(", ")} added to the supplementary roll #${suppId} (attendance received later)`);
    }).catch((e: any) => {
      if (e?.status === 400) { res.status(400).json({ message: e.message }); return; }
      throw e;
    });
    if (res.headersSent) return;
    res.json({ id: roll.id, supplementaryId: suppId, added });
  }));

  // Put a held employee back in the main roll (both rolls draft); an empty supplementary roll is removed
  app.post(`${base}/rolls/:id/lines/:lineId/unhold`, wrap(async (req, res) => {
    const got = await rollFor(req, res);
    if (!got) return;
    const { roll, who } = got;
    if (roll.kind !== "supplementary") return res.status(409).json({ message: "Only a line of a supplementary roll can be moved back." });
    if (roll.status !== "draft") return res.status(409).json({ message: "Only a draft roll can be changed. Reopen it first." });
    const line = (await db.execute(sql`SELECT * FROM wage_roll_lines WHERE id = ${int(req.params.lineId)} AND roll_id = ${roll.id}`)).rows[0] as any;
    if (!line) return res.status(404).json({ message: "Line not found" });
    const main = (await db.execute(sql`
      SELECT id, status, rates FROM wage_rolls WHERE kind = 'main' AND department_id = ${roll.department_id} AND section = ${roll.section}
        AND COALESCE(fund_code, '') = ${String(roll.fund_code ?? "")} AND month = ${roll.month} AND year = ${roll.year}`)).rows[0] as any;
    if (!main) return res.status(404).json({ message: "The main roll of this fund and month is not there." });
    if (main.status !== "draft") return res.status(409).json({ message: `The main roll is ${main.status}; pay this employee in the supplementary roll (or reopen the main roll first).` });
    let removed = false;
    await db.transaction(async (tx) => {
      const sno = Number(((await tx.execute(sql`SELECT COALESCE(MAX(sno), 0) + 1 AS n FROM wage_roll_lines WHERE roll_id = ${main.id}`)).rows[0] as any).n);
      await tx.execute(sql`UPDATE wage_roll_lines SET roll_id = ${main.id}, sno = ${sno} WHERE id = ${line.id}`);
      await stampRoll(tx, Number(main.id), main.rates?.stamp ?? null);
      await log(tx, Number(main.id), "unheld", who.name, `${line.epid} back from the supplementary roll #${roll.id}`);
      const left = Number(((await tx.execute(sql`SELECT COUNT(*)::int AS n FROM wage_roll_lines WHERE roll_id = ${roll.id}`)).rows[0] as any).n);
      if (left === 0) {
        await tx.execute(sql`DELETE FROM wage_rolls WHERE id = ${roll.id}`);
        await log(tx, roll.id, "deleted", who.name, "no employee left (moved back to the main roll)");
        removed = true;
      } else {
        await saveTotals(tx, roll.id);
        await log(tx, roll.id, "unheld", who.name, `${line.epid} moved back to the main roll #${main.id}`);
      }
    });
    res.json({ id: roll.id, mainId: Number(main.id), removed });
  }));

  // Revenue stamp switch of the section (₹1 on a payment above ₹5,000). Applied at once to the month's rolls whose
  // pay slips are not released (draft, finalised and passed — the page number stays; logged); released rolls never change.
  // New and rebuilt rolls follow the switch.
  app.put(`${base}/revenue-stamp`, wrap(async (req, res) => {
    const who = await actor(req, res, req.body?.section);
    if (!who || !adminOnly(who, res, "The revenue stamp switch")) return;
    const on = req.body?.on === true;
    const month = int(req.body?.month), year = int(req.body?.year);
    if (!validMonth(month, year)) return res.status(400).json({ message: "Choose a month" });
    const all = await stampSwitches();
    all[who.section] = { on, by: who.name, at: new Date().toISOString() };
    await writeSetting("wage_revenue_stamp", all);
    const rolls = (await db.execute(sql`
      SELECT id, rates FROM wage_rolls WHERE section = ${who.section} AND month = ${month} AND year = ${year} AND released_at IS NULL
      ORDER BY id`)).rows as any[];
    let changedLines = 0, changedRolls = 0;
    for (const r of rolls) {
      await db.transaction(async (tx) => {
        const n = await stampRoll(tx, Number(r.id), on ? REVENUE_STAMP : null);
        if (n) {
          changedLines += n; changedRolls++;
          await log(tx, Number(r.id), "revenue_stamp", who.name, `Revenue stamp ₹${REVENUE_STAMP.amount} (payment above ₹${REVENUE_STAMP.above}) switched ${on ? "on" : "off"}: ${n} employee(s)`);
        }
      });
    }
    console.log(`[WagePayroll] revenue stamp ${on ? "on" : "off"} for ${who.section} by ${who.name}: ${changedRolls} roll(s), ${changedLines} line(s) of ${month}/${year}`);
    res.json({ on, rolls: changedRolls, lines: changedLines });
  }));

  // Head / code on the roll (draft only)
  app.patch(`${base}/rolls/:id`, wrap(async (req, res) => {
    const got = await rollFor(req, res);
    if (!got) return;
    const { roll, who } = got;
    if (roll.status !== "draft") return res.status(409).json({ message: "Only a draft roll can be changed." });
    const headName = String(req.body?.headName ?? roll.head_name ?? "").replace(/\s+/g, " ").trim().slice(0, 150);
    const paymentCode = String(req.body?.paymentCode ?? roll.payment_code ?? "").replace(/\s+/g, "").toUpperCase().slice(0, 20);
    await db.transaction(async (tx) => {
      await tx.execute(sql`UPDATE wage_rolls SET head_name = ${headName || null}, payment_code = ${paymentCode || null} WHERE id = ${roll.id}`);
      await log(tx, roll.id, "head", who.name, `${headName} / ${paymentCode}`);
    });
    res.json({ headName, paymentCode });
  }));

  // Rebuild a draft from the current attendance, employee records (rate, EPF / ESI / MAS, UAN, bank), fund and rates.
  // Days changed by hand with a reason are kept for employees still in the attendance.
  async function rebuildDraft(roll: any, by: string) {
    const rates = await ratesFor(roll.month, roll.year, roll.section);
    let built = await buildLines(roll.department_id, roll.section, String(roll.fund_code || ""), roll.month, roll.year, rates);
    if (roll.kind === "supplementary") {
      // only the staff held in this roll (their attendance, rate and records as they are now)
      const own = new Set(((await db.execute(sql`SELECT employee_id FROM wage_roll_lines WHERE roll_id = ${roll.id}`)).rows as any[]).map((x) => Number(x.employee_id)));
      built = built.filter((l) => own.has(Number(l.employee_id)));
    } else {
      const held = await heldIds(roll.section, roll.month, roll.year);
      built = built.filter((l) => !held.has(Number(l.employee_id)));
    }
    built = built.map((l, i): LineRow => ({ ...l, sno: i + 1 }));
    if (!built.length) throw Object.assign(new Error("No received attendance for this roll now (report cancelled or moved?), so the roll is left as it was."), { status: 400 });
    const old = new Map(((await db.execute(sql`
      SELECT employee_id, days, attendance_days, adjust_reason, other_ded, other_ded_note, other_ded_head_id FROM wage_roll_lines WHERE roll_id = ${roll.id}`)).rows as any[])
      .map((l) => [Number(l.employee_id), l]));
    let kept = 0;
    const lines = built.map((b) => {
      const o = old.get(Number(b.employee_id));
      // an other deduction (recovery) entered on the roll stays with the employee
      const l = o && Number(o.other_ded) > 0 ? computeLine({ ...b, other_ded: Number(o.other_ded), other_ded_note: o.other_ded_note, other_ded_head_id: o.other_ded_head_id ?? null }, rates) : b;
      const reason = String(o?.adjust_reason || "").trim();
      // a manual change of days: keep it while the attendance days are still what they were when it was made
      if (o && reason && Number(o.days) !== Number(o.attendance_days) && Number(o.attendance_days) === Number(l.attendance_days)) {
        kept++;
        return computeLine({ ...l, days: Number(o.days), adjust_reason: reason }, rates);
      }
      return l;
    });
    const before = Number(((await db.execute(sql`SELECT COALESCE((totals->>'net')::numeric, 0) AS n FROM wage_rolls WHERE id = ${roll.id}`)).rows[0] as any)?.n) || 0;
    // the fund's current head name / code follow a rebuild
    const fund = roll.fund_code ? (await fundsOfDepartment(roll.department_id)).find((f) => f.paymentCode === roll.fund_code) ?? await fundByCode(String(roll.fund_code)) : null;
    await db.transaction(async (tx) => {
      if (fund) await tx.execute(sql`UPDATE wage_rolls SET head_name = ${fund.headName}, payment_code = ${fund.paymentCode} WHERE id = ${roll.id}`);
      await tx.execute(sql`DELETE FROM wage_roll_lines WHERE roll_id = ${roll.id}`);
      await tx.execute(sql`UPDATE wage_rolls SET rates = ${JSON.stringify(rates)}::jsonb WHERE id = ${roll.id}`);
      await insertLines(tx, roll.id, lines);
      await saveTotals(tx, roll.id);
      await log(tx, roll.id, "rebuilt", by, `${lines.length} employee(s)${kept ? `, ${kept} manual day change(s) kept` : ""}`);
      if (roll.kind !== "supplementary") await takeFromOtherDrafts(tx, roll, lines.map((l) => Number(l.employee_id)), by);
    });
    const after = Number(((await db.execute(sql`SELECT COALESCE((totals->>'net')::numeric, 0) AS n FROM wage_rolls WHERE id = ${roll.id}`)).rows[0] as any)?.n) || 0;
    return { employees: lines.length, before: old.size, kept, netBefore: before, netAfter: after };
  }

  app.post(`${base}/rolls/:id/rebuild`, wrap(async (req, res) => {
    const got = await rollFor(req, res);
    if (!got) return;
    const { roll, who } = got;
    if (roll.status !== "draft") return res.status(409).json({ message: "Only a draft roll can be rebuilt." });
    try {
      const r = await rebuildDraft(roll, who.name);
      res.json({ id: roll.id, ...r });
    } catch (e: any) {
      if (e?.status === 400) return res.status(400).json({ message: e.message });
      throw e;
    }
  }));

  // What changed after a roll was finalised / passed: the roll compared with what a rebuild would give now
  // (attendance, rate, EPF / ESI / MAS in the employee record, bank details). Read only.
  app.get(`${base}/changes`, wrap(async (req, res) => {
    const who = await actor(req, res, req.query.section);
    if (!who) return;
    const month = int(req.query.month), year = int(req.query.year);
    if (!validMonth(month, year)) return res.status(400).json({ message: "Choose a month" });
    const rolls = (await db.execute(sql`
      SELECT * FROM wage_rolls w WHERE section = ${who.section} AND month = ${month} AND year = ${year}
        AND kind = 'main' AND status IN ('finalised', 'passed') ${deptCond(who.depts, "w")} ORDER BY id`)).rows as any[];
    if (!rolls.length) return res.json({ rolls: [] });
    // employees on any roll of the month (a new name in the attendance may already be paid on another roll)
    const onAnyRoll = new Set(((await db.execute(sql`
      SELECT DISTINCT l.employee_id FROM wage_roll_lines l JOIN wage_rolls w ON w.id = l.roll_id
      WHERE w.section = ${who.section} AND w.month = ${month} AND w.year = ${year}`)).rows as any[]).map((r) => Number(r.employee_id)));
    const rates = await ratesFor(month, year, who.section);
    const held = await heldIds(who.section, month, year);
    const norm = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim().toUpperCase();
    const inrText = (v: unknown) => `₹${(Math.round((Number(v) || 0) * 100) / 100).toLocaleString("en-IN")}`;
    const rateText = (l: any) => Number(l.monthly_fixed) > 0 ? `${inrText(l.monthly_fixed)} p.m.` : `${inrText((Number(l.basic) || 0) + (Number(l.vda) || 0))}/day`;
    const out: any[] = [];
    for (const roll of rolls) {
      const now = (await buildLines(roll.department_id, roll.section, String(roll.fund_code || ""), month, year, rates))
        .filter((l) => !held.has(Number(l.employee_id)));
      const nowBy = new Map(now.map((l) => [Number(l.employee_id), l]));
      const old = (await db.execute(sql`SELECT * FROM wage_roll_lines WHERE roll_id = ${roll.id} ORDER BY sno`)).rows as any[];
      // newStaff: in the received attendance but on no roll of the month (attendance came later): goes to a supplementary roll
      const items: Array<{ epid: string; name: string; what: string[]; newStaff?: boolean }> = [];
      for (const o of old) {
        const n = nowBy.get(Number(o.employee_id));
        if (!n) { items.push({ epid: o.epid, name: o.name, what: ["no longer in this fund's received attendance (attendance removed, or Payment Code / section changed)"] }); continue; }
        const what: string[] = [];
        const was = o.attendance_days ?? o.days; // older lines may not carry the attendance days
        if (Number(was) !== Number(n.attendance_days)) what.push(`attendance days ${was} → ${n.attendance_days}`);
        if (rateText(o) !== rateText(n)) what.push(`rate ${rateText(o)} → ${rateText(n)}`);
        for (const [k, label] of [["epf_on", "EPF"], ["esi_on", "ESI"], ["mas_on", "MAS"]] as const)
          if (!!o[k] !== !!(n as any)[k]) what.push(`${label}: ${o[k] ? "on" : "off"} in the roll, ${(n as any)[k] ? "on" : "off"} in the employee record`);
        for (const [k, label] of [["bank_account", "account no."], ["bank_name", "bank"], ["bank_branch", "branch"], ["ifsc", "IFSC"]] as const)
          if (norm(o[k]) !== norm((n as any)[k])) what.push(`${label} ${o[k] || "—"} → ${(n as any)[k] || "—"}`);
        if (what.length) items.push({ epid: o.epid, name: o.name, what });
      }
      const oldIds = new Set(old.map((o) => Number(o.employee_id)));
      for (const n of now) if (!oldIds.has(Number(n.employee_id)) && !onAnyRoll.has(Number(n.employee_id)))
        items.push({ epid: n.epid, name: n.name, what: [`in the received attendance (${n.attendance_days} days) but on no roll of the month: open the roll and add to the supplementary roll`], newStaff: true });
      if (items.length) out.push({ rollId: Number(roll.id), status: roll.status, items });
    }
    res.json({ rolls: out });
  }));

  // Rebuild every draft roll of the section and month in one go (finalised / passed rolls are not touched)
  app.post(`${base}/rebuild-drafts`, wrap(async (req, res) => {
    const who = await actor(req, res, req.body?.section);
    if (!who) return;
    const month = int(req.body?.month), year = int(req.body?.year);
    if (!validMonth(month, year)) return res.status(400).json({ message: "Choose a month" });
    const drafts = (await db.execute(sql`
      SELECT * FROM wage_rolls WHERE section = ${who.section} AND month = ${month} AND year = ${year}
        AND status = 'draft' ORDER BY (kind = 'main') DESC, id`)).rows as any[];
    const out: any[] = [];
    for (const roll of drafts.filter((r) => mayDept(who, r.department_id))) {
      try { out.push({ id: Number(roll.id), code: roll.payment_code || roll.fund_code || "", ...(await rebuildDraft(roll, who.name)) }); }
      catch (e: any) { out.push({ id: Number(roll.id), code: roll.payment_code || roll.fund_code || "", error: String(e?.message || e) }); }
    }
    res.json({ rolls: out });
  }));

  // Finalise (draft → finalised): no blocking checks, head + code present
  app.post(`${base}/rolls/:id/finalise`, wrap(async (req, res) => {
    const got = await rollFor(req, res);
    if (!got) return;
    const { roll, who } = got;
    if (roll.status !== "draft") return res.status(409).json({ message: "Only a draft roll can be finalised." });
    if (!roll.head_name || !roll.payment_code) return res.status(400).json({ message: "Enter the payment head and payment code first." });
    const lines = (await db.execute(sql`SELECT l.*, ${LINE_IDS} FROM wage_roll_lines l ${LINE_IDS_JOIN} WHERE l.roll_id = ${roll.id}`)).rows as any[];
    if (!lines.length) return res.status(400).json({ message: "The roll has no employees." });
    const dup = await alsoInOtherRolls(roll);
    const off = await inactiveInRoll(roll);
    const bad = lines.filter((l) => dup.has(Number(l.employee_id)) || off.get(Number(l.employee_id))?.block || lineWarnings(l, roll.month, roll.year, roll.rates).some((w) => w.block));
    if (bad.length) return res.status(400).json({ message: `Fix the marked rows first: ${bad.map((l) => l.epid).join(", ")}` });
    await db.transaction(async (tx) => {
      await tx.execute(sql`UPDATE wage_rolls SET status = 'finalised', finalised_by = ${who.name}, finalised_at = NOW() WHERE id = ${roll.id} AND status = 'draft'`);
      await log(tx, roll.id, "finalised", who.name);
    });
    res.json({ id: roll.id, status: "finalised" });
  }));

  // Reopen with a reason: finalised → draft; passed → draft too, while the month's pay slips are not released
  // (the page number and date stay, to be confirmed when it is passed again)
  app.post(`${base}/rolls/:id/reopen`, wrap(async (req, res) => {
    const got = await rollFor(req, res);
    if (!got) return;
    const { roll, who } = got;
    if (roll.status !== "finalised" && roll.status !== "passed") return res.status(409).json({ message: "Only a finalised or passed roll can be reopened." });
    if (roll.status === "passed" && !adminOnly(who, res, "Reopening a passed roll")) return;
    if (roll.status === "passed" && roll.released_at) {
      return res.status(409).json({ message: `The pay slips of this roll are released (batch ${roll.pay_batch ?? 1}). Withdraw that batch first (Payroll → Cheques & pay slip release), then reopen.` });
    }
    const reason = String(req.body?.reason ?? "").trim().slice(0, 200);
    if (!reason) return res.status(400).json({ message: "Give the reason for reopening." });
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        UPDATE wage_rolls SET status = 'draft', finalised_by = NULL, finalised_at = NULL, passed_by = NULL, passed_at = NULL
        WHERE id = ${roll.id} AND status = ${roll.status}`);
      await log(tx, roll.id, "reopened", who.name, roll.status === "passed" ? `from passed (Page ${roll.page_no || "-"}): ${reason}` : reason);
    });
    res.json({ id: roll.id, status: "draft" });
  }));

  // Correct the page number / date of passing of a passed roll (logged)
  app.patch(`${base}/rolls/:id/pass`, wrap(async (req, res) => {
    const got = await rollFor(req, res);
    if (!got) return;
    const { roll, who } = got;
    if (!adminOnly(who, res, "Correcting the page number")) return;
    if (roll.status !== "passed") return res.status(409).json({ message: "Only a passed roll has a page number." });
    const pageNo = String(req.body?.pageNo ?? "").trim().slice(0, 30);
    const passedOn = String(req.body?.passedOn ?? "").trim();
    if (!pageNo) return res.status(400).json({ message: "Enter the page number." });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(passedOn)) return res.status(400).json({ message: "Enter the date of passing." });
    const oldDate = String(((await db.execute(sql`SELECT passed_on::text AS d FROM wage_rolls WHERE id = ${roll.id}`)).rows[0] as any)?.d ?? "");
    if (pageNo === String(roll.page_no ?? "") && passedOn === oldDate) return res.json({ id: roll.id, pageNo, passedOn });
    await db.transaction(async (tx) => {
      await tx.execute(sql`UPDATE wage_rolls SET page_no = ${pageNo}, passed_on = ${passedOn} WHERE id = ${roll.id} AND status = 'passed'`);
      await log(tx, roll.id, "pass_corrected", who.name, `Page ${roll.page_no || "-"} → ${pageNo}, ${oldDate || "-"} → ${passedOn}`);
    });
    res.json({ id: roll.id, pageNo, passedOn });
  }));

  // Passed for payment (finalised → passed): page number + date. Final.
  app.post(`${base}/rolls/:id/pass`, wrap(async (req, res) => {
    const got = await rollFor(req, res);
    if (!got) return;
    const { roll, who } = got;
    if (!adminOnly(who, res, "Passing a roll")) return;
    if (roll.status !== "finalised") return res.status(409).json({ message: "Finalise the roll before passing it." });
    const pageNo = String(req.body?.pageNo ?? "").trim().slice(0, 30);
    const passedOn = String(req.body?.passedOn ?? "").trim();
    if (!pageNo) return res.status(400).json({ message: "Enter the page number." });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(passedOn)) return res.status(400).json({ message: "Enter the date of passing." });
    // Attendance entered from paper: its scanned copy must be on record before payment
    const noScan = (await db.execute(sql`
      SELECT 1 FROM attendance_reports WHERE department_id = ${roll.department_id} AND month = ${roll.month} AND year = ${roll.year}
        AND entry_source = 'paper' AND entered_section = ${roll.section} AND status <> 'cancelled'
        AND COALESCE(file_url, '') = '' LIMIT 1`)).rows[0];
    if (noScan) return res.status(409).json({ message: "Upload the scanned copy of this department's paper attendance before passing the roll." });
    // An employee disabled after the roll was finalised: reopen and fix before payment
    const offNow = [...(await inactiveInRoll(roll)).entries()].filter(([, w]) => w.block).map(([id]) => id);
    if (offNow.length) {
      const ep = (await db.execute(sql`SELECT epid FROM wage_roll_lines WHERE roll_id = ${roll.id} AND employee_id IN (${sql.join(offNow.map((i) => sql`${i}`), sql`, `)})`)).rows.map((x: any) => x.epid);
      return res.status(409).json({ message: `These employees are disabled: ${ep.join(", ")}. Reopen the roll, fix them, then finalise and pass again.` });
    }
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        UPDATE wage_rolls SET status = 'passed', page_no = ${pageNo}, passed_on = ${passedOn}, passed_by = ${who.name}, passed_at = NOW()
        WHERE id = ${roll.id} AND status = 'finalised'`);
      await log(tx, roll.id, "passed", who.name, `Page ${pageNo}, ${passedOn}`);
    });
    res.json({ id: roll.id, status: "passed" });
  }));

  // ── Prints ────────────────────────────────────────────────────────────────
  // Muster Roll (prescribed format) — any status; a draft prints with a DRAFT watermark
  app.get(`${base}/rolls/:id/muster.pdf`, wrap(async (req, res) => {
    const got = await rollFor(req, res);
    if (!got) return;
    const { roll } = got;
    const lines = (await db.execute(sql`SELECT l.*, ${LINE_IDS}, ${REC_HEAD} FROM wage_roll_lines l ${LINE_IDS_JOIN} WHERE l.roll_id = ${roll.id} ORDER BY l.sno, l.id`)).rows as any[];
    const bytes = await buildMusterRollPdf({
      departmentName: roll.department_name || "", sectionLabel: sectionLabel(roll.section),
      month: roll.month, year: roll.year, headName: roll.head_name || "", paymentCode: roll.payment_code || "",
      status: roll.status, pageNo: roll.page_no, passedOn: roll.passed_on ? isoDate(roll.passed_on) : null,
      printedAt: nowIst(), totals: { ...totalsOf(lines) } as any, supplementary: roll.kind === "supplementary",
    }, lines.map((l) => ({
      sno: l.sno, epid: l.epid, name: l.name, designation: l.designation, basic: Number(l.basic), vda: Number(l.vda),
      monthlyFixed: l.monthly_fixed == null ? null : Number(l.monthly_fixed),
      days: Number(l.days), gross: l.gross, epf: l.epf, esi: l.esi, mas: l.mas, revStamp: Number(l.rev_stamp) || 0, otherDed: Number(l.other_ded) || 0, otherDedNote: recoveryLabel(l) || null, net: l.net,
      erEpf: Number(l.er_epf_total) || 0, erEsi: Number(l.er_esi) || 0,
    })));
    sendPdf(res, bytes, `muster-roll-${roll.payment_code || roll.id}-${roll.year}-${String(roll.month).padStart(2, "0")}.pdf`, req.query.download === "1");
  }));

  // Wage slips of a roll (all lines, one page each), or one line
  app.get(`${base}/rolls/:id/slips.pdf`, wrap(async (req, res) => {
    const got = await rollFor(req, res);
    if (!got) return;
    const { roll } = got;
    const ids = (await db.execute(sql`SELECT id FROM wage_roll_lines WHERE roll_id = ${roll.id} ORDER BY sno, id`)).rows as any[];
    const onlyLine = req.query.line ? int(req.query.line) : null;
    const lineIds = onlyLine ? ids.map((r) => Number(r.id)).filter((i) => i === onlyLine) : ids.map((r) => Number(r.id));
    if (!lineIds.length) return res.status(404).json({ message: "No pay slips in this roll." });
    const merged = await PDFDocument.create();
    for (const lid of lineIds) {
      const slip = await slipOfLine(lid);
      if (!slip) continue;
      const one = await PDFDocument.load(await buildWageSlipPdf(slip));
      for (const p of await merged.copyPages(one, one.getPageIndices())) merged.addPage(p);
    }
    sendPdf(res, await merged.save(), `wage-slips-${roll.payment_code || roll.id}-${roll.year}-${String(roll.month).padStart(2, "0")}.pdf`, req.query.download === "1");
  }));

  // ── Payment batches ───────────────────────────────────────────────────────
  // The passed rolls released together form a batch (1, 2, ...). Rolls passed after a release wait in the next
  // batch, with their own cheques, files and release — so late departments and held staff are paid the same month.
  type BatchSel = { kind: "all" } | { kind: "released"; no: number } | { kind: "pending"; no: number };
  const batchCode = (n: number) => (n > 1 ? `#${n}` : ""); // wage_cheques.payment_code of a batch's branch cheques
  /** Key of the bank account a fund is paid from ("" = AMU Deposit account); same rule as chequeJoinSql */
  const accountKey = (paidFrom: unknown) => String(paidFrom ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 20);
  /** wage_cheques.payment_code of a cheque: batch ('' / '#2') + paying account ('@DEVFUND'; none = AMU Deposit) */
  const chequeCode = (batch: number, account: string) => batchCode(batch) + (account ? `@${account}` : "");
  const batchesOf = async (section: FundSection, month: number, year: number) => {
    const rows = (await db.execute(sql`
      SELECT pay_batch, MIN(released_at)::text AS released_at, MIN(released_by) AS released_by, COUNT(*)::int AS rolls
      FROM wage_rolls WHERE section = ${section} AND month = ${month} AND year = ${year} AND status = 'passed'
      GROUP BY pay_batch ORDER BY pay_batch NULLS LAST`)).rows as any[];
    const released = rows.filter((r) => r.pay_batch != null)
      .map((r) => ({ no: Number(r.pay_batch), releasedAt: r.released_at, releasedBy: r.released_by, rolls: Number(r.rolls) }));
    const next = released.reduce((m, b) => Math.max(m, b.no), 0) + 1;
    const pendingRolls = Number(rows.find((r) => r.pay_batch == null)?.rolls || 0);
    return { released, next, pendingRolls };
  };
  /** ?batch= / body.batch: "all" (or nothing) = the whole month; a number = that batch (the next one = not released yet) */
  const batchSel = async (section: FundSection, month: number, year: number, v: unknown): Promise<BatchSel> => {
    const n = int(v);
    if (!Number.isInteger(n) || n < 1) return { kind: "all" };
    const b = await batchesOf(section, month, year);
    if (b.released.some((x) => x.no === n)) return { kind: "released", no: n };
    return { kind: "pending", no: b.next };
  };
  /** The batch shown first: the one waiting for release, else the last released */
  const defaultBatch = async (section: FundSection, month: number, year: number): Promise<BatchSel> => {
    const b = await batchesOf(section, month, year);
    if (b.pendingRolls > 0 || !b.released.length) return { kind: "pending", no: b.next };
    return { kind: "released", no: b.released[b.released.length - 1].no };
  };

  // ── Monthly section files (passed rolls of the month, or of one batch) ────
  // depts: only these departments (a dealing assistant's department-wise files); null = the whole section
  const monthLines = async (section: FundSection, month: number, year: number, sel: BatchSel = { kind: "all" }, depts: Set<number> | null = null) => {
    const next = (await batchesOf(section, month, year)).next;
    const cond = sql`${sel.kind === "released" ? sql`AND w.pay_batch = ${sel.no}` : sel.kind === "pending" ? sql`AND w.pay_batch IS NULL` : sql``} ${deptCond(depts, "w")}`;
    return ((await db.execute(sql`
      SELECT l.*, COALESCE(l.bank_branch, e.bank_branch) AS bank_branch, e.father_name, ${LINE_IDS}, ${REC_HEAD},
             w.head_name, w.payment_code, w.status, w.page_no, w.kind AS roll_kind, COALESCE(w.pay_batch, ${next}) AS batch_no,
             d.name AS department_name, COALESCE(NULLIF(TRIM(rf.paid_from), ''), '') AS paid_from
      FROM wage_roll_lines l
      JOIN wage_rolls w ON w.id = l.roll_id
      LEFT JOIN revolving_funds rf ON UPPER(rf.payment_code) = UPPER(w.payment_code)
      LEFT JOIN departments d ON d.id = w.department_id
      LEFT JOIN employees e ON e.id = l.employee_id
      ${LINE_IDS_JOIN}
      WHERE w.section = ${section} AND w.month = ${month} AND w.year = ${year} AND w.status = 'passed' ${cond}
      ORDER BY d.name, l.sno, l.id`)).rows as any[]);
  };

  type FundPart = { paymentCode: string; headName: string; accounts: number; amount: number };
  type ChequeGroup = {
    bankName: string; branch: string; ifsc: string; key: string; lines: any[]; total: number; funds: FundPart[];
    missingBank: boolean; chequeNo: string | null; chequeDate: string | null; chequeBy: string | null; chequeAt: string | null;
    batch: number; chequeAmount: number | null; // the amount when the cheque was entered
    paidFrom: string; account: string;          // the bank account the cheque is drawn on ("" = AMU Deposit account)
  };
  /**
   * Passed lines grouped per bank + branch name (IFSC only when no branch name): ONE cheque each, paid from the
   * AMU Deposit account — the fund (Payment Code) is only a cash-book entry (see `funds`).
   * Employees without account / branch form one "bank details missing" group (no cheque).
   */
  const byBranch = async (section: FundSection, month: number, year: number, lines: any[]): Promise<ChequeGroup[]> => {
    const cheques = (await db.execute(sql`
      SELECT payment_code, ifsc, cheque_no, cheque_date::text AS cheque_date, updated_by, updated_at::text AS updated_at, amount
      FROM wage_cheques WHERE section = ${section} AND month = ${month} AND year = ${year}`)).rows as any[];
    const groups = new Map<string, ChequeGroup>();
    for (const l of lines) {
      const pc = String(l.payment_code || "").trim().toUpperCase();
      const ifsc = String(l.ifsc || "").trim().toUpperCase();
      const bk = branchKeyOf(l);
      const ok = !!bk && !!String(l.bank_account || "").trim();
      const batch = Number(l.batch_no) || 1;
      const account = accountKey(l.paid_from);
      const key = `${batch}|${account}|${ok ? bk : "~missing"}`;
      const g = groups.get(key) || {
        bankName: ok ? String(l.bank_name || "").trim() : "", branch: ok ? String(l.bank_branch || "").trim() : "",
        ifsc: ok ? ifsc : "", key: ok ? bk : "", lines: [], total: 0, funds: [], missingBank: !ok,
        chequeNo: null, chequeDate: null, chequeBy: null, chequeAt: null, batch, chequeAmount: null,
        paidFrom: String(l.paid_from || "").trim(), account,
      };
      if (ok && !g.branch && l.bank_branch) g.branch = String(l.bank_branch).trim();
      if (ok && !g.bankName && l.bank_name) g.bankName = String(l.bank_name).trim();
      if (ok && !g.ifsc && ifsc) g.ifsc = ifsc;
      g.lines.push(l);
      g.total += Number(l.net);
      let f = g.funds.find((x) => x.paymentCode === pc);
      if (!f) { f = { paymentCode: pc, headName: String(l.head_name || "").trim(), accounts: 0, amount: 0 }; g.funds.push(f); }
      f.accounts += 1; f.amount += Number(l.net);
      groups.set(key, g);
    }
    for (const g of groups.values()) {
      g.funds.sort((x, y) => x.paymentCode.localeCompare(y.paymentCode));
      if (g.missingBank) continue;
      const keys = new Set([g.key, g.ifsc].filter(Boolean));
      const code = chequeCode(g.batch, g.account);
      // the branch cheque of the batch; else (batch 1, saved before one cheque per branch) the per-fund cheques when they are one and the same
      let c = cheques.find((x) => x.payment_code === code && x.ifsc === g.key) ?? cheques.find((x) => x.payment_code === code && keys.has(x.ifsc));
      if (!c && g.batch === 1 && !g.account) {
        const old = g.funds.map((f) => cheques.find((x) => x.payment_code === f.paymentCode && x.ifsc === g.key)
          ?? cheques.find((x) => x.payment_code === f.paymentCode && keys.has(x.ifsc)));
        if (old.every(Boolean) && new Set(old.map((x) => `${x.cheque_no}|${x.cheque_date}`)).size === 1) c = old[0];
      }
      if (c) {
        g.chequeNo = c.cheque_no; g.chequeDate = c.cheque_date; g.chequeBy = c.updated_by; g.chequeAt = c.updated_at;
        g.chequeAmount = c.amount == null ? null : Number(c.amount);
      }
    }
    return [...groups.values()].sort((x, y) => x.batch - y.batch || x.account.localeCompare(y.account) ||
      Number(x.missingBank) - Number(y.missingBank) || `${x.bankName} ${x.branch}`.localeCompare(`${y.bankName} ${y.branch}`));
  };
  // " — batch 2" when the file holds more than one batch
  const batchTag = (groups: ChequeGroup[]) => {
    const multi = new Set(groups.map((g) => g.batch)).size > 1;
    return (g: ChequeGroup) => (multi ? ` - batch ${g.batch}` : "");
  };
  const branchLabel = (g: { bankName: string; branch: string; ifsc: string; missingBank: boolean; paidFrom?: string }) =>
    (g.missingBank ? "Bank details missing" : [g.bankName, g.branch].filter(Boolean).join(", ") + (g.ifsc ? ` (${g.ifsc})` : ""))
    + (g.paidFrom ? ` — from ${g.paidFrom}` : "");
  const byName = (lines: any[]) => [...lines].sort((x, y) => String(x.name).localeCompare(String(y.name)) || String(x.epid).localeCompare(String(y.epid)));
  /** Excel sheet name: none of \ / ? * [ ] :, at most 31 */
  const sheetSafe = (t: string) => t.replace(/[\/?*[\]:]/g, " ").replace(/\s+/g, " ").trim().slice(0, 31) || "Sheet";
  /** The bank-branch group (cheque) of every line */
  const chequeOfLine = (groups: ChequeGroup[]) => {
    const m = new Map<any, ChequeGroup>();
    for (const g of groups) for (const l of g.lines) m.set(l, g);
    return (l: any) => m.get(l);
  };

  /** Release state of a section's month (pay slips visible to employees) */
  const releaseOf = async (section: FundSection, month: number, year: number) => {
    const r = (await db.execute(sql`SELECT released_at::text AS released_at, released_by FROM wage_slip_release
      WHERE section = ${section} AND month = ${month} AND year = ${year}`)).rows[0] as any;
    return r ? { released: true, releasedAt: r.released_at, releasedBy: r.released_by } : { released: false, releasedAt: null, releasedBy: null };
  };

  /**
   * Pay Register: every employee with all components (earnings, deductions, net, employer's
   * share), a Total row, and a summary per fund (Payment Code).
   */
  const registerSheets = (lines: any[]): [string, Record<string, unknown>[]][] => {
    const STATUS: Record<string, string> = { draft: "Draft", finalised: "Finalised", passed: "Passed" };
    const rows = lines.map((l, i) => {
      const days = Number(l.days) || 0;
      const fixed = Number(l.monthly_fixed) || 0;
      const basicAmt = fixed > 0 ? Number(l.gross) : Math.round(Number(l.basic) * days);
      return {
        "S.No.": i + 1, "Department": l.department_name, "Payment Code": l.payment_code || "", "Payment Head": l.head_name || "",
        "Roll status": STATUS[l.status] || l.status || "",
        "Emp ID": l.epid, "Name": l.name, "Designation": l.designation || "", "Category": l.category || "",
        "Monthly Fixed": fixed > 0 ? fixed : "",
        "Basic / day": Number(l.basic), "VDA / day": Number(l.vda), "Days": days,
        "Basic": basicAmt, "VDA": Number(l.gross) - basicAmt, "Gross Wages": Number(l.gross),
        "EPF (12%)": Number(l.epf), "ESI (0.75%)": Number(l.esi), "MAS": Number(l.mas), "Revenue Stamp": Number(l.rev_stamp) || 0,
        "Other Deduction": Number(l.other_ded) || 0, "Other Deduction For": recoveryLabel(l),
        "Total Deductions": Number(l.gross) - Number(l.net), "Net Payable": Number(l.net),
        "Employer EPS 8.33%": Number(l.er_eps), "Employer EPF 3.67%": Number(l.er_epf), "EDLI 0.5%": Number(l.er_edli),
        "EPF Admin 0.5%": Number(l.er_admin), "Employer EPF Total": Number(l.er_epf_total), "Employer ESI 3.25%": Number(l.er_esi),
        "Total Cost (Gross + Employer share)": Number(l.gross) + Number(l.er_epf_total) + Number(l.er_esi),
        "UAN": l.uan_no || "", "ESI No.": l.esi_no || "",
        "Bank": l.bank_name || "", "Branch": l.bank_branch || "", "A/c No.": l.bank_account || "", "IFSC": l.ifsc || "",
      };
    });
    const SUM = ["Days", "Basic", "VDA", "Gross Wages", "EPF (12%)", "ESI (0.75%)", "MAS", "Revenue Stamp", "Other Deduction", "Total Deductions", "Net Payable",
      "Employer EPS 8.33%", "Employer EPF 3.67%", "EDLI 0.5%", "EPF Admin 0.5%", "Employer EPF Total", "Employer ESI 3.25%",
      "Total Cost (Gross + Employer share)"];
    const total = (list: any[]) => Object.fromEntries(SUM.map((k) => [k, list.reduce((s, r) => s + (Number(r[k]) || 0), 0)]));
    const register = rows.length ? [...rows, { "Name": "TOTAL", ...total(rows) }] : [];
    const byFund = new Map<string, any[]>();
    for (const r of rows) {
      const k = `${r["Department"]}|${r["Payment Code"]}`;
      byFund.set(k, [...(byFund.get(k) || []), r]);
    }
    const summary = [...byFund.values()].map((list) => ({
      "Department": list[0]["Department"], "Payment Code": list[0]["Payment Code"], "Payment Head": list[0]["Payment Head"],
      "Roll status": list[0]["Roll status"], "Employees": list.length, ...total(list),
    }));
    if (summary.length) summary.push({ "Department": "TOTAL", "Employees": rows.length, ...total(rows) } as any);
    return [["Pay Register", register], ["Summary by fund", summary]];
  };

  // Pay Register of one roll (any status)
  app.get(`${base}/rolls/:id/register.xlsx`, wrap(async (req, res) => {
    const got = await rollFor(req, res);
    if (!got) return;
    const { roll } = got;
    const lines = (await db.execute(sql`
      SELECT l.*, ${roll.head_name} AS head_name, ${roll.payment_code} AS payment_code, ${roll.status} AS status,
             ${roll.department_name} AS department_name, ${LINE_IDS}, ${REC_HEAD}
      FROM wage_roll_lines l ${LINE_IDS_JOIN} WHERE l.roll_id = ${roll.id} ORDER BY l.sno, l.id`)).rows as any[];
    sendXlsx(res, registerSheets(lines), `pay-register-${roll.payment_code || roll.id}-${roll.year}-${String(roll.month).padStart(2, "0")}.xlsx`);
  }));

  const monthArgs = async (req: Request, res: Response) => {
    const who = await actor(req, res, req.query.section);
    if (!who) return null;
    const month = int(req.query.month), year = int(req.query.year);
    if (!validMonth(month, year)) { res.status(400).json({ message: "Choose a month" }); return null; }
    const sel = await batchSel(who.section, month, year, req.query.batch);
    const tag = `${sectionLabel(who.section).split(" ")[0].toLowerCase()}-${year}-${String(month).padStart(2, "0")}${sel.kind === "all" ? "" : `-batch${sel.no}`}`;
    return { who, month, year, sel, tag };
  };

  // What the files will contain, and what is missing (shown before downloading)
  app.get(`${base}/exports/summary`, wrap(async (req, res) => {
    const a = await monthArgs(req, res);
    if (!a) return;
    const lines = await monthLines(a.who.section, a.month, a.year, a.sel, a.who.depts);
    const rolls = await db.execute(sql`
      SELECT status, COUNT(*)::int AS n FROM wage_rolls w
      WHERE section = ${a.who.section} AND month = ${a.month} AND year = ${a.year} ${deptCond(a.who.depts, "w")} GROUP BY status`);
    const b = await batchesOf(a.who.section, a.month, a.year);
    res.json({
      rolls: Object.fromEntries((rolls.rows as any[]).map((r) => [r.status, r.n])),
      batch: a.sel.kind === "all" ? null : a.sel.no,
      batches: { released: b.released, next: b.next, pendingRolls: b.pendingRolls },
      employees: lines.length, totals: totalsOf(lines),
      epfMembers: lines.filter((l) => l.epf_on && l.epf > 0).length,
      esiMembers: lines.filter((l) => l.esi_on && l.esi > 0).length,
      missingUan: lines.filter((l) => l.epf_on && l.epf > 0 && !l.uan_no).map((l) => ({ epid: l.epid, name: l.name, rollId: Number(l.roll_id) })),
      missingEsiNo: lines.filter((l) => l.esi_on && l.esi > 0 && !l.esi_no).map((l) => ({ epid: l.epid, name: l.name, rollId: Number(l.roll_id) })),
      missingBank: lines.filter((l) => !l.bank_account || !branchKeyOf(l)).map((l) => ({ epid: l.epid, name: l.name, rollId: Number(l.roll_id) })),
      idsChanged: lines.filter((l) => { const c = idsChanged(l); return c.uan || c.esi; }).map((l) => {
        const c = idsChanged(l);
        return { epid: l.epid, name: l.name, rollId: Number(l.roll_id),
          note: [c.uan && `UAN ${l.roll_uan_no} → ${l.uan_no}`, c.esi && `ESI no. ${l.roll_esi_no} → ${l.esi_no}`].filter(Boolean).join(", ") };
      }),
    });
  }));

  // Bank payment sheet (net payable, bank-wise)
  app.get(`${base}/exports/bank.xlsx`, wrap(async (req, res) => {
    const a = await monthArgs(req, res);
    if (!a) return;
    const lines = await monthLines(a.who.section, a.month, a.year, a.sel);
    if (!lines.length) return res.status(404).json({ message: "No roll has been passed for payment this month." });
    const groups = await byBranch(a.who.section, a.month, a.year, lines);
    const row = (l: any, i: number) => ({
      "S.No.": i + 1, "Emp ID": l.epid, "Name": l.name, "Department": l.department_name, "Payment Code": l.payment_code,
      "Bank Name": l.bank_name || "", "Branch": l.bank_branch || "", "IFSC": l.ifsc || "", "Account No.": l.bank_account || "",
      "Net Payable (Rs.)": Number(l.net),
    });
    const withTotal = (rows: any[], total: number) => [...rows, { "Name": "TOTAL", "Net Payable (Rs.)": total }];
    // 1. one line per bank branch = one cheque; 2. one sheet per cheque; 3. everything
    const tagOf = batchTag(groups);
    const summary = groups.map((g, i) => ({
      "S.No.": i + 1, "Bank / Branch": branchLabel(g) + tagOf(g), "IFSC": g.ifsc,
      "Funds (Payment Codes)": g.funds.map((f) => f.paymentCode || "-").join(", "),
      "Accounts": g.lines.length, "Cheque amount (Rs.)": g.total,
      "Cheque No.": g.missingBank ? "— (bank details missing)" : g.chequeNo || "", "Cheque Date": g.chequeDate ? fmtDmy(g.chequeDate) : "",
    }));
    summary.push({ "Bank / Branch": "TOTAL", "Accounts": lines.length, "Cheque amount (Rs.)": lines.reduce((s, l) => s + Number(l.net), 0) } as any);
    const used = new Set<string>(["Branch summary", "All employees"]);
    const sheetName = (g: any) => {
      let n = sheetSafe((g.missingBank ? "Bank details missing" : `${g.bankName} ${g.branch || g.ifsc}`) + tagOf(g).replace(" - batch ", " B")).slice(0, 28);
      let k = 2; const base0 = n;
      while (used.has(n)) n = `${base0.slice(0, 27)} ${k++}`;
      used.add(n);
      return n;
    };
    sendXlsx(res, [
      ["Branch summary", summary],
      ...groups.map((g) => [sheetName(g), withTotal(g.lines.map(row), g.total)] as [string, Record<string, unknown>[]]),
      ["All employees", withTotal(lines.map(row), lines.reduce((s, l) => s + Number(l.net), 0))],
    ], `bank-payment-${a.tag}.xlsx`);
  }));

  // Bank Advice (PDF): one page set per bank branch, to attach with that branch's cheque
  app.get(`${base}/exports/bank-advice.pdf`, wrap(async (req, res) => {
    const a = await monthArgs(req, res);
    if (!a) return;
    const lines = await monthLines(a.who.section, a.month, a.year, a.sel);
    if (!lines.length) return res.status(404).json({ message: "No roll has been passed for payment this month." });
    const bytes = await buildBankAdvicePdf(
      { sectionLabel: sectionLabel(a.who.section), month: a.month, year: a.year, printedAt: nowIst() },
      (await byBranch(a.who.section, a.month, a.year, lines)).filter((g) => !g.missingBank).map((g) => ({
        bankName: g.bankName, branch: g.branch, ifsc: g.ifsc, total: g.total, paidFrom: g.paidFrom,
        chequeNo: g.chequeNo, chequeDate: g.chequeDate ? fmtDmy(g.chequeDate) : null,
        lines: byName(g.lines).map((l, i) => ({
          sno: i + 1, epid: l.epid, name: l.name, accountNo: String(l.bank_account || ""), net: Number(l.net),
        })),
      })),
    );
    sendPdf(res, bytes, `bank-advice-${a.tag}.pdf`, true);
  }));

  // Cash-Book (Accounts Section format): one row per employee and component (net pay and each deduction / employer share)
  // with the cheque or payment that paid it, then a summary per Payment Code
  app.get(`${base}/exports/cashbook.xlsx`, wrap(async (req, res) => {
    const a = await monthArgs(req, res);
    if (!a) return;
    const lines = await monthLines(a.who.section, a.month, a.year, a.sel, a.who.depts);
    if (!lines.length) return res.status(404).json({ message: "No roll has been passed for payment this month." });
    const groups = await byBranch(a.who.section, a.month, a.year, lines);
    const groupOf = new Map<any, ChequeGroup>();
    for (const g of groups) for (const l of g.lines) groupOf.set(l, g);
    const rem = await remLookup(a.who.section, a.month, a.year, lines);
    type Row = { code: string; head: string; chequeNo: string; chequeDate: string; branch: string; epid: string; name: string; dept: string; comp: string; order: number; amount: number };
    const out: Row[] = [];
    for (const l of lines) {
      const base0 = { code: String(l.payment_code || "").trim().toUpperCase() || "-", head: String(l.head_name || "").trim(),
        epid: String(l.epid || ""), name: String(l.name || ""), dept: String(l.department_name || "") };
      const g = groupOf.get(l);
      const net = Number(l.net) || 0;
      if (net) out.push({ ...base0, comp: "Net Pay", order: 0, amount: net,
        chequeNo: !g || g.missingBank ? "bank details missing" : g.chequeNo || "(not entered)",
        chequeDate: g && !g.missingBank && g.chequeDate ? fmtDmy(g.chequeDate) : "",
        branch: g && !g.missingBank ? [g.bankName, g.branch].filter(Boolean).join(", ") + (g.ifsc ? ` (${g.ifsc})` : "") : "" });
      const ded = (comp: string, order: number, amount: number, head: string) => {
        if (!amount) return;
        const it = rem(l, head);
        const no = it && it.refNo ? `${it.mode && it.mode !== "cheque" ? `${remModeLabel[it.mode] || it.mode} ` : ""}${it.refNo}${it.challanRef ? ` (${it.challanRef})` : ""}` : "(not entered)";
        out.push({ ...base0, comp, order, amount, chequeNo: no, chequeDate: it && it.refNo && it.refDate ? fmtDmy(it.refDate) : "", branch: "" });
      };
      ded("EPF (Employee)", 1, Number(l.epf) || 0, "EPF");
      ded("EPF (Employer)", 2, Number(l.er_epf_total) || 0, "EPF");
      ded("ESI (Employee)", 3, Number(l.esi) || 0, "ESI");
      ded("ESI (Employer)", 4, Number(l.er_esi) || 0, "ESI");
      ded("MAS", 5, Number(l.mas) || 0, "MAS");
      ded("Revenue Stamp", 6, Number(l.rev_stamp) || 0, "STAMP");
      ded(recoveryLabel(l).split(" - ")[0] || "Other Recovery", 7, Number(l.other_ded) || 0, recHeadOf(l));
    }
    out.sort((x, y) => x.code.localeCompare(y.code) || x.dept.localeCompare(y.dept) || x.name.localeCompare(y.name) || x.epid.localeCompare(y.epid) || x.order - y.order);
    const total = out.reduce((s, r) => s + r.amount, 0);
    const txt = (v: string) => ({ t: "s", v });
    const aoa: any[][] = [
      [`Cash-Book — ${sectionLabel(a.who.section)} — Wages for ${MONTH_NAMES[a.month - 1]} ${a.year}`],
      [],
      ["Payment Code", "Cheque No.", "Cheque Date", "Bank Branch Name", "EPID", "Name of Employee", "Name of Department", "Component", "Amount"],
      ...out.map((r) => [r.code, txt(r.chequeNo), r.chequeDate, r.branch, txt(r.epid), r.name, r.dept, r.comp, r.amount]),
      ["", "", "", "", "", "", "", "TOTAL", total],
      [],
      ["PAYMENT CODE SUMMARY"],
      ["Payment Code", "Cheque No.", "Cheque Date", "Bank Branch Name", "Employees", "Description", "", "Component", "Amount"],
    ];
    // per Payment Code: each component and cheque once, with the number of employees, then the code's total
    const codes = [...new Set(out.map((r) => r.code))];
    for (const code of codes) {
      const sum = new Map<string, Row & { emp: Set<string> }>();
      for (const r of out.filter((x) => x.code === code)) {
        const k = `${r.order}|${r.comp}|${r.chequeNo}|${r.chequeDate}|${r.branch}`;
        const s = sum.get(k) || { ...r, amount: 0, emp: new Set<string>() };
        s.amount += r.amount; s.emp.add(r.epid);
        sum.set(k, s);
      }
      const list = [...sum.values()].sort((x, y) => x.order - y.order || x.comp.localeCompare(y.comp) || x.chequeNo.localeCompare(y.chequeNo));
      for (const s of list) aoa.push([code, txt(s.chequeNo), s.chequeDate, s.branch, s.emp.size, s.head, "", s.comp, s.amount]);
      aoa.push(["", "", "", "", "", "", "", `Total ${code}`, list.reduce((t, s) => t + s.amount, 0)]);
    }
    aoa.push(["", "", "", "", "", "", "", "GRAND TOTAL", total]);
    const ws = XLSX.utils.aoa_to_sheet(aoa.map((r) => r.map((c) => (c && typeof c === "object" ? c.v : c))));
    // cheque numbers and EPIDs stay text
    aoa.forEach((r, ri) => r.forEach((c, ci) => {
      if (c && typeof c === "object") ws[XLSX.utils.encode_cell({ r: ri, c: ci })] = { t: "s", v: c.v };
    }));
    ws["!cols"] = [{ wch: 13 }, { wch: 22 }, { wch: 12 }, { wch: 36 }, { wch: 10 }, { wch: 30 }, { wch: 30 }, { wch: 22 }, { wch: 13 }];
    sendXlsx(res, [["Cash-Book", { ws }]], `cash-book-${a.tag}.xlsx`);
  }));

  // Bank-Wise (Accounts Section format): a letter sheet per bank branch — the cheque once at the top, then each account
  app.get(`${base}/exports/bankwise.xlsx`, wrap(async (req, res) => {
    const a = await monthArgs(req, res);
    if (!a) return;
    const lines = await monthLines(a.who.section, a.month, a.year, a.sel, a.who.depts);
    if (!lines.length) return res.status(404).json({ message: "No roll has been passed for payment this month." });
    const groups = (await byBranch(a.who.section, a.month, a.year, lines)).filter((g) => !g.missingBank);
    if (!groups.length) return res.status(404).json({ message: "No employee with bank details in the rolls passed this month." });
    const used = new Set<string>();
    const tagOf = batchTag(groups);
    const sheets = groups.map((g) => {
      const aoa: any[][] = [
        ["To,"],
        ["The Branch Manager,"],
        [g.bankName || "Bank"],
        [`Branch Name: ${g.branch || "-"}${g.ifsc ? `   (IFSC: ${g.ifsc})` : ""}`],
        [],
        [`Cheque No. ${g.chequeNo || "________"}   dated ${g.chequeDate ? fmtDmy(g.chequeDate) : "________"}   for Rs. ${g.total.toLocaleString("en-IN")}/-`],
        [`Wages for ${MONTH_NAMES[a.month - 1]} ${a.year} — please credit the following accounts (${g.paidFrom || "AMU Deposit account"}):`],
        [],
        ["S.No.", "Emp ID", "Employee Name", "Account No", "Net Amount"],
        ...byName(g.lines).map((l, i) => [i + 1, l.epid, l.name, { t: "s", v: String(l.bank_account || "") }, Number(l.net)]),
        ["", "", "TOTAL", "", g.total],
      ];
      const ws = XLSX.utils.aoa_to_sheet(aoa.map((r) => r.map((c) => (c && typeof c === "object" ? c.v : c))));
      // account numbers stay text (no 1.23E+15)
      aoa.forEach((r, ri) => r.forEach((c, ci) => {
        if (c && typeof c === "object") ws[XLSX.utils.encode_cell({ r: ri, c: ci })] = { t: "s", v: c.v };
      }));
      ws["!cols"] = [{ wch: 7 }, { wch: 10 }, { wch: 34 }, { wch: 22 }, { wch: 14 }];
      let n = sheetSafe(`${g.bankName} ${g.branch || g.ifsc}${tagOf(g).replace(" - batch ", " B")}`).slice(0, 28), k = 2;
      const b0 = n;
      while (used.has(n)) n = `${b0.slice(0, 26)} ${k++}`;
      used.add(n);
      return [n, { ws }] as [string, { ws: any }];
    });
    sendXlsx(res, sheets, `bank-wise-${a.tag}.xlsx`);
  }));

  // ── Cheques (one per bank branch and batch, from the AMU Deposit account) and pay-slip release ──
  /**
   * The same person paid twice in the month (all batches): the same employee on two passed lines (blocks release),
   * the same bank account for different employees, or the same name and father's name for different employees (check only).
   */
  const duplicatesOf = (all: any[]) => {
    const where = (l: any) => ({ epid: l.epid, name: l.name, department: l.department_name || "", paymentCode: l.payment_code || "",
      rollId: Number(l.roll_id), batch: Number(l.batch_no) || 1, account: String(l.bank_account || ""), net: Number(l.net) });
    const out: { kind: "employee" | "account" | "name"; text: string; lines: ReturnType<typeof where>[] }[] = [];
    const groupBy = (key: (l: any) => string) => {
      const m = new Map<string, any[]>();
      for (const l of all) { const k = key(l); if (k) m.set(k, [...(m.get(k) || []), l]); }
      return [...m.values()];
    };
    const seen = new Set<string>(); // a pair already shown under a stronger check
    for (const ls of groupBy((l) => String(l.employee_id))) if (ls.length > 1) {
      out.push({ kind: "employee", text: `${ls[0].epid} ${ls[0].name} is on ${ls.length} passed rolls this month`, lines: ls.map(where) });
    }
    const pairKey = (ls: any[]) => ls.map((l) => Number(l.employee_id)).sort((a, b) => a - b).join(",");
    for (const ls of groupBy((l) => String(l.bank_account || "").replace(/\D/g, "").replace(/^0+/, ""))) {
      if (new Set(ls.map((l) => Number(l.employee_id))).size < 2) continue;
      seen.add(pairKey(ls));
      out.push({ kind: "account", text: `Bank account ${ls[0].bank_account} is given for ${new Set(ls.map((l) => l.epid)).size} different employees`, lines: ls.map(where) });
    }
    // a common name alone says little: only the same name AND the same father's name (both given)
    const letters = (v: unknown) => String(v || "").toUpperCase().replace(/[^A-Z]/g, "");
    for (const ls of groupBy((l) => (letters(l.name) && letters(l.father_name) ? `${letters(l.name)}|${letters(l.father_name)}` : ""))) {
      if (new Set(ls.map((l) => Number(l.employee_id))).size < 2 || seen.has(pairKey(ls))) continue;
      out.push({ kind: "name", text: `Same name ${ls[0].name} and father's name ${ls[0].father_name} for ${new Set(ls.map((l) => l.epid)).size} different employees — check it is not one person`, lines: ls.map(where) });
    }
    return out;
  };

  const chequeState = async (section: FundSection, month: number, year: number, want?: BatchSel) => {
    const b = await batchesOf(section, month, year);
    const sel: BatchSel = want && want.kind !== "all" ? want : await defaultBatch(section, month, year);
    const lines = await monthLines(section, month, year, sel);
    const groups = await byBranch(section, month, year, lines);
    const payable = groups.filter((g) => !g.missingBank);
    const pending = payable.filter((g) => !g.chequeNo || !g.chequeDate).length;
    // a cheque entered before the batch's amount changed (roll reopened, revenue stamp switched): enter / confirm it again
    const changed = payable.filter((g) => g.chequeNo && g.chequeAmount != null && g.chequeAmount !== g.total).length;
    const isPending = sel.kind === "pending";
    const duplicates = duplicatesOf(await monthLines(section, month, year));
    // the same employee twice, with a line in this (not released) batch: fix before release
    const blockingDup = isPending && duplicates.some((d) => d.kind === "employee" && d.lines.some((x) => lines.some((l) => Number(l.roll_id) === x.rollId)));
    const rel = !isPending && sel.kind === "released" ? b.released.find((x) => x.no === sel.no) : null;
    return {
      batch: sel.kind === "all" ? b.next : sel.no,
      batches: [
        ...b.released.map((x) => ({ no: x.no, released: true, releasedAt: x.releasedAt, releasedBy: x.releasedBy, rolls: x.rolls })),
        ...(b.pendingRolls > 0 || !b.released.length ? [{ no: b.next, released: false, releasedAt: null, releasedBy: null, rolls: b.pendingRolls }] : []),
      ],
      groups: groups.map((g) => ({
        bankName: g.bankName, branch: g.branch, ifsc: g.ifsc, branchKey: g.key, funds: g.funds, paidFrom: g.paidFrom, account: g.account,
        accounts: g.lines.length, amount: g.total, missingBank: g.missingBank,
        employees: g.missingBank ? g.lines.map((l) => ({ epid: l.epid, name: l.name })) : undefined,
        chequeNo: g.chequeNo, chequeDate: g.chequeDate, chequeBy: g.chequeBy, chequeAt: g.chequeAt,
        chequeAmount: g.chequeAmount, amountChanged: !!g.chequeNo && g.chequeAmount != null && g.chequeAmount !== g.total,
        // who is paid by this cheque (opened by clicking a Payment Code)
        people: byName(g.lines).map((l) => ({ epid: l.epid, name: l.name, department: l.department_name || "", paymentCode: String(l.payment_code || "").trim().toUpperCase(),
          account: String(l.bank_account || ""), net: Number(l.net), rollId: Number(l.roll_id), supplementary: l.roll_kind === "supplementary" })),
      })),
      duplicates, blockingDuplicates: blockingDup,
      passedEmployees: lines.length, pendingCheques: pending, changedCheques: changed,
      canRelease: isPending && lines.length > 0 && payable.length > 0 && pending === 0 && changed === 0 && !blockingDup,
      // withdraw: only the last released batch
      canWithdraw: !!rel && rel.no === Math.max(...b.released.map((x) => x.no)),
      release: rel ? { released: true, releasedAt: rel.releasedAt, releasedBy: rel.releasedBy } : { released: false, releasedAt: null, releasedBy: null },
      rollIds: [...new Set(lines.map((l) => Number(l.roll_id)))],
    };
  };

  app.get(`${base}/exports/cheques`, wrap(async (req, res) => {
    const a = await monthArgs(req, res);
    if (!a) return;
    const { rollIds, ...state } = await chequeState(a.who.section, a.month, a.year, a.sel);
    res.json(state);
  }));

  // Enter / change the cheque of one bank branch of a batch (payment_code '' = batch 1, '#2' = batch 2, ...)
  app.put(`${base}/exports/cheques`, wrap(async (req, res) => {
    const who = await actor(req, res, req.body?.section);
    if (!who || !adminOnly(who, res, "Entering cheques")) return;
    const month = int(req.body?.month), year = int(req.body?.year);
    // branch: "BR:bank|branch", or the IFSC when the branch name is not known (branchKey from the cheque list)
    const branchKey = String(req.body?.branchKey ?? req.body?.ifsc ?? "").trim().toUpperCase();
    const chequeNo = String(req.body?.chequeNo ?? "").replace(/\s+/g, "").toUpperCase();
    const chequeDate = String(req.body?.chequeDate ?? "").trim();
    if (!validMonth(month, year)) return res.status(400).json({ message: "Choose a month" });
    if (!/^[A-Z0-9/-]{1,20}$/.test(chequeNo)) return res.status(400).json({ message: "Enter the cheque number (up to 20 letters / digits)." });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(chequeDate) || isNaN(Date.parse(chequeDate))) return res.status(400).json({ message: "Enter the cheque date." });
    const sel = req.body?.batch == null ? await defaultBatch(who.section, month, year) : await batchSel(who.section, month, year, req.body.batch);
    if (sel.kind === "all") return res.status(400).json({ message: "Choose the batch." });
    const groups = await byBranch(who.section, month, year, await monthLines(who.section, month, year, sel));
    const account = accountKey(req.body?.account);
    const g = groups.find((x) => !x.missingBank && x.key === branchKey && x.account === account);
    if (!g) return res.status(404).json({ message: "No passed payment for this bank branch in this batch." });
    await db.execute(sql`
      INSERT INTO wage_cheques (section, month, year, payment_code, ifsc, bank_name, branch, cheque_no, cheque_date, amount, accounts, updated_by, updated_at)
      VALUES (${who.section}, ${month}, ${year}, ${chequeCode(sel.no, g.account)}, ${g.key}, ${g.bankName || null}, ${g.branch || null}, ${chequeNo}, ${chequeDate},
        ${g.total}, ${g.lines.length}, ${who.name}, NOW())
      ON CONFLICT (section, year, month, payment_code, ifsc) DO UPDATE SET cheque_no = EXCLUDED.cheque_no, cheque_date = EXCLUDED.cheque_date,
        amount = EXCLUDED.amount, accounts = EXCLUDED.accounts, bank_name = EXCLUDED.bank_name, branch = EXCLUDED.branch,
        updated_by = EXCLUDED.updated_by, updated_at = NOW()`);
    console.log(`[WagePayroll] cheque ${chequeNo} (${chequeDate}) for ${g.key} ${month}/${year} batch ${sel.no} by ${who.name}`);
    const { rollIds, ...state } = await chequeState(who.section, month, year, sel);
    res.json(state);
  }));

  // ── Deduction payments (remittances): EPF, ESI, MAS, revenue stamp and each recovery head, per batch and paying account ──
  // The deductions of staff paid from an account (AMU Deposit / Development Fund ...) are paid from that same account.
  // One EPF / ESI challan for the section; each account pays its share by its own cheque (or online / transfer).
  type RemPart = { label: string; amount: number };
  type RemItem = {
    head: string; label: string; employees: number; amount: number; parts: RemPart[]; defaultMode: "cheque" | "online" | "transfer";
    mode: string | null; refNo: string | null; refDate: string | null; challanRef: string | null; remarks: string | null;
    savedAmount: number | null; by: string | null; at: string | null; entered: boolean; amountChanged: boolean;
  };
  const REM_MODES = ["cheque", "online", "transfer"] as const;
  const remModeLabel: Record<string, string> = { cheque: "Cheque", online: "Online", transfer: "Transfer" };
  const accountLabel = (paidFrom: string) => paidFrom || "AMU Deposit account";
  /** "Cheque 123456 dt 05-12-2026 (TRRN 123)" */
  const remRef = (it: { mode: string | null; refNo: string | null; refDate: string | null; challanRef?: string | null } | undefined) =>
    it && it.refNo ? `${remModeLabel[it.mode || ""] || ""} ${it.refNo}${it.refDate ? ` dt ${fmtDmy(it.refDate)}` : ""}${it.challanRef ? ` (${it.challanRef})` : ""}`.trim() : "";

  /** Deduction items of a set of lines (one paying account of one batch) */
  const remItemsOf = (lines: any[]) => {
    const n = (l: any, k: string) => Number(l[k]) || 0;
    const sum = (k: string) => lines.reduce((s, l) => s + n(l, k), 0);
    const count = (f: (l: any) => number) => lines.filter((l) => f(l) > 0).length;
    const items: Omit<RemItem, "mode" | "refNo" | "refDate" | "challanRef" | "remarks" | "savedAmount" | "by" | "at" | "entered" | "amountChanged">[] = [];
    const epfEmp = sum("epf"), eps = sum("er_eps"), erEpf = sum("er_epf"), edli = sum("er_edli"), erTot = sum("er_epf_total");
    if (epfEmp + erTot > 0) items.push({ head: "EPF", label: "EPF (EPFO challan)", employees: count((l) => n(l, "epf") + n(l, "er_epf_total")),
      amount: epfEmp + erTot, defaultMode: "online", parts: [
        { label: "A/c 1: employee EPF + employer EPF 3.67%", amount: epfEmp + erEpf },
        { label: "A/c 2: EPF admin", amount: erTot - eps - erEpf - edli },
        { label: "A/c 10: EPS 8.33%", amount: eps },
        { label: "A/c 21: EDLI", amount: edli },
        { label: "of which employee share", amount: epfEmp },
      ] });
    const esiEmp = sum("esi"), esiEr = sum("er_esi");
    if (esiEmp + esiEr > 0) items.push({ head: "ESI", label: "ESI (ESIC challan)", employees: count((l) => n(l, "esi") + n(l, "er_esi")),
      amount: esiEmp + esiEr, defaultMode: "online", parts: [{ label: "Employee 0.75%", amount: esiEmp }, { label: "Employer 3.25%", amount: esiEr }] });
    const mas = sum("mas");
    if (mas > 0) items.push({ head: "MAS", label: "MAS", employees: count((l) => n(l, "mas")), amount: mas, defaultMode: "cheque", parts: [] });
    const stamp = sum("rev_stamp");
    if (stamp > 0) items.push({ head: "STAMP", label: "Revenue Stamp", employees: count((l) => n(l, "rev_stamp")), amount: stamp, defaultMode: "transfer", parts: [] });
    const rec = new Map<string, { label: string; amount: number; employees: number }>();
    for (const l of lines) if (n(l, "other_ded") > 0) {
      const id = l.other_ded_head_id == null ? 0 : Number(l.other_ded_head_id);
      const k = `REC:${id}`;
      const x = rec.get(k) || { label: String(l.other_ded_head || "").trim() || "Other Recovery", amount: 0, employees: 0 };
      x.amount += n(l, "other_ded"); x.employees += 1;
      rec.set(k, x);
    }
    for (const [head, x] of [...rec.entries()].sort((a, b) => a[1].label.localeCompare(b[1].label)))
      items.push({ head, label: x.label, employees: x.employees, amount: x.amount, defaultMode: "transfer", parts: [] });
    return items;
  };

  const remittanceState = async (section: FundSection, month: number, year: number, want?: BatchSel) => {
    const b = await batchesOf(section, month, year);
    const sel = (want && want.kind !== "all" ? want : await defaultBatch(section, month, year)) as Exclude<BatchSel, { kind: "all" }>;
    const lines = await monthLines(section, month, year, sel);
    const groups = await byBranch(section, month, year, lines);
    const saved = (await db.execute(sql`
      SELECT account, head, mode, ref_no, ref_date::text AS ref_date, challan_ref, remarks, amount, updated_by, updated_at::text AS updated_at
      FROM wage_remittances WHERE section = ${section} AND month = ${month} AND year = ${year} AND batch = ${sel.no}`)).rows as any[];
    const byAcct = new Map<string, any[]>();
    for (const l of lines) { const k = accountKey(l.paid_from); byAcct.set(k, [...(byAcct.get(k) || []), l]); }
    const accounts = [...byAcct.entries()].sort((x, y) => x[0].localeCompare(y[0])).map(([account, ls]) => {
      const paidFrom = String(ls[0].paid_from || "").trim();
      const items: RemItem[] = remItemsOf(ls).map((it) => {
        const r = saved.find((x) => x.account === account && x.head === it.head);
        const savedAmount = r && r.amount != null ? Number(r.amount) : null;
        return { ...it, mode: r?.mode ?? null, refNo: r?.ref_no ?? null, refDate: r?.ref_date ?? null, challanRef: r?.challan_ref ?? null,
          remarks: r?.remarks ?? null, savedAmount, by: r?.updated_by ?? null, at: r?.updated_at ?? null,
          entered: !!r, amountChanged: !!r && savedAmount != null && savedAmount !== it.amount };
      });
      const sum = (k: string) => ls.reduce((s, l) => s + (Number(l[k]) || 0), 0);
      const gross = sum("gross"), net = sum("net"), employer = sum("er_epf_total") + sum("er_esi");
      const cheques = groups.filter((g) => g.account === account);
      const netPaid = cheques.filter((g) => !g.missingBank && g.chequeNo && g.chequeDate).reduce((s, g) => s + g.total, 0);
      const toPay = net + items.reduce((s, it) => s + it.amount, 0);
      const paid = netPaid + items.filter((it) => it.entered && !it.amountChanged).reduce((s, it) => s + it.amount, 0);
      return {
        account, paidFrom, label: accountLabel(paidFrom), employees: ls.length,
        gross, net, employeeDeductions: gross - net, employerShare: employer, charged: gross + employer,
        netCheques: { count: cheques.filter((g) => !g.missingBank).length, entered: cheques.filter((g) => !g.missingBank && g.chequeNo).length, amount: net, paid: netPaid },
        items, toPay, paid, pending: toPay - paid,
        // Charged to the account = net pay + every deduction payment (a check that nothing is left out)
        balanced: gross + employer === toPay,
      };
    });
    const all = accounts.flatMap((a) => a.items);
    return {
      batch: sel.no, released: sel.kind === "released",
      batches: [
        ...b.released.map((x) => ({ no: x.no, released: true })),
        ...(b.pendingRolls > 0 || !b.released.length ? [{ no: b.next, released: false }] : []),
      ],
      accounts, items: all.length, entered: all.filter((it) => it.entered && !it.amountChanged).length,
      allEntered: all.length > 0 && all.every((it) => it.entered && !it.amountChanged),
    };
  };
  /** Payments of the whole month (every batch): how many deduction payments are entered, and whether the month is closed */
  const monthRemittance = async (section: FundSection, month: number, year: number) => {
    const b = await batchesOf(section, month, year);
    const sels: BatchSel[] = [...b.released.map((x) => ({ kind: "released", no: x.no }) as BatchSel), ...(b.pendingRolls > 0 ? [{ kind: "pending", no: b.next } as BatchSel] : [])];
    let items = 0, entered = 0;
    for (const sel of sels) { const st = await remittanceState(section, month, year, sel); items += st.items; entered += st.entered; }
    // closed: every passed roll released and every deduction paid
    return { items, entered, closed: b.released.length > 0 && b.pendingRolls === 0 && entered === items };
  };

  app.get(`${base}/exports/remittances`, wrap(async (req, res) => {
    const a = await monthArgs(req, res);
    if (!a) return;
    res.json(await remittanceState(a.who.section, a.month, a.year, a.sel));
  }));

  // Enter / change (or clear) the payment of one deduction of a batch and paying account
  app.put(`${base}/exports/remittances`, wrap(async (req, res) => {
    const who = await actor(req, res, req.body?.section);
    if (!who || !adminOnly(who, res, "Entering deduction payments")) return;
    const month = int(req.body?.month), year = int(req.body?.year);
    if (!validMonth(month, year)) return res.status(400).json({ message: "Choose a month" });
    const sel = req.body?.batch == null ? await defaultBatch(who.section, month, year) : await batchSel(who.section, month, year, req.body.batch);
    if (sel.kind === "all") return res.status(400).json({ message: "Choose the batch." });
    const account = accountKey(req.body?.account);
    const head = String(req.body?.head ?? "").trim().toUpperCase();
    const st = await remittanceState(who.section, month, year, sel);
    const acct = st.accounts.find((x) => x.account === account);
    const it = acct?.items.find((x) => x.head === head);
    if (!acct || !it) return res.status(404).json({ message: "No such deduction in this batch for this account." });
    if (req.body?.clear === true) {
      await db.execute(sql`DELETE FROM wage_remittances WHERE section = ${who.section} AND month = ${month} AND year = ${year}
        AND batch = ${sel.no} AND account = ${account} AND head = ${head}`);
      console.log(`[WagePayroll] payment of ${head} (${acct.label}) ${month}/${year} batch ${sel.no} cleared by ${who.name}`);
      return res.json(await remittanceState(who.section, month, year, sel));
    }
    const mode = String(req.body?.mode ?? "").trim().toLowerCase();
    if (!(REM_MODES as readonly string[]).includes(mode)) return res.status(400).json({ message: "Choose how it is paid: cheque, online or transfer." });
    const refNo = String(req.body?.refNo ?? "").replace(/\s+/g, " ").trim().toUpperCase();
    const refDate = String(req.body?.refDate ?? "").trim();
    const challanRef = String(req.body?.challanRef ?? "").replace(/\s+/g, "").toUpperCase().slice(0, 30);
    const remarks = String(req.body?.remarks ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
    if (!/^[A-Z0-9/ -]{1,30}$/.test(refNo)) return res.status(400).json({ message: mode === "cheque" ? "Enter the cheque number." : mode === "online" ? "Enter the UTR / transaction number." : "Enter the transfer voucher number." });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(refDate) || isNaN(Date.parse(refDate))) return res.status(400).json({ message: "Enter the date of payment." });
    if (challanRef && !/^[A-Z0-9/-]{1,30}$/.test(challanRef)) return res.status(400).json({ message: "The challan / TRRN number may have only letters, digits, / and -." });
    await db.execute(sql`
      INSERT INTO wage_remittances (section, month, year, batch, account, head, mode, ref_no, ref_date, challan_ref, amount, employees, remarks, updated_by, updated_at)
      VALUES (${who.section}, ${month}, ${year}, ${sel.no}, ${account}, ${head}, ${mode}, ${refNo}, ${refDate}, ${challanRef || null},
        ${it.amount}, ${it.employees}, ${remarks || null}, ${who.name}, NOW())
      ON CONFLICT (section, year, month, batch, account, head) DO UPDATE SET mode = EXCLUDED.mode, ref_no = EXCLUDED.ref_no,
        ref_date = EXCLUDED.ref_date, challan_ref = EXCLUDED.challan_ref, amount = EXCLUDED.amount, employees = EXCLUDED.employees,
        remarks = EXCLUDED.remarks, updated_by = EXCLUDED.updated_by, updated_at = NOW()`);
    console.log(`[WagePayroll] payment of ${head} ${it.amount} (${acct.label}) ${month}/${year} batch ${sel.no}: ${mode} ${refNo} by ${who.name}`);
    res.json(await remittanceState(who.section, month, year, sel));
  }));

  /** Saved deduction payments of the batches these lines belong to: (batch, paying account, head) → the item */
  const remLookup = async (section: FundSection, month: number, year: number, lines: any[]) => {
    const b = await batchesOf(section, month, year);
    const m = new Map<string, RemItem>();
    for (const no of new Set(lines.map((l) => Number(l.batch_no) || 1))) {
      const sel: BatchSel = b.released.some((x) => x.no === no) ? { kind: "released", no } : { kind: "pending", no };
      for (const a of (await remittanceState(section, month, year, sel)).accounts) for (const it of a.items) m.set(`${no}|${a.account}|${it.head}`, it);
    }
    return (l: any, head: string) => m.get(`${Number(l.batch_no) || 1}|${accountKey(l.paid_from)}|${head}`);
  };
  const recHeadOf = (l: any) => `REC:${l.other_ded_head_id == null ? 0 : Number(l.other_ded_head_id)}`;

  // Payment & Remittance Statement: per paying account, the net pay cheques and every deduction payment, with the check
  // that what is charged to the account (gross + employer share) is all paid out
  app.get(`${base}/exports/payment-statement.xlsx`, wrap(async (req, res) => {
    const a = await monthArgs(req, res);
    if (!a) return;
    const b = await batchesOf(a.who.section, a.month, a.year);
    const sels: BatchSel[] = a.sel.kind !== "all" ? [a.sel] : [
      ...b.released.map((x) => ({ kind: "released", no: x.no }) as BatchSel), ...(b.pendingRolls > 0 ? [{ kind: "pending", no: b.next } as BatchSel] : [])];
    const rows: Record<string, unknown>[] = [];
    const blank = () => rows.push({});
    for (const sel of sels) {
      const lines = await monthLines(a.who.section, a.month, a.year, sel);
      if (!lines.length) continue;
      const groups = await byBranch(a.who.section, a.month, a.year, lines);
      const st = await remittanceState(a.who.section, a.month, a.year, sel);
      const batchName = `Batch ${st.batch}${st.released ? "" : " (not released)"}`;
      for (const acct of st.accounts) {
        const row = (type: string, particulars: string, employees: number | "", amount: number | "", it?: Partial<RemItem> | null, details = "", status = "") => rows.push({
          "Paying account": acct.label, "Batch": batchName, "Type": type, "Particulars": particulars, "Employees": employees, "Amount": amount,
          "Mode": it?.mode ? remModeLabel[it.mode] : "", "Cheque / UTR / Voucher No": it?.refNo || "", "Date": it?.refDate ? fmtDmy(it.refDate) : "",
          "Challan / TRRN": it?.challanRef || "", "Details": details, "Status": status,
        });
        for (const g of groups.filter((x) => x.account === acct.account)) {
          row("Net pay", g.missingBank ? "Net pay - bank details missing (no cheque)" : `Net pay - ${branchLabel({ ...g, paidFrom: "" })}`, g.lines.length, g.total,
            g.missingBank ? null : { mode: "cheque", refNo: g.chequeNo, refDate: g.chequeDate }, "",
            g.missingBank ? "Bank details missing" : g.chequeNo ? (g.chequeAmount != null && g.chequeAmount !== g.total ? "Amount changed - enter again" : "Paid") : "Pending");
        }
        for (const it of acct.items) {
          row("Deduction", it.label, it.employees, it.amount, it, it.parts.map((p) => `${p.label}: ${p.amount}`).join("; ") + (it.remarks ? `${it.parts.length ? "; " : ""}${it.remarks}` : ""),
            it.entered ? (it.amountChanged ? `Amount changed (entered for ${it.savedAmount}) - enter again` : "Paid") : "Pending");
        }
        rows.push({ "Paying account": acct.label, "Batch": batchName, "Type": "TOTAL", "Particulars": "To be paid (net pay + deductions)", "Amount": acct.toPay });
        rows.push({ "Paying account": acct.label, "Batch": batchName, "Type": "CHECK", "Particulars": "Charged to the account (gross wages + employer EPF / ESI)", "Amount": acct.charged,
          "Status": acct.balanced ? "Matches" : `Differs by ${acct.charged - acct.toPay}` });
        rows.push({ "Paying account": acct.label, "Batch": batchName, "Type": "PAID", "Particulars": "Paid so far (entered)", "Amount": acct.paid });
        rows.push({ "Paying account": acct.label, "Batch": batchName, "Type": "PENDING", "Particulars": "Still to be paid", "Amount": acct.pending, "Status": acct.pending === 0 ? "Closed" : "Open" });
        blank();
      }
    }
    if (!rows.length) return res.status(404).json({ message: "No roll has been passed for payment this month." });
    // By fund: what each Payment Code is charged, part by part
    const all = sels.length === 1 ? await monthLines(a.who.section, a.month, a.year, sels[0]) : (await Promise.all(sels.map((x) => monthLines(a.who.section, a.month, a.year, x)))).flat();
    const fund = new Map<string, Record<string, any>>();
    for (const l of all) {
      const k = `${String(l.payment_code || "").toUpperCase()}|${accountKey(l.paid_from)}`;
      const f = fund.get(k) || { "Code No": l.payment_code || "-", "Description": l.head_name || "", "Paid from": accountLabel(String(l.paid_from || "").trim()),
        "Employees": 0, "Gross": 0, "Net pay": 0, "EPF employee": 0, "EPF employer": 0, "ESI employee": 0, "ESI employer": 0, "MAS": 0,
        "Revenue Stamp": 0, "Recoveries": 0, "Total cost (gross + employer)": 0 };
      f["Employees"] += 1; f["Gross"] += +l.gross; f["Net pay"] += +l.net; f["EPF employee"] += +l.epf; f["EPF employer"] += +l.er_epf_total;
      f["ESI employee"] += +l.esi; f["ESI employer"] += +l.er_esi; f["MAS"] += +l.mas; f["Revenue Stamp"] += +l.rev_stamp || 0;
      f["Recoveries"] += +l.other_ded || 0; f["Total cost (gross + employer)"] += +l.gross + +l.er_epf_total + +l.er_esi;
      fund.set(k, f);
    }
    const byFund = [...fund.values()].sort((x, y) => String(x["Code No"]).localeCompare(String(y["Code No"])));
    const tot: Record<string, any> = { "Code No": "", "Description": "TOTAL" };
    for (const k of ["Employees", "Gross", "Net pay", "EPF employee", "EPF employer", "ESI employee", "ESI employer", "MAS", "Revenue Stamp", "Recoveries", "Total cost (gross + employer)"])
      tot[k] = byFund.reduce((s, r) => s + (Number(r[k]) || 0), 0);
    sendXlsx(res, [["Payment statement", rows], ["By fund", [...byFund, tot]]], `payment-statement-${a.tag}.xlsx`);
  }));

  // Release the batch waiting for release (pay slips visible to its employees; its rolls are locked), or withdraw the
  // last released batch. Rolls passed later go into the next batch.
  app.post(`${base}/exports/release`, wrap(async (req, res) => {
    const who = await actor(req, res, req.body?.section);
    if (!who || !adminOnly(who, res, "Releasing pay slips")) return;
    const month = int(req.body?.month), year = int(req.body?.year);
    if (!validMonth(month, year)) return res.status(400).json({ message: "Choose a month" });
    const b = await batchesOf(who.section, month, year);
    if (req.body?.release === false) {
      const last = b.released[b.released.length - 1];
      const n = req.body?.batch == null ? last?.no : int(req.body.batch);
      if (!last || n !== last.no) return res.status(409).json({ message: "Only the last released batch can be withdrawn." });
      await db.transaction(async (tx) => {
        await tx.execute(sql`UPDATE wage_rolls SET pay_batch = NULL, released_at = NULL, released_by = NULL
          WHERE section = ${who.section} AND month = ${month} AND year = ${year} AND pay_batch = ${n}`);
        if (b.released.length === 1) await tx.execute(sql`DELETE FROM wage_slip_release WHERE section = ${who.section} AND month = ${month} AND year = ${year}`);
      });
      console.log(`[WagePayroll] pay slips of ${who.section} ${month}/${year} batch ${n} withdrawn by ${who.name}`);
      const { rollIds, ...state } = await chequeState(who.section, month, year, { kind: "pending", no: n });
      return res.json(state);
    }
    const sel: BatchSel = { kind: "pending", no: b.next };
    const state = await chequeState(who.section, month, year, sel);
    if (!state.canRelease) {
      return res.status(400).json({ message: state.passedEmployees === 0
        ? "No roll is waiting for release this month (pass a roll first)."
        : state.blockingDuplicates
          ? "An employee is on two passed rolls this month (see the warning in the Cheques panel). Reopen one roll and remove the employee first."
        : state.changedCheques > 0
          ? `The amount of ${state.changedCheques} cheque(s) changed after it was entered. Check and save those cheques again.`
          : `Enter the cheque number and date for every bank branch first (${state.pendingCheques} pending).` });
    }
    await db.transaction(async (tx) => {
      await tx.execute(sql`
        UPDATE wage_rolls SET pay_batch = ${b.next}, released_at = NOW(), released_by = ${who.name}
        WHERE id IN (${sql.join(state.rollIds.map((i) => sql`${i}`), sql`, `)}) AND status = 'passed' AND pay_batch IS NULL`);
      await tx.execute(sql`
        INSERT INTO wage_slip_release (section, month, year, released_by) VALUES (${who.section}, ${month}, ${year}, ${who.name})
        ON CONFLICT (section, year, month) DO NOTHING`);
      for (const id of state.rollIds) await log(tx, id, "released", who.name, `pay slips released, batch ${b.next}`);
    });
    console.log(`[WagePayroll] pay slips of ${who.section} ${month}/${year} batch ${b.next} released by ${who.name}`);
    const { rollIds, ...after } = await chequeState(who.section, month, year, { kind: "released", no: b.next });
    res.json(after);
  }));

  // EPF ECR (EPFO Unified Portal text format, one member per line)
  app.get(`${base}/exports/ecr.txt`, wrap(async (req, res) => {
    const a = await monthArgs(req, res);
    if (!a) return;
    const lines = (await monthLines(a.who.section, a.month, a.year, a.sel)).filter((l) => l.epf_on && l.epf > 0 && l.uan_no);
    if (!lines.length) return res.status(404).json({ message: "No EPF member with a UAN in the rolls passed this month." });
    const dim = daysInMonth(a.month, a.year);
    // Several rolls of the same member in a month → one ECR line
    const byUan = new Map<string, any>();
    for (const l of lines) {
      const k = String(l.uan_no);
      const p = byUan.get(k) || { uan: k, name: l.name, gross: 0, epfWages: 0, epf: 0, eps: 0, diff: 0, days: 0 };
      p.gross += Number(l.gross); p.epfWages += Number(l.epf_base); p.epf += Number(l.epf);
      p.eps += Number(l.er_eps); p.diff += Number(l.er_epf); p.days += Number(l.days);
      byUan.set(k, p);
    }
    const text = [...byUan.values()].map((p) => [
      p.uan, ecrName(p.name), p.gross, p.epfWages, p.epfWages, p.epfWages, p.epf, p.eps, p.diff,
      Math.max(0, dim - Math.min(dim, p.days)), 0,
    ].join("#~#")).join("\r\n");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="ecr-${a.tag}.txt"`);
    res.setHeader("Cache-Control", "private, no-store");
    res.send(text);
  }));

  // ESI / EPF sheet (Accounts Section format) + the ESIC portal upload sheet
  app.get(`${base}/exports/esi.xlsx`, wrap(async (req, res) => {
    const a = await monthArgs(req, res);
    if (!a) return;
    const all = await monthLines(a.who.section, a.month, a.year, a.sel, a.who.depts);
    const lines = all.filter((l) => (l.epf_on && Number(l.epf) > 0) || (l.esi_on && Number(l.esi) > 0));
    if (!lines.length) return res.status(404).json({ message: "No EPF or ESI member in the rolls passed this month." });
    const chq = chequeOfLine(await byBranch(a.who.section, a.month, a.year, all));
    const rem = await remLookup(a.who.section, a.month, a.year, lines);
    const rows: Record<string, unknown>[] = byName(lines).map((l) => {
      const g = chq(l);
      return {
        "UAN": l.uan_no || "", "Emp ID": l.epid, "Employee Name": l.name, "Father Name": l.father_name || "",
        "Salary Payable": Number(l.gross), "Employee EPF": Number(l.epf), "Employer EPF": Number(l.er_epf_total),
        "Employee ESI": Number(l.esi), "Employer ESI": Number(l.er_esi),
        "Cheque No": g && !g.missingBank ? g.chequeNo || "" : "", "Dated": g?.chequeDate ? fmtDmy(g.chequeDate) : "",
        "Paid from": accountLabel(String(l.paid_from || "").trim()),
        "EPF paid by": Number(l.epf) + Number(l.er_epf_total) > 0 ? remRef(rem(l, "EPF")) : "",
        "ESI paid by": Number(l.esi) + Number(l.er_esi) > 0 ? remRef(rem(l, "ESI")) : "",
      };
    });
    const sum = (k: string) => rows.reduce((s, r) => s + (Number(r[k]) || 0), 0);
    rows.push({ "UAN": "", "Emp ID": "", "Employee Name": "TOTAL", "Father Name": "", "Salary Payable": sum("Salary Payable"),
      "Employee EPF": sum("Employee EPF"), "Employer EPF": sum("Employer EPF"), "Employee ESI": sum("Employee ESI"),
      "Employer ESI": sum("Employer ESI"), "Cheque No": "", "Dated": "", "Paid from": "", "EPF paid by": "", "ESI paid by": "" });
    const esic = lines.filter((l) => l.esi_on && Number(l.esi) > 0).map((l) => ({
      "IP Number": l.esi_no || "", "IP Name": l.name, "No. of Days": Number(l.days), "Total Monthly Wages": Number(l.esi_base),
      "Reason Code for Zero Working Days": Number(l.days) > 0 ? "" : 0, "Last Working Day": "",
      "Employee Contribution (Rs.)": Number(l.esi), "Employer Contribution (Rs.)": Number(l.er_esi),
      "Emp ID": l.epid, "Department": l.department_name,
    }));
    sendXlsx(res, [["ESI", rows], ["ESIC upload", esic]], `esi-epf-${a.tag}.xlsx`);
  }));

  // Pay Register of the month: all rolls of this section (with their status), all components
  app.get(`${base}/exports/register.xlsx`, wrap(async (req, res) => {
    const a = await monthArgs(req, res);
    if (!a) return;
    const lines = (await db.execute(sql`
      SELECT l.*, w.head_name, w.payment_code, w.status, d.name AS department_name, ${LINE_IDS}
      FROM wage_roll_lines l
      JOIN wage_rolls w ON w.id = l.roll_id
      LEFT JOIN departments d ON d.id = w.department_id
      ${LINE_IDS_JOIN}
      WHERE w.section = ${a.who.section} AND w.month = ${a.month} AND w.year = ${a.year} ${deptCond(a.who.depts, "w")}
        ${a.sel.kind === "released" ? sql`AND w.pay_batch = ${a.sel.no}` : a.sel.kind === "pending" ? sql`AND w.pay_batch IS NULL AND w.status = 'passed'` : sql``}
      ORDER BY d.name, w.payment_code NULLS LAST, l.sno, l.id`)).rows as any[];
    if (!lines.length && a.sel.kind !== "all") return res.status(404).json({ message: `No roll in batch ${a.sel.no} of this month.` });
    sendXlsx(res, registerSheets(lines), `pay-register-${a.tag}.xlsx`);
  }));

  // Employer's liability per payment head (what each fund must hold) + member detail
  app.get(`${base}/exports/liability.xlsx`, wrap(async (req, res) => {
    const a = await monthArgs(req, res);
    if (!a) return;
    const lines = await monthLines(a.who.section, a.month, a.year, a.sel, a.who.depts);
    const heads = new Map<string, any>();
    for (const l of lines) {
      const k = `${l.department_name}|${l.head_name}|${l.payment_code}`;
      const h = heads.get(k) || { "Department": l.department_name, "Payment Head": l.head_name, "Payment Code": l.payment_code,
        "Employees": 0, "Gross": 0, "EPF (employee)": 0, "ESI (employee)": 0, "MAS": 0, "Revenue Stamp": 0, "Other Deduction": 0, "Net Payable": 0,
        "EPF employer - EPS 8.33%": 0, "EPF employer - EPF 3.67%": 0, "EDLI 0.5%": 0, "EPF admin 0.5%": 0,
        "Employer EPF total": 0, "Employer ESI": 0, "Total from fund (Net + employee dues + employer share)": 0 };
      h["Employees"] += 1; h["Gross"] += +l.gross; h["EPF (employee)"] += +l.epf; h["ESI (employee)"] += +l.esi; h["MAS"] += +l.mas; h["Revenue Stamp"] += +l.rev_stamp || 0; h["Other Deduction"] += +l.other_ded || 0;
      h["Net Payable"] += +l.net; h["EPF employer - EPS 8.33%"] += +l.er_eps; h["EPF employer - EPF 3.67%"] += +l.er_epf;
      h["EDLI 0.5%"] += +l.er_edli; h["EPF admin 0.5%"] += +l.er_admin; h["Employer EPF total"] += +l.er_epf_total; h["Employer ESI"] += +l.er_esi;
      h["Total from fund (Net + employee dues + employer share)"] += +l.gross + +l.er_epf_total + +l.er_esi;
      heads.set(k, h);
    }
    const detail = lines.map((l) => ({
      "Department": l.department_name, "Payment Code": l.payment_code, "Emp ID": l.epid, "Name": l.name, "Days": +l.days,
      "Gross": +l.gross, "EPF": +l.epf, "ESI": +l.esi, "MAS": +l.mas, "Revenue Stamp": +l.rev_stamp || 0, "Other Deduction": +l.other_ded || 0, "Net": +l.net,
      "Employer EPF": +l.er_epf_total, "Employer ESI": +l.er_esi, "UAN": l.uan_no || "", "ESI No.": l.esi_no || "",
    }));
    sendXlsx(res, [["By payment head", [...heads.values()]], ["Employees", detail]], `employer-liability-${a.tag}.xlsx`);
  }));

  // ── Employee history / search across all months of the section ──────────
  // Filters: q + field (all | epid | name | account | uan | esi), departmentId, paymentCode,
  // status (draft | finalised | passed), from / to (YYYY-MM).
  const historyFilter = async (req: Request, res: Response) => {
    const who = await actor(req, res, req.query.section);
    if (!who) return null;
    const conds = [sql`w.section = ${who.section}`];
    if (who.depts) conds.push(sql`true ${deptCond(who.depts, "w")}`);
    const q = String(req.query.q ?? "").trim().slice(0, 60);
    const field = String(req.query.field ?? "all");
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, (m) => "\\" + m)}%`;
      const digits = q.replace(/\D/g, "");
      const byEpid = sql`l.epid ILIKE ${like}`;
      const byName = sql`l.name ILIKE ${like}`;
      const byAcct = digits ? sql`l.bank_account LIKE ${"%" + digits + "%"}` : sql`false`;
      const byUan = digits ? sql`l.uan_no LIKE ${"%" + digits + "%"}` : sql`false`;
      const byEsi = digits ? sql`l.esi_no LIKE ${"%" + digits + "%"}` : sql`false`;
      const pick: Record<string, any> = { epid: byEpid, name: byName, account: byAcct, uan: byUan, esi: byEsi };
      conds.push(pick[field] ?? sql`(${byEpid} OR ${byName} OR ${byAcct} OR ${byUan} OR ${byEsi})`);
    }
    const dept = int(req.query.departmentId);
    if (Number.isInteger(dept) && dept > 0) conds.push(sql`w.department_id = ${dept}`);
    const code = String(req.query.paymentCode ?? "").trim();
    if (code === "-") conds.push(sql`COALESCE(w.payment_code, '') = ''`);
    else if (code) conds.push(sql`w.payment_code = ${code}`);
    const status = String(req.query.status ?? "");
    if (["draft", "finalised", "passed"].includes(status)) conds.push(sql`w.status = ${status}`);
    const ym = (v: unknown) => { const m = /^(\d{4})-(\d{2})$/.exec(String(v ?? "")); return m ? +m[1] * 12 + +m[2] : null; };
    const from = ym(req.query.from), to = ym(req.query.to);
    if (from) conds.push(sql`(w.year * 12 + w.month) >= ${from}`);
    if (to) conds.push(sql`(w.year * 12 + w.month) <= ${to}`);
    return { who, where: sql.join(conds, sql` AND `) };
  };
  const historySelect = (where: any, limit: number, offset: number) => sql`
    SELECT l.id AS line_id, w.id AS roll_id, w.month, w.year, w.status, w.page_no, w.passed_on, w.head_name, w.payment_code,
           d.name AS department_name, l.epid, l.name, l.designation, l.category, l.days, l.basic, l.vda, l.monthly_fixed,
           l.gross, l.epf, l.esi, l.mas, l.net, l.er_epf_total, l.er_esi, ${LINE_IDS},
           l.bank_account, l.bank_name, l.ifsc, c.cheque_no, c.cheque_date,
           (w.released_at IS NOT NULL) AS released, w.pay_batch, l.rev_stamp, l.other_ded, l.other_ded_note, ${REC_HEAD}
    FROM wage_roll_lines l
    JOIN wage_rolls w ON w.id = l.roll_id
    LEFT JOIN departments d ON d.id = w.department_id
    ${LINE_IDS_JOIN}
    ${chequeJoinSql()}
    WHERE ${where}
    ORDER BY w.year DESC, w.month DESC, d.name, w.payment_code NULLS LAST, l.sno, l.id
    LIMIT ${limit} OFFSET ${offset}`;

  // Filter choices: departments and payment heads that have rolls in this section
  app.get(`${base}/history/options`, wrap(async (req, res) => {
    const who = await actor(req, res, req.query.section);
    if (!who) return;
    const depts = (await db.execute(sql`
      SELECT DISTINCT d.id, d.name FROM wage_rolls w JOIN departments d ON d.id = w.department_id
      WHERE w.section = ${who.section} ${deptCond(who.depts, "w")} ORDER BY d.name`)).rows;
    const heads = (await db.execute(sql`
      SELECT DISTINCT COALESCE(w.payment_code, '') AS payment_code, w.head_name, w.department_id
      FROM wage_rolls w WHERE w.section = ${who.section} ${deptCond(who.depts, "w")} ORDER BY 1`)).rows;
    res.json({
      departments: depts.map((d: any) => ({ id: d.id, name: d.name })),
      heads: heads.map((h: any) => ({ paymentCode: h.payment_code, headName: h.head_name, departmentId: h.department_id })),
    });
  }));

  app.get(`${base}/history`, wrap(async (req, res) => {
    const f = await historyFilter(req, res);
    if (!f) return;
    const pageSize = 50;
    const page = Math.max(1, int(req.query.page) || 1);
    const rows = (await db.execute(historySelect(f.where, pageSize, (page - 1) * pageSize))).rows as any[];
    const t = (await db.execute(sql`
      SELECT COUNT(*)::int AS lines, COUNT(DISTINCT l.employee_id)::int AS employees,
             COALESCE(SUM(l.gross), 0)::bigint AS gross, COALESCE(SUM(l.gross - l.net), 0)::bigint AS deductions,
             COALESCE(SUM(l.net), 0)::bigint AS net, COALESCE(SUM(l.er_epf_total + l.er_esi), 0)::bigint AS employer
      FROM wage_roll_lines l JOIN wage_rolls w ON w.id = l.roll_id WHERE ${f.where}`)).rows[0] as any;
    res.json({
      page, pageSize,
      totals: { lines: +t.lines, employees: +t.employees, gross: +t.gross, deductions: +t.deductions, net: +t.net, employer: +t.employer },
      rows: rows.map((l) => ({
        lineId: l.line_id, rollId: l.roll_id, month: l.month, year: l.year, status: l.status, released: !!l.released,
        pageNo: l.page_no, passedOn: l.passed_on ? isoDate(l.passed_on) : null,
        departmentName: l.department_name, paymentCode: l.payment_code, headName: l.head_name,
        epid: l.epid, name: l.name, designation: l.designation, category: l.category, days: +l.days,
        gross: +l.gross, epf: +l.epf, esi: +l.esi, mas: +l.mas, revStamp: +l.rev_stamp || 0, otherDed: +l.other_ded || 0, otherDedNote: recoveryLabel(l) || null,
        deductions: +l.gross - +l.net, net: +l.net, payBatch: l.pay_batch ?? null,
        employerEpf: +l.er_epf_total, employerEsi: +l.er_esi, uanNo: l.uan_no, esiNo: l.esi_no,
        bankAccount: l.bank_account, bankName: l.bank_name, ifsc: l.ifsc,
        chequeNo: l.cheque_no, chequeDate: l.cheque_date ? isoDate(l.cheque_date) : null,
      })),
    });
  }));

  app.get(`${base}/history.xlsx`, wrap(async (req, res) => {
    const f = await historyFilter(req, res);
    if (!f) return;
    const rows = (await db.execute(historySelect(f.where, 20000, 0))).rows as any[];
    const MON = ["", "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const data = rows.map((l) => ({
      "Month": `${MON[l.month]} ${l.year}`, "Emp ID": l.epid, "Name": l.name, "Designation": l.designation || "",
      "Department": l.department_name || "", "Payment Code": l.payment_code || "", "Payment Head": l.head_name || "",
      "Days": +l.days, "Rate": Number(l.monthly_fixed) > 0 ? `${Number(l.monthly_fixed)} per month` : +l.basic + +l.vda, "Gross": +l.gross, "EPF": +l.epf, "ESI": +l.esi, "MAS": +l.mas, "Revenue Stamp": +l.rev_stamp || 0,
      "Other Deduction": +l.other_ded || 0, "Other Deduction For": recoveryLabel(l), "Total Deductions": +l.gross - +l.net, "Net": +l.net, "Employer EPF": +l.er_epf_total, "Employer ESI": +l.er_esi,
      "UAN": l.uan_no || "", "ESI No.": l.esi_no || "", "Bank": l.bank_name || "", "Account No.": l.bank_account || "", "IFSC": l.ifsc || "",
      "Cheque No.": l.cheque_no || "", "Cheque Date": l.cheque_date ? fmtDmy(isoDate(l.cheque_date)) : "",
      "Status": l.status, "Pay slip released": l.released ? `Yes (batch ${l.pay_batch ?? 1})` : "No", "Page No.": l.page_no || "",
      "Passed On": l.passed_on ? fmtDmy(isoDate(l.passed_on)) : "",
    }));
    sendXlsx(res, [["Payroll history", data]], `payroll-history-${sectionLabel(f.who.section).split(" ")[0].toLowerCase()}.xlsx`);
  }));

  // Delete a draft roll
  app.delete(`${base}/rolls/:id`, wrap(async (req, res) => {
    const got = await rollFor(req, res);
    if (!got) return;
    const { roll, who } = got;
    if (roll.status !== "draft") return res.status(409).json({ message: "Only a draft roll can be deleted." });
    await db.transaction(async (tx) => {
      await tx.execute(sql`DELETE FROM wage_rolls WHERE id = ${roll.id} AND status = 'draft'`);
      await log(tx, roll.id, "deleted", who.name);
    });
    res.json({ ok: true });
  }));
}
