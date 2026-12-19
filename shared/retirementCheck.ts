/**
 * Retirement Check for attendance (department create / edit; the Salary Section only gets the warning).
 *
 * The retirement date is the actual retirement date from the payroll master, else the date of retirement.
 *  - Not re-employed: attendance can go up to the retirement day, not after it (a term of appointment that runs
 *    longer is ignored). Attendance of earlier periods can still be sent.
 *  - Re-employed: the retirement date does not stop the attendance, but days after it need a term of
 *    appointment that covers them.
 *  - Not re-employed and the attendance has days of the retirement month: this is the last payment. The
 *    department is told to send the Letter of Dues / No Dues Report to the Salary Section before the 20th,
 *    and DUES_REMARK goes in the Remarks (a department cannot take it out).
 * Employees without a retirement date in the payroll master, and letter-EPID staff, are not checked.
 */

export const DUES_REMARK = "Dues / No Dues Report will be sent soon.";
export const LAST_PAYMENT_MESSAGE =
  "This is the employee's last payment. Send the attendance only if the Letter of Dues / No Dues Report " +
  "can be sent / issued to the Salary Section before the 20th.";

/** What the app knows of an employee for the check (dates as YYYY-MM-DD) */
export type RetireInfo = {
  retireDate: string | null;
  /** true / false; null = not known (the payroll master value was not read yet) */
  reEmployed: boolean | null;
  termExpiry: string | null;
};

export type RetirementIssue =
  /** not re-employed: days after the retirement date */
  | { kind: "after_retirement"; retireDate: string; lastDay: string; canTrim: boolean }
  /** re-employed: days after the retirement date, the term of appointment does not cover them */
  | { kind: "reemployed_term"; retireDate: string; lastDay: string; termExpiry: string | null };

export type RetirementResult = { issue: RetirementIssue | null; lastPayment: boolean; retireDate: string | null };

/** "31-12-26" / "31-12-2026" / "2026-12-31" → "2026-12-31"; anything else → null */
export function isoDay(v: unknown): string | null {
  const s = String(v ?? "").trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/);
  if (!m) return null;
  const y = m[3].length === 2 ? `20${m[3]}` : m[3];
  return `${y}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`;
}

/** Retirement date from the two payroll master dates: the actual one wins */
export function retirementDateOf(actual: unknown, normal: unknown): string | null {
  return isoDay(actual) || isoDay(normal);
}

/** Re-employed value of the payroll master: Y → true; N / empty → false; not read at all → null */
export function reEmployedOf(hasValue: boolean, value: unknown): boolean | null {
  if (!hasValue) return null;
  return String(value ?? "").trim().toUpperCase() === "Y";
}

export function checkRetirement(info: RetireInfo | null | undefined, periods: Array<{ fromDate: unknown; toDate: unknown }>): RetirementResult {
  const retireDate = isoDay(info?.retireDate);
  const none: RetirementResult = { issue: null, lastPayment: false, retireDate };
  if (!info || !retireDate) return none;
  const valid = periods
    .map((p) => ({ from: isoDay(p.fromDate), to: isoDay(p.toDate) }))
    .filter((p): p is { from: string; to: string } => !!p.from && !!p.to && p.from <= p.to);
  if (!valid.length) return none;
  const lastDay = valid.reduce((a, p) => (p.to > a ? p.to : a), valid[0].to);
  const monthStart = `${retireDate.slice(0, 7)}-01`;

  if (info.reEmployed === true) {
    if (lastDay <= retireDate) return none;
    const term = isoDay(info.termExpiry);
    if (term && term >= lastDay) return none;
    return { issue: { kind: "reemployed_term", retireDate, lastDay, termExpiry: term }, lastPayment: false, retireDate };
  }

  // Not re-employed (or not known yet): the last payment is the attendance of the retirement month
  const lastPayment = valid.some((p) => p.to >= monthStart && p.from <= retireDate);
  // Days after the retirement day are stopped only when the master says "not re-employed"
  if (info.reEmployed === false && lastDay > retireDate) {
    const canTrim = valid.some((p) => p.from <= retireDate);
    return { issue: { kind: "after_retirement", retireDate, lastDay, canTrim }, lastPayment, retireDate };
  }
  return { issue: null, lastPayment, retireDate };
}

/** Periods cut at the retirement day (periods that start after it are dropped). Days are left to the caller. */
export function trimToRetirement<P extends { fromDate: string; toDate: string }>(periods: P[], retireDate: string, formatDay: (iso: string) => string): P[] {
  return periods.flatMap((p) => {
    const from = isoDay(p.fromDate), to = isoDay(p.toDate);
    if (!from || !to) return [p];
    if (from > retireDate) return [];
    if (to <= retireDate) return [p];
    return [{ ...p, toDate: formatDay(retireDate) }];
  });
}

/** Remarks with DUES_REMARK in them (added once, after what is there) */
export function withDuesRemark(remarks: unknown): string {
  const r = String(remarks ?? "").trim();
  if (r.toLowerCase().includes(DUES_REMARK.toLowerCase())) return r;
  return r ? `${r}; ${DUES_REMARK}` : DUES_REMARK;
}

/** Index of the period that carries DUES_REMARK: the last one with days of the retirement month */
export function duesRemarkPeriodIndex(periods: Array<{ fromDate: unknown; toDate: unknown }>, retireDate: string): number {
  const monthStart = `${retireDate.slice(0, 7)}-01`;
  let best = -1, bestTo = "";
  periods.forEach((p, i) => {
    const from = isoDay(p.fromDate), to = isoDay(p.toDate);
    if (from && to && to >= monthStart && from <= retireDate && to >= bestTo) { best = i; bestTo = to; }
  });
  return best;
}

/** Message for an issue (shown in the popup and sent by the server) */
export function issueMessage(issue: RetirementIssue, dmy: (iso: string) => string): string {
  if (issue.kind === "after_retirement") {
    return `Retires on ${dmy(issue.retireDate)} and is not re-employed: attendance can go up to ${dmy(issue.retireDate)} only (now up to ${dmy(issue.lastDay)}).`;
  }
  return issue.termExpiry
    ? `Re-employed after retirement on ${dmy(issue.retireDate)}: the term of appointment ends ${dmy(issue.termExpiry)}, before ${dmy(issue.lastDay)}. Update the term.`
    : `Re-employed after retirement on ${dmy(issue.retireDate)}: enter the term of appointment to send attendance after it.`;
}

/** "2026-12-31" → "31-12-26" (the attendance form's format) */
export const dmyShort = (iso: string) => `${iso.slice(8, 10)}-${iso.slice(5, 7)}-${iso.slice(2, 4)}`;
