import { test } from "node:test";
import assert from "node:assert/strict";
import { applyDepartmentEditRules } from "./departmentEditRules";

const fund = {
  epid: "R0001", name: "A", designation: "ODW", salary_asstt: "ACC", salaryRegisterNo: "", departmentId: 5,
  employmentStatus: "Revolving Fund", payLevel: "L-0", joiningDate: "2020-05-01", termExpiry: "2027-03-31",
  panNumber: "", aadharCard: "123456789012", bankAccount: "", bankName: "SBI", bankBranch: null, ifsc: null,
  wageCategory: null, fundCode: "4DE09348", fatherName: null, wageMonthlyFixed: null, masApplicable: false,
  epfApplicable: false, uanNo: null, esiApplicable: false, esiNo: "1234567890", esiCovered: false,
  remarks: "", mobileNo: null, address: null, personalEmail: null, officeMemoNo: "", isActive: "active",
};

test("fund staff: department may change only the allowed fields", () => {
  const { updates, dropped } = applyDepartmentEditRules(fund, {
    ...fund,
    name: "B",                         // locked for everyone
    employmentStatus: "Other Fund",    // locked
    joiningDate: "2021-01-01",         // locked
    wageMonthlyFixed: "15000",         // locked
    masApplicable: true,               // locked
    termExpiry: "2028-03-31",          // always
    mobileNo: "9876543210",            // always
    panNumber: "ABCDE1234F",           // blank → may fill
    aadharCard: "999999999999",        // filled → locked
    bankAccount: "12345678",           // blank → may fill
    bankName: "PNB",                   // filled → locked
    fundCode: "4DE00000",              // filled → locked
    wageCategory: "unskilled",         // blank → may fill
    epfApplicable: true, uanNo: "100000000001",  // no UAN yet → may fill
    esiApplicable: true,               // ESI No. on record → locked
  });
  assert.deepEqual(dropped.sort(), ["aadharCard", "bankName", "employmentStatus", "esiApplicable", "fundCode", "joiningDate", "masApplicable", "name", "wageMonthlyFixed"].sort());
  assert.equal(updates.termExpiry, "2028-03-31");
  assert.equal(updates.panNumber, "ABCDE1234F");
  assert.equal(updates.bankAccount, "12345678");
  assert.equal(updates.wageCategory, "unskilled");
  assert.equal(updates.uanNo, "100000000001");
  assert.equal(updates.epfApplicable, true);
});

test("unchanged values and formatting differences are not treated as changes", () => {
  const { dropped } = applyDepartmentEditRules(fund, { ...fund, joiningDate: "2020-05-01T00:00:00.000Z", name: " a ", aadharCard: "123456789012" });
  assert.deepEqual(dropped, []);
});

test("regular staff: only EPID / name / designation / dealing assistant / register no. are locked", () => {
  const reg = { ...fund, epid: "12345", employmentStatus: "Permanent", payLevel: "L-1" };
  const { updates, dropped } = applyDepartmentEditRules(reg, { ...reg, designation: "X", salary_asstt: "MNB", payLevel: "L-2", joiningDate: "2021-01-01", epid: "54321" });
  assert.deepEqual(dropped.sort(), ["designation", "epid", "salary_asstt"].sort());
  assert.equal(updates.payLevel, "L-2");
  assert.equal(updates.joiningDate, "2021-01-01");
});
