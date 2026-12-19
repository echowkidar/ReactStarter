// Run: npx tsx --test shared/retirementCheck.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkRetirement, trimToRetirement, withDuesRemark, duesRemarkPeriodIndex, isoDay, retirementDateOf, reEmployedOf,
  dmyShort, DUES_REMARK,
} from "./retirementCheck";

const notRe = (retireDate: string | null, termExpiry: string | null = null) => ({ retireDate, reEmployed: false, termExpiry });
const p = (fromDate: string, toDate: string, remarks = "") => ({ fromDate, toDate, remarks });

test("dates", () => {
  assert.equal(isoDay("31-12-26"), "2026-12-31");
  assert.equal(isoDay("1-2-2027"), "2027-02-01");
  assert.equal(isoDay("2026-12-31T00:00:00"), "2026-12-31");
  assert.equal(isoDay(""), null);
  assert.equal(retirementDateOf("2026-11-30", "2026-12-31"), "2026-11-30");
  assert.equal(retirementDateOf(null, "2026-12-31"), "2026-12-31");
  assert.equal(reEmployedOf(true, "y"), true);
  assert.equal(reEmployedOf(true, null), false);
  assert.equal(reEmployedOf(false, undefined), null);
});

test("no retirement date or no periods: nothing", () => {
  assert.deepEqual(checkRetirement(notRe(null), [p("01-12-26", "31-12-26")]).issue, null);
  assert.equal(checkRetirement(notRe("2026-12-31"), []).lastPayment, false);
});

test("retirement in the month: last payment, up to the retirement day allowed", () => {
  const r = checkRetirement(notRe("2026-12-31"), [p("01-12-26", "31-12-26")]);
  assert.equal(r.issue, null);
  assert.equal(r.lastPayment, true);
  const mid = checkRetirement(notRe("2026-12-15"), [p("01-12-26", "15-12-26")]);
  assert.equal(mid.lastPayment, true);
});

test("days after retirement (not re-employed) are stopped, even with a longer term", () => {
  const r = checkRetirement(notRe("2026-12-15", "2027-03-31"), [p("01-12-26", "31-12-26")]);
  assert.equal(r.issue?.kind, "after_retirement");
  assert.equal(r.lastPayment, true);
  assert.equal(r.issue?.kind === "after_retirement" && r.issue.canTrim, true);
  const later = checkRetirement(notRe("2026-10-31"), [p("01-12-26", "31-12-26")]);
  assert.equal(later.issue?.kind === "after_retirement" && later.issue.canTrim, false);
  assert.equal(later.lastPayment, false);
});

test("earlier attendance before retirement is fine", () => {
  const r = checkRetirement(notRe("2026-12-31"), [p("01-09-26", "30-09-26")]);
  assert.equal(r.issue, null);
  assert.equal(r.lastPayment, false);
});

test("re-employed: needs a term that covers days after retirement", () => {
  const base = { retireDate: "2026-06-30", reEmployed: true };
  assert.equal(checkRetirement({ ...base, termExpiry: "2027-06-30" }, [p("01-12-26", "31-12-26")]).issue, null);
  assert.equal(checkRetirement({ ...base, termExpiry: null }, [p("01-12-26", "31-12-26")]).issue?.kind, "reemployed_term");
  assert.equal(checkRetirement({ ...base, termExpiry: "2026-12-15" }, [p("01-12-26", "31-12-26")]).issue?.kind, "reemployed_term");
  // re-employed: never the last-payment remark
  assert.equal(checkRetirement({ ...base, termExpiry: null }, [p("01-06-26", "30-06-26")]).lastPayment, false);
});

test("re-employed not known yet: no stop, last payment still flagged", () => {
  const r = checkRetirement({ retireDate: "2026-12-15", reEmployed: null, termExpiry: null }, [p("01-12-26", "31-12-26")]);
  assert.equal(r.issue, null);
  assert.equal(r.lastPayment, true);
});

test("trim, remark", () => {
  const t = trimToRetirement([p("16-11-26", "30-11-26"), p("01-12-26", "31-12-26"), p("01-01-27", "31-01-27")], "2026-12-15", dmyShort);
  assert.deepEqual(t.map((x) => [x.fromDate, x.toDate]), [["16-11-26", "30-11-26"], ["01-12-26", "15-12-26"]]);
  assert.equal(withDuesRemark(""), DUES_REMARK);
  assert.equal(withDuesRemark("Leave 2 days"), `Leave 2 days; ${DUES_REMARK}`);
  assert.equal(withDuesRemark(`x; ${DUES_REMARK}`), `x; ${DUES_REMARK}`);
  assert.equal(duesRemarkPeriodIndex([p("16-11-26", "30-11-26"), p("01-12-26", "15-12-26")], "2026-12-15"), 1);
  assert.equal(duesRemarkPeriodIndex([p("01-09-26", "30-09-26")], "2026-12-15"), -1);
});
