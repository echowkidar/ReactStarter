import { isTermedStatus, isLetterEpid } from "@shared/employeeKind";
import React, { useState, useEffect } from "react";
import { LIVE_CHANGE_EVENT } from "@/hooks/useDepartmentLiveUpdates";
import { useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { TermCheckDialog, type TermIssue } from "@/components/forms/term-check-dialog";
import { RetirementCheckDialog, type RetirementPending } from "@/components/forms/retirement-check-dialog";
import { checkRetirement, trimToRetirement, withDuesRemark, duesRemarkPeriodIndex, issueMessage, dmyShort, isoDay, DUES_REMARK, LAST_PAYMENT_MESSAGE, type RetireInfo, type RetirementResult } from "@shared/retirementCheck";
import { apiRequest } from "@/lib/queryClient";
import { getCurrentDepartment } from "@/lib/auth";
import { getPayLevelOrder } from "@/lib/pay-levels";
import { Button } from "@/components/ui/button";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Loader2, Plus, X, ChevronsLeft, ChevronsRight, AlertTriangle, Undo2 } from "lucide-react";
import { useToast } from "@/hooks/use-toast";

const months = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"
];

const currentYear = new Date().getFullYear();
const years = Array.from({ length: 5 }, (_, i) => currentYear - 2 + i);

const AUTO_REMARK_TEXT = "No break in the previous month as well";

// ── Term Check ──────────────────────────────────────────────────────────────
// A Temporary / Probation employee whose term ends before the attendance period
// must have the term updated, or a reason written in Remarks, e.g.
// "Term upto 31-10-26 - Extension order awaited". That remark is what marks the
// employee as dealt with, so deleting it brings the warning back.
// A reason must follow the dash — "Term upto 15-11-26 - " alone does not count
const TERM_REMARK_TEST = /Term (upto \d{2}-\d{2}-\d{2}|not entered) - *[^;\s]/;
const TERM_REMARK_STRIP = /(;\s*)?Term (upto \d{2}-\d{2}-\d{2}|not entered) - [^;]*/g;

const stripTermRemark = (remarks: string): string =>
  (remarks || "").replace(TERM_REMARK_STRIP, "").replace(/^\s*;\s*/, "").trim();

// Term expiry is stored as YYYY-MM-DD (date input); older / imported values may be DD-MM-YYYY
const parseTermExpiry = (value: string | null | undefined): Date | null => {
  if (!value) return null;
  const v = String(value).trim().slice(0, 10);
  let m = v.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  m = v.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (m) {
    const y = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3]);
    return new Date(y, Number(m[2]) - 1, Number(m[1]));
  }
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : new Date(d.getFullYear(), d.getMonth(), d.getDate());
};

// Utility function to format date to DD-MM-YY
const formatDateForDisplay = (date: Date): string => {
  const day = date.getDate().toString().padStart(2, '0');
  const month = (date.getMonth() + 1).toString().padStart(2, '0');
  const year = date.getFullYear().toString().slice(-2);
  return `${day}-${month}-${year}`;
};

// Utility function to convert DD-MM-YY or DD-MM-YYYY to YYYY-MM-DD for input type="date"
const formatDateForInput = (dateStr: string): string => {
  if (!dateStr || typeof dateStr !== 'string' || !dateStr.includes('-')) {
    return "";
  }
  try {
    const parts = dateStr.split('-');
    if (parts.length !== 3) return "";
    const [d, m, rawYear] = parts;
    const y = rawYear.length === 2 ? `20${rawYear}` : rawYear;
    return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  } catch (error) {
    return "";
  }
};

// Utility function to convert YYYY-MM-DD to DD-MM-YY
const formatDateFromInput = (dateStr: string): string => {
  if (!dateStr || typeof dateStr !== 'string' || !dateStr.includes('-')) {
    return "";
  }
  try {
    const parts = dateStr.split('-');
    if (parts.length !== 3) return "";
    const [y, m, d] = parts;
    return `${d.padStart(2, '0')}-${m.padStart(2, '0')}-${y.slice(-2)}`;
  } catch (error) {
    return "";
  }
};

const parseDateFromDisplay = (dateStr: string): Date => {
  if (!dateStr || typeof dateStr !== 'string' || !dateStr.includes('-')) return new Date(NaN);
  const parts = dateStr.split('-').map(Number);
  if (parts.length !== 3) return new Date(NaN);
  const [day, month, rawYear] = parts;
  if (isNaN(day) || isNaN(month) || isNaN(rawYear)) return new Date(NaN);
  const year = rawYear < 100 ? 2000 + rawYear : rawYear;
  return new Date(year, month - 1, day);
};

const isInvalidDateRange = (fromDate: string, toDate: string): boolean => {
  if (!fromDate || !toDate) return false;
  try {
    const start = parseDateFromDisplay(fromDate);
    const end = parseDateFromDisplay(toDate);
    return !isNaN(start.getTime()) && !isNaN(end.getTime()) && start.getTime() > end.getTime();
  } catch {
    return false;
  }
};

const calculateDays = (fromDate: string, toDate: string): number => {
  if (!fromDate || !toDate) return 0;
  const start = parseDateFromDisplay(fromDate);
  const end = parseDateFromDisplay(toDate);
  if (isNaN(start.getTime()) || isNaN(end.getTime())) return 0;

  if (start.getTime() > end.getTime()) {
    return 0;
  }

  return dayNumber(end) - dayNumber(start) + 1;
};

// Whole calendar days since 1970, counted in UTC so a daylight-saving change in the
// user's PC timezone (e.g. US clocks moving on 1 Nov) can never add or lose a day.
const dayNumber = (d: Date): number =>
  Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000);


const shiftPeriodMonth = (fromDateStr: string, direction: number, limitMonth: number, limitYear: number) => {
  const [fDay, fMonth, fYear] = fromDateStr.split('-').map(Number);
  const currentFDate = new Date(2000 + fYear, fMonth - 1, 1);

  const targetDate = new Date(currentFDate.getFullYear(), currentFDate.getMonth() + direction, 1);

  if (direction > 0) {
    if (targetDate.getFullYear() > limitYear || (targetDate.getFullYear() === limitYear && targetDate.getMonth() + 1 > limitMonth)) {
      return null;
    }
  }

  return {
    fromDate: formatDateForDisplay(new Date(targetDate.getFullYear(), targetDate.getMonth(), 1)),
    toDate: formatDateForDisplay(new Date(targetDate.getFullYear(), targetDate.getMonth() + 1, 0))
  };
};

const attendanceSchema = z.object({
  month: z.string().min(1),
  year: z.string().min(1),
  entries: z.array(z.object({
    employeeId: z.number(),
    periods: z.array(z.object({
      fromDate: z.string(),
      toDate: z.string(),
      days: z.number().min(0).max(365),
      remarks: z.string().optional(),
    })).min(1),
  })).min(1, "At least one employee entry is required"),
});

type AttendanceFormData = z.infer<typeof attendanceSchema>;

interface AttendanceFormProps {
  onSubmit: (data: AttendanceFormData) => Promise<void>;
  isLoading?: boolean;
  reportId?: string | null;
  initialData?: {
    month: string;
    year: string;
    entries: Array<{
      employeeId: number;
      periods: Array<{
        fromDate: string;
        toDate: string;
        days: number;
        remarks?: string;
      }>;
    }>;
  };
  isSupplementary?: boolean;
  departmentId?: number;
  // 'reporting' = Reporting Employees report (Admin Non Teaching). Default 'regular'.
  reportType?: 'regular' | 'reporting' | 'fund';
  // Term Check popup (department side). Admin editing a report passes false.
  termCheck?: boolean;
  // Month / year for a NEW report (the Wages / Fund Staff report uses the month the section opened)
  defaultMonth?: number;
  defaultYear?: number;
  // initialData is a restored NEW report (saved before the e-mail update), not an edit
  isRestoredDraft?: boolean;
}

// Add the formatTermExpiry function
const formatTermExpiry = (dateStr: string | null | undefined, employmentStatus?: string): string => {
  if (!dateStr) return "-";
  if (employmentStatus && !isTermedStatus(employmentStatus)) return "-";

  try {
    const date = new Date(dateStr);
    const day = date.getDate().toString().padStart(2, '0');
    const month = (date.getMonth() + 1).toString().padStart(2, '0');
    const year = date.getFullYear().toString().slice(-2);

    return `${day}-${month}-${year}`;
  } catch (error) {
    console.error("Error formatting term expiry date:", error);
    return dateStr;
  }
};

export default function AttendanceForm({ onSubmit, isLoading, reportId, initialData, isSupplementary, departmentId: propDepartmentId, reportType = 'regular', termCheck = true, defaultMonth, defaultYear, isRestoredDraft = false }: AttendanceFormProps) {
  const isReportingMode = reportType === 'reporting';
  const isFundMode = reportType === 'fund';
  const currentDept = getCurrentDepartment();
  const departmentId = propDepartmentId || currentDept?.id;
  const { toast } = useToast();

  // Fetch all historically sent/submitted periods for overlapping check
  // Response now includes departmentName, month, year for informative error messages
  const { data: reportedPeriods = {} } = useQuery<Record<number, Array<{
    fromDate: string,
    toDate: string,
    reportId: number,
    departmentName?: string,
    month?: number,
    year?: number
  }>>>({
    queryKey: [`/api/departments/${departmentId}/attendance/reported-periods`],
    enabled: !!departmentId,
  });

  // Check if a period overlaps with any historically sent period for an employee
  const checkReportedOverlap = (
    employeeId: number,
    fromDate: string,
    toDate: string,
    currentReportId?: string | null
  ): { hasOverlap: boolean, message?: string } => {
    if (!fromDate || !toDate) return { hasOverlap: false };
    const empPeriods = reportedPeriods[employeeId] || [];

    const monthNames = ['', 'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'];

    for (const rp of empPeriods) {
      if (currentReportId && rp.reportId === Number(currentReportId)) {
        continue;
      }
      if (doPeriodsOverlap(fromDate, toDate, rp.fromDate, rp.toDate)) {
        const deptInfo = rp.departmentName ? ` by "${rp.departmentName}"` : '';
        const monthInfo = (rp.month && rp.year)
          ? ` in ${monthNames[rp.month]} ${rp.year}`
          : '';
        return {
          hasOverlap: true,
          message: `Attendance for ${rp.fromDate} to ${rp.toDate} was already sent${deptInfo}${monthInfo}. This period cannot be included again.`
        };
      }
    }
    return { hasOverlap: false };
  };

  const handleFormSubmit = async (data: AttendanceFormData) => {
    // 1. Check for invalid date range (From Date > To Date) before submitting
    for (const entry of data.entries) {
      if (!includedEmployees.has(entry.employeeId)) continue;
      const emp = rawEmployees.find((e: any) => e.id === entry.employeeId) || employees.find((e: any) => e.id === entry.employeeId);
      const empName = emp?.name || `Employee #${entry.employeeId}`;

      for (let i = 0; i < entry.periods.length; i++) {
        const period = entry.periods[i];
        if (isInvalidDateRange(period.fromDate, period.toDate)) {
          toast({
            title: "Invalid Date Range",
            description: `${empName} (Period ${i + 1}): From Date (${period.fromDate}) cannot be after To Date (${period.toDate}).`,
            variant: "destructive",
          });
          return; // Block submission
        }
      }
    }

    // 1b. Reporting employees rules (no effect for employees without reporting records)
    for (const entry of data.entries) {
      if (!includedEmployees.has(entry.employeeId)) continue;
      const emp = rawEmployees.find((e: any) => e.id === entry.employeeId) || employees.find((e: any) => e.id === entry.employeeId);
      if (!emp?.reporting && !emp?.reportingAt) continue;
      for (const period of entry.periods) {
        const err = getReportingPeriodError(emp, period.fromDate, period.toDate);
        if (err) {
          toast({ title: "Reporting Employee", description: `${emp.name}: ${err}`, variant: "destructive" });
          return; // Block submission
        }
      }
    }

    // 2. Check for overlaps before submitting
    for (const entry of data.entries) {
      if (!includedEmployees.has(entry.employeeId)) continue;

      for (const period of entry.periods) {
        const overlap = checkReportedOverlap(entry.employeeId, period.fromDate, period.toDate, reportId);
        if (overlap.hasOverlap) {
          const empName = rawEmployees.find((e: any) => e.id === entry.employeeId)?.name || 'Employee';
          toast({
            title: "Overlapping Period Detected",
            description: `${empName}: ${overlap.message}`,
            variant: "destructive",
          });
          return; // Block submission
        }
      }
    }

    // No overlaps or invalid ranges, proceed with original submission
    await onSubmit(data);
  };

  const [includedEmployees, setIncludedEmployees] = useState<Set<number>>(new Set());
  const [reportedEmployeeIds, setReportedEmployeeIds] = useState<Set<number>>(new Set());
  // Live updates (Admin changes while this popup is open)
  const [liveTick, setLiveTick] = useState(0);
  const [liveRemovedNames, setLiveRemovedNames] = useState<string[]>([]);
  const [liveAddedNames, setLiveAddedNames] = useState<string[]>([]);
  useEffect(() => {
    const onLive = () => setLiveTick((t) => t + 1);
    window.addEventListener(LIVE_CHANGE_EVENT, onLive);
    return () => window.removeEventListener(LIVE_CHANGE_EVENT, onLive);
  }, []);

  // Watch month/year to update reported employees list
  const selectedMonth = parseInt(initialData?.month || String(defaultMonth ?? new Date().getMonth() + 1));
  const selectedYear = parseInt(initialData?.year || String(defaultYear ?? currentYear));

  // Calculate first and last day of selected month
  const defaultStartDate = new Date(selectedYear, selectedMonth - 1, 1);
  const defaultEndDate = new Date(selectedYear, selectedMonth, 0);

  const maxDateForInput = `${defaultEndDate.getFullYear()}-${String(defaultEndDate.getMonth() + 1).padStart(2, '0')}-${String(defaultEndDate.getDate()).padStart(2, '0')}`;

  // Calculate first and last day of previous month for guest teachers/faculty
  let prevMonth = selectedMonth - 1;
  let prevYear = selectedYear;
  if (prevMonth === 0) {
    prevMonth = 12;
    prevYear -= 1;
  }
  const prevMonthStartDate = new Date(prevYear, prevMonth - 1, 1);
  const prevMonthEndDate = new Date(prevYear, prevMonth, 0);

  // Create form first so we can watch values
  const form = useForm<AttendanceFormData>({
    resolver: zodResolver(attendanceSchema),
    defaultValues: initialData || {
      month: String(selectedMonth),
      year: String(selectedYear),
      entries: [{
        employeeId: 0,
        periods: [{
          fromDate: formatDateForDisplay(new Date(selectedYear, selectedMonth - 1, 1)),
          toDate: formatDateForDisplay(new Date(selectedYear, selectedMonth, 0)),
          days: calculateDays(
            formatDateForDisplay(new Date(selectedYear, selectedMonth - 1, 1)),
            formatDateForDisplay(new Date(selectedYear, selectedMonth, 0))
          ),
          remarks: ""
        }],
      }],
    },
  });

  const watchMonth = form.watch("month");
  const watchYear = form.watch("year");
  const watchedEntries = useWatch({ control: form.control, name: "entries" }) || [];

  // Fetch employees who are already in a report for this month/year
  useEffect(() => {
    const fetchReportedEmployees = async () => {
      if (!departmentId) {
        setReportedEmployeeIds(new Set());
        return;
      }

      try {
        const res = await fetch(`/api/departments/${departmentId}/attendance/reported-employees?month=${watchMonth}&year=${watchYear}${isReportingMode ? '&reportType=reporting' : isFundMode ? '&reportType=fund' : ''}`);
        if (res.ok) {
          const ids = await res.json();

          setReportedEmployeeIds(new Set(ids));
        }
      } catch (e) {
        console.error("Error fetching reported employees:", e);
      }
    };

    fetchReportedEmployees();
  }, [isSupplementary, departmentId, watchMonth, watchYear, isReportingMode, isFundMode, liveTick]);

  const { data: rawEmployees = [], isLoading: loadingEmployees } = useQuery({
    queryKey: [isReportingMode
      ? `/api/departments/${departmentId}/reporting-employees/for-month?month=${selectedMonth}&year=${selectedYear}`
      : `/api/departments/${departmentId}/employees`],
    enabled: !!departmentId,
    select: (data: any) => {
      let list: any[] = Array.isArray(data) ? data : [];
      if (isReportingMode) {
        // Reporting Employees report: one row per employee. An employee can have more than one
        // reporting window in a month (e.g. relieved, then reported again) — keep them all.
        const byEmp = new Map<number, any>();
        for (const r of list) {
          const win = { attachmentId: r.id, from: r.allowedFrom, to: r.allowedTo, status: r.status };
          const prev = byEmp.get(r.employeeId);
          if (!prev) {
            byEmp.set(r.employeeId, {
              ...r.employee,
              id: r.employeeId,
              isActive: 'active',
              reporting: {
                attachmentId: r.id,
                parentDepartmentName: r.parentDepartmentName,
                allowedFrom: r.allowedFrom,
                allowedTo: r.allowedTo,
                defaultFrom: r.defaultFrom,
                defaultTo: r.defaultTo,
                windows: [win],
              },
            });
          } else {
            const rep = prev.reporting;
            rep.windows.push(win);
            if (parseDateFromDisplay(r.allowedFrom) < parseDateFromDisplay(rep.allowedFrom)) rep.allowedFrom = r.allowedFrom;
            if (parseDateFromDisplay(r.allowedTo) > parseDateFromDisplay(rep.allowedTo)) rep.allowedTo = r.allowedTo;
            // prefer the active (current) window for the default period
            if (r.status === 'active') {
              rep.attachmentId = r.id;
              rep.defaultFrom = r.defaultFrom;
              rep.defaultTo = r.defaultTo;
            }
          }
        }
        list = Array.from(byEmp.values());
      }
      // Filter only active employees and sort by Pay Level (descending) then EPID (ascending)
      return [...list]
        .filter((employee: any) => employee.isActive === "active")
        // Revolving Funds or Other Similar Funds report: letter-EPID employees only; regular report: never letter-EPID
        .filter((employee: any) => isReportingMode ? true : isFundMode ? isLetterEpid(employee.epid) : !isLetterEpid(employee.epid))
        .sort((a, b) => {
          // First sort by pay level (higher levels first)
          const payLevelA = getPayLevelOrder(a.payLevel || "L-0");
          const payLevelB = getPayLevelOrder(b.payLevel || "L-0");

          if (payLevelA !== payLevelB) {
            return payLevelB - payLevelA; // Descending order (higher pay levels first)
          }

          // [NEW] Sort by sortOrder (ascending)
          if (a.sortOrder !== b.sortOrder) {
            return (a.sortOrder || 0) - (b.sortOrder || 0);
          }

          // If pay levels are the same, sort by EPID in ascending order
          if (!a.epid) return 1;
          if (!b.epid) return -1;
          return a.epid.localeCompare(b.epid);
        });
    },
  });

  // Filter out employees who already have attendance sent/submitted for this month
  const employees = React.useMemo(() => {
    const initiallySelectedIds = new Set((initialData?.entries || []).map((entry: any) => entry.employeeId));

    // Combine rawEmployees with employees from initialData to prevent missing transferred employees
    const allEmployeesMap = new Map();
    rawEmployees.forEach((e: any) => allEmployeesMap.set(e.id, e));

    (initialData?.entries || []).forEach((entry: any) => {
      if (entry.employee && !allEmployeesMap.has(entry.employeeId)) {
        allEmployeesMap.set(entry.employeeId, entry.employee);
      }
    });

    const combinedRawEmployees = Array.from(allEmployeesMap.values());

    return combinedRawEmployees.filter((e: any) => {
      // If the employee is part of the initial data (e.g. we are editing this draft), they SHOULD be visible
      if (initiallySelectedIds.has(e.id)) {
        return true;
      }
      // Otherwise, hide them if they are in another reported document
      return !reportedEmployeeIds.has(e.id);
    });
  }, [rawEmployees, reportedEmployeeIds, initialData]);

  const isGuestTeacher = (empId: number) => {
    const emp = employees.find((e: any) => e.id === empId);
    const designation = emp?.designation?.toUpperCase();
    return designation === 'GUEST TEACHER' || designation === 'GUEST FACULTY';
  };

  // ── Wages / Fund report: days-first entry ─────────────────────────────────
  // Typing the days sets the period to the whole month (the period's own month, which is
  // the default month unless the user moved it) and keeps the typed days. Changing a date
  // recalculates the days as calendar days, like any normal row.
  const fullMonthOfPeriod = (fromDateStr: string) => {
    let base = parseDateFromDisplay(fromDateStr);
    if (isNaN(base.getTime())) base = defaultStartDate;
    const first = new Date(base.getFullYear(), base.getMonth(), 1);
    const last = new Date(base.getFullYear(), base.getMonth() + 1, 0);
    return { first, last, daysInMonth: last.getDate() };
  };

  const setFundDays = (employeeId: number, periodIndex: number, raw: string) => {
    const entries = form.getValues("entries");
    const entryIndex = entries.findIndex(entry => entry.employeeId === employeeId);
    if (entryIndex === -1) return;
    const cur = entries[entryIndex].periods[periodIndex];
    const { first, last, daysInMonth } = fullMonthOfPeriod(cur.fromDate);
    const typed = parseInt(raw, 10);
    const days = Math.min(Math.max(isNaN(typed) ? 0 : typed, 0), daysInMonth);
    const newEntries = [...entries];
    newEntries[entryIndex] = { ...newEntries[entryIndex], periods: [...newEntries[entryIndex].periods] };
    newEntries[entryIndex].periods[periodIndex] = {
      ...cur,
      fromDate: formatDateForDisplay(first),
      toDate: formatDateForDisplay(last),
      days,
    };
    form.setValue("entries", newEntries, { shouldDirty: true });
  };

  // ── Reporting employees ────────────────────────────────────────────────────
  // Parent department: an employee reporting at another department (e.g. Admin
  // Non Teaching) is locked from the reporting date onwards. Employees without
  // `reportingAt` are not affected at all.
  const getReportingLimit = (emp: any): { locked: boolean; maxTo: Date | null; label: string } => {
    const r = emp?.reportingAt;
    if (!r?.fromDate) return { locked: false, maxTo: null, label: "" };
    const [y, m, d] = String(r.fromDate).split("-").map(Number);
    const reportingStart = new Date(y, m - 1, d);
    const dayBefore = new Date(y, m - 1, d - 1);
    const label = `Reporting at ${r.hostDepartmentName || "another department"} since ${formatDateForDisplay(reportingStart)}`;
    return { locked: reportingStart.getTime() <= defaultStartDate.getTime(), maxTo: dayBefore, label };
  };

  // Default period for an employee being ticked (reporting window / parent limit aware)
  const applyReportingDefaults = (emp: any, fromStr: string, toStr: string): { fromStr: string; toStr: string } => {
    if (emp?.reporting) {
      return { fromStr: emp.reporting.defaultFrom, toStr: emp.reporting.defaultTo };
    }
    const lim = getReportingLimit(emp);
    if (lim.maxTo && parseDateFromDisplay(toStr).getTime() > lim.maxTo.getTime()) {
      return { fromStr, toStr: formatDateForDisplay(lim.maxTo) };
    }
    return { fromStr, toStr };
  };

  const getMinDateInput = (emp: any): string | undefined =>
    emp?.reporting?.allowedFrom ? formatDateForInput(emp.reporting.allowedFrom) : undefined;

  const getMaxDateInput = (emp: any): string => {
    if (emp?.reporting?.allowedTo) return formatDateForInput(emp.reporting.allowedTo);
    const lim = getReportingLimit(emp);
    if (lim.maxTo && lim.maxTo.getTime() < defaultEndDate.getTime()) return formatDateForInput(formatDateForDisplay(lim.maxTo));
    return maxDateForInput;
  };

  // Returns an error message if a period is not allowed because of reporting rules
  const getReportingPeriodError = (emp: any, fromDate: string, toDate: string): string | null => {
    const f = parseDateFromDisplay(fromDate), t = parseDateFromDisplay(toDate);
    if (isNaN(f.getTime()) || isNaN(t.getTime())) return null;
    if (emp?.reporting) {
      const windows: Array<{ from: string; to: string }> = emp.reporting.windows?.length
        ? emp.reporting.windows
        : [{ from: emp.reporting.allowedFrom, to: emp.reporting.allowedTo }];
      const inside = windows.some((w) =>
        f.getTime() >= parseDateFromDisplay(w.from).getTime() && t.getTime() <= parseDateFromDisplay(w.to).getTime());
      if (!inside) {
        return `Period ${fromDate} to ${toDate} is outside the reporting period (${windows.map((w) => `${w.from} to ${w.to}`).join(", ")}).`;
      }
      return null;
    }
    const lim = getReportingLimit(emp);
    if (lim.maxTo && t.getTime() > lim.maxTo.getTime()) {
      return `${lim.label}. Attendance after ${formatDateForDisplay(lim.maxTo)} will be sent by that department.`;
    }
    return null;
  };

  // Check if two date ranges overlap (dates in DD-MM-YY format)
  const doPeriodsOverlap = (
    from1: string, to1: string,
    from2: string, to2: string
  ): boolean => {
    if (!from1 || !to1 || !from2 || !to2) return false;
    const start1 = parseDateFromDisplay(from1);
    const end1 = parseDateFromDisplay(to1);
    const start2 = parseDateFromDisplay(from2);
    const end2 = parseDateFromDisplay(to2);
    if (isNaN(start1.getTime()) || isNaN(end1.getTime()) || isNaN(start2.getTime()) || isNaN(end2.getTime())) return false;
    if (start1.getTime() > end1.getTime() || start2.getTime() > end2.getTime()) return false;
    return start1 <= end2 && start2 <= end1;
  };

  // Check if a period overlaps with any existing period for an employee (excluding a specific index)
  const hasOverlap = (
    employeeId: number,
    fromDate: string,
    toDate: string,
    excludeIndex?: number
  ): boolean => {
    const entries = form.getValues("entries") || [];
    const entry = entries.find(e => e.employeeId === employeeId);
    if (!entry) return false;
    return entry.periods.some((p, idx) => {
      if (idx === excludeIndex) return false;
      return doPeriodsOverlap(fromDate, toDate, p.fromDate, p.toDate);
    });
  };



  const hadFullMonthPreviousMonth = (employeeId: number): boolean => {
    const prevStartDate = formatDateForDisplay(prevMonthStartDate);
    const prevEndDate = formatDateForDisplay(prevMonthEndDate);
    const empReportedPeriods = reportedPeriods[employeeId] || [];

    return empReportedPeriods.some(rp => {
      const isFullMonthStr = rp.fromDate === prevStartDate && rp.toDate === prevEndDate;
      if (isFullMonthStr) return true;
      if (!rp.fromDate || !rp.toDate) return false;
      const days = calculateDays(rp.fromDate, rp.toDate);
      const totalDaysInPrevMonth = prevMonthEndDate.getDate();
      return days === totalDaysInPrevMonth &&
        rp.fromDate.endsWith(`${String(prevMonth).padStart(2, '0')}-${String(prevYear).slice(-2)}`);
    });
  };

  const toggleEmployee = (employeeId: number) => {
    setIncludedEmployees(prev => {
      const next = new Set(prev);
      if (next.has(employeeId)) {
        next.delete(employeeId);
        // Remove employee entries when unchecked
        const currentEntries = form.getValues("entries") || [];
        form.setValue("entries", currentEntries.filter(entry => entry.employeeId !== employeeId));
      } else {
        const emp = employees.find((e: any) => e.id === employeeId);
        if (getReportingLimit(emp).locked) {
          // Employee is reporting at another department for this whole month
          return prev;
        }
        next.add(employeeId);
        // Initialize entry when adding employee
        const currentEntries = form.getValues("entries") || [];
        const isGuest = isGuestTeacher(employeeId);
        const isExcluded = emp && excludedDesignations.includes(emp.designation?.toUpperCase());

        let fromDateStr = formatDateForDisplay(isGuest ? prevMonthStartDate : defaultStartDate);

        let initialEndDate = isGuest ? prevMonthEndDate : defaultEndDate;
        if (isExcluded && hadFullMonthPreviousMonth(employeeId)) {
          // Auto apply One Day Break if previous month was full
          initialEndDate = new Date(defaultEndDate);
          initialEndDate.setDate(initialEndDate.getDate() - 1);
        }

        let toDateStr = formatDateForDisplay(initialEndDate);
        // Reporting employees: use reporting window / parent department limit
        ({ fromStr: fromDateStr, toStr: toDateStr } = applyReportingDefaults(emp, fromDateStr, toDateStr));

        form.setValue("entries", [
          ...currentEntries,
          {
            employeeId,
            periods: [{
              fromDate: fromDateStr,
              toDate: toDateStr,
              days: isGuest ? 0 : calculateDays(fromDateStr, toDateStr),
              remarks: "",
            }],
          },
        ]);
      }
      return next;
    });
  };

  const addPeriod = (employeeId: number) => {
    const employee = employees.find((e: any) => e.id === employeeId);
    const empName = employee ? `${employee.name} (${employee.epid || 'ID: ' + employeeId})` : `Employee #${employeeId}`;

    const isConfirmed = window.confirm(
      `Do you want to add an additional attendance period for ${empName}?`
    );

    if (!isConfirmed) {
      return;
    }

    const currentEntries = form.getValues("entries") || [];
    const entryIndex = currentEntries.findIndex(entry => entry.employeeId === employeeId);

    if (entryIndex === -1) return;

    const isGuest = isGuestTeacher(employeeId);
    const fromDateStr = formatDateForDisplay(isGuest ? prevMonthStartDate : defaultStartDate);
    const toDateStr = formatDateForDisplay(isGuest ? prevMonthEndDate : defaultEndDate);


    const newPeriod = {
      fromDate: fromDateStr,
      toDate: toDateStr,
      days: isGuest ? 0 : calculateDays(fromDateStr, toDateStr),
      remarks: "",
    };

    const newEntries = [...currentEntries];
    newEntries[entryIndex] = {
      ...newEntries[entryIndex],
      periods: [...newEntries[entryIndex].periods, newPeriod],
    };

    form.setValue("entries", newEntries, { shouldDirty: true });
    form.trigger("entries");
  };

  useEffect(() => {
    const subscription = form.watch((value, { name }) => {
      if (name?.includes('entries')) {
        form.trigger('entries');
      }
    });
    return () => subscription.unsubscribe();
  }, [form]);

  const removePeriod = (employeeId: number, periodIndex: number) => {
    const currentEntries = form.getValues("entries");
    const entryIndex = currentEntries.findIndex(entry => entry.employeeId === employeeId);

    if (entryIndex !== -1 && currentEntries[entryIndex].periods.length > 1) {
      const newEntries = [...currentEntries];
      newEntries[entryIndex] = {
        ...newEntries[entryIndex],
        periods: newEntries[entryIndex].periods.filter((_, index) => index !== periodIndex),
      };
      form.setValue("entries", newEntries, { shouldDirty: true });
    }
  };

  const handleDateChangeWithSplit = (
    employeeId: number,
    entryIndex: number,
    periodIndex: number,
    newFromStr: string,
    newToStr: string
  ) => {
    const entries = form.getValues("entries");
    const newEntries = [...entries];
    const employee = employees.find((e: any) => e.id === employeeId);
    if (!employee) return;

    const isExcluded = excludedDesignations.includes(employee.designation?.toUpperCase());

    const currentPeriod = entries[entryIndex]?.periods[periodIndex];
    const oldFromStr = currentPeriod?.fromDate;
    const oldToStr = currentPeriod?.toDate;

    const isNewFullMonth = newFromStr === formatDateForDisplay(defaultStartDate) && newToStr === formatDateForDisplay(defaultEndDate);
    const isOldFullMonth = oldFromStr === formatDateForDisplay(defaultStartDate) && oldToStr === formatDateForDisplay(defaultEndDate);

    if (isExcluded && isNewFullMonth && !isOldFullMonth && hadFullMonthPreviousMonth(employeeId)) {
      const confirmOff = window.confirm("This employee had full attendance (no break) last month. According to the 56-days rule, a 1-day break is mandatory this month. Do you still want to give full month attendance?");
      if (!confirmOff) {
        form.setValue("entries", [...entries]);
        return;
      }
    }

    let updatedRemarks = currentPeriod?.remarks || "";
    if (isExcluded) {
      if (isNewFullMonth && !isOldFullMonth && hadFullMonthPreviousMonth(employeeId)) {
        if (!updatedRemarks) {
          updatedRemarks = AUTO_REMARK_TEXT;
        }
      } else if (!isNewFullMonth && isOldFullMonth) {
        if (updatedRemarks === AUTO_REMARK_TEXT) {
          updatedRemarks = "";
        }
      }
    }

    const totalDays = calculateDays(newFromStr, newToStr);

    if (isExcluded && totalDays > 56) {
      alert("Period exceeds 56 days. The system will automatically split it with 1-day breaks (56-Day Rule).");

      const generatedPeriods = [];
      let remainingDays = totalDays;
      let currentStart = parseDateFromDisplay(newFromStr);
      const finalEnd = parseDateFromDisplay(newToStr);

      while (remainingDays > 56) {
        const pEnd = new Date(currentStart);
        pEnd.setDate(pEnd.getDate() + 55); // 56 days inclusive

        generatedPeriods.push({
          fromDate: formatDateForDisplay(currentStart),
          toDate: formatDateForDisplay(pEnd),
          days: 56,
          remarks: "",
        });

        // Skip 1 day (break)
        currentStart = new Date(pEnd);
        currentStart.setDate(currentStart.getDate() + 2);

        if (currentStart <= finalEnd) {
          remainingDays = dayNumber(finalEnd) - dayNumber(currentStart) + 1;
        } else {
          remainingDays = 0;
        }
      }

      if (remainingDays > 0) {
        generatedPeriods.push({
          fromDate: formatDateForDisplay(currentStart),
          toDate: formatDateForDisplay(finalEnd),
          days: remainingDays,
          remarks: "",
        });
      }

      // Replace the current period with the generated ones
      const currentPeriods = [...newEntries[entryIndex].periods];
      currentPeriods.splice(periodIndex, 1, ...generatedPeriods);

      newEntries[entryIndex] = {
        ...newEntries[entryIndex],
        periods: currentPeriods
      };
    } else {
      // Normal update
      newEntries[entryIndex] = {
        ...newEntries[entryIndex],
        periods: [...newEntries[entryIndex].periods]
      };
      newEntries[entryIndex].periods[periodIndex] = {
        ...newEntries[entryIndex].periods[periodIndex],
        fromDate: newFromStr,
        toDate: newToStr,
        days: isGuestTeacher(employeeId) ? newEntries[entryIndex].periods[periodIndex].days : totalDays,
        remarks: updatedRemarks
      };
    }

    form.setValue("entries", newEntries, { shouldDirty: true });
  };

  // Remove employee entries when unselected
  useEffect(() => {
    const currentEntries = form.getValues("entries") || [];
    const filteredEntries = currentEntries.filter(entry => includedEmployees.has(entry.employeeId));
    form.setValue("entries", filteredEntries);
  }, [includedEmployees, form]);

  // Update the useEffect for initialData
  // Applied ONCE per initialData: a later change of the employee list (e.g. a live
  // update while the popup is open) must not wipe what the user has edited.
  const appliedInitialDataRef = React.useRef<any>(null);
  useEffect(() => {
    if (initialData?.entries && employees.length > 0 && appliedInitialDataRef.current !== initialData) {
      appliedInitialDataRef.current = initialData;
      // Set included employees
      const employeeIds = new Set(initialData.entries.map(entry => entry.employeeId));
      setIncludedEmployees(employeeIds);

      // Update form with initial data, ensuring periods are properly set
      const formattedData = {
        ...initialData,
        entries: initialData.entries.map(entry => {
          const isGuest = isGuestTeacher(entry.employeeId);
          return {
            employeeId: entry.employeeId,
            periods: entry.periods.map(period => ({
              fromDate: period.fromDate,
              toDate: period.toDate,
              days: (isGuest || isFundMode) ? (period.days || 0) : calculateDays(period.fromDate, period.toDate),
              remarks: period.remarks || ''
            }))
          };
        })
      };

      form.reset(formattedData);
    }
  }, [initialData, form, employees.length]);

  // ── Live employee list while creating a NEW report ─────────────────────────
  // If Admin transfers/disables an employee (or the employee's attendance is sent
  // in another report) while this popup is open, the employee disappears from the
  // list — and must also leave the entries, otherwise he would still be saved in
  // this report. Newly added employees simply appear in the list (unticked).
  // Editing an existing report is not touched (its old entries stay as they are).
  const isCreatingNewReport = !reportId && (!initialData || isRestoredDraft);
  const previousEmployeesRef = React.useRef<Map<number, string> | null>(null);
  useEffect(() => {
    if (loadingEmployees) return;
    const current = new Map<number, string>(employees.map((e: any) => [Number(e.id), String(e.name || `Employee #${e.id}`)]));
    const previous = previousEmployeesRef.current;
    previousEmployeesRef.current = current;
    if (!previous || !isCreatingNewReport) return;

    const currentEntries = form.getValues("entries") || [];
    const removedEntries = currentEntries.filter((en: any) => en.employeeId && !current.has(Number(en.employeeId)));
    if (removedEntries.length > 0) {
      const removedIds = new Set(removedEntries.map((en: any) => Number(en.employeeId)));
      form.setValue(
        "entries",
        currentEntries.filter((en: any) => !removedIds.has(Number(en.employeeId))),
        { shouldDirty: true },
      );
      setIncludedEmployees((prev) => {
        const next = new Set(prev);
        removedIds.forEach((id) => next.delete(id));
        return next;
      });
      const names = removedEntries.map((en: any) => previous.get(Number(en.employeeId)) || `Employee #${en.employeeId}`);
      setLiveRemovedNames((prev) => Array.from(new Set([...prev, ...names])));
    }

    const added: string[] = [];
    current.forEach((name, id) => { if (!previous.has(id)) added.push(name); });
    if (added.length > 0 && added.length < current.size) {
      setLiveAddedNames((prev) => Array.from(new Set([...prev, ...added])));
    }
  }, [employees, loadingEmployees]);

  // Designations to exclude from "All" selection (Daily Wage employees with breaks)
  const excludedDesignations = [
    "DAILY WAGE (SEMI-SKILLED)",
    "DAILY WAGE (CLERICAL/SKILLED)",
    "DAILY WAGE (UN-SKILLED)",
    "DAILY WAGER (FIXED)"
  ];

  // Filter employees eligible for "All" selection
  // (employees reporting at another department for this whole month are excluded)
  const eligibleEmployees = employees.filter((emp: any) => !getReportingLimit(emp).locked);

  // Add a function to select/deselect all eligible employees
  const toggleAllEmployees = () => {
    const eligibleIds = new Set(eligibleEmployees.map((emp: any) => emp.id));
    const currentEligibleSelected = [...includedEmployees].filter(id => eligibleIds.has(id));

    if (currentEligibleSelected.length === eligibleEmployees.length && eligibleEmployees.length > 0) {
      // Deselect all eligible
      const dailyWageSelected = [...includedEmployees].filter(id => !eligibleIds.has(id));
      setIncludedEmployees(new Set(dailyWageSelected));

      // Remove only eligible employee entries
      const currentEntries = form.getValues("entries") || [];
      form.setValue("entries", currentEntries.filter(entry => !eligibleIds.has(entry.employeeId)));
    } else {
      // Select all eligible employees
      const newIncluded = new Set([...includedEmployees, ...eligibleEmployees.map((emp: any) => emp.id)]);
      setIncludedEmployees(newIncluded);

      // Initialize entries for newly added eligible employees
      const currentEntries = form.getValues("entries") || [];
      const existingIds = new Set(currentEntries.map(e => e.employeeId));

      const employeesToAdd = eligibleEmployees.filter((emp: any) => !existingIds.has(emp.id));

      const newEntries = employeesToAdd.map((employee: any) => {
        // Check if excluded designation (Daily Wage)
        const isExcluded = excludedDesignations.includes(employee.designation?.toUpperCase());
        const isGuest = employee.designation?.toUpperCase() === 'GUEST TEACHER' || employee.designation?.toUpperCase() === 'GUEST FACULTY';

        let startDate = isGuest ? prevMonthStartDate : defaultStartDate;
        let endDate = isGuest ? prevMonthEndDate : defaultEndDate;

        if (isExcluded && hadFullMonthPreviousMonth(employee.id)) {
          // One Day break requested because 56-day rule applies
          endDate = new Date(defaultEndDate);
          endDate.setDate(endDate.getDate() - 1);
        }

        const { fromStr, toStr } = applyReportingDefaults(
          employee, formatDateForDisplay(startDate), formatDateForDisplay(endDate));
        return {
          employeeId: employee.id,
          periods: [{
            fromDate: fromStr,
            toDate: toStr,
            days: isGuest ? 0 : calculateDays(fromStr, toStr),
            remarks: "",
          }],
        };
      });

      form.setValue("entries", [...currentEntries, ...newEntries]);
    }
  };

  // ── Term Check ────────────────────────────────────────────────────────────
  const queryClient = useQueryClient();
  const { data: appSettings } = useQuery<Record<string, string>>({ queryKey: ["/api/admin/settings"] });
  // Off on the Admin Settings page → reports are created exactly as before
  const termCheckOn = termCheck && !isReportingMode && !!appSettings && appSettings.attendance_term_check !== "false";
  const [termDialogOpen, setTermDialogOpen] = useState(false);

  type TermState = Omit<TermIssue, "serial"> & { bypassed: boolean; bypassReason: string; expiry: Date | null };
  const getTermState = (emp: any, periods: Array<{ fromDate: string; toDate: string; remarks?: string }>): TermState | null => {
    if (!termCheckOn || !emp) return null;
    if (!isTermedStatus(emp.employmentStatus)) return null;
    const valid = (periods || []).filter((p) =>
      !isNaN(parseDateFromDisplay(p.fromDate).getTime()) && !isNaN(parseDateFromDisplay(p.toDate).getTime()));
    if (valid.length === 0) return null;
    const lastTo = valid.reduce((a, p) => Math.max(a, dayNumber(parseDateFromDisplay(p.toDate))), -Infinity);
    const firstFrom = valid.reduce((a, p) => Math.min(a, dayNumber(parseDateFromDisplay(p.fromDate))), Infinity);
    const expiry = parseTermExpiry(emp.termExpiry);
    if (expiry && dayNumber(expiry) >= lastTo) return null; // term covers the whole period
    const remark = valid.map((p) => p.remarks || "").find((r) => TERM_REMARK_TEST.test(r)) || "";
    const reasonMatch = remark.match(/Term (?:upto \d{2}-\d{2}-\d{2}|not entered) - ([^;]*)/);
    return {
      employee: emp,
      kind: expiry ? "short" : "missing",
      expiry,
      expiryDisplay: expiry ? formatDateForDisplay(expiry) : "",
      periodTo: valid.find((p) => dayNumber(parseDateFromDisplay(p.toDate)) === lastTo)!.toDate,
      canTrim: !!expiry && dayNumber(expiry) >= firstFrom,
      bypassed: !!remark,
      bypassReason: reasonMatch ? reasonMatch[1].trim() : "",
    };
  };

  const entriesNow = form.getValues("entries") || [];
  const termStateById = new Map<number, TermState & { serial: number }>();
  employees
    .filter((e: any) => includedEmployees.has(e.id))
    .forEach((e: any, i: number) => {
      const entry = entriesNow.find((en) => en.employeeId === e.id);
      const st = entry ? getTermState(e, entry.periods) : null;
      if (st) termStateById.set(e.id, { ...st, serial: i + 1 });
    });
  const pendingTermIssues = Array.from(termStateById.values()).filter((t) => !t.bypassed);
  const pendingTermKey = pendingTermIssues.map((t) => t.employee.id).join(",");

  // The popup opens only on "Create Report" (see the form submit below) or the
  // "Resolve" button — not while employees are being ticked.

  // Everything resolved → close the popup
  useEffect(() => {
    if (termDialogOpen && pendingTermIssues.length === 0) {
      setTermDialogOpen(false);
      toast({ title: "Term Check complete", description: "All selected employees are now in order." });
    }
  }, [pendingTermKey, termDialogOpen]);

  const updateEntryPeriods = (employeeId: number, fn: (periods: any[]) => any[]) => {
    const entries = form.getValues("entries") || [];
    const idx = entries.findIndex((en) => en.employeeId === employeeId);
    if (idx === -1) return;
    const next = [...entries];
    next[idx] = { ...next[idx], periods: fn([...next[idx].periods]) };
    form.setValue("entries", next, { shouldDirty: true });
  };

  // "Attendance upto <expiry>": cut every period at the term expiry date
  const trimToTermExpiry = (employeeId: number) => {
    const st = termStateById.get(employeeId);
    if (!st?.expiry) return;
    const exp = dayNumber(st.expiry);
    const guest = isGuestTeacher(employeeId);
    updateEntryPeriods(employeeId, (periods) => periods
      .filter((p) => dayNumber(parseDateFromDisplay(p.fromDate)) <= exp)
      .map((p) => {
        if (dayNumber(parseDateFromDisplay(p.toDate)) <= exp) return p;
        const toDate = formatDateForDisplay(st.expiry!);
        return { ...p, toDate, days: guest ? p.days : calculateDays(p.fromDate, toDate) };
      }));
  };

  // Write the chosen reason into Remarks (period that runs past the expiry, else the first)
  const bypassTerm = (employeeId: number, reason: string) => {
    const st = termStateById.get(employeeId);
    if (!st) return;
    const text = st.kind === "missing" ? `Term not entered - ${reason}` : `Term upto ${st.expiryDisplay} - ${reason}`;
    updateEntryPeriods(employeeId, (periods) => {
      let target = st.expiry
        ? periods.findIndex((p) => dayNumber(parseDateFromDisplay(p.toDate)) > dayNumber(st.expiry!))
        : 0;
      if (target < 0) target = 0;
      const existing = stripTermRemark(periods[target].remarks || "");
      periods[target] = { ...periods[target], remarks: existing ? `${existing}; ${text}` : text };
      return periods;
    });
  };

  const undoTermBypass = (employeeId: number) => {
    updateEntryPeriods(employeeId, (periods) => periods.map((p) => ({ ...p, remarks: stripTermRemark(p.remarks || "") })));
  };

  const locateEmployeeRow = (employeeId: number) => {
    setTimeout(() => {
      const row = document.getElementById(`att-row-${employeeId}`);
      if (!row) return;
      row.scrollIntoView({ behavior: "smooth", block: "center" });
      row.classList.remove("term-locate");
      void row.offsetWidth; // restart the animation
      row.classList.add("term-locate");
      setTimeout(() => row.classList.remove("term-locate"), 2200);
    }, 150);
  };

  // ── Retirement Check ──────────────────────────────────────────────────────
  // Department (blocks): days after the retirement date of a not re-employed employee, and the
  // last payment (retirement month) must be dealt with before submit. Admin: information only.
  type RetireServerInfo = { retireDate: string; reEmployed: boolean | null; termExpiry: string | null };
  const retireIdsKey = Array.from(includedEmployees).sort((a, b) => a - b).join(",");
  const { data: retireData, isFetching: retireFetching } = useQuery<{ on: boolean; blocks: boolean; employees: Record<string, RetireServerInfo> }>({
    queryKey: ["/api/attendance/retirement-info", retireIdsKey],
    queryFn: async () => {
      const res = await apiRequest("POST", "/api/attendance/retirement-info", { employeeIds: retireIdsKey.split(",").filter(Boolean).map(Number) });
      return res.json();
    },
    enabled: !isReportingMode && retireIdsKey !== "",
    placeholderData: (prev) => prev,
  });
  const retirementOn = !isReportingMode && !!retireData?.on;
  const retirementBlocks = retirementOn && !!retireData?.blocks;
  // Employees whose last payment was confirmed in this form session
  const [retireConfirmed, setRetireConfirmed] = useState<Set<number>>(new Set());
  const [retireDialogOpen, setRetireDialogOpen] = useState(false);

  const retireStateById = new Map<number, { employee: any; serial: number; result: RetirementResult; confirmed: boolean }>();
  if (retirementOn) {
    const entriesForRetire = form.getValues("entries") || [];
    employees
      .filter((e: any) => includedEmployees.has(e.id))
      .forEach((e: any, i: number) => {
        const server = retireData?.employees?.[String(e.id)];
        const entry = entriesForRetire.find((en) => en.employeeId === e.id);
        if (!server || !entry) return;
        const info: RetireInfo = {
          retireDate: server.retireDate,
          reEmployed: server.reEmployed,
          termExpiry: isoDay(e.termExpiry) || server.termExpiry,
        };
        const result = checkRetirement(info, entry.periods);
        if (!result.issue && !result.lastPayment) return;
        const confirmed = retireConfirmed.has(e.id) || entry.periods.some((p) => (p.remarks || "").toLowerCase().includes(DUES_REMARK.toLowerCase()));
        retireStateById.set(e.id, { employee: e, serial: i + 1, result, confirmed });
      });
  }
  const retirePending: RetirementPending[] = !retirementBlocks ? [] : Array.from(retireStateById.values())
    .filter((r) => r.result.issue || (r.result.lastPayment && !r.confirmed))
    .map((r) => ({
      employee: r.employee,
      serial: r.serial,
      retireDate: r.result.retireDate!,
      issue: r.result.issue,
      needsConfirm: r.result.lastPayment && !r.confirmed,
    }));
  const retirePendingKey = retirePending.map((r) => `${r.employee.id}${r.issue ? "i" : ""}${r.needsConfirm ? "c" : ""}`).join(",");
  // Information for the Salary Section (no blocking)
  const retireInfoList = (!retirementOn || retirementBlocks) ? [] : Array.from(retireStateById.values());

  useEffect(() => {
    if (retireDialogOpen && retirePending.length === 0) {
      setRetireDialogOpen(false);
      toast({ title: "Retirement Check complete", description: "All selected employees are now in order." });
    }
  }, [retirePendingKey, retireDialogOpen]);

  // Forget confirmations of employees who are no longer in the report
  useEffect(() => {
    setRetireConfirmed((prev) => {
      const next = new Set(Array.from(prev).filter((id) => includedEmployees.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [includedEmployees]);

  // The period that carries the Dues remark of a confirmed last payment (blocking mode only)
  const duesPeriodIndexOf = (employeeId: number): number => {
    if (!retirementBlocks) return -1;
    const st = retireStateById.get(employeeId);
    if (!st || !st.result.lastPayment || !st.confirmed) return -1;
    const entry = (form.getValues("entries") || []).find((en) => en.employeeId === employeeId);
    return entry ? duesRemarkPeriodIndex(entry.periods, st.result.retireDate!) : -1;
  };

  // Keep DUES_REMARK on its period when dates change or the remark moves
  useEffect(() => {
    if (!retirementBlocks) return;
    retireStateById.forEach((st, id) => {
      const idx = duesPeriodIndexOf(id);
      if (idx < 0) return;
      const entry = (form.getValues("entries") || []).find((en) => en.employeeId === id);
      const cur = entry?.periods[idx]?.remarks || "";
      if (!cur.toLowerCase().includes(DUES_REMARK.toLowerCase())) {
        updateEntryPeriods(id, (periods) => { periods[idx] = { ...periods[idx], remarks: withDuesRemark(cur) }; return periods; });
      }
    });
  });

  const confirmLastPayment = (employeeId: number) => {
    const st = retireStateById.get(employeeId);
    if (!st?.result.retireDate) return;
    setRetireConfirmed((prev) => new Set(prev).add(employeeId));
    updateEntryPeriods(employeeId, (periods) => {
      const idx = duesRemarkPeriodIndex(periods, st.result.retireDate!);
      if (idx >= 0) periods[idx] = { ...periods[idx], remarks: withDuesRemark(periods[idx].remarks) };
      return periods;
    });
  };

  // "Cut to retirement date": periods cut, days of the changed periods recalculated
  const trimToRetirementDate = (employeeId: number) => {
    const st = retireStateById.get(employeeId);
    const retireDate = st?.result.retireDate;
    if (!retireDate) return;
    const guest = isGuestTeacher(employeeId);
    updateEntryPeriods(employeeId, (periods) => trimToRetirement(periods, retireDate, dmyShort).map((p) => {
      const changed = periods.some((o) => o.fromDate === p.fromDate && o.toDate !== p.toDate);
      if (!changed || guest) return p; // unchanged, or days are typed by hand
      return { ...p, days: calculateDays(p.fromDate, p.toDate) };
    }));
  };

  const refreshEmployees = async () => {
    await queryClient.invalidateQueries({ queryKey: [`/api/departments/${departmentId}/employees`] });
    toast({ title: "Employee updated", description: "Saved to the employee record." });
  };

  if (loadingEmployees) {
    return (
      <div className="flex justify-center p-4">
        <Loader2 className="h-6 w-6 animate-spin" />
      </div>
    );
  }

  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit((data) => {
        // 0. Term Check: every flagged employee must be updated or given a reason
        if (pendingTermIssues.length > 0) {
          setTermDialogOpen(true);
          toast({
            title: "Term Check pending",
            description: `${pendingTermIssues.length} employee(s) have a term shorter than the attendance period.`,
            variant: "destructive",
          });
          return;
        }
        // 0a. Retirement dates still loading for the ticked employees: wait (the server would stop the save half-way)
        if (!isReportingMode && retireIdsKey !== "" && retireFetching) {
          toast({ title: "Checking retirement dates", description: "Please press the button again in a moment." });
          return;
        }
        // 0b. Retirement Check: dates after retirement and the last-payment confirmation
        if (retirePending.length > 0) {
          setRetireDialogOpen(true);
          toast({
            title: "Retirement Check pending",
            description: `${retirePending.length} employee(s) need attention before the report can be sent.`,
            variant: "destructive",
          });
          return;
        }
        // 1. Check for invalid date ranges (From Date > To Date) before submitting
        const dateErrors: string[] = [];
        for (const entry of data.entries) {
          if (!includedEmployees.has(entry.employeeId)) continue;
          const emp = employees.find((e: any) => e.id === entry.employeeId);
          const empName = emp?.name || `Employee #${entry.employeeId}`;
          for (let i = 0; i < entry.periods.length; i++) {
            const p = entry.periods[i];
            if (isInvalidDateRange(p.fromDate, p.toDate)) {
              dateErrors.push(
                `${empName}: Period ${i + 1} From Date (${p.fromDate}) cannot be after To Date (${p.toDate}).`
              );
            }
          }
        }
        if (dateErrors.length > 0) {
          alert('Invalid Date Range found! Please fix before submitting:\n\n' + dateErrors.join('\n'));
          return;
        }

        // 2. Check for overlapping periods before submitting
        const overlapErrors: string[] = [];
        for (const entry of data.entries) {
          const emp = employees.find((e: any) => e.id === entry.employeeId);
          const empName = emp?.name || `Employee #${entry.employeeId}`;
          for (let i = 0; i < entry.periods.length; i++) {
            for (let j = i + 1; j < entry.periods.length; j++) {
              if (doPeriodsOverlap(
                entry.periods[i].fromDate, entry.periods[i].toDate,
                entry.periods[j].fromDate, entry.periods[j].toDate
              )) {
                overlapErrors.push(
                  `${empName}: Period ${i + 1} (${entry.periods[i].fromDate} to ${entry.periods[i].toDate}) overlaps with Period ${j + 1} (${entry.periods[j].fromDate} to ${entry.periods[j].toDate})`
                );
              }
            }
          }
        }
        if (overlapErrors.length > 0) {
          alert('Overlapping periods found! Please fix before submitting:\n\n' + overlapErrors.join('\n'));
          return;
        }


        // Check GUEST TEACHER/FACULTY has non-zero days
        const guestErrors: string[] = [];
        for (const entry of data.entries) {
          const emp = employees.find((e: any) => e.id === entry.employeeId);
          const designation = emp?.designation?.toUpperCase();
          if (designation === 'GUEST TEACHER' || designation === 'GUEST FACULTY') {
            for (let i = 0; i < entry.periods.length; i++) {
              if (!entry.periods[i].days || entry.periods[i].days === 0) {
                guestErrors.push(`${emp.name}: Period has 0. Please fill Total Periods or untick from list to exclude from the attendance report.`);
              }
            }
          }
        }
        if (guestErrors.length > 0) {
          alert('Guest Teacher/Faculty total periods cannot be 0:\n\n' + guestErrors.join('\n'));
          return;
        }

        // Wages / Fund report: days must be 1 .. calendar days of the period
        if (isFundMode) {
          const fundErrors: string[] = [];
          for (const entry of data.entries) {
            if (!includedEmployees.has(entry.employeeId)) continue;
            const emp = employees.find((e: any) => e.id === entry.employeeId);
            const empName = emp?.name || `Employee #${entry.employeeId}`;
            entry.periods.forEach((p, i) => {
              const cal = calculateDays(p.fromDate, p.toDate);
              if (!p.days || p.days <= 0) {
                fundErrors.push(`${empName}: Period ${i + 1} has 0 days. Enter the days worked or untick the employee.`);
              } else if (p.days > cal) {
                fundErrors.push(`${empName}: Period ${i + 1} has ${p.days} days but ${p.fromDate} to ${p.toDate} is only ${cal} days.`);
              }
            });
          }
          if (fundErrors.length > 0) {
            alert('Please correct the days before submitting:\n\n' + fundErrors.join('\n'));
            return;
          }
        }

        handleFormSubmit(data);
      })} className="space-y-6">
        {/* Marks this popup as safe for live updates (see useDepartmentLiveUpdates) */}
        <span data-live-safe hidden />
        {liveRemovedNames.length > 0 && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            <div className="font-semibold">Removed from this report</div>
            <div className="mt-1">
              {liveRemovedNames.join(", ")} — transferred or disabled by Admin (or attendance already sent in another report).
              {" "}Their entries have been removed. Please check the list before saving.
            </div>
          </div>
        )}
        {liveAddedNames.length > 0 && (
          <div className="rounded-lg border border-green-300 bg-green-50 p-3 text-sm text-green-900">
            <div className="font-semibold">New in your employee list</div>
            <div className="mt-1">{liveAddedNames.join(", ")} — tick to include in this report.</div>
          </div>
        )}
        {pendingTermIssues.length > 0 && (
          <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-900 shadow-sm">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-red-600" />
              <span>
                <strong>{pendingTermIssues.length}</strong> employee(s) — term shorter than the attendance period
                (S.No. {pendingTermIssues.map((t) => t.serial).join(", ")})
              </span>
            </div>
            <Button type="button" size="sm" variant="destructive" onClick={() => setTermDialogOpen(true)}>
              Resolve
            </Button>
          </div>
        )}
        {retirePending.length > 0 && (
          <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-900 shadow-sm">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-red-600" />
              <span>
                <strong>{retirePending.length}</strong> employee(s) — retirement check
                (S.No. {retirePending.map((t) => t.serial).join(", ")})
              </span>
            </div>
            <Button type="button" size="sm" variant="destructive" onClick={() => setRetireDialogOpen(true)}>
              Resolve
            </Button>
          </div>
        )}
        {retireInfoList.length > 0 && (
          <div className="rounded-lg border border-yellow-300 bg-yellow-50 p-3 text-sm text-yellow-900">
            <div className="font-semibold">Retirement Check (information)</div>
            <ul className="mt-1 list-disc pl-5 space-y-0.5">
              {retireInfoList.map((r) => (
                <li key={r.employee.id}>
                  <strong>{r.employee.name}</strong> (S.No. {r.serial}, retires {dmyShort(r.result.retireDate!)}):{" "}
                  {r.result.issue && issueMessage(r.result.issue, dmyShort)}
                  {r.result.issue && r.result.lastPayment && " "}
                  {r.result.lastPayment && LAST_PAYMENT_MESSAGE}
                </li>
              ))}
            </ul>
          </div>
        )}
        {retirementBlocks && (
          <RetirementCheckDialog
            open={retireDialogOpen}
            onOpenChange={setRetireDialogOpen}
            items={retirePending}
            departmentId={departmentId}
            onEmployeeUpdated={refreshEmployees}
            onTrim={trimToRetirementDate}
            onConfirm={confirmLastPayment}
            onUntick={(id) => { if (includedEmployees.has(id)) toggleEmployee(id); }}
            onLocate={locateEmployeeRow}
          />
        )}
        {termCheckOn && (
          <TermCheckDialog
            open={termDialogOpen}
            onOpenChange={setTermDialogOpen}
            issues={pendingTermIssues}
            departmentId={departmentId}
            onEmployeeUpdated={refreshEmployees}
            onTrim={trimToTermExpiry}
            onBypass={bypassTerm}
            onUntick={(id) => { if (includedEmployees.has(id)) toggleEmployee(id); }}
            onLocate={locateEmployeeRow}
          />
        )}
        <div className="grid gap-4 md:grid-cols-2">
          <FormField
            control={form.control}
            name="month"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Month</FormLabel>
                <FormControl>
                  <Input
                    value={months[parseInt(field.value) - 1]}
                    readOnly
                    disabled
                    className="opacity-100 bg-muted"
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          <FormField
            control={form.control}
            name="year"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Year</FormLabel>
                <FormControl>
                  <Input
                    value={field.value}
                    readOnly
                    disabled
                    className="opacity-100 bg-muted"
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>

        <div className="rounded-md border overflow-x-auto shadow-sm">
          <Table style={{ minWidth: '1100px' }}>
            <TableHeader className="bg-gray-50">
              <TableRow>
                <TableHead className="w-[40px] px-2 bg-green-50 border-r border-green-200">
                  <div className="flex flex-col items-center justify-center py-1">
                    <Checkbox
                      checked={eligibleEmployees.length > 0 &&
                        eligibleEmployees.every((emp: any) => includedEmployees.has(emp.id))}
                      onCheckedChange={toggleAllEmployees}
                      disabled={isLoading}
                      className="h-5 w-5 border-green-600 data-[state=checked]:bg-green-600"
                    />
                    <span className="text-xs mt-1 font-bold text-green-700">All</span>
                  </div>
                </TableHead>
                <TableHead className="w-[40px] px-1">S.No.</TableHead>
                <TableHead className="w-[60px] px-1">EPID</TableHead>
                <TableHead className="w-[150px] px-2">Name</TableHead>
                <TableHead className="w-[180px] px-2">Designation</TableHead>
                <TableHead className="w-[70px] px-1">Expiry</TableHead>
                <TableHead className="w-[80px] px-1">Reg No.</TableHead>
                <TableHead className="px-2" style={{ minWidth: '450px' }}>
                  <div className="text-left mb-2">Attendance Periods</div>
                  <div className="grid grid-cols-[105px_105px_60px_1fr_30px] gap-1 text-xs font-normal">
                    <div>From Date</div>
                    <div>To Date</div>
                    <div className="text-center">Days</div>
                    <div>Remarks</div>
                    <div className="text-center">X</div>
                  </div>
                </TableHead>
              </TableRow>
            </TableHeader>

            <TableBody>
              {employees.map((employee: any) => {
                const termState = termStateById.get(employee.id);
                const termPending = !!termState && !termState.bypassed;
                return (
                <TableRow key={employee.id} id={`att-row-${employee.id}`} className={termPending ? "term-alert-row" : undefined}>
                  <TableCell className="px-2">
                    <Checkbox
                      checked={includedEmployees.has(employee.id)}
                      onCheckedChange={() => toggleEmployee(employee.id)}
                      disabled={isLoading || (getReportingLimit(employee).locked && !includedEmployees.has(employee.id))}
                      title={getReportingLimit(employee).locked ? getReportingLimit(employee).label : undefined}
                    />
                  </TableCell>
                  <TableCell className="whitespace-nowrap px-1">
                    {includedEmployees.has(employee.id) ?
                      employees
                        .filter((e: any) => includedEmployees.has(e.id))
                        .findIndex((e: any) => e.id === employee.id) + 1
                      : '-'}
                  </TableCell>
                  <TableCell className="whitespace-nowrap px-1">{employee.epid}</TableCell>
                  <TableCell className="px-2">
                    {employee.name}
                    {employee.reporting && (
                      <div className="mt-1 text-[11px] text-amber-800">
                        <span className="inline-block rounded border border-amber-200 bg-amber-50 px-1 py-0.5">
                          Parent: {employee.reporting.parentDepartmentName}
                        </span>
                        {(employee.reporting.windows || [{ from: employee.reporting.allowedFrom, to: employee.reporting.allowedTo, status: 'active' }]).map((w: any, wi: number) => (
                          <div key={wi} className="text-muted-foreground">
                            Allowed: {w.from} to {w.to}{w.status && w.status !== 'active' ? ' (relieved)' : ''}
                          </div>
                        ))}
                      </div>
                    )}
                    {!employee.reporting && employee.reportingAt && (
                      <div className="mt-1">
                        <span className="inline-block rounded border border-amber-200 bg-amber-50 px-1 py-0.5 text-[11px] text-amber-800">
                          {getReportingLimit(employee).label}
                        </span>
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="px-2">{employee.designation}</TableCell>
                  <TableCell className="whitespace-nowrap px-1">
                    {termPending ? (
                      <button
                        type="button"
                        className="term-alert-cell inline-flex items-center gap-0.5 px-1 py-0.5 text-sm"
                        title="Term is shorter than the attendance period — click to resolve"
                        onClick={() => setTermDialogOpen(true)}
                      >
                        <AlertTriangle className="h-3 w-3" />
                        {termState!.kind === "missing" ? "Not entered" : termState!.expiryDisplay}
                      </button>
                    ) : (
                      formatTermExpiry(employee.termExpiry, employee.employmentStatus)
                    )}
                    {termState?.bypassed && (
                      <button
                        type="button"
                        className="mt-1 flex items-center gap-0.5 rounded bg-slate-200 px-1 text-[10px] text-slate-700 hover:bg-slate-300"
                        title={`Term not updated: ${termState.bypassReason}. Click to undo.`}
                        onClick={() => undoTermBypass(employee.id)}
                      >
                        Awaited <Undo2 className="h-2.5 w-2.5" />
                      </button>
                    )}
                  </TableCell>
                  <TableCell className="whitespace-nowrap px-1">{employee.salaryRegisterNo || '-'}</TableCell>

                  <TableCell>
                    <div className="space-y-1">
                      {(watchedEntries.find(entry => entry.employeeId === employee.id) || form.getValues("entries")?.find(entry => entry.employeeId === employee.id))
                        ?.periods?.map((period, periodIndex) => {
                          const isInvalid = isInvalidDateRange(period.fromDate, period.toDate);
                          return (
                          <div key={periodIndex} className={`border p-1 rounded-md ${
                            isInvalid ? "bg-red-50/50 border-red-300" : "bg-slate-50 dark:bg-slate-900"
                          }`}>
                            {excludedDesignations.includes(employee.designation?.toUpperCase()) && (
                              <div className="flex items-center gap-2 mb-2 pb-2 border-b">
                                <Switch
                                  checked={(() => {
                                    // Check if current end date is One Day Less
                                    if (!period.toDate) return false;
                                    const currentEndDate = parseDateFromDisplay(period.toDate);
                                    const monthEndDate = defaultEndDate;

                                    // If currentEndDate is day before month end -> IT IS "One Day Break" mode -> Checked
                                    // If currentEndDate is month end -> Full Month -> Unchecked

                                    // Are we in break mode?
                                    // currentEndDate == monthEndDate - 1 day
                                    const breakDate = new Date(monthEndDate);
                                    breakDate.setDate(breakDate.getDate() - 1);

                                    return currentEndDate.getDate() === breakDate.getDate();
                                  })()}
                                  onCheckedChange={(checked) => {
                                    if (!checked && hadFullMonthPreviousMonth(employee.id)) {
                                      const confirmOff = window.confirm("This employee had full attendance (no break) last month. According to the 56-days rule, a 1-day break is mandatory this month. Do you still want to give full month attendance?");
                                      if (!confirmOff) return;
                                    }

                                    const currentEntries = form.getValues("entries");
                                    const entryIndex = currentEntries.findIndex(e => e.employeeId === employee.id);
                                    if (entryIndex === -1) return;

                                    const updatedEntries = [...currentEntries];
                                    const currentEntry = { ...updatedEntries[entryIndex] };
                                    const updatedPeriods = [...currentEntry.periods];

                                    let newEndDate = defaultEndDate;
                                    let updatedRemarks = updatedPeriods[periodIndex].remarks || "";

                                    if (checked) {
                                      // Enable Break Mode: End Date = Month End - 1
                                      newEndDate = new Date(defaultEndDate);
                                      newEndDate.setDate(newEndDate.getDate() - 1);

                                      if (updatedRemarks === AUTO_REMARK_TEXT) {
                                        updatedRemarks = "";
                                      }
                                    } else {
                                      // Disable Break Mode: End Date = Month End
                                      if (hadFullMonthPreviousMonth(employee.id) && !updatedRemarks) {
                                        updatedRemarks = AUTO_REMARK_TEXT;
                                      }
                                    }

                                    updatedPeriods[periodIndex] = {
                                      ...updatedPeriods[periodIndex],
                                      toDate: formatDateForDisplay(newEndDate),
                                      days: calculateDays(updatedPeriods[periodIndex].fromDate, formatDateForDisplay(newEndDate)),
                                      remarks: updatedRemarks
                                    };

                                    currentEntry.periods = updatedPeriods;
                                    updatedEntries[entryIndex] = currentEntry;
                                    form.setValue("entries", updatedEntries, { shouldDirty: true });
                                  }}
                                />
                                <Badge variant="outline" className="text-[10px] px-1.5 py-0 h-5 bg-amber-100 text-amber-800 border-amber-200 hover:bg-amber-100 dark:bg-amber-900/30 dark:text-amber-300 dark:border-amber-800 cursor-default">
                                  One Day Break
                                </Badge>
                              </div>
                            )}
                            <div className="grid grid-cols-[30px_105px_105px_30px_60px_1fr_30px] gap-1 items-center">

                              <div>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  className="h-8 w-8"
                                  onClick={() => {
                                    const shifted = shiftPeriodMonth(period.fromDate, -1, selectedMonth, selectedYear);
                                    if (shifted) {
                                      const entries = form.getValues("entries");
                                      const entryIndex = entries.findIndex(entry => entry.employeeId === employee.id);
                                      if (entryIndex !== -1) {
                                        const newEntries = [...entries];
                                        newEntries[entryIndex] = {
                                          ...newEntries[entryIndex],
                                          periods: [...newEntries[entryIndex].periods]
                                        };
                                        newEntries[entryIndex].periods[periodIndex] = {
                                          ...newEntries[entryIndex].periods[periodIndex],
                                          fromDate: shifted.fromDate,
                                          toDate: shifted.toDate,
                                          days: isGuestTeacher(employee.id) ? newEntries[entryIndex].periods[periodIndex].days : calculateDays(shifted.fromDate, shifted.toDate)
                                        };
                                        form.setValue("entries", newEntries, { shouldDirty: true });
                                      }
                                    }
                                  }}
                                  disabled={isLoading || !includedEmployees.has(employee.id)}
                                >
                                  <ChevronsLeft className="h-4 w-4" />
                                </Button>
                              </div>

                              <div>
                                <input
                                  type="date"
                                  min={getMinDateInput(employee)}
                                  max={getMaxDateInput(employee)}
                                  className={`w-full p-1 text-sm border rounded-md ${
                                    isInvalid
                                      ? "border-red-500 bg-red-50 text-red-900 focus:ring-red-500 font-medium"
                                      : ""
                                  }`}
                                  value={formatDateForInput(period.fromDate)}
                                  onChange={(e) => {
                                    const entries = form.getValues("entries");
                                    const entryIndex = entries.findIndex(entry => entry.employeeId === employee.id);
                                    if (entryIndex !== -1) {
                                      const newFromDate = formatDateFromInput(e.target.value);
                                      handleDateChangeWithSplit(employee.id, entryIndex, periodIndex, newFromDate, period.toDate);
                                    }
                                  }}
                                  disabled={isLoading || !includedEmployees.has(employee.id)}
                                />
                              </div>

                              <div>
                                <input
                                  type="date"
                                  min={formatDateForInput(period.fromDate)}
                                  max={getMaxDateInput(employee)}
                                  className={`w-full p-1 text-sm border rounded-md ${
                                    isInvalid
                                      ? "border-red-500 bg-red-50 text-red-900 focus:ring-red-500 font-medium"
                                      : ""
                                  }`}
                                  value={formatDateForInput(period.toDate)}
                                  onChange={(e) => {
                                    const entries = form.getValues("entries");
                                    const entryIndex = entries.findIndex(entry => entry.employeeId === employee.id);
                                    if (entryIndex !== -1) {
                                      const newToDate = formatDateFromInput(e.target.value);
                                      handleDateChangeWithSplit(employee.id, entryIndex, periodIndex, period.fromDate, newToDate);
                                    }
                                  }}
                                  disabled={isLoading || !includedEmployees.has(employee.id)}
                                />
                              </div>

                              <div>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  className="h-8 w-8"
                                  onClick={() => {
                                    const shifted = shiftPeriodMonth(period.fromDate, 1, selectedMonth, selectedYear);
                                    if (shifted) {
                                      const entries = form.getValues("entries");
                                      const entryIndex = entries.findIndex(entry => entry.employeeId === employee.id);
                                      if (entryIndex !== -1) {
                                        const newEntries = [...entries];
                                        newEntries[entryIndex] = {
                                          ...newEntries[entryIndex],
                                          periods: [...newEntries[entryIndex].periods]
                                        };
                                        newEntries[entryIndex].periods[periodIndex] = {
                                          ...newEntries[entryIndex].periods[periodIndex],
                                          fromDate: shifted.fromDate,
                                          toDate: shifted.toDate,
                                          days: isGuestTeacher(employee.id) ? newEntries[entryIndex].periods[periodIndex].days : calculateDays(shifted.fromDate, shifted.toDate)
                                        };
                                        form.setValue("entries", newEntries, { shouldDirty: true });
                                      }
                                    }
                                  }}
                                  disabled={
                                    isLoading ||
                                    !includedEmployees.has(employee.id) ||
                                    (() => {
                                      const [fDay, fMonth, fYear] = period.fromDate.split('-').map(Number);
                                      const currentFDate = new Date(2000 + fYear, fMonth - 1, 1);
                                      const targetDate = new Date(currentFDate.getFullYear(), currentFDate.getMonth() + 1, 1);
                                      return targetDate.getFullYear() > selectedYear || (targetDate.getFullYear() === selectedYear && targetDate.getMonth() + 1 > selectedMonth);
                                    })()
                                  }
                                >
                                  <ChevronsRight className="h-4 w-4" />
                                </Button>
                              </div>

                              <div className="text-center">
                                {isGuestTeacher(employee.id) ? (
                                  <div className="flex flex-col items-center">
                                    <span className="text-[9px] text-orange-600 font-medium leading-tight">Fill Total Periods</span>
                                    <input
                                      type="number"
                                      min="0"
                                      max="365"
                                      className="w-full p-1 text-sm border border-orange-300 rounded-md text-center bg-orange-50 dark:bg-orange-900/30"
                                      value={period.days || ''}
                                      placeholder="0"
                                      onChange={(e) => {
                                        const entries = form.getValues("entries");
                                        const entryIndex = entries.findIndex(entry => entry.employeeId === employee.id);
                                        if (entryIndex !== -1) {
                                          const newEntries = [...entries];
                                          newEntries[entryIndex] = {
                                            ...newEntries[entryIndex],
                                            periods: [...newEntries[entryIndex].periods]
                                          };
                                          newEntries[entryIndex].periods[periodIndex] = {
                                            ...newEntries[entryIndex].periods[periodIndex],
                                            days: parseInt(e.target.value) || 0
                                          };
                                          form.setValue("entries", newEntries, { shouldDirty: true });
                                        }
                                      }}
                                      disabled={isLoading || !includedEmployees.has(employee.id)}
                                    />
                                  </div>
                                ) : isFundMode ? (
                                  <input
                                    type="number"
                                    min="0"
                                    max={fullMonthOfPeriod(period.fromDate).daysInMonth}
                                    className={`w-full p-1 text-sm border rounded-md text-center ${
                                      isInvalid
                                        ? "bg-red-100 text-red-700 border-red-500 font-bold"
                                        : "border-orange-300 bg-orange-50 dark:bg-orange-900/30"
                                    }`}
                                    value={isInvalid ? 0 : (period.days || '')}
                                    placeholder="0"
                                    title="Type the days worked: the period is set to the whole month. Changing a date recalculates the days."
                                    onChange={(e) => setFundDays(employee.id, periodIndex, e.target.value)}
                                    disabled={isLoading || !includedEmployees.has(employee.id)}
                                  />
                                ) : (
                                  <div className={`p-1 border rounded-md text-center text-sm ${
                                    isInvalid
                                      ? "bg-red-100 text-red-700 border-red-500 font-bold"
                                      : "bg-blue-50 dark:bg-blue-900/30"
                                  }`}>
                                    {isInvalid ? 0 : period.days}
                                  </div>
                                )}
                              </div>

                              <div>
                                <input
                                  type="text"
                                  placeholder="Remarks"
                                  className="w-full p-1 text-sm border rounded-md"
                                  value={period.remarks}
                                  onChange={(e) => {
                                    const entries = form.getValues("entries");
                                    const entryIndex = entries.findIndex(entry => entry.employeeId === employee.id);
                                    if (entryIndex !== -1) {
                                      const newEntries = [...entries];

                                      // Create deep copy of the entry and periods
                                      newEntries[entryIndex] = {
                                        ...newEntries[entryIndex],
                                        periods: [...newEntries[entryIndex].periods]
                                      };

                                      // Retirement lock: the Dues remark of a last payment cannot be taken out
                                      let nextRemarks = e.target.value;
                                      if (duesPeriodIndexOf(employee.id) === periodIndex) {
                                        const had = (period.remarks || "").toLowerCase().includes(DUES_REMARK.toLowerCase());
                                        const has = nextRemarks.toLowerCase().includes(DUES_REMARK.toLowerCase());
                                        nextRemarks = had && !has ? (period.remarks || "") : withDuesRemark(nextRemarks);
                                      }

                                      newEntries[entryIndex].periods[periodIndex] = {
                                        ...newEntries[entryIndex].periods[periodIndex],
                                        remarks: nextRemarks
                                      };

                                      form.setValue("entries", newEntries, { shouldDirty: true });
                                    }
                                  }}
                                  disabled={isLoading || !includedEmployees.has(employee.id)}
                                />
                              </div>

                              <div className="flex justify-center">
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  className="h-8 w-8 text-red-500 hover:text-red-700 hover:bg-red-50"
                                  onClick={() => removePeriod(employee.id, periodIndex)}
                                  disabled={isLoading || !includedEmployees.has(employee.id) || (form.getValues("entries")?.find(e => e.employeeId === employee.id)?.periods.length || 0) <= 1}
                                >
                                  <X className="h-4 w-4" />
                                </Button>
                              </div>
                            </div>

                            {/* Invalid Date Range Warning Inline */}
                            {includedEmployees.has(employee.id) && isInvalid && (
                              <div className="text-destructive text-[11px] mt-1 font-semibold text-center bg-red-100 border border-red-300 p-1 rounded-sm">
                                ⚠️ Invalid Date Range: From Date ({period.fromDate}) cannot be after To Date ({period.toDate}).
                              </div>
                            )}

                            {/* Overlap Warning Inline */}
                            {(() => {
                              if (!includedEmployees.has(employee.id)) return null;
                              const overlapState = checkReportedOverlap(employee.id, period.fromDate, period.toDate, reportId);
                              if (overlapState.hasOverlap) {
                                return (
                                  <div className="text-destructive text-[11px] mt-1 font-medium text-center bg-red-50 p-1 rounded-sm">
                                    Warning: {overlapState.message}
                                  </div>
                                );
                              }
                              return null;
                            })()}
                          </div>
                        );
                      })}

                      {isGuestTeacher(employee.id) && includedEmployees.has(employee.id) && (
                        <div className="text-[11px] font-bold text-center mt-1 pb-1">
                          ** Original Bill must be sent to Salary Section **
                        </div>
                      )}

                      {includedEmployees.has(employee.id) && (
                        <button
                          type="button"
                          className="w-full mt-1 h-7 text-sm border rounded-md bg-white hover:bg-gray-50 flex items-center justify-center"
                          onClick={() => addPeriod(employee.id)}
                          disabled={isLoading}
                        >
                          <Plus className="h-3 w-3 mr-1" />
                          Add
                        </button>

                      )}
                    </div>
                  </TableCell>
                </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>

        <button
          type="submit"
          className="w-full p-3 bg-blue-600 hover:bg-blue-700 text-white rounded-md disabled:opacity-50 disabled:cursor-not-allowed"
          disabled={isLoading || includedEmployees.size === 0}
        >
          {isLoading ? (
            <>
              <Loader2 className="mr-2 h-4 w-4 animate-spin inline" />
              Saving...
            </>
          ) : (
            initialData && !isRestoredDraft ? "Update Report" : "Create Report"
          )}
        </button>
      </form >
    </Form >
  );
}
