import { isTermedStatus } from "@shared/employeeKind";
import { serverLogout } from "@/lib/auth";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useLocation, Link } from "wouter";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import Loading from "@/components/layout/loading";
import AdminHeader from "@/components/layout/admin-header";
import { getAdminAccess, useAdminSection, isSectionLogin, getAdminSection } from "@/lib/admin-access";
import { reportForSection, isFundReport, isSectionLoginCode, FUND_REPORT_LABEL, sectionLabel, sectionCodes, defaultMonthOfSection, type SectionKey } from "@shared/sections";
import { Switch } from "@/components/ui/switch";
import { getReportPrefix } from "@shared/reportKind";
import { FileCheck, LogOut, Eye, Download, Search, Users, Loader2, CheckCircle, XCircle, Trash2, RotateCcw, FileImage, Ticket, Megaphone, ArrowRightLeft, Settings, Phone, AlertCircle, ScrollText, Mail, Inbox, Send, Lock, Unlock, ShieldAlert, ShieldCheck, BookOpen } from "lucide-react";
import { AttendanceReport, Department } from "@shared/schema";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { useHeartbeat } from "@/hooks/useHeartbeat";
import { ReportingEmployeesDialog, useAdminReportingEmployees } from "@/components/admin/reporting-employees-dialog";
import { AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, PieChart, Pie, Cell, Label, BarChart, Bar, Legend } from 'recharts';
import { ActiveUsersChart, type ActiveHistory } from "@/components/admin/active-users-chart";

import { useState, useMemo, useEffect, useRef } from "react";
import PayrollAmountDonut from "@/components/admin/payroll-amount-donut";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { useMyDepartments, canTouchDept } from "@/hooks/use-my-departments";
import { MultiSelect, Option } from "@/components/ui/multi-select";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

type ReportWithDepartment = AttendanceReport & {
  department?: Department;
};

type SortConfig = {
  key: keyof ReportWithDepartment | "";
  direction: "asc" | "desc";
};

const PdfPreview = ({ pdfUrl }: { pdfUrl: string }) => {
  // Normalize URL to use current origin - handles domain migration and relative paths
  const normalizedUrl = (() => {
    if (!pdfUrl) return '';

    // If it's an absolute URL with old domain, extract path and use current origin
    if (pdfUrl.includes('amu.echowkidar.in')) {
      const urlPath = pdfUrl.replace(/https?:\/\/amu\.echowkidar\.in/, '');
      return `${window.location.origin}${urlPath}`;
    }

    // If it's a relative path starting with /
    if (pdfUrl.startsWith('/')) {
      return `${window.location.origin}${pdfUrl}`;
    }

    // If it starts with http but not current origin, try to extract and use path
    if (pdfUrl.startsWith('http') && !pdfUrl.startsWith(window.location.origin)) {
      try {
        const url = new URL(pdfUrl);
        return `${window.location.origin}${url.pathname}`;
      } catch {
        return pdfUrl;
      }
    }

    return pdfUrl;
  })();

  return (
    <div className="space-y-6">
      <div className="w-full h-[600px] border rounded-lg overflow-hidden">
        <object data={normalizedUrl} type="application/pdf" className="w-full h-full">
          <p>
            Unable to display PDF.{" "}
            <a href={normalizedUrl} target="_blank" rel="noopener noreferrer">
              Click here to download
            </a>
          </p>
        </object>
      </div>
    </div>
  );
};

export default function AdminDashboard() {
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const [adminType, setAdminType] = useState<string>("super");

  const handleEmailResponse = (data: any) => {
    if (data?.emailStatus === 'failed') {
      if (data?.emailError === 'wrong_email') {
        toast({ variant: "destructive", title: "Email Not Sent", description: "Department has a wrong email ID configured. Notification not sent." });
      } else {
        toast({ variant: "destructive", title: "Email Warning", description: "Email not sent." });
      }
    } else if (data?.emailStatus === 'sent') {
      toast({ title: "Email Sent", description: "Notification email sent to department successfully." });
    }
  };

  useEffect(() => {
    const storedType = localStorage.getItem("adminType");
    if (storedType) {
      setAdminType(storedType);
    }
  }, []);

  // Default month: Salary = current month; Accounts / Bill / Students = the month they are paying
  // (previous month until the last days of the month, see fundWorkMonth)
  const monthKeyOf = (s: SectionKey) => { const d = defaultMonthOfSection(s); return `${d.year}-${d.month - 1}`; };
  const defaultMonthVal = monthKeyOf(getAdminSection());
  const [monthFilter, setMonthFilter] = useState<string[]>([defaultMonthVal]);
  const [departmentFilter, setDepartmentFilter] = useState<string[]>([]);
  const [sortConfig, setSortConfig] = useState<SortConfig>({ key: "receiptNo", direction: "desc" });
  const [isSalaryAdmin, setIsSalaryAdmin] = useState(false);
  const [canManageEmployees, setCanManageEmployees] = useState(false);
  const [isSuperAdmin, setIsSuperAdmin] = useState(false);

  // Send heartbeat for admin user tracking
  const getDisplayName = (email: string, name: string) => {
    if (!email) return name || "Admin";

    if (email === "admin@amu.ac.in") {
      return "Super Administrator";
    } else if (email === "salary@amu.ac.in") {
      return "Salary Officer";
    } else {
      // If it's another email, show name if available, else first part of the email capitalized
      if (name && name !== "Admin") return name;
      return email.split('@')[0].charAt(0).toUpperCase() + email.split('@')[0].slice(1);
    }
  };

  const adminInfo = JSON.parse(localStorage.getItem("admin") || "{}");
  const adminName = getDisplayName(adminInfo.email, adminInfo.name);
  const adminEmail = adminInfo.email || "";

  useHeartbeat({
    type: 'admin',
    name: adminName,
    email: adminEmail
  });

  // Fetch available attendance months from database
  const { data: dbMonths = [] } = useQuery<{ month: number; year: number }[]>({
    queryKey: ["/api/admin/attendance/months"],
  });

  // Parse primary month filter for API query
  const primaryMonthKey = monthFilter.length > 0 ? monthFilter[0] : defaultMonthVal;
  const [filterYear, filterMonth] = primaryMonthKey.split('-').map(Number);

  // API expects 1-based month
  const apiMonth = filterMonth + 1;

  const section = useAdminSection();
  const sectionLogin = isSectionLogin();
  // Dealing assistant of a fund section: works on the reports of the given departments only
  const { isAssistant, ids: myDeptIds } = useMyDepartments();
  const [myDeptOnly, setMyDeptOnly] = useState(true);
  // Payroll work (Draft / Finalised / Passed rolls) per dealing assistant, for fund sections
  interface PayrollRolls { draft: number; finalised: number; passed: number }
  interface PayrollWork {
    month?: number; year?: number;
    assistants: { id: number; name: string; departments: number; rolls: PayrollRolls }[];
    unassigned: { departments: number; rolls: PayrollRolls };
    departments: { departmentId: number; rolls: PayrollRolls }[];
  }
  const showPayrollWork = section !== "salary" && (sectionLogin || isSuperAdmin);
  const { data: payrollWork } = useQuery<PayrollWork>({
    queryKey: ["/api/admin/payroll/assistants", section],
    queryFn: async () => (await apiRequest("GET", `/api/admin/payroll/assistants?section=${encodeURIComponent(section)}`)).json(),
    enabled: showPayrollWork,
    refetchInterval: 120000,
  });
  // Super Admin switched the section: that section's own default month, and the other filters reset
  const lastSection = useRef(section);
  useEffect(() => {
    if (lastSection.current === section) return;
    lastSection.current = section;
    setMonthFilter([monthKeyOf(section)]);
    setDepartmentFilter([]);
    setSortConfig({ key: "receiptNo", direction: "desc" });
    setSearchTerm("");
    setStatusFilter("all");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section]);
  const { data: allReports = [], isLoading } = useQuery<ReportWithDepartment[]>({
    queryKey: ["/api/admin/attendance", monthFilter],
    queryFn: async () => {
      let url = "/api/admin/attendance";
      if (monthFilter.length === 1) {
        const [y, mIdx] = monthFilter[0].split('-').map(Number);
        url = `/api/admin/attendance?month=${mIdx + 1}&year=${y}`;
      } else if (monthFilter.length > 1) {
        // Several months: ask only for those (loading every report of all years is too heavy)
        const periods = monthFilter.map((k) => { const [y, mIdx] = k.split('-').map(Number); return `${y}-${mIdx + 1}`; });
        url = `/api/admin/attendance?periods=${encodeURIComponent(periods.join(','))}`;
      }
      const response = await apiRequest("GET", url);
      return response.json();
    },
    refetchInterval: 120000,
  });

  // Only the reports that belong to the section being viewed (salary view = regular + reporting)
  const reports = useMemo(
    () => (allReports as ReportWithDepartment[]).filter((r) =>
      reportForSection(r as any, section) && (!isAssistant || !myDeptOnly || canTouchDept(myDeptIds, r.departmentId))),
    [allReports, section, isAssistant, myDeptOnly, myDeptIds],
  );

  // Revolving Funds or Other Similar Funds attendance: open flag + departments with letter-EPID staff
  interface FundStatus {
    open: boolean;
    month?: number; year?: number; // wage month the report is (or will be) open for
    departments: { id: number; name: string; fundStaffCount: number; allowFundSupplementary: boolean }[];
  }
  const { data: fundStatus } = useQuery<FundStatus>({
    queryKey: ["/api/admin/fund-report-status"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/fund-report-status")).json(),
    refetchInterval: 120000,
  });
  const fundSuppMap = useMemo(() => {
    const m = new Map<number, boolean>();
    (fundStatus?.departments || []).forEach((d) => m.set(d.id, !!d.allowFundSupplementary));
    return m;
  }, [fundStatus]);
  // Month choices for the fund report: this month and the two before it (e.g. November, opened in early December)
  const fundMonthOptions = useMemo(() => {
    const now = new Date();
    return [0, 1, 2].map((i) => {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      return { value: `${d.getFullYear()}-${d.getMonth() + 1}`, label: d.toLocaleString("en-IN", { month: "long", year: "numeric" }) };
    });
  }, []);
  // While closed: up to the 15th suggest last month (its attendance is still being collected), after that this month
  const [fundMonthPick, setFundMonthPick] = useState<string>(() => {
    const now = new Date();
    const d = now.getDate() <= 15 ? new Date(now.getFullYear(), now.getMonth() - 1, 1) : now;
    return `${d.getFullYear()}-${d.getMonth() + 1}`;
  });
  useEffect(() => {
    if (fundStatus?.open && fundStatus.month && fundStatus.year) setFundMonthPick(`${fundStatus.year}-${fundStatus.month}`);
  }, [fundStatus?.open, fundStatus?.month, fundStatus?.year]);
  const fundMonthLabelOf = (v: string) => fundMonthOptions.find((o) => o.value === v)?.label
    ?? (() => { const [y, m] = v.split("-").map(Number); return new Date(y, m - 1, 1).toLocaleString("en-IN", { month: "long", year: "numeric" }); })();
  const fundOpenMutation = useMutation({
    mutationFn: async ({ open, pick }: { open: boolean; pick?: string }) => {
      const [year, month] = (pick || "").split("-").map(Number);
      await apiRequest("PATCH", "/api/admin/fund-report-open", pick ? { open, month, year } : { open });
    },
    onSuccess: (_, { open, pick }) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/fund-report-status"] });
      toast({ title: open ? `${FUND_REPORT_LABEL} attendance opened${pick ? ` for ${fundMonthLabelOf(pick)}` : ""}` : `${FUND_REPORT_LABEL} attendance closed` });
    },
    onError: (error: any) => {
      toast({ variant: "destructive", title: "Error", description: error.message || "Failed to update" });
    },
  });
  const fundSuppMutation = useMutation({
    mutationFn: async ({ deptId, allowed }: { deptId: number; allowed: boolean }) => {
      await apiRequest("PATCH", `/api/departments/${deptId}/fund-supplementary-permit`, { allowed });
    },
    onSuccess: (_, { allowed }) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/fund-report-status"] });
      toast({ title: allowed ? "Supplementary allowed" : "Supplementary not allowed" });
    },
    onError: (error: any) => {
      toast({ variant: "destructive", title: "Error", description: error.message || "Failed to update" });
    },
  });

  // Who may act on a report: fund reports -> Super Admin or a section login; others -> as before
  const canActOnReport = (report: any): boolean => {
    const a = JSON.parse(localStorage.getItem("admin") || "{}");
    if (a.userCode === 'VEW') return false;
    const isSuper = a.role === 'superadmin';
    const isSectionAdmin = a.role === 'salary' && isSectionLoginCode(a.userCode);
    if (isFundReport(report.reportType)) return isSuper || (isSectionAdmin && (!isAssistant || canTouchDept(myDeptIds, report.departmentId)));
    if (isSectionAdmin) return false;
    return isSuper || (a.role === 'salary' && (a.userCode === 'ALL' || report.department?.dealingAssistantCode === a.userCode));
  };

  // Reports labelled "Supplementary" (same rule as Detailed View / report pages)
  const supplementaryReportIds = useMemo(() => {
    const ids = new Set<number>();
    for (const r of reports as any[]) {
      if (r && typeof r.id === "number" && getReportPrefix(r, reports as any).trim() === "Supplementary") ids.add(r.id);
    }
    return ids;
  }, [reports]);

  // Fetch departments with permit status (Super Admin only)
  // Fetch departments with permit status (Super Admin only)
  interface DepartmentWithPermit {
    id: number;
    name: string;
    attendancePermitted: boolean;
    employeeCount: number;
  }
  const { data: departments = [] } = useQuery<DepartmentWithPermit[]>({
    queryKey: ["/api/departments?registeredOnly=true"],
    select: (data: any[]) => data.map(d => ({
      id: d.id,
      name: d.name,
      attendancePermitted: d.attendancePermitted !== false,
      employeeCount: d.employeeCount || 0
    })),
    refetchInterval: 120000,
  });

  // Fetch unread email count for admin
  const { data: unreadEmailData } = useQuery<{ success: boolean, count: number }>({
    queryKey: ['/api/email/unread-count', adminInfo.email, 'admin'],
    queryFn: async () => {
      if (!adminInfo.email) return { success: false, count: 0 };
      const res = await fetch(`/api/email/unread-count?userId=${encodeURIComponent(adminInfo.email)}&userType=admin`);
      if (!res.ok) throw new Error("Network error");
      return res.json();
    },
    enabled: !!adminInfo.email && adminInfo.email !== "qasim@amu.ac.in",
    refetchInterval: 60000, // Refresh every 1 minute
  });
  const unreadEmailCount = unreadEmailData?.count || 0;

  // Background email prefetch — runs once per session on admin login
  useEffect(() => {
    if (!adminInfo.email || adminInfo.email === "qasim@amu.ac.in") return;
    const prefetchKey = `email_prefetched_admin_${adminInfo.email}`;
    if (sessionStorage.getItem(prefetchKey)) return;
    sessionStorage.setItem(prefetchKey, '1');

    fetch('/api/email/prefetch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: adminInfo.email, userType: 'admin' }),
    }).catch(() => {});
  }, [adminInfo.email]);

  // Fetch ticket stats
  const { data: ticketStats = { open: 0, inProgress: 0, resolved: 0, closed: 0 } } = useQuery<{
    open: number;
    inProgress: number;
    resolved: number;
    closed: number;
  }>({
    queryKey: ["/api/tickets/stats"],
    queryFn: async () => {
      const response = await apiRequest("GET", "/api/tickets/stats");
      return response.json();
    },
    refetchInterval: 120000,
  });

  // ============ Locked Users & Reset Login State & Queries ============
  const [isResetModalOpen, setIsResetModalOpen] = useState(false);
  const [lockedSearchTerm, setLockedSearchTerm] = useState("");
  const [manualEmailToReset, setManualEmailToReset] = useState("");

  const formatAttemptTime = (dateStr: string | null) => {
    if (!dateStr) return "-";
    const isoStr = dateStr.includes('Z') || dateStr.includes('+') ? dateStr : dateStr.replace(' ', 'T') + 'Z';
    const d = new Date(isoStr);
    return isNaN(d.getTime()) ? "-" : d.toLocaleTimeString('en-IN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
      timeZone: 'Asia/Kolkata',
    });
  };

  // Check if current logged-in admin can perform reset action
  // Strictly Super Administrator (admin@amu.ac.in) or Salary Officer (salary@amu.ac.in / userCode ALL)
  const canResetLock = useMemo(() => {
    const adminData = JSON.parse(localStorage.getItem("admin") || "{}");
    return (
      adminData.email === 'admin@amu.ac.in' ||
      adminData.email === 'salary@amu.ac.in' ||
      adminData.role === 'superadmin' ||
      (adminData.role === 'salary' && adminData.userCode === 'ALL')
    );
  }, []);

  interface LockedUserItem {
    id: number;
    identifier: string;
    attemptCount: number;
    lastAttemptAt: string;
    lockedUntil: string;
    remainingMinutes: number;
    isLocked: boolean;
    departmentName?: string | null;
    name?: string;
  }

  const { data: lockedUsersData, refetch: refetchLockedUsers, isFetching: isFetchingLockedUsers } = useQuery<{
    count: number;
    users: LockedUserItem[];
  }>({
    queryKey: ["/api/admin/locked-users"],
    queryFn: async () => {
      const response = await apiRequest("GET", "/api/admin/locked-users");
      return response.json();
    },
    refetchInterval: 15000, // Refresh every 15s to keep live status
    refetchOnWindowFocus: true,
  });

  const lockedCount = lockedUsersData?.count || 0;
  const lockedUsersList = lockedUsersData?.users || [];

  // Mutation to reset login lock
  const resetLockMutation = useMutation({
    mutationFn: async ({ email, unlockAll }: { email?: string; unlockAll?: boolean }) => {
      const response = await apiRequest("POST", "/api/admin/reset-login-lock", { email, unlockAll });
      return response.json();
    },
    onSuccess: (res, vars) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/locked-users"] });
      if (vars.email) setManualEmailToReset("");
      toast({
        title: "Account Unlocked",
        description: res.message || "Login attempts have been reset. User can now log in.",
      });
    },
    onError: (err: any) => {
      toast({
        title: "Reset Failed",
        description: err.message || "Failed to reset login lock. Please try again.",
        variant: "destructive",
      });
    },
  });
  // ============ End Locked Users State & Queries ============

  // Fetch active users count (refresh every 10 seconds)
  const { data: activeUsersStats = { total: 0, departments: 0, admins: 0, employees: 0, users: [] } } = useQuery<{
    total: number;
    departments: number;
    admins: number;
    employees: number;
    users: {
      type: 'admin' | 'department' | 'employee'; name: string; email: string | null; role: string | null;
      detail: string | null; epid: string | null; source: string | null; superAdmin: boolean;
      ip: string; device: string; lastSeen: string; loginTime: string;
    }[];
  }>({
    queryKey: ["/api/admin/active-users"],
    queryFn: async () => {
      const response = await apiRequest("GET", "/api/admin/active-users");
      return response.json();
    },
    refetchInterval: 120000, // Refresh every 2 minutes
    refetchOnWindowFocus: true,
    refetchOnMount: true,
    staleTime: 0,
  });

  // Active Users Graph Data
  const [activeUsersPeriod, setActiveUsersPeriod] = useState<string>("6h");
  const { data: activeUsersHistory } = useQuery<ActiveHistory>({
    queryKey: ["/api/admin/active-users/history", activeUsersPeriod],
    queryFn: async () => {
      const response = await apiRequest("GET", `/api/admin/active-users/history?period=${activeUsersPeriod}`);
      return response.json();
    },
    refetchInterval: 120000, // Refresh graph data every 2 minutes
    refetchOnWindowFocus: true,
    refetchOnMount: true,
    staleTime: 0,
  });

  // Fetch visitor analytics stats
  interface VisitorMonthStats {
    year: number;
    month: number;
    uniqueVisitors: number;
    totalVisits: number;
    uniqueIPs: number;
  }
  const { data: visitorStats } = useQuery<{
    currentMonth: VisitorMonthStats;
    previousMonth: VisitorMonthStats;
  }>({
    queryKey: ["/api/admin/visitor-stats"],
    queryFn: async () => {
      const response = await apiRequest("GET", "/api/admin/visitor-stats");
      return response.json();
    },
    refetchInterval: 120000, // Refresh every 2 minutes
  });

  // Fetch transfer stats
  const { data: transferStats = { pendingTransfer: 0, pendingRelease: 0, resolved: 0 } } = useQuery<{
    pendingTransfer: number;
    pendingRelease: number;
    resolved: number;
  }>({
    queryKey: ["/api/admin/transfer-stats"],
    queryFn: async () => {
      const response = await apiRequest("GET", "/api/admin/transfer-stats");
      return response.json();
    },
    refetchInterval: 120000, // Refresh every 2 minutes
  });

  // Reporting employees (employees reporting at a department without transfer)
  const { data: reportingEmployees = [] } = useAdminReportingEmployees();
  const reportingActiveCount = reportingEmployees.filter(r => r.status === 'active').length;
  const reportingNeedsCloseCount = reportingEmployees.filter(r => !!r.needsClose).length;
  const [showReportingDialog, setShowReportingDialog] = useState(false);

  // Fetch department employee stats for current month
  interface DeptEmployeeStats {
    departmentId: number;
    totalActive: number;
    reported: number;
    missing: number;
    disabled: number;
  }
  // Counts follow the section view: Salary = numeric-EPID staff, a fund section = its letter-EPID staff
  const statsKind = section === "salary" ? "kind=regular" : `kind=fund&codes=${sectionCodes(section).join(",")}`;
  const { data: deptStats = [] } = useQuery<DeptEmployeeStats[]>({
    queryKey: ["/api/admin/department-employee-stats", apiMonth, filterYear, statsKind],
    queryFn: async () => {
      const response = await apiRequest("GET", `/api/admin/department-employee-stats?month=${apiMonth}&year=${filterYear}&${statsKind}`);
      return response.json();
    },
    refetchInterval: 120000,
  });

  // Fetch export status for current month to show popup if data is exported
  const { data: exportStatus } = useQuery<{ latestExportDate: string | null; exportedCount: number }>({
    queryKey: ["/api/admin/attendance/export-status", apiMonth, filterYear, statsKind],
    queryFn: async () => {
      const url = `/api/admin/attendance/export-status?month=${apiMonth}&year=${filterYear}&${statsKind}`;
      const response = await apiRequest("GET", url);
      return response.json();
    },
  });

  const [showExportPopup, setShowExportPopup] = useState(true); // initially true, auto-hides if no data

  // Calculate previous month/year for comparison
  const prevApiMonth = apiMonth === 1 ? 12 : apiMonth - 1;
  const prevFilterYear = apiMonth === 1 ? filterYear - 1 : filterYear;

  // Fetch previous month's department employee stats for comparison
  const { data: prevDeptStats = [] } = useQuery<DeptEmployeeStats[]>({
    queryKey: ["/api/admin/department-employee-stats", prevApiMonth, prevFilterYear, statsKind],
    queryFn: async () => {
      const response = await apiRequest("GET", `/api/admin/department-employee-stats?month=${prevApiMonth}&year=${prevFilterYear}&${statsKind}`);
      return response.json();
    },
    refetchInterval: 120000,
  });

  // Sum reported employees from the previous month
  const prevMonthReported = useMemo(() => {
    return prevDeptStats.reduce((sum, s) => sum + (s.reported || 0), 0);
  }, [prevDeptStats]);

  // Get previous month name for display
  const prevMonthName = useMemo(() => {
    return new Date(prevFilterYear, prevApiMonth - 1).toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
  }, [prevApiMonth, prevFilterYear]);

  const deptStatsMap = useMemo(() => {
    const map = new Map<number, DeptEmployeeStats>();
    deptStats.forEach(s => map.set(s.departmentId, s));
    return map;
  }, [deptStats]);

  // Calculate status for UI
  const totalDepts = departments.length;
  const enabledDepts = departments.filter(d => d.attendancePermitted);
  const disabledDepts = departments.filter(d => !d.attendancePermitted);
  const enabledCount = enabledDepts.length;
  const disabledCount = disabledDepts.length;
  const isAllEnabled = totalDepts > 0 && enabledCount === totalDepts;
  const isAllDisabled = totalDepts > 0 && enabledCount === 0;

  // Determine which list to show (minority)
  const shownList = enabledCount <= disabledCount ? enabledDepts : disabledDepts;
  const shownCount = shownList.length;
  const shownLabel = enabledCount <= disabledCount ? "Currently Enabled" : "Currently Disabled";


  const [selectedReport, setSelectedReport] = useState<number | null>(null);
  const [showPdfPreview, setShowPdfPreview] = useState(false);
  const [revertConfirmReport, setRevertConfirmReport] = useState<number | null>(null);
  const [searchTerm, setSearchTerm] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  // Delete feature state
  const [reportToDelete, setReportToDelete] = useState<ReportWithDepartment | null>(null);
  const [deleteStage, setDeleteStage] = useState<1 | 2>(1);

  // Active Users Popup state
  const [activeUsersPopup, setActiveUsersPopup] = useState<{ open: boolean; type: 'all' | 'department' | 'admin' | 'employee' }>({ open: false, type: 'department' });

  // Format active duration
  const formatActiveDuration = (lastSeen: string | Date, loginTime?: string | Date) => {
    const ls = new Date(loginTime || lastSeen).getTime();
    const now = new Date().getTime();
    const diffMs = now - ls;
    const diffMins = Math.floor(diffMs / 60000);

    // If somehow loginTime is in the future or very recent
    if (diffMins < 1) return "Just now";

    if (diffMins < 60) return `${diffMins}m ago`;
    const diffHours = Math.floor(diffMins / 60);
    if (diffHours < 24) {
      if (diffHours === 1) return "1h ago";
      return `${diffHours}h ago`;
    }
    const diffDays = Math.floor(diffHours / 24);
    if (diffDays === 1) return "1d ago";
    return `${diffDays}d ago`;
  };

  // Department stats expand/popup state
  const [expandedDeptId, setExpandedDeptId] = useState<number | null>(null);
  const [employeePopup, setEmployeePopup] = useState<{
    open: boolean;
    departmentId: number;
    departmentName: string;
    category: string;
    categoryLabel: string;
    reportId?: number;
  } | null>(null);
  const [popupSearch, setPopupSearch] = useState("");
  const [popupShowConfirmed, setPopupShowConfirmed] = useState(false);

  // localStorage for confirmed missing employees (shared with missing-employees page)
  const missingStorageKey = `missing_confirmed_${filterYear}_${apiMonth}`;
  const [missingConfirmedIds, setMissingConfirmedIds] = useState<Set<number>>(() => {
    try {
      const raw = localStorage.getItem(`missing_confirmed_${new Date().getFullYear()}_${new Date().getMonth() + 1}`);
      return raw ? new Set(JSON.parse(raw)) : new Set();
    } catch { return new Set(); }
  });
  const toggleMissingConfirm = (empId: number) => {
    setMissingConfirmedIds(prev => {
      const next = new Set(prev);
      if (next.has(empId)) next.delete(empId); else next.add(empId);
      localStorage.setItem(missingStorageKey, JSON.stringify([...next]));
      return next;
    });
  };

  // Lazy-fetch employee list for popup
  const { data: popupEmployees = [], isLoading: popupLoading } = useQuery<any[]>({
    queryKey: ["/api/admin/department-employees", employeePopup?.departmentId, employeePopup?.category, apiMonth, filterYear, employeePopup?.reportId],
    queryFn: async () => {
      if (!employeePopup) return [];
      let url = `/api/admin/department-employees?departmentId=${employeePopup.departmentId}&category=${employeePopup.category}&month=${apiMonth}&year=${filterYear}`;
      if (employeePopup.reportId) {
        url += `&reportId=${employeePopup.reportId}`;
      }
      const response = await apiRequest("GET", url);
      return response.json();
    },
    enabled: !!employeePopup?.open,
  });

  // Filter popup employees by search and confirmed status (for missing category)
  const filteredPopupEmployees = useMemo(() => {
    let result = popupEmployees;
    if (employeePopup?.category === 'missing' && !popupShowConfirmed) {
      result = result.filter((e: any) => !missingConfirmedIds.has(e.id));
    }
    if (popupSearch) {
      const s = popupSearch.toLowerCase();
      result = result.filter((e: any) =>
        e.name?.toLowerCase().includes(s) ||
        e.epid?.toLowerCase().includes(s) ||
        e.designation?.toLowerCase().includes(s) ||
        e.salary_register_no?.toLowerCase().includes(s)
      );
    }
    return result;
  }, [popupEmployees, popupSearch, employeePopup?.category, missingConfirmedIds, popupShowConfirmed]);


  // Accept cancellation mutation
  const acceptCancellation = useMutation({
    mutationFn: async (reportId: number) => {
      const res = await apiRequest("POST", `/api/attendance/${reportId}/accept-cancel`);
      return res.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/attendance"] });
      toast({
        title: "Cancellation Accepted",
        description: "Report cancelled successfully. Entries have been deleted.",
      });
      if (data) handleEmailResponse(data);
    },
    onError: (error: any) => {
      toast({
        variant: "destructive",
        title: "Error",
        description: error.message || "Failed to accept cancellation",
      });
    },
  });

  const revertToDraft = useMutation({
    mutationFn: async (id: number) => {
      const res = await apiRequest("POST", `/api/attendance/${id}/revert-to-draft`);
      return res.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/attendance"] });
      toast({
        title: "Success",
        description: "Report reverted to draft successfully"
      });
      if (data) handleEmailResponse(data);
    },
    onError: (error: any) => {
      toast({
        variant: "destructive",
        title: "Error",
        description: error.message || "Failed to revert report"
      });
    }
  });

  const deleteReport = useMutation({
    mutationFn: async (id: number) => {
      await apiRequest("DELETE", `/api/attendance/${id}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/attendance"] });
      queryClient.invalidateQueries({ queryKey: ["/api/departments"] }); // Update charts/counts
      toast({ title: "Success", description: "Report deleted successfully" });
      setReportToDelete(null);
      setDeleteStage(1);
    },
    onError: () => {
      toast({ title: "Error", description: "Failed to delete report. Please try again.", variant: "destructive" });
    }
  });

  // Global attendance toggle mutation (Super Admin only)
  const globalToggle = useMutation({
    mutationFn: async (enabled: boolean) => {
      await apiRequest("PATCH", "/api/admin/attendance-toggle-all", { enabled });
    },
    onSuccess: (_, enabled) => {
      queryClient.invalidateQueries({ queryKey: ["/api/departments"] });
      queryClient.invalidateQueries({ queryKey: ["/api/departments?showAll=true"] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/attendance"] });
      toast({
        title: enabled ? "Attendance Enabled" : "Attendance Disabled",
        description: enabled
          ? "All departments can now submit attendance reports"
          : "All departments are blocked from submitting attendance reports",
      });
    },
    onError: (error: any) => {
      toast({
        variant: "destructive",
        title: "Error",
        description: error.message || "Failed to toggle attendance",
      });
    },
  });

  // Per-department permit toggle mutation (Super Admin only)
  const toggleDeptPermit = useMutation({
    mutationFn: async ({ deptId, permitted }: { deptId: number; permitted: boolean }) => {
      await apiRequest("PATCH", `/api/departments/${deptId}/attendance-permit`, { permitted });
    },
    onSuccess: (_, { permitted }) => {
      queryClient.invalidateQueries({ queryKey: ["/api/admin/attendance"] });
      toast({
        title: permitted ? "Department Enabled" : "Department Disabled",
        description: permitted
          ? "This department can now submit attendance reports"
          : "This department is blocked from submitting attendance reports",
      });
    },
    onError: (error: any) => {
      toast({
        variant: "destructive",
        title: "Error",
        description: error.message || "Failed to update department permission",
      });
    },
  });

  useEffect(() => {
    // Check user type
    const adminType = localStorage.getItem("adminType");
    setIsSalaryAdmin(adminType === "salary");
    setCanManageEmployees(adminType === "salary" || adminType === "super");
    setIsSuperAdmin(adminType === "super");
  }, []);


  // Format date helper function
  const formatDate = (date: string | Date | null) => {
    if (!date) return "-";
    const d = new Date(date);
    const day = d.getDate().toString().padStart(2, '0');
    const month = (d.getMonth() + 1).toString().padStart(2, '0');
    const year = d.getFullYear();
    return `${day}-${month}-${year}`;
  };

  // Get all available months (from DB + last 12 calendar months + current month)
  const availableMonths = useMemo(() => {
    const optionsMap = new Map<string, { value: string; label: string; dateObj: Date }>();

    // 1. Add months from DB
    dbMonths.forEach(m => {
      const d = new Date(m.year, m.month - 1);
      const val = `${m.year}-${m.month - 1}`;
      const label = d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
      optionsMap.set(val, { value: val, label, dateObj: d });
    });

    // 2. Add current month and past 12 calendar months
    const now = new Date();
    for (let i = 0; i < 12; i++) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const val = `${d.getFullYear()}-${d.getMonth()}`;
      const label = d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
      if (!optionsMap.has(val)) {
        optionsMap.set(val, { value: val, label, dateObj: d });
      }
    }

    // Sort descending by date
    return Array.from(optionsMap.values())
      .sort((a, b) => b.dateObj.getTime() - a.dateObj.getTime())
      .map(({ value, label }) => ({ value, label }));
  }, [dbMonths]);

  // Get unique departments from reports
  const availableDepartments = useMemo(() => {
    if (!reports) return [];

    const uniqueDepartments = new Map<string, Department>();

    reports.forEach(report => {
      if (report.department && report.department.id) {
        uniqueDepartments.set(report.department.id.toString(), report.department);
      }
    });

    return Array.from(uniqueDepartments.values())
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [reports]);

  const handleSort = (key: keyof ReportWithDepartment) => {
    setSortConfig(current => ({
      key,
      direction: current.key === key && current.direction === "asc" ? "desc" : "asc"
    }));
  };

  // Calculate Dashboard Stats (Selected Month)
  const stats = useMemo(() => {
    const currentYear = filterYear;
    const currentMonth = apiMonth; // 1-indexed, matches selected filter

    // Create a map of dept stats for easy lookup FIRST
    const statsMap = new Map<number, DeptEmployeeStats>();
    deptStats.forEach(s => statsMap.set(s.departmentId, s));

    // Filter relevant departments based on ACTIVE employees
    // We use deptStats.totalActive as the source of truth because d.employeeCount includes disabled employees
    const relevantDepts = departments.filter(d => {
      if (isAssistant && myDeptOnly && !canTouchDept(myDeptIds, d.id)) return false;
      const st = statsMap.get(d.id);
      // If we have stats, use the active count. If not, fallback to the static count (though stats should exist)
      return st ? st.totalActive > 0 : (Number(d.employeeCount) || 0) > 0;
    });
    const totalRelevant = relevantDepts.length;

    // Filter reports for current month
    const currentReports = reports?.filter(r => r.year === currentYear && r.month === currentMonth) || [];

    // Sent (Received): Must have Receipt No AND NOT Cancelled
    const sentReports = currentReports.filter(r =>
      r.receiptNo && r.receiptNo > 0 &&
      r.status !== 'cancelled'
    );
    // Unique departments that have sent
    const sentDeptIds = new Set(sentReports.map(r => r.departmentId));
    // Intersection with RELEVANT departments
    const sentCount = relevantDepts.filter(d => sentDeptIds.has(d.id)).length;

    // Processed: Submitted or Draft, but NOT in Sent (Received) list
    const processedReports = currentReports.filter(r =>
      (r.status === 'submitted' || r.status === 'draft')
    );
    // Specifically split processed into Submitted and Draft for calculation logic
    const submittedReports = currentReports.filter(r => r.status === 'submitted');
    const draftReports = currentReports.filter(r => r.status === 'draft');

    const processedDeptIds = new Set(processedReports.map(r => r.departmentId));
    const submittedDeptIds = new Set(submittedReports.map(r => r.departmentId));
    const draftDeptIds = new Set(draftReports.map(r => r.departmentId));

    // Departments that are Processed but NOT Sent (Received)
    const processedCount = relevantDepts.filter(d =>
      !sentDeptIds.has(d.id) && processedDeptIds.has(d.id)
    ).length;

    // Not Processed: Total - (Received + Processed)
    const notProcessedCount = totalRelevant - sentCount - processedCount;

    // Breakdown
    const breakdown = {
      submitted: currentReports.filter(r => r.status === 'submitted').length,
      draft: currentReports.filter(r => r.status === 'draft').length,
      cancelled: currentReports.filter(r => r.status === 'cancelled').length,
      notProcessed: notProcessedCount,
    };

    const requests = {
      cancellation: currentReports.filter(r => r.status === 'cancel_requested').length,
      recall: currentReports.filter(r => r.status === 'recall_requested').length,
    };

    // Calculate Bar Chart Data
    let totalReceived = 0;
    let totalProcessed = 0;
    let totalMissing = 0;
    let totalEmployees = 0; // Will be sum of ACTIVE employees

    relevantDepts.forEach(dept => {
      const st = statsMap.get(dept.id);

      // Use active count for total employees
      const activeCount = st ? st.totalActive : (dept.employeeCount || 0);
      totalEmployees += activeCount;

      if (!st) {
        // Fallback if no stats
        totalMissing += activeCount;
        return;
      }

      const isSent = sentDeptIds.has(dept.id);
      const isSubmitted = submittedDeptIds.has(dept.id) && !isSent;
      const isDraft = draftDeptIds.has(dept.id) && !isSent;

      if (isSent) {
        // Sent: Received = reported, Missing = missing
        totalReceived += st.reported;
        totalMissing += st.missing;
      } else if (isSubmitted) {
        // Submitted (Processed): Processed = reported, Missing = missing
        totalProcessed += st.reported;
        totalMissing += st.missing;
      } else if (isDraft) {
        // Draft (Processed): Treat ALL active employees as processed
        totalProcessed += st.totalActive;
        // Missing stays 0 for this dept
      } else {
        // Not Processed / Cancelled (Not Processed)
        // Entire department is missing
        totalMissing += st.totalActive;
      }
    });

    const barData = [
      { name: 'Received', value: totalReceived, color: '#16a34a' },
      { name: 'Processed', value: totalProcessed, color: '#d97706' },
      { name: 'Missing', value: totalMissing, color: '#ef4444' }
    ];

    return { totalRelevant, totalEmployees, sentCount, processedCount, notProcessedCount, breakdown, requests, barData };
  }, [departments, reports, deptStats, apiMonth, filterYear]);

  const filteredAndSortedReports = useMemo(() => {
    if (!reports) return [];

    let filtered = reports.filter(report => {
      const searchLower = searchTerm.toLowerCase();

      // Format dates for searching
      const receiptDateFormatted = report.receiptDate ? formatDate(report.receiptDate) : "";
      const despatchDateFormatted = report.despatchDate ? formatDate(report.despatchDate) : "";

      // Format month for searching
      const monthFormatted = new Date(report.year, report.month - 1).toLocaleDateString("en-US", {
        year: "numeric",
        month: "long",
      }).toLowerCase();

      const matchesSearch =
        report.department?.name?.toLowerCase().includes(searchLower) ||
        report.receiptNo?.toString().includes(searchLower) ||
        report.transactionId?.toLowerCase().includes(searchLower) ||
        receiptDateFormatted.toLowerCase().includes(searchLower) ||
        monthFormatted.includes(searchLower) ||
        (report.despatchNo?.toLowerCase() || "").includes(searchLower) ||
        despatchDateFormatted.toLowerCase().includes(searchLower);

      const matchesStatus = statusFilter === "all" || report.status === statusFilter;

      // Add month filtering
      const matchesMonth = monthFilter.length === 0 ||
        monthFilter.includes(`${report.year}-${report.month - 1}`);

      // Add department filtering
      const matchesDepartment = departmentFilter.length === 0 ||
        (report.department && departmentFilter.includes(report.department.id.toString()));

      return matchesSearch && matchesStatus && matchesMonth && matchesDepartment;
    });

    // Handle "not_received" special filter
    if (statusFilter === "not_received" && monthFilter.length > 0) {
      const [yearStr, monthIndexStr] = monthFilter[0].split('-');
      const targetYear = parseInt(yearStr);
      const targetMonth = parseInt(monthIndexStr) + 1; // 1-indexed for comparison

      // Find departments that have employees (>0) AND NO report for this month
      // AND are permitted (optional, but requested: 'departments with >0 employees')
      const candidateDepts = section === "salary"
        ? departments
        : (fundStatus?.open
          // only departments with active staff of THIS section (its dealing-assistant codes), as in the counts above
          ? (fundStatus.departments || []).map(d => ({
              id: d.id, name: d.name,
              employeeCount: deptStats.find(s => s.departmentId === d.id)?.totalActive || 0,
            }))
          : []);
      const missingDepts = candidateDepts.filter(dept => {
        if (!dept.employeeCount || dept.employeeCount === 0) return false;

        // Check if report exists
        const hasReport = reports.some(r =>
          r.departmentId === dept.id &&
          r.year === targetYear &&
          r.month === targetMonth &&
          r.status !== 'cancelled' // If cancelled, maybe they need to resubmit? Treat as not received? Or stick to 'sent'? User said "report status me sent nahi hai"
        );

        // If hasReport is true, we exclude it. We want missing ones.
        return !hasReport;
      });

      // Search term filtering for virtual list
      const searchLower = searchTerm.toLowerCase();

      const virtualReports = missingDepts
        .filter(dept => dept.name.toLowerCase().includes(searchLower))
        .map(dept => ({
          id: -dept.id, // Negative ID to indicate virtual
          departmentId: dept.id,
          department: { id: dept.id, name: dept.name, code: null },
          receiptNo: null,
          receiptDate: null,
          month: targetMonth,
          year: targetYear,
          transactionId: "-",
          despatchNo: "-",
          despatchDate: null,
          status: "not_received",
          reportType: section === "salary" ? "regular" : "fund",
          // Add other required fields with dummy values
          createdAt: new Date(),
          fileUrl: null
        } as any)); // Type casting for convenience

      return virtualReports;
    }

    // Priority Sorting: Pending requests always on top
    filtered.sort((a, b) => {
      const aPending = a.status === 'cancel_requested' || a.status === 'recall_requested';
      const bPending = b.status === 'cancel_requested' || b.status === 'recall_requested';

      if (aPending && !bPending) return -1;
      if (!aPending && bPending) return 1;

      // Secondary Sorting: User selection or default
      if (sortConfig.key) {
        let aValue: any = a[sortConfig.key as keyof ReportWithDepartment];
        let bValue: any = b[sortConfig.key as keyof ReportWithDepartment];

        if (sortConfig.key === "department") {
          aValue = a.department?.name || "";
          bValue = b.department?.name || "";
        }

        if (aValue === null || aValue === undefined) return 1;
        if (bValue === null || bValue === undefined) return -1;

        // Use numerical comparison for receiptNo
        if (sortConfig.key === "receiptNo") {
          const aNum = Number(aValue) || 0;
          const bNum = Number(bValue) || 0;
          const comparison = aNum - bNum;
          return sortConfig.direction === "asc" ? comparison : -comparison;
        }

        // Convert to strings for other fields
        const aString = String(aValue);
        const bString = String(bValue);

        const comparison = aString < bString ? -1 : aString > bString ? 1 : 0;
        return sortConfig.direction === "asc" ? comparison : -comparison;
      }

      return 0;
    });

    return filtered;
  }, [reports, searchTerm, statusFilter, monthFilter, departmentFilter, sortConfig, departments, section, fundStatus, deptStats]);

  const handleLogout = () => {
    // Send logout signal to remove from active users
    const sessionId = sessionStorage.getItem('heartbeat_session_id');
    if (sessionId) {
      const data = JSON.stringify({ sessionId });
      const blob = new Blob([data], { type: 'application/json' });
      try {
        navigator.sendBeacon('/api/heartbeat/logout', blob);
      } catch {
        fetch('/api/heartbeat/logout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: data,
          keepalive: true
        }).catch(() => { });
      }
      sessionStorage.removeItem('heartbeat_session_id');
    }

    // Clear admin data from localStorage
    serverLogout("admin");
    localStorage.removeItem("admin");
    localStorage.removeItem("adminType");
    localStorage.removeItem("adminEmail");
    localStorage.removeItem("adminUsername");
    localStorage.removeItem("adminSessionToken");
    setLocation("/admin/login");
  };

  // Download Excel (CSV format) for reports
  const handleDownloadExcel = () => {
    if (!reports || reports.length === 0) {
      toast({ title: "No data", description: "No reports to export", variant: "destructive" });
      return;
    }

    // Create CSV header
    const headers = [
      "Receipt No.",
      "Receipt Date",
      "Month",
      "Year",
      "Department",
      "Transaction ID",
      "Despatch No.",
      "Despatch Date",
      "Status",
      "Created At"
    ];

    // Create CSV rows
    const monthNames = ["January", "February", "March", "April", "May", "June",
      "July", "August", "September", "October", "November", "December"];
    const rows = reports.map((report: ReportWithDepartment) => {
      const dept = departments.find(d => d.id === report.departmentId);
      return [
        report.receiptNo || "",
        report.receiptDate ? new Date(report.receiptDate).toLocaleDateString() : "",
        monthNames[report.month - 1] || "",
        report.year || "",
        dept?.name || `Department ${report.departmentId}`,
        report.transactionId || "",
        report.despatchNo || "",
        report.despatchDate ? new Date(report.despatchDate).toLocaleDateString() : "",
        report.status || "",
        report.createdAt ? new Date(report.createdAt).toLocaleDateString() : ""
      ];
    });

    // Combine header and rows
    const csvContent = [
      headers.join(","),
      ...rows.map((row: (string | number)[]) => row.map((cell: string | number) => `"${String(cell).replace(/"/g, '""')}"`).join(","))
    ].join("\n");

    // Create and download file
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    const today = new Date();
    link.setAttribute("download", `attendance_reports_${today.getFullYear()}_${today.getMonth() + 1}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);

    toast({ title: "Downloaded", description: `Exported ${reports.length} reports to CSV` });
  };

  if (isLoading) return <Loading />;

  return (
    <div className="min-h-screen flex flex-col">
      <AdminHeader />
      <div className="p-6 flex-1">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
          <div className="flex flex-wrap items-center gap-2 sm:gap-4">
            <h1 className="text-2xl font-bold">Attendance Reports</h1>
            <Badge variant="outline" className="text-lg">
              <FileCheck className="h-4 w-4 mr-2" />
              {sectionLabel(section)}
            </Badge>
            <Link href="/admin/help" title="User guide for this section (English / हिंदी)"
              className="inline-flex h-9 items-center gap-1.5 rounded-full border border-blue-200 bg-blue-50 px-3 text-sm font-semibold text-blue-700 transition-colors hover:border-blue-400 hover:bg-blue-100">
              <BookOpen className="h-4 w-4" /> Help &amp; Guide
            </Link>
          </div>
          <div className="ml-auto flex items-center gap-2 flex-wrap justify-end">
            {/* Global Attendance Indicator */}
            <div
              className={`w-3 h-3 rounded-full mr-2 shadow-sm border border-white ring-1 ring-gray-100 ${isAllEnabled ? 'bg-green-500' : 'bg-red-500'}`}
              title={isAllEnabled ? "Attendance Enabled for All Departments" : "Attendance Restrictions Active"}
            />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  className="flex items-center gap-1"
                >
                  <Download className="h-4 w-4" />
                  <span>Download Excel</span>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onClick={handleDownloadExcel}>
                  📋 Attendance Reports
                </DropdownMenuItem>
                <DropdownMenuItem onClick={async () => {
                  try {
                    const response = await apiRequest('GET', `/api/admin/all-missing-employees?month=${apiMonth}&year=${filterYear}`);
                    const employees = await response.json();
                    if (!employees || employees.length === 0) {
                      toast({ title: 'No data', description: 'No missing employees found for current month', variant: 'destructive' });
                      return;
                    }
                    const headers = ['Department', 'EPID', 'Name', 'Designation', 'Status', 'Term Expiry', 'Salary Asst.', 'Reg. No.'];
                    const rows = employees.map((emp: any) => [
                      emp.department_name || '',
                      emp.epid || '',
                      emp.name || '',
                      emp.designation || '',
                      emp.employment_status || '',
                      emp.term_expiry || '',
                      emp.salary_asstt || '',
                      emp.salary_register_no || ''
                    ]);
                    const csvContent = [
                      headers.join(','),
                      ...rows.map((row: string[]) => row.map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(','))
                    ].join('\n');
                    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
                    const url = URL.createObjectURL(blob);
                    const link = document.createElement('a');
                    link.setAttribute('href', url);
                    const monthName = new Date(filterYear, filterMonth).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
                    link.setAttribute('download', `Missing_Employees_${monthName}.csv`);
                    document.body.appendChild(link);
                    link.click();
                    document.body.removeChild(link);
                    URL.revokeObjectURL(url);
                    toast({ title: 'Downloaded', description: `Exported ${employees.length} missing employees to CSV` });
                  } catch (error) {
                    console.error('Error downloading missing employees:', error);
                    toast({ title: 'Error', description: 'Failed to download missing employees', variant: 'destructive' });
                  }
                }}>
                  ⚠️ Missing Employees ({new Date(filterYear, filterMonth).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })})
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            {/* Navigation (Detailed View, Users, Email, Documents, LPC, Dak, Tickets, Notices,
                Employees, Contacts, Settings, Logout) is in the shared AdminHeader menu */}
          </div>
        </div>


        {/* Dashboard Stats - 2x2 Grid Layout */}
        {/* Row 1: Attendance Report Status + Status Breakdown */}
        {/* Dashboard Stats - 3x1 Grid Layout (Modified) */}
        {/* Row 1: Attendance Report Status + Status Breakdown + Transfer Requests */}
        {/* Dashboard Stats - 3x1 Grid Layout (Modified) */}
        {/* Row 1: Attendance Report Status + Status Breakdown + Transfer Requests */}
        <div className="grid grid-cols-1 lg:grid-cols-10 gap-3 mb-4">
          <div className="lg:col-span-6 bg-white rounded-lg border shadow-sm flex overflow-hidden">
            {/* Departments Partition */}
            <div className="flex-1 flex border-r border-gray-100">
              {/* Vertical Label Strip */}
              <div className="w-10 bg-gray-100 flex items-center justify-center shrink-0">
                <span className="text-[9px] font-bold text-gray-400 uppercase rotate-180 text-center leading-tight tracking-wide" style={{ writingMode: 'vertical-lr' }}>
                  DEPARTMENTS<br />STATUS
                </span>
              </div>

              {/* Content */}
              <div className="flex-1 flex items-center justify-center px-2 py-2 gap-6">
                {/* Vertical Stats */}
                <div className="flex flex-col gap-2 items-center min-w-[70px]">
                  <div className="text-center leading-tight">
                    <div className="text-4xl font-extrabold text-green-600 leading-none">{stats.sentCount}</div>
                    <div className="text-xs text-gray-500 font-semibold mt-1">Received</div>
                  </div>
                  <div className="text-center leading-tight">
                    <div className="text-4xl font-extrabold text-amber-600 leading-none">{stats.processedCount}</div>
                    <div className="text-xs text-gray-500 font-semibold mt-1">Processed</div>
                  </div>
                  <div className="text-center leading-tight">
                    <div className="text-4xl font-extrabold text-red-500 leading-none">{stats.notProcessedCount}</div>
                    <div className="text-xs text-gray-500 font-semibold mt-1">Missing</div>
                  </div>
                </div>

                {/* Donut Chart */}
                <div className="h-[160px] w-[160px] relative">
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie
                        data={[
                          { name: 'Received', value: stats.sentCount, color: '#16a34a' },
                          { name: 'Processed', value: stats.processedCount, color: '#d97706' },
                          { name: 'Not Processed', value: stats.notProcessedCount, color: '#ef4444' }
                        ]}
                        cx="50%"
                        cy="50%"
                        innerRadius={55}
                        outerRadius={75}
                        paddingAngle={2}
                        dataKey="value"
                        stroke="none"
                      >
                        {
                          [
                            { name: 'Received', value: stats.sentCount, color: '#16a34a' },
                            { name: 'Processed', value: stats.processedCount, color: '#d97706' },
                            { name: 'Not Processed', value: stats.notProcessedCount, color: '#ef4444' }
                          ].map((entry, index) => (
                            <Cell key={`cell-${index}`} fill={entry.color} />
                          ))
                        }
                      </Pie>
                      <Tooltip
                        formatter={(value: number, name: string) => [value, name]}
                        contentStyle={{ borderRadius: '8px', border: 'none', boxShadow: '0 4px 6px -1px rgb(0 0 0 / 0.1)' }}
                      />
                    </PieChart>
                  </ResponsiveContainer>
                  <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                    <div className="flex flex-col items-center justify-center">
                      <span className="text-4xl font-extrabold text-gray-900 leading-none">
                        {stats.sentCount + stats.processedCount}
                      </span>
                      <span className="text-base text-gray-500 font-semibold leading-none mt-1">
                        / {stats.totalRelevant}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Wages Payroll amount of the month (Accounts / Bill / Students sections only) */}
                {section !== "salary" && (() => {
                  const [y, mIdx] = primaryMonthKey.split('-').map(Number);
                  return <PayrollAmountDonut section={section} month={mIdx + 1} year={y} />;
                })()}
              </div>
            </div>

            {/* Employees Partition */}
            <div className="flex-1 flex flex-col bg-slate-50">
              {/* Top: Horizontal Stacked Progress Bar */}
              <div className="flex items-center px-2 pt-2">
                <div className="w-10 shrink-0"></div>
                <div className="flex-1">
                  <div className="flex w-full h-5 rounded-full overflow-hidden shadow-inner bg-gray-200" title={`Received: ${stats.barData[0]?.value || 0} | Processed: ${stats.barData[1]?.value || 0} | Missing: ${stats.barData[2]?.value || 0} | ${prevMonthName}: ${prevMonthReported}`}>
                    {(() => {
                      const received = stats.barData[0]?.value || 0;
                      const processed = stats.barData[1]?.value || 0;
                      const missing = stats.barData[2]?.value || 0;
                      const total = stats.totalEmployees || 1;
                      const prevPct = (prevMonthReported / (total > prevMonthReported ? total : prevMonthReported + 1)) * 100;
                      const recPct = (received / total) * 100;
                      const procPct = (processed / total) * 100;
                      const missPct = (missing / total) * 100;
                      return (
                        <>
                          {received > 0 && (
                            <div className="flex items-center justify-center text-[9px] font-bold text-white" style={{ width: `${Math.max(recPct, 3)}%`, backgroundColor: '#16a34a' }} title={`Received: ${received}`}>
                              {received}
                            </div>
                          )}
                          {processed > 0 && (
                            <div className="flex items-center justify-center text-[9px] font-bold text-white" style={{ width: `${Math.max(procPct, 3)}%`, backgroundColor: '#d97706' }} title={`Processed: ${processed}`}>
                              {processed}
                            </div>
                          )}
                          {missing > 0 && (
                            <div className="flex items-center justify-center text-[9px] font-bold text-white" style={{ width: `${Math.max(missPct, 4)}%`, backgroundColor: '#ef4444' }} title={`Missing: ${missing}`}>
                              {missing}
                            </div>
                          )}
                        </>
                      );
                    })()}
                  </div>
                  {/* Previous month bar below */}
                  <div className="flex w-full h-4 rounded-full overflow-hidden shadow-inner bg-gray-200 mt-1" title={`${prevMonthName}: ${prevMonthReported} reported`}>
                    {prevMonthReported > 0 && (
                      <div className="flex items-center justify-center text-[8px] font-bold text-white" style={{ width: `${Math.max((prevMonthReported / (stats.totalEmployees || 1)) * 100, 4)}%`, backgroundColor: '#3b82f6' }} title={`${prevMonthName}: ${prevMonthReported}`}>
                        {prevMonthReported} ({prevMonthName})
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Bottom: Bar Chart + Total */}
              <div className="flex-1 flex items-center min-h-[130px]">
                {/* Vertical Label Strip */}
                <div className="w-10 bg-gray-100 flex items-center justify-center shrink-0 self-stretch">
                  <span className="text-[8px] font-bold text-gray-400 uppercase rotate-180 text-center leading-tight tracking-tight" style={{ writingMode: 'vertical-lr' }}>
                    EMPLOYEES' ATTENDANCE<br />REPORTS STATUS
                  </span>
                </div>

                <div className="flex-1 flex items-center p-2">
                  <div className="flex-1" style={{ height: '110px' }}>
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={[...stats.barData, { name: prevMonthName, value: prevMonthReported, color: '#3b82f6' }]} barSize={24} barCategoryGap="5%">
                        <XAxis dataKey="name" fontSize={9} tickLine={false} axisLine={false} interval={0} dy={5} />
                        <Tooltip
                          contentStyle={{ borderRadius: '8px', border: 'none', boxShadow: '0 4px 6px -1px rgb(0 0 0 / 0.1)', fontSize: '12px' }}
                          cursor={{ fill: 'transparent' }}
                        />
                        <Bar dataKey="value" radius={[2, 2, 0, 0]}>
                          {
                            [...stats.barData, { name: prevMonthName, value: prevMonthReported, color: '#3b82f6' }].map((entry, index) => (
                              <Cell key={`cell-${index}`} fill={entry.color} />
                            ))
                          }
                        </Bar>
                      </BarChart>
                    </ResponsiveContainer>
                  </div>

                  <div className="flex flex-col justify-center items-center w-20 border-l border-gray-100 ml-2 h-4/5">
                    <span className="text-[10px] text-gray-400 font-semibold uppercase tracking-wider mb-1">Total</span>
                    <span className="text-xl font-bold text-gray-700">{stats.totalEmployees}</span>
                    <div className="text-[8px] text-gray-400 text-center mt-1 leading-tight">Active<br />Staff</div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div className="lg:col-span-2 bg-white p-3 rounded-lg border shadow-sm flex flex-col justify-center">
            <h3 className="text-sm font-medium text-gray-500 mb-1.5">Status Breakdown</h3>
            <div className="grid grid-cols-1 gap-1">
              <div onClick={() => setStatusFilter(prev => prev === 'submitted' ? 'all' : 'submitted')} className={`px-2 py-0.5 bg-blue-50 rounded border border-blue-100 flex items-center justify-between cursor-pointer hover:bg-blue-100 transition-colors ${statusFilter === 'submitted' ? 'ring-2 ring-blue-400' : ''}`}>
                <span className="text-[9px] uppercase tracking-wider text-blue-600 font-semibold">Submitted</span>
                <span className="text-base font-bold text-blue-700">{stats.breakdown.submitted}</span>
              </div>
              <div onClick={() => setStatusFilter(prev => prev === 'draft' ? 'all' : 'draft')} className={`px-2 py-0.5 bg-yellow-50 rounded border border-yellow-100 flex items-center justify-between cursor-pointer hover:bg-yellow-100 transition-colors ${statusFilter === 'draft' ? 'ring-2 ring-yellow-400' : ''}`}>
                <span className="text-[9px] uppercase tracking-wider text-yellow-600 font-semibold">Draft</span>
                <span className="text-base font-bold text-yellow-700">{stats.breakdown.draft}</span>
              </div>
              <div onClick={() => setStatusFilter(prev => prev === 'cancelled' ? 'all' : 'cancelled')} className={`px-2 py-0.5 bg-red-50 rounded border border-red-100 flex items-center justify-between cursor-pointer hover:bg-red-100 transition-colors ${statusFilter === 'cancelled' ? 'ring-2 ring-red-400' : ''}`}>
                <span className="text-[9px] uppercase tracking-wider text-red-600 font-semibold">Cancelled</span>
                <span className="text-base font-bold text-red-700">{stats.breakdown.cancelled}</span>
              </div>
              <div onClick={() => setStatusFilter(prev => prev === 'not_received' ? 'all' : 'not_received')} className={`px-2 py-0.5 bg-gray-50 rounded border border-gray-200 flex items-center justify-between cursor-pointer hover:bg-gray-100 transition-colors ${statusFilter === 'not_received' ? 'ring-2 ring-gray-400' : ''}`}>
                <span className="text-[9px] uppercase tracking-wider text-gray-600 font-semibold">Not Processed</span>
                <span className="text-base font-bold text-gray-700">{stats.breakdown.notProcessed}</span>
              </div>
            </div>
          </div>

          {/* Transfer Requests Card */}
          <div className="lg:col-span-2 bg-white p-3 rounded-lg border shadow-sm border-l-4 border-l-orange-500 flex flex-col justify-center">
            <div className="flex justify-between items-start mb-2">
              <div>
                <h3 className="text-sm font-medium text-gray-500">Transfer Requests</h3>
              </div>
              <Button variant="ghost" size="sm" onClick={() => setLocation("/admin/transfer-requests")} className="h-5 w-5 p-0 rounded-full">
                <ArrowRightLeft className="h-3 w-3" />
              </Button>
            </div>

            <div className="grid grid-cols-1 gap-2">
              <div className="px-3 py-1.5 bg-orange-50 rounded border border-orange-100 flex items-center justify-between">
                <span className="text-[9px] uppercase tracking-wider text-orange-600 font-semibold">Transfers</span>
                <span className="text-lg font-bold text-orange-700">{transferStats.pendingTransfer}</span>
              </div>
              <div className="px-3 py-1.5 bg-indigo-50 rounded border border-indigo-100 flex items-center justify-between">
                <span className="text-[9px] uppercase tracking-wider text-indigo-600 font-semibold">Releases</span>
                <span className="text-lg font-bold text-indigo-700">{transferStats.pendingRelease}</span>
              </div>
              <div className="px-3 py-1.5 bg-green-50 rounded border border-green-100 flex items-center justify-between">
                <span className="text-[9px] uppercase tracking-wider text-green-600 font-semibold">Done</span>
                <span className="text-lg font-bold text-green-700">{transferStats.resolved}</span>
              </div>
              <div
                onClick={() => setShowReportingDialog(true)}
                title="Employees reporting at a department without transfer (e.g. Admin Non Teaching)"
                className={`px-3 py-1.5 rounded border flex items-center justify-between cursor-pointer transition-colors ${reportingNeedsCloseCount > 0 ? 'bg-red-50 border-red-200 hover:bg-red-100' : 'bg-amber-50 border-amber-100 hover:bg-amber-100'}`}
              >
                <span className={`text-[9px] uppercase tracking-wider font-semibold ${reportingNeedsCloseCount > 0 ? 'text-red-600' : 'text-amber-700'}`}>
                  Reporting{reportingNeedsCloseCount > 0 ? ` (${reportingNeedsCloseCount} to close)` : ''}
                </span>
                <span className={`text-lg font-bold ${reportingNeedsCloseCount > 0 ? 'text-red-700' : 'text-amber-800'}`}>{reportingActiveCount}</span>
              </div>
            </div>
          </div>
          <ReportingEmployeesDialog open={showReportingDialog} onOpenChange={setShowReportingDialog} />
        </div>

        {/* Row 2: Active Users, Visitor Stats, Tickets, Pending Actions - 4 column grid */}
        {/* Row 2: Active Users, Visitor Stats, Tickets, Pending Actions - 12 column grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3 mb-4">
          {/* Live Active Users */}
          {/* Live Active Users - Expanded with Graph */}
          <div className="col-span-1 sm:col-span-2 lg:col-span-6 bg-card p-2 rounded-lg border shadow-sm flex gap-3 h-[160px]">

            {/* Sidebar: Header + Stats + Controls */}
            <div className="flex flex-col justify-between w-32 shrink-0 border-r pr-2">
              <div className="space-y-1">
                <div className="flex items-center gap-1.5">
                  <div className="p-1 bg-card border rounded-full">
                    <Users className="h-3.5 w-3.5 text-foreground/70" />
                  </div>
                  <div>
                    <h3 className="text-[11px] font-bold text-foreground leading-tight">Active Users</h3>
                    <p className="text-[8px] text-muted-foreground flex items-center gap-1">
                      <span className="inline-block h-1.5 w-1.5 rounded-full bg-[#14b8a6] animate-pulse" />Live • Auto-refresh
                    </p>
                  </div>
                </div>

                {/* Compact Stats Grid */}
                <div className="grid grid-cols-3 gap-1 mt-2">
                  <div
                    className="text-center py-1 px-1 bg-card rounded border col-span-3 cursor-pointer hover:border-foreground/30 transition-colors"
                    onClick={() => setActiveUsersPopup({ open: true, type: 'all' })}
                  >
                    <p className="text-xl font-bold text-foreground leading-none tabular-nums">{activeUsersStats.total}</p>
                    <p className="text-[8px] uppercase tracking-wider text-muted-foreground font-semibold">Total</p>
                  </div>
                  <div
                    className="text-center py-1 px-0.5 bg-card rounded border border-t-2 cursor-pointer hover:border-foreground/30 transition-colors"
                    style={{ borderTopColor: "#6366f1" }}
                    onClick={() => setActiveUsersPopup({ open: true, type: 'department' })}
                  >
                    <p className="text-sm font-bold text-foreground leading-none tabular-nums">{activeUsersStats.departments}</p>
                    <p className="text-[7px] uppercase tracking-wider text-muted-foreground font-semibold">Depts</p>
                  </div>
                  <div
                    className="text-center py-1 px-0.5 bg-card rounded border border-t-2 cursor-pointer hover:border-foreground/30 transition-colors"
                    style={{ borderTopColor: "#f59e0b" }}
                    onClick={() => setActiveUsersPopup({ open: true, type: 'admin' })}
                  >
                    <p className="text-sm font-bold text-foreground leading-none tabular-nums">{activeUsersStats.admins}</p>
                    <p className="text-[7px] uppercase tracking-wider text-muted-foreground font-semibold">Admins</p>
                  </div>
                  <div
                    className="text-center py-1 px-0.5 bg-card rounded border border-t-2 cursor-pointer hover:border-foreground/30 transition-colors"
                    style={{ borderTopColor: "#14b8a6" }}
                    onClick={() => setActiveUsersPopup({ open: true, type: 'employee' })}
                  >
                    <p className="text-sm font-bold text-foreground leading-none tabular-nums">{activeUsersStats.employees ?? 0}</p>
                    <p className="text-[7px] uppercase tracking-wider text-muted-foreground font-semibold">Emps</p>
                  </div>
                </div>
              </div>

              {/* Time Period Selector - Compact */}
              <Select value={activeUsersPeriod} onValueChange={setActiveUsersPeriod}>
                <SelectTrigger className="w-full h-6 text-[10px] bg-card px-2 min-h-0">
                  <SelectValue placeholder="Period" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="1h">1 Hour</SelectItem>
                  <SelectItem value="6h">6 Hours</SelectItem>
                  <SelectItem value="24h">24 Hours</SelectItem>
                  <SelectItem value="7d">7 Days</SelectItem>
                  <SelectItem value="current_month">This Month</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {/* Graph Area: per-type timeline (hover = who, click = full list) */}
            <ActiveUsersChart history={activeUsersHistory} period={activeUsersPeriod} />
          </div>

          {/* Visitors - Current Month */}
          {/* Visitors - Current Month */}
          {/* Visitors - Current Month - Compact Height */}
          <div className="col-span-1 lg:col-span-2 bg-gradient-to-br from-teal-50 to-cyan-50 p-2 rounded-lg border border-teal-200 shadow-sm h-[160px] flex flex-col justify-between">
            <div className="flex items-center gap-2 mb-1">
              <div className="p-1 bg-teal-100 rounded-full">
                <Eye className="h-3.5 w-3.5 text-teal-600" />
              </div>
              <div className="min-w-0">
                <h3 className="text-[11px] font-semibold text-teal-800 truncate">Visitors - Current</h3>
                <p className="text-[8px] text-teal-600 truncate">
                  {visitorStats?.currentMonth?.month ? new Date(2000, visitorStats.currentMonth.month - 1).toLocaleString('default', { month: 'short' }) : '...'} {visitorStats?.currentMonth?.year || ''}
                </p>
              </div>
            </div>
            <div className="flex flex-col gap-1.5 flex-1 justify-center">
              <div className="flex bg-white/70 rounded border border-teal-100 items-center justify-between px-2 py-1">
                <p className="text-[9px] uppercase tracking-wider text-teal-600 font-semibold">Unique</p>
                <p className="text-base font-bold text-teal-700">{visitorStats?.currentMonth?.uniqueVisitors || 0}</p>
              </div>
              <div className="flex bg-white/70 rounded border border-teal-100 items-center justify-between px-2 py-1">
                <p className="text-[9px] uppercase tracking-wider text-cyan-500 font-semibold">Visits</p>
                <p className="text-base font-bold text-cyan-600">{visitorStats?.currentMonth?.totalVisits || 0}</p>
              </div>
              <div className="flex bg-white/70 rounded border border-teal-100 items-center justify-between px-2 py-1">
                <p className="text-[9px] uppercase tracking-wider text-blue-500 font-semibold">IPs</p>
                <p className="text-base font-bold text-blue-600">{visitorStats?.currentMonth?.uniqueIPs || 0}</p>
              </div>
            </div>
          </div>

          {/* Visitors - Previous Month - Compact Height */}
          <div className="col-span-1 lg:col-span-2 bg-gradient-to-br from-slate-50 to-gray-50 p-2 rounded-lg border border-slate-200 shadow-sm h-[160px] flex flex-col justify-between">
            <div className="flex items-center gap-2 mb-1">
              <div className="p-1 bg-slate-100 rounded-full">
                <Eye className="h-3.5 w-3.5 text-slate-600" />
              </div>
              <div className="min-w-0">
                <h3 className="text-[11px] font-semibold text-slate-800 truncate">Visitors - Previous</h3>
                <p className="text-[8px] text-slate-600 truncate">
                  {visitorStats?.previousMonth?.month ? new Date(2000, visitorStats.previousMonth.month - 1).toLocaleString('default', { month: 'short' }) : '...'} {visitorStats?.previousMonth?.year || ''}
                </p>
              </div>
            </div>
            <div className="flex flex-col gap-1.5 flex-1 justify-center">
              <div className="flex bg-white/70 rounded border border-slate-100 items-center justify-between px-2 py-1">
                <p className="text-[9px] uppercase tracking-wider text-slate-600 font-semibold">Unique</p>
                <p className="text-base font-bold text-slate-700">{visitorStats?.previousMonth?.uniqueVisitors || 0}</p>
              </div>
              <div className="flex bg-white/70 rounded border border-slate-100 items-center justify-between px-2 py-1">
                <p className="text-[9px] uppercase tracking-wider text-gray-500 font-semibold">Visits</p>
                <p className="text-base font-bold text-gray-600">{visitorStats?.previousMonth?.totalVisits || 0}</p>
              </div>
              <div className="flex bg-white/70 rounded border border-slate-100 items-center justify-between px-2 py-1">
                <p className="text-[9px] uppercase tracking-wider text-slate-500 font-semibold">IPs</p>
                <p className="text-base font-bold text-slate-600">{visitorStats?.previousMonth?.uniqueIPs || 0}</p>
              </div>
            </div>
          </div>

          {/* Support Tickets + Pending Actions - Compact Height */}
          <div className="col-span-1 lg:col-span-2 bg-white p-2 rounded-lg border shadow-sm h-[160px] flex flex-col">
            <div className="flex justify-between items-center mb-1">
              <h3 className="text-[11px] font-semibold text-gray-700">Tickets/Actions</h3>
              {(() => {
                if (!getAdminAccess().tickets) return null;
                return (
                  <Button variant="ghost" size="sm" onClick={() => setLocation("/admin/tickets")} className="text-[9px] h-4 px-1">
                    View
                  </Button>
                );
              })()}
            </div>

            <div className="grid grid-cols-2 gap-1 flex-1 content-center">
              <div className="text-center py-1 bg-blue-50 rounded border border-blue-100">
                <p className="text-lg font-bold text-blue-700 leading-none">{ticketStats.open}</p>
                <p className="text-[7px] uppercase text-blue-600 font-medium">Open</p>
              </div>
              <div className="text-center py-1 bg-green-50 rounded border border-green-100">
                <p className="text-lg font-bold text-green-700 leading-none">{ticketStats.resolved}</p>
                <p className="text-[7px] uppercase text-green-600 font-medium">Done</p>
              </div>
              {/* Pending Requests Box */}
              <div className="text-center py-1 bg-orange-50 rounded border border-orange-100">
                {(() => {
                  const adminData = JSON.parse(localStorage.getItem("admin") || "{}");
                  const isSuperOrAll = adminData.role === 'superadmin' || (adminData.role === 'salary' && adminData.userCode === 'ALL');
                  const isDealingAssistant = adminData.role === 'salary' && adminData.userCode !== 'ALL' && adminData.userCode !== 'VEW' && !isSectionLoginCode(adminData.userCode);
                  const isSectionAdmin = adminData.role === 'salary' && isSectionLoginCode(adminData.userCode);

                  if (!isSuperOrAll && !isDealingAssistant && !isSectionAdmin) return (
                    <>
                      <p className="text-lg font-bold text-gray-400 leading-none">-</p>
                      <p className="text-[7px] uppercase text-gray-400 font-medium">Pending</p>
                    </>
                  );

                  // Calculate pending requests meant for this user
                  let pendingCount = 0;
                  if (isSuperOrAll || isSectionAdmin) {
                    pendingCount = stats.requests.cancellation + stats.requests.recall;
                  } else if (isDealingAssistant) {
                    // Count only requests from departments assigned to this dealing assistant
                    pendingCount = reports?.filter(r =>
                      (r.status === 'cancel_requested' || r.status === 'recall_requested') &&
                      (r.department as any)?.dealingAssistantCode === adminData.userCode
                    ).length || 0;
                  }

                  return (
                    <>
                      <p className="text-lg font-bold text-orange-700 leading-none">{pendingCount}</p>
                      <p className="text-[7px] uppercase text-orange-600 font-medium">Pending</p>
                    </>
                  );
                })()}
              </div>

              {/* Reset Lock Box (Green when 0, Alert Red Blinking when 1+) */}
              <div
                onClick={() => setIsResetModalOpen(true)}
                className={`text-center py-1 rounded border cursor-pointer transition-all hover:scale-[1.02] select-none ${
                  lockedCount > 0
                    ? "animate-alert-blink"
                    : "bg-emerald-50 hover:bg-emerald-100 border-emerald-200"
                }`}
                title={
                  lockedCount > 0
                    ? `${lockedCount} locked department account(s). Click to view & reset.`
                    : "0 locked accounts. All logins normal. Click to view."
                }
              >
                <p
                  className={`text-lg font-bold leading-none ${
                    lockedCount > 0 ? "alert-text font-extrabold" : "text-emerald-700"
                  }`}
                >
                  {lockedCount}
                </p>
                <p
                  className={`text-[7px] uppercase font-medium flex items-center justify-center gap-0.5 mt-0.5 ${
                    lockedCount > 0 ? "alert-text font-bold" : "text-emerald-600"
                  }`}
                >
                  {lockedCount > 0 ? (
                    <Lock className="h-2 w-2 alert-text" />
                  ) : (
                    <RotateCcw className="h-2 w-2 text-emerald-600" />
                  )}
                  Reset Lock
                </p>
              </div>
              <div className="hidden">
                <p>{stats.requests.cancellation}</p>
                <p>{stats.requests.recall}</p>
              </div>
            </div>
          </div>
        </div>

        {/* Attendance Control Panel - Super Admin Only, Salary Section view (regular staff attendance) */}
        {isSuperAdmin && section === "salary" && (
          <div className="mb-4 p-4 bg-gradient-to-r from-purple-50 to-indigo-50 border border-purple-200 rounded-lg">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <span className="text-xl">🎛️</span>
                <div>
                  <h3 className="font-semibold text-purple-800">Attendance Submission Control</h3>
                  <p className="text-sm text-purple-600">Enable or disable attendance report creation for ALL departments</p>
                  {!isAllEnabled && !isAllDisabled && shownCount > 0 && (
                    <div className="mt-2 text-xs text-purple-700 bg-purple-100 p-2 rounded border border-purple-200">
                      <strong>{shownLabel} ({shownCount}): </strong>
                      {shownCount > 10
                        ? `${shownList.slice(0, 10).map(d => d.name).join(", ")} and ${shownCount - 10} others`
                        : shownList.map(d => d.name).join(", ")
                      }
                    </div>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  variant="default"
                  className="bg-green-600 hover:bg-green-700 text-white"
                  onClick={() => globalToggle.mutate(true)}
                  disabled={globalToggle.isPending || isAllEnabled}
                >
                  {globalToggle.isPending ? (
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  ) : (
                    <CheckCircle className="h-4 w-4 mr-2" />
                  )}
                  Enable All
                </Button>
                <Button
                  variant="destructive"
                  onClick={() => globalToggle.mutate(false)}
                  disabled={globalToggle.isPending || isAllDisabled}
                >
                  {globalToggle.isPending ? (
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  ) : (
                    <XCircle className="h-4 w-4 mr-2" />
                  )}
                  Disable All
                </Button>
              </div>
            </div>
          </div>
        )}



        {((isSuperAdmin && section !== "salary") || sectionLogin) && (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card px-4 py-3">
            <div>
              <p className="text-sm font-semibold">{FUND_REPORT_LABEL} attendance</p>
              <p className="text-xs text-muted-foreground">
                {fundStatus?.open
                  ? `Open for ${fundStatus.month && fundStatus.year ? fundMonthLabelOf(`${fundStatus.year}-${fundStatus.month}`) : "this month"}: departments can submit attendance of their Revolving Funds or Other Similar Funds staff.`
                  : "Closed: departments cannot submit attendance of their Revolving Funds or Other Similar Funds staff."}
              </p>
            </div>
            <div className="flex items-center gap-2">
              {((isSuperAdmin && adminInfo.userCode !== 'VEW') || (sectionLogin && !isAssistant)) && (
                <select
                  className="h-8 rounded-md border bg-background px-2 text-sm"
                  value={fundMonthPick}
                  disabled={!fundStatus || fundOpenMutation.isPending}
                  title="Wage month the departments submit attendance for"
                  aria-label="Wage month"
                  onChange={(e) => {
                    const pick = e.target.value;
                    if (fundStatus?.open) {
                      // Already open: switch the month for all departments
                      if (window.confirm(`Change the ${FUND_REPORT_LABEL} attendance to ${fundMonthLabelOf(pick)} for ALL departments?`)) {
                        setFundMonthPick(pick);
                        fundOpenMutation.mutate({ open: true, pick });
                      }
                    } else {
                      setFundMonthPick(pick);
                    }
                  }}
                >
                  {!fundMonthOptions.some((o) => o.value === fundMonthPick) && <option value={fundMonthPick}>{fundMonthLabelOf(fundMonthPick)}</option>}
                  {fundMonthOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              )}
              <span className={`text-sm font-medium ${fundStatus?.open ? "text-green-600" : "text-red-600"}`}>
                {fundStatus ? (fundStatus.open ? "Open" : "Closed") : "..."}
              </span>
              {((isSuperAdmin && adminInfo.userCode !== 'VEW') || (sectionLogin && !isAssistant)) && (
                <Switch
                  checked={!!fundStatus?.open}
                  disabled={!fundStatus || fundOpenMutation.isPending}
                  onCheckedChange={(open) => {
                    // One switch for all departments and all three sections
                    if (window.confirm(`${open ? `Open the ${FUND_REPORT_LABEL} attendance of ${fundMonthLabelOf(fundMonthPick)}` : `Close the ${FUND_REPORT_LABEL} attendance`} for ALL departments?\n\nThis applies to the Accounts, Bill and Students Sections together.`)) {
                      fundOpenMutation.mutate(open ? { open, pick: fundMonthPick } : { open });
                    }
                  }}
                  aria-label="Open or close Revolving Funds or Other Similar Funds attendance"
                />
              )}
            </div>
          </div>
        )}

        {showPayrollWork && payrollWork && (() => {
          const monthLabel = payrollWork.month && payrollWork.year
            ? new Date(payrollWork.year, payrollWork.month - 1, 1).toLocaleString("en-IN", { month: "long", year: "numeric" }) : "";
          const sum = (list: { rolls: PayrollRolls }[]) => list.reduce((t, x) => ({
            draft: t.draft + (x.rolls?.draft || 0), finalised: t.finalised + (x.rolls?.finalised || 0), passed: t.passed + (x.rolls?.passed || 0),
          }), { draft: 0, finalised: 0, passed: 0 });
          const mine = sum((payrollWork.departments || []).filter((d) => canTouchDept(myDeptIds, d.departmentId)));
          return (
            <div className="mb-4 rounded-lg border bg-card px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                <p className="text-sm font-semibold">Payroll work — {monthLabel}</p>
                <Link href="/admin/payroll" className="text-xs text-primary hover:underline">Open Payroll</Link>
              </div>
              {isAssistant ? (
                <p className="text-sm">
                  Draft <strong>{mine.draft}</strong> · Finalised <strong>{mine.finalised}</strong> (waiting to be passed) · Passed <strong>{mine.passed}</strong>
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Dealing assistant</TableHead>
                      <TableHead className="text-right">Departments</TableHead>
                      <TableHead className="text-right">Draft</TableHead>
                      <TableHead className="text-right">Finalised</TableHead>
                      <TableHead className="text-right">Passed</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(payrollWork.assistants || []).map((a) => (
                      <TableRow key={a.id}>
                        <TableCell>{a.name}</TableCell>
                        <TableCell className="text-right">{a.departments}</TableCell>
                        <TableCell className="text-right">{a.rolls?.draft ?? 0}</TableCell>
                        <TableCell className="text-right">{a.rolls?.finalised ?? 0}</TableCell>
                        <TableCell className="text-right">{a.rolls?.passed ?? 0}</TableCell>
                      </TableRow>
                    ))}
                    <TableRow>
                      <TableCell className="text-muted-foreground">Not assigned</TableCell>
                      <TableCell className="text-right">{payrollWork.unassigned?.departments ?? 0}</TableCell>
                      <TableCell className="text-right">{payrollWork.unassigned?.rolls?.draft ?? 0}</TableCell>
                      <TableCell className="text-right">{payrollWork.unassigned?.rolls?.finalised ?? 0}</TableCell>
                      <TableCell className="text-right">{payrollWork.unassigned?.rolls?.passed ?? 0}</TableCell>
                    </TableRow>
                  </TableBody>
                </Table>
              )}
            </div>
          );
        })()}

        <div className="flex flex-wrap gap-3 mb-4">

          {isAssistant && (
            <label className="flex items-center gap-2 text-sm whitespace-nowrap cursor-pointer">
              <Checkbox checked={myDeptOnly} onCheckedChange={(v) => setMyDeptOnly(v === true)} />
              My departments only
            </label>
          )}
          <div className="relative flex-1 min-w-[220px]">
            <Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input
              placeholder="Search by department, receipt no. or transaction ID..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="pl-8"
            />
          </div>
          <MultiSelect
            options={availableMonths.map(({ value, label }) => ({
              label,
              value
            }))}
            selected={monthFilter}
            onChange={(values) => {
              setMonthFilter(values);
            }}
            placeholder="Filter by month (All Months)"
            className="w-full sm:w-[240px]"
          />
          <Select
            value={statusFilter}
            onValueChange={setStatusFilter}
          >
            <SelectTrigger className="w-full sm:w-[180px]">
              <SelectValue placeholder="Filter by status" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All Status</SelectItem>
              <SelectItem value="draft">Draft</SelectItem>
              <SelectItem value="sent">Sent</SelectItem>
              <SelectItem value="submitted">Submitted</SelectItem>
              <SelectItem value="not_received">Not Processed</SelectItem>
            </SelectContent>
          </Select>
          <MultiSelect
            options={availableDepartments.map(dept => ({
              label: dept.name,
              value: dept.id.toString()
            }))}
            selected={departmentFilter}
            onChange={(values) => {
              setDepartmentFilter(values);
            }}
            placeholder="Filter by department"
            className="w-full sm:w-[240px]"
          />
        </div>

        <div className="rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead
                  className="cursor-pointer"
                  onClick={() => handleSort("receiptNo")}
                >
                  Receipt No.
                  {sortConfig.key === "receiptNo" && (
                    <span className="ml-2">
                      {sortConfig.direction === "asc" ? "↑" : "↓"}
                    </span>
                  )}
                </TableHead>
                <TableHead
                  className="cursor-pointer"
                  onClick={() => handleSort("receiptDate")}
                >
                  Receipt Date
                  {sortConfig.key === "receiptDate" && (
                    <span className="ml-2">
                      {sortConfig.direction === "asc" ? "↑" : "↓"}
                    </span>
                  )}
                </TableHead>
                <TableHead
                  className="cursor-pointer"
                  onClick={() => handleSort("month")}
                >
                  Month
                  {sortConfig.key === "month" && (
                    <span className="ml-2">
                      {sortConfig.direction === "asc" ? "↑" : "↓"}
                    </span>
                  )}
                </TableHead>
                <TableHead
                  className="cursor-pointer"
                  onClick={() => handleSort("department")}
                >
                  Department
                  {sortConfig.key === "department" && (
                    <span className="ml-2">
                      {sortConfig.direction === "asc" ? "↑" : "↓"}
                    </span>
                  )}
                </TableHead>
                <TableHead>Transaction ID</TableHead>
                <TableHead>Despatch No.</TableHead>
                <TableHead>Despatch Date</TableHead>
                <TableHead
                  className="cursor-pointer"
                  onClick={() => handleSort("status")}
                >
                  Status
                  {sortConfig.key === "status" && (
                    <span className="ml-2">
                      {sortConfig.direction === "asc" ? "↑" : "↓"}
                    </span>
                  )}
                </TableHead>
                <TableHead>Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredAndSortedReports.map((report) => {
                // Find department to get employeeCount (works for both regular and virtual reports)
                const dept = departments.find(d => d.id === report.departmentId);
                const employeeCount = dept?.employeeCount || 0;

                return (
                  <TableRow key={report.id}>
                    <TableCell>{report.receiptNo || "-"}</TableCell>
                    <TableCell>{report.receiptDate ? formatDate(report.receiptDate) : "-"}</TableCell>
                    <TableCell>
                      {new Date(report.year, report.month - 1).toLocaleDateString(
                        "en-US",
                        {
                          year: "numeric",
                          month: "long",
                        }
                      )}
                    </TableCell>
                    <TableCell>
                      {(() => {
                        const deptName = report.department?.name || dept?.name || "N/A";
                        const deptId = report.departmentId;
                        const st = deptStatsMap.get(deptId);
                        const isExpanded = expandedDeptId === report.id;
                        return (
                          <div className="flex flex-col gap-0.5">
                            <span className="font-medium">{deptName}</span>
                            {isFundReport((report as any).reportType) && (
                              <span className="w-fit rounded border border-amber-200 bg-amber-50 px-1 py-0.5 text-[10px] text-amber-800">
                                {FUND_REPORT_LABEL}
                              </span>
                            )}
                            {isFundReport((report as any).reportType) && (isSuperAdmin || sectionLogin) && adminInfo.userCode !== 'VEW' && (isAssistant ? (
                              <span className="w-fit text-[11px] text-muted-foreground">
                                Supplementary: {(fundSuppMap.get(report.departmentId) ?? false) ? "allowed" : "not allowed"}
                              </span>
                            ) : (
                              <label className="flex w-fit items-center gap-1.5 text-[11px] text-muted-foreground">
                                <Switch
                                  checked={fundSuppMap.get(report.departmentId) ?? false}
                                  disabled={fundSuppMutation.isPending}
                                  onCheckedChange={(allowed) => fundSuppMutation.mutate({ deptId: report.departmentId, allowed })}
                                  className="h-4 w-7"
                                />
                                Allow supplementary
                              </label>
                            ))}
                            {supplementaryReportIds.has(report.id) && (
                              <span className="w-fit rounded border border-purple-200 bg-purple-50 px-1 py-0.5 text-[10px] text-purple-800">
                                Supplementary Report
                              </span>
                            )}
                            <div className="flex items-center gap-1.5">
                              <span
                                className="text-xs font-semibold text-green-600 cursor-pointer hover:underline"
                                title={`Employees in this report (${(report as any).employeeCount ?? 0}). Click to view all ${st?.reported ?? 0} reported for the month.`}
                                onClick={() => setEmployeePopup({
                                  open: true,
                                  departmentId: deptId,
                                  departmentName: deptName,
                                  category: 'report_entries',
                                  categoryLabel: `Attendance Reported (Receipt ${report.receiptNo || 'Draft'})`,
                                  reportId: report.id
                                })}
                              >
                                {(report as any).employeeCount ?? st?.reported ?? '—'} Reported
                              </span>
                              <button
                                className="text-xs text-muted-foreground hover:text-foreground transition-transform"
                                style={{ transform: isExpanded ? 'rotate(90deg)' : 'none', transition: 'transform 0.15s' }}
                                onClick={() => setExpandedDeptId(isExpanded ? null : report.id)}
                                title="Show more stats"
                              >
                                ▶
                              </button>
                            </div>
                            {isExpanded && st && (
                              <div className="flex flex-wrap gap-x-2 gap-y-0.5 mt-0.5 animate-in slide-in-from-top-1 duration-200">
                                <span
                                  className="text-[11px] text-blue-600 cursor-pointer hover:underline"
                                  onClick={() => setEmployeePopup({
                                    open: true,
                                    departmentId: deptId,
                                    departmentName: deptName,
                                    category: 'active',
                                    categoryLabel: 'Active Employees'
                                  })}
                                >
                                  🟢 {st.totalActive} Active
                                </span>
                                <span
                                  className="text-[11px] text-orange-600 cursor-pointer hover:underline"
                                  onClick={() => setEmployeePopup({
                                    open: true,
                                    departmentId: deptId,
                                    departmentName: deptName,
                                    category: 'missing',
                                    categoryLabel: 'Missing Attendance'
                                  })}
                                >
                                  ⚠️ {st.missing} Missing
                                </span>
                                <span
                                  className="text-[11px] text-red-600 cursor-pointer hover:underline"
                                  onClick={() => setEmployeePopup({
                                    open: true,
                                    departmentId: deptId,
                                    departmentName: deptName,
                                    category: 'disabled',
                                    categoryLabel: 'Disabled Employees'
                                  })}
                                >
                                  🔴 {st.disabled} Disabled
                                </span>
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </TableCell>
                    <TableCell>
                      {report.status === "draft"
                        ? "*****"
                        : report.transactionId || "Not generated"}
                    </TableCell>
                    <TableCell>{report.despatchNo || "-"}</TableCell>
                    <TableCell>{report.despatchDate ? formatDate(report.despatchDate) : "-"}</TableCell>
                    <TableCell>
                      <Badge
                        variant={
                          report.status === "submitted" || report.status === "sent" ? "default" :
                            report.status === "cancelled" || report.status === "not_received" ? "destructive" :
                              report.status === "recall_requested" ? "outline" :
                                "secondary"
                        }
                        className={report.status === "recall_requested" ? "text-yellow-600 border-yellow-300" : ""}
                      >
                        {report.status === "not_received" ? "Not Processed" :
                          report.status === "recall_requested" ? "Recall Requested" :
                            report.status.charAt(0).toUpperCase() + report.status.slice(1)}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <div className="flex items-center gap-2">
                        {report.fileUrl && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              const adminData = JSON.parse(localStorage.getItem("admin") || "{}");
                              if (adminData.userCode === 'VEW') {
                                toast({
                                  variant: "destructive",
                                  title: "Access Denied",
                                  description: "You do not have permission to view documents."
                                });
                                return;
                              }
                              setSelectedReport(report.id);
                              setShowPdfPreview(true);
                            }}
                            className={`flex items-center gap-2 ${JSON.parse(localStorage.getItem("admin") || "{}").userCode === 'VEW'
                              ? 'cursor-not-allowed opacity-50'
                              : ''
                              }`}
                          >
                            <Download className="h-4 w-4" />
                            View PDF
                          </Button>
                        )}
                        {/* View Details button - hidden for cancelled or not_received reports */}
                        {report.status !== "cancelled" && report.status !== "not_received" && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              const adminData = JSON.parse(localStorage.getItem("admin") || "{}");
                              const isVEW = adminData.userCode === 'VEW';

                              if (isVEW) {
                                toast({
                                  variant: "destructive",
                                  title: "Access Denied",
                                  description: "You do not have permission to view report details."
                                });
                                return;
                              }

                              if (canActOnReport(report)) {
                                setLocation(`/admin/reports/${report.id}`);
                              } else {
                                toast({
                                  variant: "destructive",
                                  title: "Access Denied",
                                  description: "You are not assigned to this department's reports."
                                });
                              }
                            }}
                            className="flex items-center gap-2"
                          >
                            <Eye className="h-4 w-4" />
                            View Details
                          </Button>
                        )}
                        {/* Accept Cancellation button for cancel_requested status */}
                        {(() => {
                          // Fund reports: Super Admin / section logins. Others: Super Admin, 'ALL' (acts as super) or the assigned dealing assistant.
                          if (!canActOnReport(report)) return null;

                          return (
                            <>
                              {report.status === "cancel_requested" && (
                                <Button
                                  variant="default"
                                  size="sm"
                                  className="bg-green-600 hover:bg-green-700 text-white"
                                  onClick={() => acceptCancellation.mutate(report.id)}
                                  disabled={acceptCancellation.isPending}
                                >
                                  {acceptCancellation.isPending ? (
                                    <Loader2 className="h-4 w-4 mr-1 animate-spin" />
                                  ) : (
                                    <CheckCircle className="h-4 w-4 mr-1" />
                                  )}
                                  Accept Cancel
                                </Button>
                              )}
                              {/* Revert to Draft button (Recall or manual revert) - Manual revert Super Admin only, Recall approval all admins */}
                              {((report.status === "submitted" && isSuperAdmin) || report.status === "recall_requested") && (
                                <Button
                                  variant="outline"
                                  size="sm"
                                  className={report.status === "recall_requested"
                                    ? "text-yellow-600 border-yellow-300 hover:bg-yellow-50"
                                    : "text-orange-600 border-orange-200 hover:bg-orange-50 hover:text-orange-700"}
                                  onClick={() => setRevertConfirmReport(report.id)}
                                  disabled={revertToDraft.isPending}
                                  title={report.status === "recall_requested" ? "Approve Recall Request" : "Revert to Draft"}
                                >
                                  {revertToDraft.isPending ? (
                                    <Loader2 className="h-4 w-4 mr-1 animate-spin" />
                                  ) : (
                                    <RotateCcw className="h-4 w-4 mr-1" />
                                  )}
                                  {report.status === "recall_requested" ? "Approve Recall" : "Revert Draft"}
                                </Button>
                              )}
                            </>
                          );
                        })()}

                        {/* Status indicator for cancelled reports */}
                        {report.status === "cancelled" && (
                          <span className="text-green-600 text-sm font-medium flex items-center gap-1">
                            <CheckCircle className="h-4 w-4" />
                            Cancelled
                          </span>
                        )}

                      </div>
                      {/* Delete Action - restricted to super admin and only for processed reports */}
                      {adminType === "super" && report.status !== "not_received" && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-red-500 hover:text-red-700 hover:bg-red-50 ml-1"
                          onClick={() => {
                            setReportToDelete(report);
                            setDeleteStage(1);
                          }}
                          title="Delete Report"
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      )}


                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div >
        <Dialog open={showPdfPreview} onOpenChange={setShowPdfPreview}>
          <DialogContent className="max-w-4xl">
            <DialogHeader>
              <DialogTitle>View Report PDF</DialogTitle>
              <DialogDescription>
                Review the submitted report PDF.
              </DialogDescription>
            </DialogHeader>
            {selectedReport &&
              reports?.find((r) => r.id === selectedReport)?.fileUrl && (
                <PdfPreview
                  pdfUrl={reports.find((r) => r.id === selectedReport)!.fileUrl!}
                />
              )}
          </DialogContent>
        </Dialog>

        {/* Revert to Draft / Approve Recall Confirmation Dialog */}
        <AlertDialog open={revertConfirmReport !== null} onOpenChange={(open) => !open && setRevertConfirmReport(null)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Are you absolutely sure?</AlertDialogTitle>
              <AlertDialogDescription>
                This will revert the attendance report back to <strong>Draft</strong> status.
                The department will need to finalize and submit it again.
                This action is usually only needed if there was an error in the original submission.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                className="bg-orange-600 hover:bg-orange-700 text-white"
                onClick={() => {
                  if (revertConfirmReport) {
                    revertToDraft.mutate(revertConfirmReport);
                    setRevertConfirmReport(null);
                  }
                }}
              >
                Confirm Revert
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {/* Delete Confirmation Dialog */}
        <Dialog open={!!reportToDelete} onOpenChange={(open) => !open && setReportToDelete(null)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{deleteStage === 1 ? "Delete Attendance Report" : "Final Confirmation"}</DialogTitle>
              <DialogDescription>
                {deleteStage === 1
                  ? "Warning: You are about to delete an attendance report. This will permanently remove the report, all its entries, and any uploaded files."
                  : "Are you absolutely sure? This action cannot be undone."
                }
              </DialogDescription>
            </DialogHeader>
            <div className="flex justify-end gap-3 mt-4">
              <Button variant="outline" onClick={() => setReportToDelete(null)}>Cancel</Button>
              {deleteStage === 1 ? (
                <Button variant="destructive" onClick={() => setDeleteStage(2)}>Next</Button>
              ) : (
                <Button
                  variant="destructive"
                  onClick={() => reportToDelete && deleteReport.mutate(reportToDelete.id)}
                  disabled={deleteReport.isPending}
                >
                  {deleteReport.isPending ? <Loader2 className="animate-spin h-4 w-4 mr-2" /> : "Permanently Delete"}
                </Button>
              )}
            </div>
          </DialogContent>
        </Dialog>
        {/* Employee List Popup */}
        <Dialog open={!!employeePopup?.open} onOpenChange={(open) => { if (!open) { setEmployeePopup(null); setPopupSearch(''); setPopupShowConfirmed(false); } }}>
          <DialogContent className="max-w-5xl max-h-[85vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle className="text-lg">
                {employeePopup?.departmentName}
              </DialogTitle>
              <DialogDescription>
                {employeePopup?.categoryLabel} — {new Date(filterYear, filterMonth).toLocaleDateString('en-US', { year: 'numeric', month: 'long' })}
              </DialogDescription>
            </DialogHeader>
            {popupLoading ? (
              <div className="flex items-center justify-center py-12">
                <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
              </div>
            ) : popupEmployees.length === 0 ? (
              <div className="text-center py-8 text-muted-foreground">No employees found in this category.</div>
            ) : (
              <>
                <div className="flex items-center justify-between gap-3 mb-2">
                  <div className="flex items-center gap-3 flex-1">
                    <Input
                      placeholder="Search name, EPID, designation..."
                      value={popupSearch}
                      onChange={(e) => setPopupSearch(e.target.value)}
                      className="max-w-[250px] h-8 text-sm"
                    />
                    {employeePopup?.category === 'missing' && (
                      <div className="flex items-center gap-1.5">
                        <Checkbox
                          id="popupShowConfirmed"
                          checked={popupShowConfirmed}
                          onCheckedChange={(c) => setPopupShowConfirmed(c === true)}
                        />
                        <label htmlFor="popupShowConfirmed" className="text-xs text-muted-foreground cursor-pointer whitespace-nowrap">
                          Show confirmed ({missingConfirmedIds.size})
                        </label>
                      </div>
                    )}
                    <div className="text-sm text-muted-foreground whitespace-nowrap">{filteredPopupEmployees.length} employee(s)</div>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    className="flex items-center gap-2"
                    onClick={() => {
                      const isReported = employeePopup?.category === 'reported' || employeePopup?.category === 'report_entries';
                      const headers = ['EPID', 'Name', 'Designation', 'Status', 'Term Expiry', 'Salary Asst.', 'Reg. No.'];
                      if (isReported) {
                        headers.push('Period');
                        headers.push('Days');
                      }

                      const rows = filteredPopupEmployees.map((emp: any) => {
                        const row = [
                          emp.epid || '',
                          emp.name || '',
                          emp.designation || '',
                          emp.employment_status || '',
                          emp.term_expiry || '',
                          emp.salary_asstt || '',
                          emp.salary_register_no || ''
                        ];
                        if (isReported) {
                          row.push(emp.from_date && emp.to_date ? `${emp.from_date} to ${emp.to_date}` : '—');
                          row.push(String(emp.days_count || 0));
                        }
                        return row;
                      });

                      const csvContent = [
                        headers.join(','),
                        ...rows.map((row: string[]) => row.map(cell => `"${String(cell).replace(/"/g, '""')}"`).join(','))
                      ].join('\n');

                      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
                      const url = URL.createObjectURL(blob);
                      const link = document.createElement('a');
                      link.setAttribute('href', url);
                      link.setAttribute('download', `${employeePopup?.departmentName}_${employeePopup?.category}.csv`);
                      document.body.appendChild(link);
                      link.click();
                      document.body.removeChild(link);
                      URL.revokeObjectURL(url);

                      toast({ title: 'Downloaded', description: `Exported ${filteredPopupEmployees.length} employees to CSV` });
                    }}
                  >
                    <Download className="h-4 w-4" />
                    Download
                  </Button>
                </div>
                <div className="rounded-md border overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        {employeePopup?.category === 'missing' && <TableHead className="w-[40px]"></TableHead>}
                        <TableHead className="w-[70px]">EPID</TableHead>
                        <TableHead>Name</TableHead>
                        <TableHead>Designation</TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead>Term Expiry</TableHead>
                        <TableHead>Salary Asst.</TableHead>
                        <TableHead>Reg. No.</TableHead>
                        {(employeePopup?.category === 'reported' || employeePopup?.category === 'report_entries') && (
                          <>
                            <TableHead className="w-[150px]">Period</TableHead>
                            <TableHead className="w-[60px]">Days</TableHead>
                          </>
                        )}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredPopupEmployees.map((emp: any) => {
                        const isConfirmed = missingConfirmedIds.has(emp.id);
                        return (
                          <TableRow key={emp.id} className={employeePopup?.category === 'missing' && isConfirmed ? 'opacity-50 bg-muted/30' : ''}>
                            {employeePopup?.category === 'missing' && (
                              <TableCell>
                                <Checkbox
                                  checked={isConfirmed}
                                  onCheckedChange={() => toggleMissingConfirm(emp.id)}
                                  title={isConfirmed ? 'Unmark' : 'Confirm — hide from list'}
                                />
                              </TableCell>
                            )}
                            <TableCell className="font-mono text-sm">{emp.epid || '—'}</TableCell>
                            <TableCell className="font-medium">{emp.name}</TableCell>
                            <TableCell className="text-sm">{emp.designation || '—'}</TableCell>
                            <TableCell>
                              <Badge variant={emp.employment_status === 'Permanent' ? 'default' : 'secondary'} className="text-xs">
                                {emp.employment_status || '—'}
                              </Badge>
                            </TableCell>
                            <TableCell className="text-sm">{isTermedStatus(emp.employment_status) ? (emp.term_expiry || '—') : '—'}</TableCell>
                            <TableCell className="text-sm">{emp.salary_asstt || '—'}</TableCell>
                            <TableCell className="text-sm">{emp.salary_register_no || '—'}</TableCell>
                            {(employeePopup?.category === 'reported' || employeePopup?.category === 'report_entries') && (
                              <>
                                <TableCell className="text-sm whitespace-nowrap">
                                  {emp.from_date && emp.to_date ? `${emp.from_date} to ${emp.to_date}` : '—'}
                                </TableCell>
                                <TableCell className="text-sm font-semibold text-center">{emp.days_count || 0}</TableCell>
                              </>
                            )}
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              </>
            )}
          </DialogContent>
        </Dialog>

        {/* Active Users Dialog */}
        <Dialog open={activeUsersPopup.open} onOpenChange={(open) => setActiveUsersPopup(prev => ({ ...prev, open }))}>
          <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto">
            {(() => {
              const t = activeUsersPopup.type;
              const title = t === 'all' ? 'Active Users' : t === 'department' ? 'Active Departments' : t === 'admin' ? 'Active Admins' : 'Active Employees';
              const list = (activeUsersStats.users || []).filter(u => t === 'all' || u.type === t);
              const typeStyle: Record<string, { label: string; bg: string; fg: string }> = {
                admin: { label: 'Admin', bg: 'bg-purple-100', fg: 'text-purple-600' },
                department: { label: 'Department', bg: 'bg-blue-100', fg: 'text-blue-600' },
                employee: { label: 'Employee', bg: 'bg-emerald-100', fg: 'text-emerald-600' },
              };
              const time = (v: string) => new Date(v).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
              const seen = (v: string) => {
                const m = Math.floor((Date.now() - new Date(v).getTime()) / 60000);
                return m < 1 ? 'just now' : `${m}m ago`;
              };
              const roleLabel = (r: string | null) => !r ? null
                : ['super', 'super_admin', 'superadmin'].includes(r) ? 'Super Admin'
                : ['salary', 'salary_admin'].includes(r) ? 'Salary Admin'
                : r.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
              return (
                <>
                  <DialogHeader>
                    <DialogTitle>{title} ({list.length})</DialogTitle>
                    <DialogDescription>
                      Who is using the site right now. Admins and departments: page open in the last 2 minutes; employees (claim forms, pay slip): used in the last 5 minutes.
                    </DialogDescription>
                  </DialogHeader>
                  <div className="mt-4 space-y-2">
                    {list.length === 0 ? (
                      <div className="text-center py-8 text-muted-foreground">Nobody active right now.</div>
                    ) : list.map((user, idx) => {
                      const s = typeStyle[user.type] || typeStyle.admin;
                      const role = roleLabel(user.role);
                      return (
                        <div key={idx} className="flex gap-3 p-3 border rounded-md hover:bg-muted/50 transition-colors">
                          <div className={`p-2 rounded-full h-fit ${s.bg}`}>
                            <Users className={`h-4 w-4 ${s.fg}`} />
                          </div>
                          <div className="flex-1 min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-medium">{user.name}</span>
                              {t === 'all' && <Badge variant="outline" className="text-[10px]">{s.label}</Badge>}
                              {role && <Badge variant="secondary" className="text-[10px]">{role}</Badge>}
                              {user.source && <Badge variant="secondary" className="text-[10px]">{user.source}</Badge>}
                            </div>
                            <div className="text-xs text-muted-foreground mt-1 space-y-0.5">
                              {(user.epid || user.detail) && (
                                <div>{[user.epid ? `EPID ${user.epid}` : null, user.detail].filter(Boolean).join(' · ')}</div>
                              )}
                              {user.email && <div className="truncate">{user.email}</div>}
                              <div>{user.device}{user.ip ? ` · IP ${user.ip}` : ''}</div>
                            </div>
                          </div>
                          <div className="text-right text-xs text-muted-foreground whitespace-nowrap">
                            <div>Since {time(user.loginTime)}</div>
                            <div>({formatActiveDuration(user.lastSeen, user.loginTime).replace(' ago', '')})</div>
                            <div className="mt-1">Seen {seen(user.lastSeen)}</div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              );
            })()}
          </DialogContent>
        </Dialog>

        {/* Oracle Export Notification Popup */}
        <Dialog open={showExportPopup && !!exportStatus?.latestExportDate} onOpenChange={setShowExportPopup}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-green-700">
                <AlertCircle className="h-5 w-5" />
                Oracle Export Notification
              </DialogTitle>
            </DialogHeader>
            <div className="py-4">
              <p className="text-gray-700">
                Attendance data for this month has been exported for Oracle on :
              </p>
              <p className="text-xl font-semibold text-green-600 mt-2 text-center bg-green-50 p-3 rounded-lg border border-green-100">
                {exportStatus?.latestExportDate ? (() => {
                  const d = new Date(exportStatus.latestExportDate);
                  const dateStr = `${d.getDate().toString().padStart(2, '0')}-${(d.getMonth() + 1).toString().padStart(2, '0')}-${d.getFullYear()}`;
                  let hours = d.getHours();
                  const ampm = hours >= 12 ? 'PM' : 'AM';
                  hours = hours % 12;
                  hours = hours ? hours : 12; // the hour '0' should be '12'
                  const minutes = d.getMinutes().toString().padStart(2, '0');
                  const timeStr = `${hours}:${minutes} ${ampm}`;
                  return `${dateStr} at ${timeStr}`;
                })() : ""}
              </p>
              <p className="text-sm text-gray-500 mt-4 text-center">
                Total {exportStatus?.exportedCount} records have been exported.
              </p>
            </div>
            <DialogFooter>
              <Button onClick={() => setShowExportPopup(false)} className="w-full bg-green-600 hover:bg-green-700">
                OK, Got it
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Locked Accounts & Reset Login Dialog */}
        <Dialog open={isResetModalOpen} onOpenChange={setIsResetModalOpen}>
          <DialogContent className="max-w-xl max-h-[min(85vh,calc(100dvh-2rem))] flex flex-col">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-base">
                <ShieldAlert className={`h-5 w-5 ${lockedCount > 0 ? "text-red-600" : "text-emerald-600"}`} />
                Locked Department Accounts
                {lockedCount > 0 ? (
                  <Badge variant="destructive" className="ml-2 text-xs">
                    {lockedCount} Locked
                  </Badge>
                ) : (
                  <Badge variant="outline" className="ml-2 text-xs border-emerald-300 text-emerald-700 bg-emerald-50">
                    All Normal
                  </Badge>
                )}
              </DialogTitle>
              <DialogDescription className="text-xs text-muted-foreground">
                Users who enter incorrect credentials 5+ times are temporarily restricted for 30 minutes.
              </DialogDescription>
            </DialogHeader>

            {/* Role Notice Banner for Normal Dealing Assistants */}
            {!canResetLock && (
              <div className="bg-amber-50 border border-amber-200 rounded-md p-2.5 flex items-start gap-2 text-xs text-amber-800">
                <AlertCircle className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold">View Only (Unauthorized to Reset)</p>
                  <p className="text-amber-700 mt-0.5">
                    Aap locked accounts dekh sakte hain, lekin reset karne ki permission sirf Salary Officer (salary@amu.ac.in) aur Super Administrator ke paas hai. Unlock karane ke liye unse contact karein.
                  </p>
                </div>
              </div>
            )}

            {/* Quick Actions & Search Bar */}
            <div className="flex items-center justify-between gap-2 pt-1 pb-2">
              <div className="relative flex-1">
                <Search className="absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
                <Input
                  placeholder="Search locked department or email..."
                  value={lockedSearchTerm}
                  onChange={(e) => setLockedSearchTerm(e.target.value)}
                  className="pl-8 h-8 text-xs"
                />
              </div>
              {canResetLock && lockedCount > 1 && (
                <Button
                  variant="destructive"
                  size="sm"
                  className="h-8 text-xs shrink-0"
                  disabled={resetLockMutation.isPending}
                  onClick={() => resetLockMutation.mutate({ unlockAll: true })}
                >
                  {resetLockMutation.isPending ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
                  ) : (
                    <RotateCcw className="h-3.5 w-3.5 mr-1" />
                  )}
                  Unlock All ({lockedCount})
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                className="h-8 text-xs px-2"
                onClick={() => refetchLockedUsers()}
                disabled={isFetchingLockedUsers}
                title="Refresh list"
              >
                <RotateCcw className={`h-3.5 w-3.5 ${isFetchingLockedUsers ? "animate-spin" : ""}`} />
              </Button>
            </div>

            {/* List of Locked Users */}
            <div className="min-h-0 flex-1 overflow-y-auto max-h-[340px] space-y-2 pr-1">
              {(() => {
                const filtered = lockedUsersList.filter(u =>
                  (u.name && u.name.toLowerCase().includes(lockedSearchTerm.toLowerCase())) ||
                  (u.departmentName && u.departmentName.toLowerCase().includes(lockedSearchTerm.toLowerCase())) ||
                  (u.identifier && u.identifier.toLowerCase().includes(lockedSearchTerm.toLowerCase()))
                );

                if (filtered.length === 0) {
                  return (
                    <div className="text-center py-8 bg-slate-50 border border-slate-100 rounded-lg">
                      <ShieldCheck className="h-10 w-10 text-emerald-500 mx-auto mb-2" />
                      <p className="text-sm font-medium text-slate-700">
                        {lockedUsersList.length === 0 ? "No accounts are currently locked" : "No matching locked accounts"}
                      </p>
                      <p className="text-xs text-muted-foreground mt-1">
                        {lockedUsersList.length === 0
                          ? "All department users are logging in normally."
                          : "Try searching with a different keyword."}
                      </p>
                    </div>
                  );
                }

                return filtered.map((user) => (
                  <div
                    key={user.id || user.identifier}
                    className="p-3 border border-red-200 bg-red-50/50 rounded-lg flex items-center justify-between gap-3 hover:bg-red-50 transition-colors"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-semibold text-xs text-slate-900 truncate">
                          {user.departmentName || user.name || "Department Account"}
                        </span>
                        <Badge variant="destructive" className="text-[10px] px-1.5 py-0">
                          {user.remainingMinutes}m left
                        </Badge>
                      </div>
                      <p className="text-xs text-slate-600 truncate mt-0.5">{user.identifier}</p>
                      <div className="flex items-center gap-3 text-[11px] text-muted-foreground mt-1">
                        <span className="text-red-600 font-medium">
                          Failed attempts: {user.attemptCount}
                        </span>
                        <span>•</span>
                        <span>
                          Last try: {formatAttemptTime(user.lastAttemptAt)}
                        </span>
                      </div>
                    </div>

                    <div>
                      {canResetLock ? (
                        <Button
                          size="sm"
                          variant="outline"
                          className="border-red-300 text-red-700 hover:bg-red-100 h-8 text-xs font-medium"
                          disabled={resetLockMutation.isPending && resetLockMutation.variables?.email === user.identifier}
                          onClick={() => resetLockMutation.mutate({ email: user.identifier })}
                        >
                          {resetLockMutation.isPending && resetLockMutation.variables?.email === user.identifier ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
                          ) : (
                            <Unlock className="h-3.5 w-3.5 mr-1" />
                          )}
                          Unlock
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="outline"
                          className="opacity-60 cursor-not-allowed h-8 text-xs text-slate-500"
                          disabled
                          title="Unauthorized: Only Salary Officer or Super Admin can unlock"
                        >
                          <Lock className="h-3.5 w-3.5 mr-1" />
                          Locked
                        </Button>
                      )}
                    </div>
                  </div>
                ));
              })()}
            </div>

            {/* Manual Unlock Search (Only for Authorized Admins) */}
            {canResetLock && (
              <div className="border-t pt-3 mt-1">
                <p className="text-[11px] text-muted-foreground mb-1.5 font-medium">
                  Manual Reset by Email (Kisi specific user ke attempts clear karne ke liye):
                </p>
                <div className="flex gap-2">
                  <Input
                    placeholder="Enter email e.g. dept@amu.ac.in"
                    value={manualEmailToReset}
                    onChange={(e) => setManualEmailToReset(e.target.value)}
                    className="h-8 text-xs"
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-8 text-xs shrink-0"
                    disabled={!manualEmailToReset.trim() || resetLockMutation.isPending}
                    onClick={() => resetLockMutation.mutate({ email: manualEmailToReset.trim() })}
                  >
                    {resetLockMutation.isPending && resetLockMutation.variables?.email === manualEmailToReset.trim() ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
                    ) : (
                      "Reset"
                    )}
                  </Button>
                </div>
              </div>
            )}

            <DialogFooter className="mt-2 pt-2 border-t">
              <Button variant="ghost" size="sm" onClick={() => setIsResetModalOpen(false)} className="h-8 text-xs">
                Close
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

      </div >
    </div >
  );
}