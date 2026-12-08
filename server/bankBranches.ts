/**
 * Bank branches list (wage / fund staff, letter EPIDs).
 *  - One row per bank + branch, with its IFSC. The employee forms pick the bank and branch from
 *    this list, so the same branch is never spelt two ways (cheques are grouped by bank + branch).
 *  - A section (Accounts / Bill / Students) or the Super Admin keeps the list (Payroll → Settings → Banks).
 *  - Changing a row also corrects the letter-EPID employees that had its old spelling; spellings of
 *    employees that are not in the list can be corrected to a row of the list in one step.
 */
import type { Express, Request, Response } from "express";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { sessionAdmin, sessionDepartmentId } from "./auth";
import { actor, adminOnly } from "./wagePayroll";
import { IFSC_RE, DEFAULT_ACCOUNT_DIGITS, accountDigitsError, parseDigits, bankKey } from "../shared/wagePayroll";

/** Account number digits of each bank (app_settings "bank_account_digits"; the defaults until the section changes one) */
export async function accountDigitRules(): Promise<Record<string, number[]>> {
  const r = await db.execute(sql`SELECT value FROM app_settings WHERE key = 'bank_account_digits'`);
  try { const v = JSON.parse((r.rows[0] as any)?.value || "null"); if (v && typeof v === "object") return { ...DEFAULT_ACCOUNT_DIGITS, ...v }; } catch { /* defaults */ }
  return { ...DEFAULT_ACCOUNT_DIGITS };
}

/**
 * Letter-EPID employee being saved: the account number must be digits only and of the bank's length —
 * judged only when the account number or the bank is being changed, so other edits of an old record still save.
 */
async function checkAccountDigits(body: any, current?: any): Promise<string | null> {
  const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
  if (!has("bankAccount") && !has("bankName")) return null;
  const noSpace = (v: unknown) => String(v ?? "").replace(/\s+/g, "");
  if (has("bankAccount")) body.bankAccount = noSpace(body.bankAccount);
  const oldAcc = noSpace(current?.bankAccount ?? current?.bank_account);
  const acc = has("bankAccount") ? body.bankAccount : oldAcc;
  const bank = has("bankName") ? body.bankName : current?.bankName ?? current?.bank_name;
  if (current && acc === oldAcc && bankKey(bank) === bankKey(current?.bankName ?? current?.bank_name)) return null;
  return accountDigitsError(acc, bank, await accountDigitRules());
}

/** Same normalising as the cheque grouping: spaces collapsed, upper case */
export const normBank = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim().toUpperCase();
const normSql = (col: any) => sql`UPPER(BTRIM(REGEXP_REPLACE(COALESCE(${col}, ''), '[[:space:]]+', ' ', 'g')))`;
const LETTER_EPID = sql`e.epid ~ '^[A-Za-z]'`;

/** Roll lines keep the bank details they were built with. A corrected spelling (or IFSC) also goes to the
 *  lines of months whose pay slips are not released yet, and a cheque already entered for the old spelling
 *  moves to the new one — so the cheque list and bank letters show the right branch without a rebuild.
 *  Released months stay as they were paid. */
async function fixRollLines(tx: any, fromBank: string, fromBranch: string, to: { bank_name: string; branch_name: string; ifsc: string | null }) {
  if (!fromBranch) return 0;
  const r = await tx.execute(sql`
    UPDATE wage_roll_lines l SET bank_name = ${to.bank_name}, bank_branch = ${to.branch_name}, ifsc = COALESCE(${to.ifsc}, l.ifsc)
    FROM wage_rolls w
    WHERE w.id = l.roll_id
      AND NOT EXISTS (SELECT 1 FROM wage_slip_release s WHERE s.section = w.section AND s.month = w.month AND s.year = w.year)
      AND ${normSql(sql`l.bank_name`)} = ${fromBank} AND ${normSql(sql`l.bank_branch`)} = ${fromBranch}
      AND (l.bank_name IS DISTINCT FROM ${to.bank_name} OR l.bank_branch IS DISTINCT FROM ${to.branch_name}
           OR (${to.ifsc}::text IS NOT NULL AND l.ifsc IS DISTINCT FROM ${to.ifsc}))`);
  const oldKey = `BR:${fromBank}|${fromBranch}`, newKey = `BR:${normBank(to.bank_name)}|${normBank(to.branch_name)}`;
  if (oldKey !== newKey) {
    await tx.execute(sql`
      UPDATE wage_cheques c SET ifsc = ${newKey}, bank_name = ${to.bank_name}, branch = ${to.branch_name}
      WHERE c.ifsc = ${oldKey}
        AND NOT EXISTS (SELECT 1 FROM wage_slip_release s WHERE s.section = c.section AND s.month = c.month AND s.year = c.year)
        AND NOT EXISTS (SELECT 1 FROM wage_cheques d WHERE d.section = c.section AND d.month = c.month AND d.year = c.year
                          AND d.payment_code = c.payment_code AND d.ifsc = ${newKey})`);
  }
  return r.rowCount ?? 0;
}

export type BankBranch = { id: number; bankName: string; branchName: string; ifsc: string | null; isActive: boolean };

const rowOf = (r: any): BankBranch => ({
  id: Number(r.id), bankName: r.bank_name, branchName: r.branch_name, ifsc: r.ifsc || null, isActive: r.is_active !== false,
});

export async function bankBranches(activeOnly = false): Promise<BankBranch[]> {
  const r = await db.execute(sql`
    SELECT id, bank_name, branch_name, ifsc, is_active FROM bank_branches
    ${activeOnly ? sql`WHERE is_active` : sql``}
    ORDER BY bank_name, branch_name`);
  return (r.rows as any[]).map(rowOf);
}

/**
 * Letter-EPID employee being saved: bank name + branch must be one of the list (when the list has rows
 * and the bank details are being changed). The list's spelling and IFSC are written to the employee.
 * Returns an error message, or null.
 */
export async function applyBankList(body: any, current?: any): Promise<string | null> {
  const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
  const digitErr = await checkAccountDigits(body, current);
  if (digitErr) return digitErr;
  if (!has("bankName") && !has("bankBranch")) return null;
  const bank = normBank(has("bankName") ? body.bankName : current?.bankName ?? current?.bank_name);
  const branch = normBank(has("bankBranch") ? body.bankBranch : current?.bankBranch ?? current?.bank_branch);
  const oldBank = normBank(current?.bankName ?? current?.bank_name);
  const oldBranch = normBank(current?.bankBranch ?? current?.bank_branch);
  if (!bank && !branch) return null;
  const list = await bankBranches(true);
  if (!list.length) return null; // list not made yet
  const hit = list.find((b) => normBank(b.bankName) === bank && normBank(b.branchName) === branch);
  if (!hit) {
    if (current && bank === oldBank && branch === oldBranch) return null; // not changed (old spelling stays until corrected)
    return "Choose the bank and the branch from the list (Payroll → Settings → Banks).";
  }
  body.bankName = hit.bankName;
  body.bankBranch = hit.branchName;
  if (hit.ifsc) body.ifsc = hit.ifsc;
  return null;
}

/** Same check for the Excel import: the list's spelling when found, else a warning (row still imported) */
export function matchBankList(list: BankBranch[], bankName: unknown, branch: unknown): BankBranch | null {
  const b = normBank(bankName), br = normBank(branch);
  return list.find((x) => normBank(x.bankName) === b && normBank(x.branchName) === br) ?? null;
}

const wrap = (fn: (req: Request, res: Response) => Promise<any>) => (req: Request, res: Response) =>
  fn(req, res).catch((err) => {
    console.error("[bank-branches]", err);
    res.status(500).json({ message: "Something went wrong. Please try again." });
  });

function cleanRow(body: any): { bankName: string; branchName: string; ifsc: string | null; isActive: boolean } | string {
  const bankName = normBank(body?.bankName).slice(0, 100);
  const branchName = normBank(body?.branchName).slice(0, 100);
  const ifsc = String(body?.ifsc ?? "").replace(/\s+/g, "").toUpperCase();
  if (!bankName) return "Enter the bank name.";
  if (!branchName) return "Enter the branch name.";
  if (ifsc && !IFSC_RE.test(ifsc)) return "IFSC must be 11 characters, e.g. SBIN0001234";
  return { bankName, branchName, ifsc: ifsc || null, isActive: body?.isActive !== false };
}

export function registerBankBranchRoutes(app: Express) {
  const base = "/api/admin/payroll/banks";

  // The list for the employee forms: any admin or department login
  app.get("/api/bank-branches", wrap(async (req, res) => {
    const admin = await sessionAdmin(req).catch(() => null);
    const dept = admin ? null : await sessionDepartmentId(req).catch(() => null);
    if (!admin && !dept) return res.status(401).json({ message: "Please log in" });
    const rules = await accountDigitRules();
    res.json((await bankBranches(true)).map(({ id, bankName, branchName, ifsc }) => ({ id, bankName, branchName, ifsc, accountDigits: rules[bankKey(bankName)] || [] })));
  }));

  // The list with staff counts, and the spellings of employees that are not in the list
  app.get(base, wrap(async (req, res) => {
    if (!(await actor(req, res, req.query.section))) return;
    const list = await bankBranches();
    const counts = await db.execute(sql`
      SELECT ${normSql(sql`e.bank_name`)} AS bank, ${normSql(sql`e.bank_branch`)} AS branch,
             MIN(e.bank_name) AS bank_name, MIN(e.bank_branch) AS bank_branch,
             STRING_AGG(DISTINCT UPPER(TRIM(e.ifsc)), ', ') FILTER (WHERE COALESCE(TRIM(e.ifsc), '') <> '') AS ifsc,
             COUNT(*)::int AS employees
      FROM employees e
      WHERE ${LETTER_EPID} AND (COALESCE(TRIM(e.bank_name), '') <> '' OR COALESCE(TRIM(e.bank_branch), '') <> '')
      GROUP BY 1, 2 ORDER BY 1, 2`);
    const used = new Map<string, number>();
    const notInList: any[] = [];
    for (const r of counts.rows as any[]) {
      const key = `${r.bank}|${r.branch}`;
      const hit = list.find((b) => `${normBank(b.bankName)}|${normBank(b.branchName)}` === key);
      if (hit) used.set(key, (used.get(key) || 0) + r.employees);
      else notInList.push({ bankName: r.bank_name || "", branchName: r.bank_branch || "", ifsc: r.ifsc || "", employees: r.employees });
    }
    // Old spellings still on roll lines of months not released yet (the staff record was corrected after the roll was built)
    const onRolls = await db.execute(sql`
      SELECT ${normSql(sql`l.bank_name`)} AS bank, ${normSql(sql`l.bank_branch`)} AS branch,
             MIN(l.bank_name) AS bank_name, MIN(l.bank_branch) AS bank_branch, COUNT(*)::int AS lines
      FROM wage_roll_lines l JOIN wage_rolls w ON w.id = l.roll_id
      WHERE COALESCE(TRIM(l.bank_branch), '') <> ''
        AND NOT EXISTS (SELECT 1 FROM wage_slip_release s WHERE s.section = w.section AND s.month = w.month AND s.year = w.year)
      GROUP BY 1, 2`);
    for (const r of onRolls.rows as any[]) {
      const key = `${r.bank}|${r.branch}`;
      if (list.some((b) => `${normBank(b.bankName)}|${normBank(b.branchName)}` === key)) continue;
      const same = notInList.find((x) => `${normBank(x.bankName)}|${normBank(x.branchName)}` === key);
      if (same) same.rollLines = r.lines;
      else notInList.push({ bankName: r.bank_name || "", branchName: r.bank_branch || "", ifsc: "", employees: 0, rollLines: r.lines });
    }
    // Account number digits of each bank in the list, and the staff whose number does not fit
    const rules = await accountDigitRules();
    const accs = (await db.execute(sql`
      SELECT e.id, e.epid, e.name, e.is_active, d.name AS department, e.bank_name, e.bank_branch,
             REGEXP_REPLACE(COALESCE(e.bank_account, ''), '[[:space:]]+', '', 'g') AS acc
      FROM employees e LEFT JOIN departments d ON d.id = e.department_id
      WHERE ${LETTER_EPID} AND COALESCE(TRIM(e.bank_account), '') <> ''`)).rows as any[];
    // the banks of the list, and banks of staff that have a rule (staff not yet on the list's spelling)
    const banks = [...new Set([...list.map((b) => bankKey(b.bankName)), ...accs.map((e) => bankKey(e.bank_name)).filter((b) => b in rules)])].sort()
      .map((bankName) => ({ bankName, digits: rules[bankName] || [], isDefault: JSON.stringify(rules[bankName] || []) === JSON.stringify(DEFAULT_ACCOUNT_DIGITS[bankName] || []) }));
    const badAccounts = accs.flatMap((e) => {
      const err = accountDigitsError(e.acc, e.bank_name, rules);
      if (!err) return [];
      const acc = String(e.acc);
      return [{ employeeId: Number(e.id), epid: e.epid, name: e.name, department: e.department || "", active: e.is_active === "active",
        bankName: e.bank_name || "", branchName: e.bank_branch || "", digits: acc.length, nonDigits: !/^\d+$/.test(acc),
        expected: rules[bankKey(e.bank_name)] || [], accountEnd: acc.slice(-4) }];
    }).sort((x, y) => x.bankName.localeCompare(y.bankName) || x.department.localeCompare(y.department) || String(x.name).localeCompare(String(y.name)));
    res.json({
      list: list.map((b) => ({ ...b, employees: used.get(`${normBank(b.bankName)}|${normBank(b.branchName)}`) || 0 })),
      notInList, banks, badAccounts,
    });
  }));

  // Account number digits of one bank (the section admin): { bankName, digits: "11" | "10, 11" | "" (no check) }
  app.put(`${base}/account-digits`, wrap(async (req, res) => {
    const who = await actor(req, res, req.body?.section);
    if (!who) return;
    if (!adminOnly(who, res, "Changing the account number digits")) return;
    const bankName = bankKey(req.body?.bankName);
    if (!bankName) return res.status(400).json({ message: "Choose the bank." });
    const text = String(req.body?.digits ?? "").trim();
    const digits = text ? parseDigits(text) : [];
    if (!digits) return res.status(400).json({ message: "Digits must be numbers from 6 to 20, e.g. 11 or 10, 11." });
    const rules = await accountDigitRules();
    rules[bankName] = digits;
    await db.execute(sql`
      INSERT INTO app_settings (key, value) VALUES ('bank_account_digits', ${JSON.stringify(rules)})
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    console.log(`[bank-branches] account digits of ${bankName}: ${digits.join(",") || "no check"} by ${who.name}`);
    res.json({ bankName, digits });
  }));

  // Add / change one row; a change also corrects the employees that had the old spelling / IFSC
  app.put(base, wrap(async (req, res) => {
    const who = await actor(req, res, req.body?.section);
    if (!who) return;
    const v = cleanRow(req.body);
    if (typeof v === "string") return res.status(400).json({ message: v });
    const id = Number(req.body?.id) || 0;
    // a dealing assistant may add a new branch (for a new employee) but not change or switch off one in the list
    if (who.isAssistant && (id || !v.isActive)) return res.status(403).json({ message: "Changing a bank branch in the list is done by the section admin. A dealing assistant can only add a new one." });
    const clash = await db.execute(sql`
      SELECT id FROM bank_branches WHERE UPPER(bank_name) = ${v.bankName} AND UPPER(branch_name) = ${v.branchName} AND id <> ${id}`);
    if (clash.rows.length) return res.status(400).json({ message: "This bank and branch is already in the list." });
    let updatedEmployees = 0;
    await db.transaction(async (tx) => {
      if (id) {
        const old = (await tx.execute(sql`SELECT * FROM bank_branches WHERE id = ${id} FOR UPDATE`)).rows[0] as any;
        if (!old) throw Object.assign(new Error("not found"), { status: 404 });
        await tx.execute(sql`
          UPDATE bank_branches SET bank_name = ${v.bankName}, branch_name = ${v.branchName}, ifsc = ${v.ifsc},
            is_active = ${v.isActive}, updated_by = ${who.name}, updated_at = NOW() WHERE id = ${id}`);
        const r = await tx.execute(sql`
          UPDATE employees e SET bank_name = ${v.bankName}, bank_branch = ${v.branchName},
            ifsc = COALESCE(${v.ifsc}, e.ifsc)
          WHERE ${LETTER_EPID} AND ${normSql(sql`e.bank_name`)} = ${normBank(old.bank_name)}
            AND ${normSql(sql`e.bank_branch`)} = ${normBank(old.branch_name)}
            AND (e.bank_name IS DISTINCT FROM ${v.bankName} OR e.bank_branch IS DISTINCT FROM ${v.branchName}
                 OR (${v.ifsc}::text IS NOT NULL AND e.ifsc IS DISTINCT FROM ${v.ifsc}))`);
        updatedEmployees = r.rowCount ?? 0;
        await fixRollLines(tx, normBank(old.bank_name), normBank(old.branch_name), { bank_name: v.bankName, branch_name: v.branchName, ifsc: v.ifsc });
      } else {
        await tx.execute(sql`
          INSERT INTO bank_branches (bank_name, branch_name, ifsc, is_active, updated_by, updated_at)
          VALUES (${v.bankName}, ${v.branchName}, ${v.ifsc}, ${v.isActive}, ${who.name}, NOW())`);
        // staff already having this bank + branch (other case / spaces) take the list's spelling and IFSC
        const r = await tx.execute(sql`
          UPDATE employees e SET bank_name = ${v.bankName}, bank_branch = ${v.branchName}, ifsc = COALESCE(${v.ifsc}, e.ifsc)
          WHERE ${LETTER_EPID} AND ${normSql(sql`e.bank_name`)} = ${v.bankName} AND ${normSql(sql`e.bank_branch`)} = ${v.branchName}
            AND (e.bank_name IS DISTINCT FROM ${v.bankName} OR e.bank_branch IS DISTINCT FROM ${v.branchName}
                 OR (${v.ifsc}::text IS NOT NULL AND e.ifsc IS DISTINCT FROM ${v.ifsc}))`);
        updatedEmployees = r.rowCount ?? 0;
        await fixRollLines(tx, v.bankName, v.branchName, { bank_name: v.bankName, branch_name: v.branchName, ifsc: v.ifsc });
      }
    }).catch((e) => { if (e?.status === 404) return res.status(404).json({ message: "Not found" }); throw e; });
    if (res.headersSent) return;
    res.json({ ok: true, updatedEmployees });
  }));

  // Correct one wrong spelling (as found on employees) to a row of the list
  app.post(`${base}/correct`, wrap(async (req, res) => {
    const who = await actor(req, res, req.body?.section);
    if (!who || !adminOnly(who, res, "Correcting bank spellings")) return;
    const toId = Number(req.body?.toId) || 0;
    const to = (await db.execute(sql`SELECT * FROM bank_branches WHERE id = ${toId}`)).rows[0] as any;
    if (!to) return res.status(400).json({ message: "Choose the bank and branch to correct to." });
    const fromBank = normBank(req.body?.bankName), fromBranch = normBank(req.body?.branchName);
    if (!fromBank && !fromBranch) return res.status(400).json({ message: "Nothing to correct." });
    const n = await db.transaction(async (tx) => {
      const r = await tx.execute(sql`
        UPDATE employees e SET bank_name = ${to.bank_name}, bank_branch = ${to.branch_name},
          ifsc = COALESCE(${to.ifsc}, e.ifsc)
        WHERE ${LETTER_EPID} AND ${normSql(sql`e.bank_name`)} = ${fromBank} AND ${normSql(sql`e.bank_branch`)} = ${fromBranch}`);
      await fixRollLines(tx, fromBank, fromBranch, to);
      return r.rowCount ?? 0;
    });
    res.json({ ok: true, updatedEmployees: n });
  }));
}
