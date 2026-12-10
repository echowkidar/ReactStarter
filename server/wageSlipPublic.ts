// Public wage slips for wage / fund staff (letter EPIDs), opened from the login page
// without an account. The employee proves who they are with the EPID plus the date of
// joining OR the full bank account number; then sees only their own slips of PASSED rolls.
// Same protections as the public claim forms: captcha, per-network rate limit, lockout after
// 5 wrong tries per EPID + network, one answer whichever detail was wrong, 30-minute idle end.
// PIN: the first time, after the details match, the employee sets a 6-digit PIN. Later visits
// sign in with Employee ID + PIN only (captcha; 5 wrong PINs lock the employee for 30 minutes,
// from any network). Forgot PIN: after the details match, a new random PIN is e-mailed to the
// employee's own e-mail on record and must be changed. "Remember me": a random device token
// (only its hash is stored) keeps the employee signed in on that device for 100 days; it is
// cancelled on sign out, PIN change, forgot PIN and a section's PIN reset.
import crypto from "crypto";
import type { Express, Request, Response } from "express";
import { sendSimpleEmail } from "./emailService";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { regenerateKeeping, saveSession, sessionAdmin } from "./auth";
import { sectionCodes, sectionOfAdmin } from "../shared/sections";
import { rateLimit } from "./security";
import { touchEmployee, endActive } from "./activeUsers";
import { WAGE_CATEGORY_LABELS, recoveryLabel, type WageCategory } from "../shared/wagePayroll";
import { sectionLabel } from "../shared/sections";
import { buildWageSlipPdf, type WageSlip } from "./wagePayrollPdf";

declare module "express-session" {
  interface SessionData {
    slipEmployeeId?: number;   // employees.id of the identified wage employee (details + PIN done)
    slipAt?: number;
    slipPendingId?: number;    // details matched, PIN step still to do
    slipPendingAt?: number;
    slipPinVerified?: boolean; // e-mailed PIN entered correctly: a new PIN may be set
  }
}

const IDLE_MS = 30 * 60 * 1000;
const MAX_WRONG_TRIES = 5;
const NO_MATCH = "These details do not match our records. Please check and try again, or contact your Department.";
const PLACEHOLDER_JOINING = /joining date to be updated/i; // set by the Excel import

const clean = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());
const clientIp = (req: Request) => String(req.ip || req.socket.remoteAddress || "unknown");
const isIsoDate = (v: unknown) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
const digits = (v: unknown) => clean(v).replace(/\D/g, "");
const MONTHS = ["", "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

async function captchaOk(token: unknown, ip: string): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return true; // local testing
  if (!token || typeof token !== "string") return false;
  try {
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret, response: token, remoteip: ip }),
    });
    return !!((await r.json()) as any).success;
  } catch (error) {
    console.error("[WageSlip] captcha check failed:", error);
    return false;
  }
}

const tryKey = (epid: string, req: Request) => `wageslip|${epid}|${clientIp(req)}`;
async function lockedMinutes(key: string): Promise<number> {
  const r = await db.execute(sql`
    SELECT CEIL(EXTRACT(EPOCH FROM (locked_until - NOW())) / 60)::int AS minutes
    FROM login_attempts WHERE identifier = ${key} AND locked_until > NOW()`);
  return Number((r.rows[0] as any)?.minutes || 0);
}
async function wrongTry(key: string): Promise<void> {
  const r = await db.execute(sql`
    UPDATE login_attempts SET attempt_count = attempt_count + 1, last_attempt_at = NOW(),
      locked_until = CASE WHEN attempt_count + 1 >= ${MAX_WRONG_TRIES} THEN NOW() + INTERVAL '30 minutes' ELSE NULL END
    WHERE identifier = ${key} RETURNING id`);
  if (!r.rows.length) await db.execute(sql`INSERT INTO login_attempts (identifier, attempt_count, last_attempt_at) VALUES (${key}, 1, NOW())`);
}
const clearTries = (key: string) => db.execute(sql`DELETE FROM login_attempts WHERE identifier = ${key}`);

/** A real date of joining (not the import placeholder, not a typing mistake) */
function realJoining(e: any): string | null {
  const v = clean(e.joining_date);
  if (!isIsoDate(v) || PLACEHOLDER_JOINING.test(clean(e.remarks))) return null;
  const y = Number(v.slice(0, 4));
  return y >= 1950 && y <= new Date().getFullYear() ? v : null;
}

export async function identified(req: Request): Promise<any | null> {
  let id = req.session?.slipEmployeeId;
  if (id && (!req.session.slipAt || Date.now() - req.session.slipAt > IDLE_MS)) {
    delete req.session.slipEmployeeId;
    delete req.session.slipAt;
    id = undefined;
  }
  if (!id) {
    const remembered = await rememberedEmployee(req);
    if (!remembered) return null;
    id = remembered;
    req.session.slipEmployeeId = remembered;
  }
  req.session.slipAt = Date.now();
  const r = await db.execute(sql`
    SELECT e.id, e.epid, e.name, e.designation, d.name AS department_name
    FROM employees e LEFT JOIN departments d ON d.id = e.department_id WHERE e.id = ${id}`);
  const row = (r.rows[0] as any) || null;
  if (row) touchEmployee(req, "slip", { epid: row.epid, name: row.name, designation: row.designation, departmentName: row.department_name });
  return row;
}

// ── PIN ─────────────────────────────────────────────────────────────────────
const PENDING_MS = 10 * 60 * 1000;
const PIN_RE = /^\d{6}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const WEAK_PINS = new Set([
  ...Array.from({ length: 10 }, (_, d) => String(d).repeat(6)),
  "123456", "654321", "012345", "543210", "234567", "345678", "456789", "567890", "987654", "098765",
  "121212", "123123", "112233", "111222", "123321", "102030", "696969", "007007",
]);
const REMEMBER_DAYS = 100;
const DEVICE_COOKIE = "ws_device";
const sha256 = (v: string) => crypto.createHash("sha256").update(v).digest("hex");
function readCookie(req: Request, name: string): string {
  const m = String(req.headers.cookie || "").split(/;\s*/).find((c) => c.startsWith(name + "="));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : "";
}
/** "Remember me": a random token in an http-only cookie; only its hash is kept */
async function rememberDevice(req: Request, res: Response, employeeId: number) {
  const token = crypto.randomBytes(32).toString("base64url");
  await db.execute(sql`
    INSERT INTO wage_slip_devices (token_hash, employee_id, expires_at)
    VALUES (${sha256(token)}, ${employeeId}, NOW() + make_interval(days => ${REMEMBER_DAYS}))`);
  res.cookie(DEVICE_COOKIE, token, {
    httpOnly: true, sameSite: "lax", secure: req.secure, path: "/api/public/wage-slip",
    maxAge: REMEMBER_DAYS * 24 * 60 * 60 * 1000,
  });
}
async function rememberedEmployee(req: Request): Promise<number | null> {
  const token = readCookie(req, DEVICE_COOKIE);
  if (!token || token.length > 100) return null;
  const r = await db.execute(sql`
    SELECT d.employee_id FROM wage_slip_devices d JOIN wage_slip_pins p ON p.employee_id = d.employee_id
    WHERE d.token_hash = ${sha256(token)} AND d.expires_at > NOW() AND NOT p.must_change`);
  return r.rows.length ? Number((r.rows[0] as any).employee_id) : null;
}
const forgetDevices = (employeeId: number) => db.execute(sql`DELETE FROM wage_slip_devices WHERE employee_id = ${employeeId}`);
async function forgetThisDevice(req: Request, res: Response) {
  const token = readCookie(req, DEVICE_COOKIE);
  if (token) await db.execute(sql`DELETE FROM wage_slip_devices WHERE token_hash = ${sha256(token)}`);
  res.clearCookie(DEVICE_COOKIE, { path: "/api/public/wage-slip" });
}
const RESET_EVERY_MS = 10 * 60 * 1000;

function hashPin(pin: string): string {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString("hex")}$${crypto.scryptSync(pin, salt, 32).toString("hex")}`;
}
function pinMatches(pin: string, stored: string): boolean {
  const [kind, saltHex, hashHex] = String(stored || "").split("$");
  if (kind !== "scrypt" || !saltHex || !hashHex) return false;
  const want = Buffer.from(hashHex, "hex");
  const got = crypto.scryptSync(pin, Buffer.from(saltHex, "hex"), want.length);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}
async function pinRow(employeeId: number): Promise<any | null> {
  const r = await db.execute(sql`SELECT pin_hash, must_change, reset_sent_at FROM wage_slip_pins WHERE employee_id = ${employeeId}`);
  return (r.rows[0] as any) || null;
}
/** The employee whose details matched and who is at the PIN step */
function pendingId(req: Request): number | null {
  const id = req.session?.slipPendingId;
  if (!id || !req.session.slipPendingAt || Date.now() - req.session.slipPendingAt > PENDING_MS) return null;
  return Number(id);
}
const pinKey = (employeeId: number) => `wageslip-pin|${employeeId}`;
const maskEmail = (e: string) => e.replace(/^(.)(.*)(.@.*)$/, (_m, a, mid, b) => a + "*".repeat(Math.min(6, mid.length)) + b);
async function grant(req: Request, employeeId: number) {
  await regenerateKeeping(req);
  delete req.session.slipPendingId;
  delete req.session.slipPendingAt;
  delete req.session.slipPinVerified;
  req.session.slipEmployeeId = employeeId;
  req.session.slipAt = Date.now();
  await saveSession(req);
}

const maskAccount = (a: unknown) => { const d = digits(a); return d ? `${"X".repeat(Math.max(0, d.length - 4))}${d.slice(-4)}` : null; };

/** "DD-MM-YY" / "DD-MM-YYYY" / "YYYY-MM-DD" → [day, month, year] */
function dmyParts(v: unknown): [number, number, number] | null {
  const t = String(v ?? "").trim();
  let m = t.match(/^(\d{1,2})-(\d{1,2})-(\d{2}|\d{4})$/);
  if (m) { const y = +m[3]; return [+m[1], +m[2], y < 100 ? 2000 + y : y]; }
  m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return [+m[3], +m[2], +m[1]];
  return null;
}
const ddmmyyyy = ([d, m, y]: [number, number, number]) => `${String(d).padStart(2, "0")}-${String(m).padStart(2, "0")}-${y}`;

/**
 * The attendance periods of the wage month (from the department's received Wages / Fund Staff
 * report). When they do not add up to the roll's days (days adjusted on the roll), the whole
 * month is shown with the roll's days instead.
 */
async function slipPeriods(employeeId: number, departmentId: number, month: number, year: number, days: number) {
  const r = await db.execute(sql`
    SELECT ae.periods, ae.days, ae.from_date, ae.to_date
    FROM attendance_entries ae JOIN attendance_reports ar ON ar.id = ae.report_id
    WHERE ae.employee_id = ${employeeId} AND ar.department_id = ${departmentId}
      AND COALESCE(ar.report_type, 'regular') = 'fund' AND ar.status IN ('sent', 'cancel_requested')`);
  const out: { from: string; to: string; days: number; sort: number }[] = [];
  for (const row of r.rows as any[]) {
    let periods: any[] = [];
    try { periods = JSON.parse(row.periods || "[]"); } catch { periods = []; }
    if (!Array.isArray(periods) || periods.length === 0) periods = [{ fromDate: row.from_date, toDate: row.to_date, days: row.days }];
    for (const p of periods) {
      const f = dmyParts(p?.fromDate), t = dmyParts(p?.toDate) ?? f;
      const n = Number(p?.days) || 0;
      if (!f || !t || f[1] !== month || f[2] !== year || n <= 0) continue;
      out.push({ from: ddmmyyyy(f), to: ddmmyyyy(t), days: n, sort: f[0] });
    }
  }
  out.sort((a, b) => a.sort - b.sort);
  const sum = out.reduce((n, p) => n + p.days, 0);
  if (out.length && Math.abs(sum - days) < 0.001) return out.map(({ from, to, days }) => ({ from, to, days }));
  const last = new Date(year, month, 0).getDate();
  return [{ from: ddmmyyyy([1, month, year]), to: ddmmyyyy([last, month, year]), days }];
}

/**
 * Key of the bank branch a line is paid through (one cheque per fund + branch):
 * "BR:" + bank name + branch name; the IFSC only when no branch name is given. "" = no branch known.
 * branchKeyOf (JS) and branchKeySql (SQL) must give the same text.
 * (One cheque per bank branch, saved with payment_code ''. Cheques saved earlier per fund, or keyed by the IFSC, are still found.)
 */
const normBank = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim().toUpperCase();
export function branchKeyOf(l: { ifsc?: string | null; bank_name?: string | null; bank_branch?: string | null }): string {
  const branch = normBank(l.bank_branch);
  if (branch) return `BR:${normBank(l.bank_name)}|${branch}`;
  return String(l.ifsc ?? "").trim().toUpperCase();
}
const normBankSql = (col: any) => sql`UPPER(BTRIM(REGEXP_REPLACE(COALESCE(${col}, ''), '[[:space:]]+', ' ', 'g')))`;
export const branchKeySql = (alias: string) => {
  const c = (n: string) => sql.raw(`${alias}.${n}`);
  return sql`(CASE WHEN ${normBankSql(c("bank_branch"))} <> '' THEN 'BR:' || ${normBankSql(c("bank_name"))} || '|' || ${normBankSql(c("bank_branch"))}
    ELSE UPPER(TRIM(COALESCE(${c("ifsc")}, ''))) END)`;
};
/** LEFT JOIN of the cheque (alias c) paying line l of roll w: by branch key, else an older cheque saved by IFSC */
export const chequeJoinSql = () => sql`LEFT JOIN LATERAL (
    SELECT cq.cheque_no, cq.cheque_date FROM wage_cheques cq,
      -- the roll's payment batch; not released yet = the next batch of its month
      (SELECT COALESCE(w.pay_batch, (SELECT COALESCE(MAX(x.pay_batch), 0) + 1 FROM wage_rolls x
         WHERE x.section = w.section AND x.month = w.month AND x.year = w.year)) AS no) b,
      -- the bank account the roll's fund is paid from ('' = AMU Deposit account): '@KEY' on the cheque code
      (SELECT COALESCE((SELECT LEFT(UPPER(REGEXP_REPLACE(COALESCE(rf.paid_from, ''), '[^A-Za-z0-9]', '', 'g')), 20)
         FROM revolving_funds rf WHERE UPPER(rf.payment_code) = UPPER(w.payment_code) LIMIT 1), '') AS k) a
    WHERE cq.section = w.section AND cq.month = w.month AND cq.year = w.year
      -- the branch cheque of the roll's batch ('' = batch 1, '#2', ...); batch 1 also an older per-fund cheque
      AND (cq.payment_code = (CASE WHEN b.no > 1 THEN '#' || b.no ELSE '' END) || (CASE WHEN a.k <> '' THEN '@' || a.k ELSE '' END)
           OR (b.no = 1 AND a.k = '' AND cq.payment_code = UPPER(TRIM(COALESCE(w.payment_code, '')))))
      AND cq.ifsc IN (${branchKeySql("l")}, UPPER(TRIM(COALESCE(l.ifsc, ''))))
    ORDER BY (cq.payment_code = '') DESC, (cq.ifsc = ${branchKeySql("l")}) DESC LIMIT 1) c ON true`;

/** Slip data of one line of a PASSED roll (also used by the admin side) */
export async function slipOfLine(lineId: number, employeeId?: number): Promise<WageSlip | null> {
  const r = await db.execute(sql`
    SELECT l.*, (SELECT rh.name FROM wage_recovery_heads rh WHERE rh.id = l.other_ded_head_id) AS other_ded_head, w.month, w.year, w.head_name, w.payment_code, w.page_no, w.passed_on::text AS passed_on, w.status,
           w.section, w.department_id AS roll_department_id, d.name AS department_name,
           e.salary_asstt, e.pan_number, e.salary_register_no, e.pay_level, e.bank_branch AS employee_bank_branch,
           c.cheque_no, c.cheque_date::text AS cheque_date,
           COALESCE(NULLIF(TRIM(e.uan_no), ''), NULLIF(TRIM(l.uan_no), '')) AS uan_no,
           COALESCE(NULLIF(TRIM(e.esi_no), ''), NULLIF(TRIM(l.esi_no), '')) AS esi_no
    FROM wage_roll_lines l
    JOIN wage_rolls w ON w.id = l.roll_id
    LEFT JOIN departments d ON d.id = w.department_id
    LEFT JOIN employees e ON e.id = l.employee_id
    ${chequeJoinSql()}
    WHERE l.id = ${lineId} ${employeeId ? sql`AND l.employee_id = ${employeeId} AND w.status = 'passed' AND ${RELEASED}` : sql``}`);
  const l = r.rows[0] as any;
  if (!l) return null;
  const periods = await slipPeriods(Number(l.employee_id), Number(l.roll_department_id), Number(l.month), Number(l.year), Number(l.days));
  return {
    epid: l.epid, name: l.name, designation: l.designation, departmentName: l.department_name || "",
    month: Number(l.month), year: Number(l.year),
    category: WAGE_CATEGORY_LABELS[l.category as WageCategory] || clean(l.category),
    basic: Number(l.basic), vda: Number(l.vda), days: Number(l.days),
    gross: Number(l.gross), epf: Number(l.epf), esi: Number(l.esi), mas: Number(l.mas), revStamp: Number(l.rev_stamp) || 0,
    otherDed: Number(l.other_ded) || 0, otherDedNote: recoveryLabel(l) || null,
    totalDeductions: Number(l.gross) - Number(l.net), net: Number(l.net),
    erEpf: Number(l.er_epf_total), erEsi: Number(l.er_esi),
    uanNo: l.uan_no, esiNo: l.esi_no, bankName: l.bank_name, bankAccountMasked: maskAccount(l.bank_account), ifsc: l.ifsc,
    // branch as on the roll; older lines without it fall back to the employee record
    bankBranch: clean(l.bank_branch) || clean(l.employee_bank_branch) || null,
    headName: l.head_name, paymentCode: l.payment_code, pageNo: l.page_no, passedOn: l.passed_on,
    generatedAt: new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }),
    // payroll-style slip header / right column
    dealingCode: clean(l.salary_asstt).toUpperCase() || null,
    sectionLabel: sectionLabel(l.section) || null,
    panNumber: clean(l.pan_number) || null,
    salaryRegisterNo: clean(l.salary_register_no) || null,
    payLevel: clean(l.pay_level) || null,
    bankAccount: digits(l.bank_account) || null,
    chequeNo: l.cheque_no || null,
    chequeDate: l.cheque_date || null,          // YYYY-MM-DD
    periods,                                     // [{ from: DD-MM-YYYY, to, days }]
    monthlyFixed: l.monthly_fixed == null ? null : Number(l.monthly_fixed),
    daysInMonth: Number(l.days_in_month) || new Date(Number(l.year), Number(l.month), 0).getDate(),
  };
}

/** The roll's pay slips were released by the section (its payment batch; SQL condition on wage_rolls w) */
const RELEASED = sql`w.released_at IS NOT NULL`;

export function sendPdf(res: Response, bytes: Uint8Array, filename: string, download = false) {
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `${download ? "attachment" : "inline"}; filename="${filename.replace(/[^\w.-]+/g, "_")}"`);
  res.setHeader("Cache-Control", "private, no-store");
  res.send(Buffer.from(bytes));
}

const wrap = (fn: (req: Request, res: Response) => Promise<any>) => (req: Request, res: Response) =>
  fn(req, res).catch((e) => {
    console.error("[WageSlip]", e);
    if (!res.headersSent) res.status(500).json({ message: "Something went wrong. Please try again." });
  });

export function registerWageSlipPublicRoutes(app: Express) {
  // Section (or Super Admin): reset an employee's pay-slip PIN, e.g. for staff without an
  // e-mail on record. The employee sets a new PIN on the next visit, after the details.
  app.post("/api/admin/fund-employees/:id/reset-slip-pin", wrap(async (req, res) => {
    const admin = await sessionAdmin(req);
    const role = String(admin?.role ?? "");
    const code = String(admin?.userCode ?? "").toUpperCase();
    const isSuper = ["super", "super_admin", "superadmin"].includes(role) && code !== "VEW";
    const section = ["salary", "salary_admin"].includes(role) ? sectionOfAdmin(code) : "salary";
    if (!isSuper && section === "salary") return res.status(403).json({ message: "Only the Accounts, Bill or Students section can reset a pay slip PIN." });
    const id = Number(req.params.id);
    const e = (await db.execute(sql`SELECT id, epid, name, salary_asstt FROM employees WHERE id = ${id}`)).rows[0] as any;
    if (!e || !/^[A-Z]/i.test(clean(e.epid))) return res.status(404).json({ message: "Employee not found." });
    if (!isSuper && !sectionCodes(section).includes(clean(e.salary_asstt).toUpperCase())) {
      return res.status(403).json({ message: "This employee belongs to another section." });
    }
    const had = await db.execute(sql`DELETE FROM wage_slip_pins WHERE employee_id = ${id} RETURNING employee_id`);
    await clearTries(pinKey(id));
    await forgetDevices(id);
    console.log(`[WageSlip] PIN reset for ${e.epid} by ${admin?.name || admin?.email || role}`);
    res.json({ ok: true, hadPin: had.rows.length > 0 });
  }));

  const base = "/api/public/wage-slip";
  app.use(`${base}/login`, rateLimit({ windowMs: 15 * 60_000, max: 30, message: "Too many attempts from this network. Please wait 15 minutes." }));
  app.use(`${base}/identify`, rateLimit({ windowMs: 15 * 60_000, max: 20, message: "Too many attempts from this network. Please wait 15 minutes." }));
  app.use(`${base}/start`, rateLimit({ windowMs: 15 * 60_000, max: 30, message: "Too many attempts from this network. Please wait 15 minutes." }));
  app.use(base, rateLimit({ windowMs: 60_000, max: 120 }));

  // Step 1 of signing in: the Employee ID alone says what comes next - the PIN (a PIN is set)
  // or the details check (first time). An unknown ID gets the same answer as "no PIN yet", so
  // the only thing this tells is whether an ID has a PIN; the details check then needs a match.
  app.post(`${base}/start`, wrap(async (req, res) => {
    const epid = clean(req.body?.epid).toUpperCase();
    if (!/^[A-Z]\d{4}$/.test(epid)) return res.status(400).json({ message: "Enter your Employee ID (e.g. R0001)." });
    const e = (await db.execute(sql`
      SELECT id FROM employees WHERE UPPER(TRIM(epid)) = ${epid} ORDER BY (is_active = 'active') DESC, id LIMIT 1`)).rows[0] as any;
    const row = e ? await pinRow(Number(e.id)) : null;
    res.json({ next: row ? "pin" : "details" });
  }));

  // EPID + date of joining, or EPID + full bank account number
  app.post(`${base}/identify`, wrap(async (req, res) => {
    const epid = clean(req.body?.epid).toUpperCase();
    const joiningDate = clean(req.body?.joiningDate);
    const account = digits(req.body?.bankAccount);
    if (!/^[A-Z]\d{4}$/.test(epid)) return res.status(400).json({ message: "Enter your Employee ID (e.g. R0001)." });
    if (!isIsoDate(joiningDate) && account.length < 6) {
      return res.status(400).json({ message: "Enter your date of joining or your bank account number." });
    }
    if (!(await captchaOk(req.body?.turnstileToken, clientIp(req)))) {
      return res.status(400).json({ message: "Security check failed. Please try again." });
    }
    const key = tryKey(epid, req);
    const minutes = await lockedMinutes(key);
    if (minutes > 0) return res.status(429).json({ message: `Too many wrong attempts. Please try again after ${minutes} minutes.` });

    const e = (await db.execute(sql`
      SELECT id, epid, joining_date::text AS joining_date, bank_account, remarks
      FROM employees WHERE UPPER(TRIM(epid)) = ${epid} ORDER BY (is_active = 'active') DESC, id LIMIT 1`)).rows[0] as any;
    let ok = false;
    if (e) {
      const doj = realJoining(e);
      const acc = digits(e.bank_account);
      ok = (isIsoDate(joiningDate) && !!doj && doj === joiningDate) || (account.length >= 6 && acc.length >= 6 && acc === account);
    }
    if (!e || !ok) {
      await wrongTry(key);
      return res.status(401).json({ message: NO_MATCH });
    }
    await clearTries(key);
    await regenerateKeeping(req);
    delete req.session.slipEmployeeId;
    delete req.session.slipAt;
    delete req.session.slipPinVerified;
    req.session.slipPendingId = Number(e.id);
    req.session.slipPendingAt = Date.now();
    await saveSession(req);
    const pin = await pinRow(Number(e.id));
    res.json({ ok: true, step: pin ? "has-pin" : "set-pin" });
  }));

  // First time (or after an e-mailed PIN): choose a 4-digit PIN
  app.post(`${base}/set-pin`, wrap(async (req, res) => {
    const id = pendingId(req);
    if (!id) return res.status(401).json({ message: "Please enter your details again.", code: "SLIP_REQUIRED" });
    const existing = await pinRow(id);
    if (existing && !req.session.slipPinVerified) return res.status(403).json({ message: "Enter your PIN." });
    const pin = clean(req.body?.pin), confirm = clean(req.body?.confirm);
    if (!PIN_RE.test(pin)) return res.status(400).json({ message: "The PIN must be exactly 6 digits." });
    if (WEAK_PINS.has(pin)) return res.status(400).json({ message: "This PIN is too easy to guess (like 123456 or 111111). Please choose another." });
    if (pin !== confirm) return res.status(400).json({ message: "The two PINs do not match." });
    await db.execute(sql`
      INSERT INTO wage_slip_pins (employee_id, pin_hash, must_change, set_at) VALUES (${id}, ${hashPin(pin)}, false, NOW())
      ON CONFLICT (employee_id) DO UPDATE SET pin_hash = EXCLUDED.pin_hash, must_change = false, set_at = NOW()`);
    await clearTries(pinKey(id));
    await forgetDevices(id);
    await grant(req, id);
    if (req.body?.remember === true) await rememberDevice(req, res, id);
    res.json({ ok: true });
  }));

  // Later visits: Employee ID + PIN (+ captcha)
  app.post(`${base}/login`, wrap(async (req, res) => {
    const epid = clean(req.body?.epid).toUpperCase();
    const pin = clean(req.body?.pin);
    if (!/^[A-Z]\d{4}$/.test(epid)) return res.status(400).json({ message: "Enter your Employee ID (e.g. R0001)." });
    if (!PIN_RE.test(pin)) return res.status(400).json({ message: "Enter your 6-digit PIN." });
    if (!(await captchaOk(req.body?.turnstileToken, clientIp(req)))) {
      return res.status(400).json({ message: "Security check failed. Please try again." });
    }
    const e = (await db.execute(sql`
      SELECT id FROM employees WHERE UPPER(TRIM(epid)) = ${epid} ORDER BY (is_active = 'active') DESC, id LIMIT 1`)).rows[0] as any;
    const key = e ? pinKey(Number(e.id)) : tryKey(epid, req);
    const minutes = await lockedMinutes(key);
    if (minutes > 0) return res.status(429).json({ message: `Too many wrong attempts. Please try again after ${minutes} minutes, or use Forgot PIN.` });
    const row = e ? await pinRow(Number(e.id)) : null;
    if (!e || !row || !pinMatches(pin, row.pin_hash)) {
      await wrongTry(key);
      const left = await lockedMinutes(key);
      return res.status(401).json({ message: left > 0
        ? `Too many wrong attempts. Please try again after ${left} minutes, or use Forgot PIN.`
        : "Employee ID or PIN is wrong. First time here? Use “First time / Forgot PIN” below." });
    }
    await clearTries(key);
    const id = Number(e.id);
    if (row.must_change) {
      // signed in with an e-mailed PIN: choose a new one first
      await regenerateKeeping(req);
      delete req.session.slipEmployeeId;
      req.session.slipPendingId = id;
      req.session.slipPendingAt = Date.now();
      req.session.slipPinVerified = true;
      await saveSession(req);
      return res.json({ ok: true, step: "set-pin" });
    }
    await grant(req, id);
    if (req.body?.remember === true) await rememberDevice(req, res, id);
    res.json({ ok: true });
  }));


  // Forgot PIN: a new random PIN to the employee's own e-mail on record
  app.post(`${base}/forgot-pin`, wrap(async (req, res) => {
    const id = pendingId(req);
    if (!id) return res.status(401).json({ message: "Please enter your details again.", code: "SLIP_REQUIRED" });
    const e = (await db.execute(sql`SELECT name, personal_email FROM employees WHERE id = ${id}`)).rows[0] as any;
    const email = clean(e?.personal_email).toLowerCase();
    if (!EMAIL_RE.test(email)) {
      return res.status(400).json({ message: "No e-mail address is on record for you. Please ask your Department or Section to add your e-mail, then try again." });
    }
    const row = await pinRow(id);
    if (row?.reset_sent_at && Date.now() - new Date(row.reset_sent_at).getTime() < RESET_EVERY_MS) {
      return res.status(429).json({ message: `A PIN was e-mailed a few minutes ago to ${maskEmail(email)}. Please check your inbox (and spam folder).` });
    }
    let pin = "";
    do { pin = String(crypto.randomInt(0, 1000000)).padStart(6, "0"); } while (WEAK_PINS.has(pin));
    const name = clean(e?.name).replace(/[<>&"]/g, "");
    const sent = await sendSimpleEmail(email, "Your pay slip PIN - AMU",
      `<p>Dear ${name},</p>
       <p>Your new PIN for viewing your pay slip is: <b style="font-size:20px;letter-spacing:4px">${pin}</b></p>
       <p>Sign in on the Pay Slip page with your Employee ID and this PIN; you will then be asked to choose your own PIN.</p>
       <p>If you did not ask for this, please inform your Department or Section.</p>`);
    if (!sent.success) return res.status(502).json({ message: "The e-mail could not be sent right now. Please try again later." });
    await db.execute(sql`
      INSERT INTO wage_slip_pins (employee_id, pin_hash, must_change, set_at, reset_sent_at) VALUES (${id}, ${hashPin(pin)}, true, NOW(), NOW())
      ON CONFLICT (employee_id) DO UPDATE SET pin_hash = EXCLUDED.pin_hash, must_change = true, set_at = NOW(), reset_sent_at = NOW()`);
    await clearTries(pinKey(id));
    await forgetDevices(id);
    res.json({ ok: true, sentTo: maskEmail(email) });
  }));

  // Who is identified + the months with a passed wage slip
  app.get(`${base}/me`, wrap(async (req, res) => {
    const e = await identified(req);
    if (!e) return res.status(401).json({ message: "Please identify yourself again.", code: "SLIP_REQUIRED" });
    const r = await db.execute(sql`
      SELECT l.id AS line_id, w.month, w.year, l.net, l.days, d.name AS department_name
      FROM wage_roll_lines l JOIN wage_rolls w ON w.id = l.roll_id LEFT JOIN departments d ON d.id = w.department_id
      WHERE l.employee_id = ${e.id} AND w.status = 'passed' AND ${RELEASED}
      ORDER BY w.year DESC, w.month DESC, l.id DESC`);
    res.json({
      employee: { epid: e.epid, name: e.name, designation: e.designation, departmentName: e.department_name },
      slips: (r.rows as any[]).map((s) => ({
        lineId: Number(s.line_id), month: Number(s.month), year: Number(s.year),
        label: `${MONTHS[Number(s.month)]} ${s.year}`, net: Number(s.net), days: Number(s.days), departmentName: s.department_name,
      })),
    });
  }));

  // One slip (JSON for the screen / print) and as PDF
  app.get(`${base}/slip/:lineId`, wrap(async (req, res) => {
    const e = await identified(req);
    if (!e) return res.status(401).json({ message: "Please identify yourself again.", code: "SLIP_REQUIRED" });
    const slip = await slipOfLine(Number(req.params.lineId), Number(e.id));
    if (!slip) return res.status(404).json({ message: "Pay slip not found." });
    res.json(slip);
  }));
  app.get(`${base}/slip/:lineId/pdf`, wrap(async (req, res) => {
    const e = await identified(req);
    if (!e) return res.status(401).json({ message: "Please identify yourself again.", code: "SLIP_REQUIRED" });
    const slip = await slipOfLine(Number(req.params.lineId), Number(e.id));
    if (!slip) return res.status(404).json({ message: "Pay slip not found." });
    const bytes = await buildWageSlipPdf(slip);
    sendPdf(res, bytes, `wage-slip-${slip.epid}-${slip.year}-${String(slip.month).padStart(2, "0")}.pdf`, req.query.download === "1");
  }));

  app.post(`${base}/logout`, wrap(async (req, res) => {
    endActive(req, "slip");
    delete req.session.slipEmployeeId;
    delete req.session.slipAt;
    delete req.session.slipPendingId;
    delete req.session.slipPendingAt;
    delete req.session.slipPinVerified;
    await saveSession(req);
    await forgetThisDevice(req, res);
    res.json({ ok: true });
  }));
}
