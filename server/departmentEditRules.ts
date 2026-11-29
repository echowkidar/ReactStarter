// What a department may change when it edits an employee from its own dashboard.
// The form locks the same fields; this is the server-side guard, so a hand-made request
// cannot change them either. A change to a field the department may not edit is dropped
// (the stored value stays) and reported back in `dropped`.
//
// All employees: EPID (once set), Name, Designation, Dealing Assistant, Salary Register No.
// and the department itself are changed only by the Salary Section / sections / Super Admin.
//
// Letter-EPID (wage / fund) staff — the department may:
//  • always change: Term Expiry, Remarks, mobile, address, e-mail, Office Memo No.,
//    Active / Disabled (with reason and date), and upload documents;
//  • fill in only while still blank: PAN, Aadhaar, bank account, bank name, branch, IFSC,
//    wage category, Payment Code, father's name; EPF + UAN while no UAN is on record;
//    ESI + ESI No. + ESI covered while no ESI No. is on record;
//  • nothing else (employment status, joining date, monthly fixed wages, MAS, pay level, ...).
import { isLetterEpid } from "../shared/employeeKind";

const ALWAYS_LOCKED = new Set(["name", "designation", "salary_asstt", "salaryRegisterNo", "departmentId"]);

const FUND_ALWAYS = new Set([
  "termExpiry", "remarks", "mobileNo", "address", "personalEmail", "officeMemoNo",
  "isActive", "disableReason", "disableWefDate", "disabledAt", "disabledBy",
  "panCardUrl", "bankProofUrl", "aadharCardUrl", "officeMemoUrl", "joiningReportUrl", "termExtensionUrl",
]);
const FUND_FILL_IF_BLANK = new Set([
  "panNumber", "aadharCard", "bankAccount", "bankName", "bankBranch", "ifsc", "wageCategory", "fundCode", "fatherName",
]);
const EPF_GROUP = new Set(["epfApplicable", "uanNo"]);
const ESI_GROUP = new Set(["esiApplicable", "esiNo", "esiCovered"]);

const isBlank = (v: unknown) => v === null || v === undefined || String(v).trim() === "";

/** Comparable form of a stored or submitted value ("2026-01-05T00:00…" → "2026-01-05", "1500.00" → "1500") */
function norm(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return isNaN(v.getTime()) ? "" : v.toISOString().slice(0, 10);
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  if (s !== "" && /^-?\d+(\.\d+)?$/.test(s)) return String(Number(s));
  return s.toUpperCase();
}

/**
 * Removes the changes a department may not make. `cur` is the stored employee (camelCase),
 * `updates` the submitted fields (already normalised). Unchanged values are left alone.
 */
export function applyDepartmentEditRules(cur: Record<string, any>, updates: Record<string, any>): { updates: Record<string, any>; dropped: string[] } {
  const out: Record<string, any> = { ...updates };
  const dropped: string[] = [];
  const fund = isLetterEpid(String(cur.epid ?? ""));
  const epfOpen = isBlank(cur.uanNo);
  const esiOpen = isBlank(cur.esiNo);

  for (const key of Object.keys(updates)) {
    if (!(key in cur)) continue;                          // not an employee column: left to the storage layer
    if (norm(updates[key]) === norm(cur[key])) continue;  // unchanged
    let allowed: boolean;
    if (key === "epid") allowed = isBlank(cur.epid);
    else if (ALWAYS_LOCKED.has(key)) allowed = false;
    else if (!fund) allowed = true;                        // regular staff: as before
    else if (FUND_ALWAYS.has(key)) allowed = true;
    else if (FUND_FILL_IF_BLANK.has(key)) allowed = isBlank(cur[key]);
    else if (EPF_GROUP.has(key)) allowed = epfOpen;
    else if (ESI_GROUP.has(key)) allowed = esiOpen;
    else allowed = false;
    if (!allowed) { delete out[key]; dropped.push(key); }
  }
  return { updates: out, dropped };
}
