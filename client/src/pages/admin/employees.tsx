import { serverLogout } from "@/lib/auth";
import { useAdminSection, isSectionLogin, getAdminAccess, getAdminSection } from "@/lib/admin-access";
import { FundEmployeeImportDialog } from "@/components/admin/fund-employee-import-dialog";
import { sectionCodes, codesForUserCode, epidLetterOf } from "@shared/sections";
import { useState, useEffect, useMemo, useRef } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { TableHeader, TableRow, TableHead, TableBody, TableCell, Table } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";
import { useToast } from "@/hooks/use-toast";
import { Plus, Pencil, Trash2, LogOut, X, Upload, ArrowLeft, ChevronLeft, ChevronRight, Search, Filter, FileDown, History, AlertCircle, ArrowUp, ArrowDown, ArrowRightLeft, KeyRound } from "lucide-react";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { useLocation } from "wouter";
import type { Employee, Department, InsertEmployee } from "@shared/schema";
import { fieldShown } from "@shared/fieldVisibility";
import { statusesForEpid, isLetterEpid, isValidEpid, EPID_FORMAT_MESSAGE, showsTermExpiry, dealingAssistantAllowed, dealingAssistantOptionsFor, FUND_DEALING_ASSISTANTS } from "@shared/employeeKind";
import AdminHeader from "@/components/layout/admin-header";
import { format } from "date-fns";
import * as XLSX from "xlsx";
import { MultiSelect, Option } from "@/components/ui/multi-select";
import { SearchableSelect, ComboboxOption } from "@/components/ui/searchable-select";
import { useMyDepartments, canTouchDept } from "@/hooks/use-my-departments";
import { compressImageToWebP } from "@/lib/image-utils";

import { EmployeeHistoryModal } from "@/components/modals/employee-history-modal";
import { getPayLevelOrder, PAY_LEVELS } from "@/lib/pay-levels";
import { WagePayrollFields, PayrollValue, EMPTY_PAYROLL, payrollFromEmployee, validatePayroll, payrollPayload } from "@/components/forms/employee-form";
import { categoryFromDesignation } from "@shared/wagePayroll";
import { AccountDigitsHint } from "@/components/forms/account-digits-hint";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

// Import master data for designations
import designationsData from "@/lib/designations.json";
import salaryAssistantsData from "@/lib/salary-assistants.json";
import { EpfLetterUpload, EpfLetterTick, uploadEpfLetter } from "@/components/forms/epf-letter-upload";

// Prepare options for searchable selects
const designationOptions: ComboboxOption[] = designationsData.map((d: string) => ({ value: d, label: d }));
const salaryAssistantOptions: ComboboxOption[] = salaryAssistantsData as ComboboxOption[];

interface FileUpload {
  file: File | null;
  preview: string;
}

interface UploadState {
  panCard?: FileUpload;
  bankProof?: FileUpload;
  aadharCard?: FileUpload;
  officeMemo?: FileUpload;
  joiningReport?: FileUpload;
  termExtension?: FileUpload;
}

export default function AdminEmployees() {
  const { toast } = useToast();
  const [selectedEmployee, setSelectedEmployee] = useState<Employee | null>(null);
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [employmentStatus, setEmploymentStatus] = useState(selectedEmployee?.employmentStatus || "Permanent");
  const [selectedDepartmentId, setSelectedDepartmentId] = useState<string>("");
  const [selectedDesignation, setSelectedDesignation] = useState<string>("");
  const [payLevel, setPayLevel] = useState(selectedEmployee?.payLevel || "L-0");

  // Fetch field visibility settings
  const { data: fieldSettings } = useQuery<Record<string, string>>({
    queryKey: ["/api/admin/settings"],
  });
  // Excel export: a column is included when it is shown for either kind of staff
  // (the server already blanks values hidden for an employee's own kind)
  const anyShown = (f: "pan" | "bank" | "aadhar") => fieldShown(fieldSettings, f) || fieldShown(fieldSettings, f, "R");
  const exportPan = anyShown("pan"), exportBank = anyShown("bank"), exportAadhar = anyShown("aadhar");
  const showCategory = fieldSettings?.show_employee_category_field === "true";

  // Fetch all salary registers dynamically
  const { data: registers } = useQuery<{id: number; value: string; label: string; departmentId: number | null}[]>({
    queryKey: ["/api/salary-registers"],
  });

  const registerNoOptions: ComboboxOption[] = registers 
    ? registers.map(r => ({ value: r.value, label: r.label }))
    : [];

  // Always include the current employee's register number in the options so it renders correctly, even if not mapped to this department yet
  if (selectedEmployee?.salaryRegisterNo && !registerNoOptions.some(opt => opt.value === selectedEmployee.salaryRegisterNo)) {
    registerNoOptions.push({
      value: selectedEmployee.salaryRegisterNo,
      label: selectedEmployee.salaryRegisterNo + " (Legacy/Unmapped)"
    });
  }

  const [selectedSalaryRegisterNo, setSelectedSalaryRegisterNo] = useState<string>("");
  const [selectedSalaryAsstt, setSelectedSalaryAsstt] = useState<string>("");
  // Wages payroll (letter EPIDs only)
  const [payroll, setPayroll] = useState<PayrollValue>(EMPTY_PAYROLL);
  // The payroll values as loaded for editing: only fields changed from these are sent, so a page opened
  // earlier cannot wipe a change someone else saved since (e.g. the Payment Code)
  const [payrollBase, setPayrollBase] = useState<PayrollValue | null>(null);
  const [payrollErrors, setPayrollErrors] = useState<Partial<Record<keyof PayrollValue, string>>>({});
  const [typedAccount, setTypedAccount] = useState("");
  const [uploads, setUploads] = useState<UploadState>({});
  // EPF letter picked while adding a new employee: uploaded after the employee is created
  const [epfLetterBlob, setEpfLetterBlob] = useState<Blob | null>(null);
  const [, setLocation] = useLocation();
  const [isAdmin, setIsAdmin] = useState(() => {
    return localStorage.getItem("adminType") === "super";
  });
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);

  // DUPLICATE EPID CHECK
  const [watchedEpid, setWatchedEpid] = useState("");
  // A section login (Accounts / Bill / Students) may leave the EPID blank when adding: the server gives the next number of its own series (Accounts R, Bill B, Students S)
  const ownEpidLetter = isSectionLogin() ? epidLetterOf(getAdminSection()) : "";
  const autoEpid = isSectionLogin() && !selectedEmployee?.epid && !watchedEpid.trim();
  // EPID that decides the employee kind (locked EPID when editing, typed EPID when adding)
  const kindEpid = selectedEmployee?.epid || watchedEpid || ownEpidLetter;
  // Add / Edit dialog: Salary Section staff and Revolving Funds staff have their own switches
  const showPan = fieldShown(fieldSettings, "pan", kindEpid);
  const showBank = fieldShown(fieldSettings, "bank", kindEpid);
  const showAadhar = fieldShown(fieldSettings, "aadhar", kindEpid);
  // Bank Account input — shown together with the proof, bank name, branch and IFSC
  const bankAccountInput = (
    <div>
      <Label htmlFor="bankAccount">Bank Account</Label>
      <Input
        id="bankAccount"
        name="bankAccount"
        defaultValue={selectedEmployee?.bankAccount}
        onChange={(e) => setTypedAccount(e.target.value)}
        className="bg-white dark:bg-slate-800"
      />
      {isLetterEpid(kindEpid) && <AccountDigitsHint account={typedAccount} bankName={payroll.bankName} />}
    </div>
  );
  const statusOptions = statusesForEpid(kindEpid);
  // A section login (Accounts / Bill / Students) gives its staff only its own section's code (Accounts: ACC or OTH)
  const ownSectionCodes = isSectionLogin() ? sectionCodes(getAdminSection()) : [];
  const assistantOptions = ownSectionCodes.length
    ? FUND_DEALING_ASSISTANTS.filter((d) => ownSectionCodes.includes(d.value)).map((d) => ({ value: d.value, label: d.label }))
    : dealingAssistantOptionsFor(kindEpid, salaryAssistantOptions);
  useEffect(() => {
    if (isDialogOpen && ownSectionCodes.length === 1 && !selectedSalaryAsstt) setSelectedSalaryAsstt(ownSectionCodes[0]);
  }, [isDialogOpen, ownSectionCodes.join(), selectedSalaryAsstt]);
  const [duplicateEmployee, setDuplicateEmployee] = useState<{ name: string; departmentName: string } | null>(null);

  useEffect(() => {
    const checkEpid = async () => {
      // If empty or same as current employee (editing self), clear warning
      if (!watchedEpid || watchedEpid.trim() === "" || (selectedEmployee && watchedEpid === selectedEmployee.epid)) {
        setDuplicateEmployee(null);
        return;
      }

      try {
        const res = await fetch(`/api/employees/check-epid?epid=${encodeURIComponent(watchedEpid)}`);
        const data = await res.json();
        if (data.exists) {
          setDuplicateEmployee(data.employee);
        } else {
          setDuplicateEmployee(null);
        }
      } catch (error) {
        console.error("Failed to check EPID:", error);
      }
    };

    const timer = setTimeout(checkEpid, 500); // 500ms debounce
    return () => clearTimeout(timer);
  }, [watchedEpid, selectedEmployee]);

  // When opening dialog for edit, prepopulate watchedEpid
  useEffect(() => {
    if (selectedEmployee) {
      setWatchedEpid(selectedEmployee.epid);
    } else {
      setWatchedEpid("");
    }
  }, [selectedEmployee, isDialogOpen]);

  // Pagination state
  const [currentPage, setCurrentPage] = useState(1);
  const pageSize = 100;

  // Search and filter state
  const [searchTerm, setSearchTerm] = useState("");
  // Opened from a link such as Payroll → department name: /admin/employees?department=<id>&status=all
  const [linkParams] = useState(() => {
    const url = new URL(window.location.href);
    const department = url.searchParams.get("department") || "";
    const status = url.searchParams.get("status") || "";
    if (department || status) {
      url.searchParams.delete("department"); url.searchParams.delete("status");
      window.history.replaceState(null, "", url.pathname + url.search);
    }
    return { department: /^\d+$/.test(department) ? department : "", status };
  });
  const [departmentFilter, setDepartmentFilter] = useState<string[]>(linkParams.department ? [linkParams.department] : []);
  const [dealingAssistantFilter, setDealingAssistantFilter] = useState<string[]>([]);
  const [regNoFilter, setRegNoFilter] = useState<string[]>([]);
  const [statusFilter, setStatusFilter] = useState<string[]>(linkParams.status === "all" ? ["active", "inactive"] : ["active"]);

  // Sorting state
  type SortKey = "epid" | "name" | "departmentName" | "designation" | "salary_asstt" | "salaryRegisterNo" | "employmentStatus" | "isActive" | "termExpiry" | "";
  const [sortConfig, setSortConfig] = useState<{ key: SortKey; direction: "asc" | "desc" }>({ key: "", direction: "asc" });

  // Function to find the correct department ID from the departments list
  const findMatchingDepartment = (employee: Employee, departments: Department[]) => {
    // First try direct ID match
    const directMatch = departments.find(d => d.id === employee.departmentId);
    if (directMatch) {
      return directMatch.id.toString();
    }

    // If no direct match, try matching by name (if departmentName is available)
    if (employee.departmentName) {
      const nameMatch = departments.find(d =>
        d.name.toLowerCase() === employee.departmentName?.toLowerCase()
      );
      if (nameMatch) {
        return nameMatch.id.toString();
      }
    }

    // Return the original ID as string if no match found
    return employee.departmentId?.toString() || "";
  };

  const section = useAdminSection();
  // Reg.No. is not used for fund staff: its filter exists only in the Salary view
  useEffect(() => { if (section !== "salary") setRegNoFilter([]); }, [section]);
  // Super Admin switched the section: that section's list starts with the default filters
  const lastSection = useRef(section);
  useEffect(() => {
    if (lastSection.current === section) return;
    lastSection.current = section;
    setSearchTerm("");
    setDepartmentFilter([]);
    setDealingAssistantFilter([]);
    setRegNoFilter([]);
    setStatusFilter(["active"]);
    setSortConfig({ key: "", direction: "asc" });
    setCurrentPage(1);
  }, [section]);
  const [isImportOpen, setIsImportOpen] = useState(false);
  const { isAssistant, ids: myDeptIds, loading: myDeptLoading } = useMyDepartments();
  const [myDeptOnly, setMyDeptOnly] = useState(true);
  const canImportFund = !isAssistant && section !== "salary" && (isSectionLogin() || (() => { const a = getAdminAccess(); return a.isSuperAdmin && !a.isViewOnly && !a.isQasim; })());
  const { data: allEmployees = [], isLoading: isEmployeesLoading } = useQuery<Employee[]>({
    queryKey: ['/api/admin/employees'],
    queryFn: async () => {
      const response = await apiRequest("GET", "/api/admin/employees");
      return response.json();
    }
  });
  // Salary view: numeric-EPID employees. Section view: letter-EPID employees of that section's dealing assistant codes.
  const employees = useMemo(() => {
    if (section === "salary") return allEmployees.filter(e => !isLetterEpid(e.epid));
    const codes = sectionCodes(section);
    return allEmployees.filter(e => isLetterEpid(e.epid) && codes.includes(String(e.salary_asstt || "").toUpperCase()));
  }, [allEmployees, section]);

  // Opened from a link such as Payroll → "Missing UAN": /admin/employees?edit=EPID opens that employee's edit form
  const editParamDone = useRef(false);
  useEffect(() => {
    if (editParamDone.current || !allEmployees.length || myDeptLoading) return;
    const url = new URL(window.location.href);
    const epid = (url.searchParams.get("edit") || "").trim().toUpperCase();
    if (!epid) return;
    editParamDone.current = true;
    url.searchParams.delete("edit");
    window.history.replaceState(null, "", url.pathname + url.search);
    const employee = allEmployees.find((e) => String(e.epid).toUpperCase() === epid);
    if (!employee) return;
    setSearchTerm(employee.epid);
    if (isAssistant && !canTouchDept(myDeptIds, employee.departmentId)) {
      toast({ variant: "destructive", title: "Not allowed", description: "This department is not given to you." });
      setMyDeptOnly(false);
      return;
    }
    setSelectedEmployee(employee);
    setEmploymentStatus(statusesForEpid(employee.epid).includes(employee.employmentStatus) ? employee.employmentStatus : "");
    setIsDialogOpen(true);
  }, [allEmployees, isAssistant, myDeptIds, myDeptLoading]);

  const { data: departments = [], isLoading: isDepartmentsLoading } = useQuery<Department[]>({
    queryKey: ['/api/departments'],
    queryFn: async () => {
      try {
        const response = await apiRequest("GET", "/api/departments");
        if (!response.ok) {
          console.error("Failed to fetch departments:", response.status, response.statusText);
          throw new Error("Failed to fetch departments");
        }
        const data = await response.json();
        return data;
      } catch (error) {
        console.error("Error in department fetch:", error);
        throw error;
      }
    },
    staleTime: 5 * 60 * 1000,
    gcTime: 10 * 60 * 1000,
  });

  // Check admin status on mount
  useEffect(() => {
    const adminType = localStorage.getItem("adminType");
    setIsAdmin(adminType === "super");
  }, []);

  // Fetch reported employees for current month to restrict deactivation
  const now = new Date();
  const currentMonth = now.getMonth() + 1;
  const currentYear = now.getFullYear();
  const isDayPast25 = now.getDate() > 25;

  const { data: reportedEmployeeIds = [] } = useQuery<number[]>({
    queryKey: ['/api/admin/attendance/reported-employees', currentMonth, currentYear],
    queryFn: async () => {
      const res = await apiRequest("GET", `/api/admin/attendance/reported-employees?month=${currentMonth}&year=${currentYear}`);
      const data = await res.json();
      console.log("DEBUG Admin List Fetched Reported:", data);
      return data;
    }
  });

  console.log("DEBUG Admin List Restriction:", {
    currentMonth,
    currentYear,
    isDayPast25,
    reportedCount: reportedEmployeeIds.length
  });

  // Get unique dealing assistants for filter
  const uniqueDealingAssistants = useMemo(() => {
    const assistants = employees
      .map(emp => emp.salary_asstt)
      .filter((value): value is string => !!value); // Filter out null/undefined/empty values

    return Array.from(new Set(assistants)).sort();
  }, [employees]);

  // Calculate filtered departments and dealing assistants based on current filters
  const { filteredDepartments, filteredDealingAssistants, filteredRegNos } = useMemo(() => {
    // Start with a filtered set of employees based on search term
    let result = [...employees];

    if (searchTerm) {
      const lowerSearchTerm = searchTerm.toLowerCase();
      result = result.filter(
        emp =>
          emp.epid?.toLowerCase().includes(lowerSearchTerm) ||
          emp.name?.toLowerCase().includes(lowerSearchTerm) ||
          emp.departmentName?.toLowerCase().includes(lowerSearchTerm) ||
          emp.designation?.toLowerCase().includes(lowerSearchTerm)
      );
    }

    // Apply department filter when calculating available dealing assistants and reg nos
    let departmentFilteredEmployees = result;
    if (departmentFilter.length > 0) {
      departmentFilteredEmployees = result.filter(
        emp => departmentFilter.includes(emp.departmentId?.toString() || "")
      );
    }

    // Apply dealing assistant filter when calculating available departments and reg nos
    let dealingAssistantFilteredEmployees = result;
    if (dealingAssistantFilter.length > 0) {
      dealingAssistantFilteredEmployees = result.filter(
        emp => dealingAssistantFilter.includes(emp.salary_asstt || "")
      );
    }

    // Apply reg no filter when calculating available departments and dealing assistants
    let regNoFilteredEmployees = result;
    if (regNoFilter.length > 0) {
      regNoFilteredEmployees = result.filter(
        emp => regNoFilter.includes(emp.salaryRegisterNo || "")
      );
    }

    // Get unique departments from filtered employees
    const availableDepartments = new Set<string>();
    const combinedFiltered = dealingAssistantFilter.length > 0 ? dealingAssistantFilteredEmployees :
      regNoFilter.length > 0 ? regNoFilteredEmployees : result;
    combinedFiltered.forEach(emp => {
      if (emp.departmentId) {
        availableDepartments.add(emp.departmentId.toString());
      }
    });

    // Get unique dealing assistants from filtered employees
    const filteredForAssistants = departmentFilter.length > 0 ? departmentFilteredEmployees :
      regNoFilter.length > 0 ? regNoFilteredEmployees : result;
    const assistants = filteredForAssistants
      .map(emp => emp.salary_asstt)
      .filter((value): value is string => !!value);
    const availableDealingAssistants = Array.from(new Set(assistants)).sort();

    // Get unique reg nos from filtered employees
    const filteredForRegNos = departmentFilter.length > 0 ? departmentFilteredEmployees :
      dealingAssistantFilter.length > 0 ? dealingAssistantFilteredEmployees : result;
    const regNos = filteredForRegNos
      .map(emp => emp.salaryRegisterNo)
      .filter((value): value is string => !!value);
    const availableRegNos = Array.from(new Set(regNos)).sort();

    return {
      filteredDepartments: departments.filter(dept =>
        (dealingAssistantFilter.length === 0 && regNoFilter.length === 0) ||
        availableDepartments.has(dept.id.toString())
      ),
      filteredDealingAssistants: availableDealingAssistants,
      filteredRegNos: availableRegNos
    };
  }, [employees, searchTerm, departmentFilter, dealingAssistantFilter, regNoFilter, departments]);

  // Handle sorting
  const handleSort = (key: SortKey) => {
    setSortConfig(current => ({
      key,
      direction: current.key === key && current.direction === "asc" ? "desc" : "asc"
    }));
  };

  // Filter and paginate employees
  const filteredEmployees = useMemo(() => {
    let result = [...employees];

    if (isAssistant && myDeptOnly) result = result.filter(emp => canTouchDept(myDeptIds, emp.departmentId));

    // Apply status filter (IGNORE if there is a search term)
    if (!searchTerm && statusFilter.length > 0) {
      result = result.filter(emp => {
        let empStatus = (emp.isActive || "active").toLowerCase();
        // Map 'disabled' backward compatibly to 'inactive'
        if (empStatus === "disabled") empStatus = "inactive";
        return statusFilter.includes(empStatus);
      });
    }

    // Apply search filter
    if (searchTerm) {
      const lowerSearchTerm = searchTerm.toLowerCase();
      result = result.filter(
        emp =>
          emp.epid?.toLowerCase().includes(lowerSearchTerm) ||
          emp.name?.toLowerCase().includes(lowerSearchTerm) ||
          emp.departmentName?.toLowerCase().includes(lowerSearchTerm) ||
          emp.designation?.toLowerCase().includes(lowerSearchTerm)
      );
    }

    // Apply department filter
    if (departmentFilter.length > 0) {
      result = result.filter(emp => departmentFilter.includes(emp.departmentId?.toString() || ""));
    }

    if (dealingAssistantFilter.length > 0) {
      result = result.filter(emp => dealingAssistantFilter.includes(emp.salary_asstt || ""));
    }

    // Apply reg no filter
    if (regNoFilter.length > 0) {
      result = result.filter(emp => regNoFilter.includes(emp.salaryRegisterNo || ""));
    }

    // Apply sorting
    if (sortConfig.key) {
      result.sort((a, b) => {
        let aValue: any = a[sortConfig.key as keyof Employee];
        let bValue: any = b[sortConfig.key as keyof Employee];

        // Handle null/undefined values
        if (aValue === null || aValue === undefined) return 1;
        if (bValue === null || bValue === undefined) return -1;

        // Convert to strings for comparison
        const aString = String(aValue).toLowerCase();
        const bString = String(bValue).toLowerCase();

        const comparison = aString < bString ? -1 : aString > bString ? 1 : 0;
        return sortConfig.direction === "asc" ? comparison : -comparison;
      });
    } else {
      // Default sorting: Pay Level (desc) -> Sort Order (asc) -> EPID (asc)
      result.sort((a, b) => {
        const payA = getPayLevelOrder(a.payLevel || "L-0");
        const payB = getPayLevelOrder(b.payLevel || "L-0");
        if (payA !== payB) return payB - payA; // Higher pay level first

        // Same pay level: use sortOrder (Custom manual sort)
        if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;

        // Fallback: EPID
        return (a.epid || "").localeCompare(b.epid || "");
      });
    }

    return result;
  }, [employees, searchTerm, departmentFilter, dealingAssistantFilter, regNoFilter, statusFilter, sortConfig, isAssistant, myDeptOnly, myDeptIds]);

  // Paginate filtered results
  const paginatedEmployees = useMemo(() => {
    const startIndex = (currentPage - 1) * pageSize;
    return filteredEmployees.slice(startIndex, startIndex + pageSize);
  }, [filteredEmployees, currentPage, pageSize]);

  // Calculate total pages
  const totalPages = Math.ceil(filteredEmployees.length / pageSize);

  useEffect(() => {
    if (selectedEmployee && departments.length > 0) {
      const initialDeptId = selectedEmployee.departmentId?.toString() || "";
      if (departments.some(dept => dept.id.toString() === initialDeptId)) {
        setSelectedDepartmentId(initialDeptId);
      } else {
        console.warn(`Employee's department ID (${initialDeptId}) not found in registered departments list. Resetting selection.`);
        setSelectedDepartmentId("");
      }
      // Set designation, salary register number, and salary assistant
      setSelectedDesignation(selectedEmployee.designation || "");
      setPayLevel(selectedEmployee.payLevel || "L-0");
      setSelectedSalaryRegisterNo(selectedEmployee.salaryRegisterNo || "");
      setSelectedSalaryAsstt(dealingAssistantAllowed(selectedEmployee.epid, selectedEmployee.salary_asstt) ? (selectedEmployee.salary_asstt || "") : "");
      const pv = payrollFromEmployee(selectedEmployee);
      setPayrollBase(payrollFromEmployee(selectedEmployee));
      if (!pv.wageCategory) pv.wageCategory = categoryFromDesignation(selectedEmployee.designation) ?? "";
      setPayroll(pv);
      setPayrollErrors({});
      setTypedAccount(String(selectedEmployee.bankAccount || ""));
    } else if (!selectedEmployee) {
      setTypedAccount("");
      setPayroll(EMPTY_PAYROLL);
      setPayrollBase(null);
      setPayrollErrors({});
      setSelectedDepartmentId("");
      setSelectedDesignation("");
      setPayLevel("L-0");
      setSelectedSalaryRegisterNo("");
      setSelectedSalaryAsstt("");
    }
  }, [selectedEmployee, departments]);



  useEffect(() => {
    if (selectedEmployee) {
      const existingUploads: UploadState = {};

      if (selectedEmployee.panCardUrl) {
        existingUploads.panCard = { file: null, preview: selectedEmployee.panCardUrl };
      }
      if (selectedEmployee.bankProofUrl) {
        existingUploads.bankProof = { file: null, preview: selectedEmployee.bankProofUrl };
      }
      if (selectedEmployee.aadharCardUrl) {
        existingUploads.aadharCard = { file: null, preview: selectedEmployee.aadharCardUrl };
      }
      if (selectedEmployee.officeMemoUrl) {
        existingUploads.officeMemo = { file: null, preview: selectedEmployee.officeMemoUrl };
      }
      if (selectedEmployee.joiningReportUrl) {
        existingUploads.joiningReport = { file: null, preview: selectedEmployee.joiningReportUrl };
      }
      if (selectedEmployee.termExtensionUrl) {
        existingUploads.termExtension = { file: null, preview: selectedEmployee.termExtensionUrl };
      }

      setUploads(existingUploads);
      setEpfLetterBlob(null);

      // Debug the department ID
    } else {
      setUploads({});
      setEpfLetterBlob(null);
    }
  }, [selectedEmployee, departments]);

  const uploadMutation = useMutation({
    mutationFn: async (file: File) => {
      const formData = new FormData();
      formData.append('file', file);
      const response = await fetch('/api/upload', {
        method: 'POST',
        body: formData
      });
      if (!response.ok) throw new Error('Upload failed');
      return response.json();
    }
  });

  const handleFileSelect = async (event: React.ChangeEvent<HTMLInputElement>, type: keyof UploadState) => {
    const file = event.target.files?.[0];
    if (!file) return;

    // Size validation - 200KB max per image
    const maxSizeKB = 200;
    if (file.size > maxSizeKB * 1024) {
      const currentSizeKB = Math.round(file.size / 1024);
      toast({
        variant: "destructive",
        title: "File too large",
        description: `Image must be under ${maxSizeKB}KB. Current size: ${currentSizeKB}KB. Please compress or resize the image.`
      });
      event.target.value = ''; // Clear the input
      return;
    }

    // Check if it's an image file
    if (!file.type.startsWith('image/')) {
      toast({
        variant: "destructive",
        title: "Invalid file type",
        description: "Only image files are allowed"
      });
      event.target.value = '';
      return;
    }

    try {
      // Compress image to WebP format
      const result = await compressImageToWebP(file, 800, 0.7);

      // Create a File object from the compressed blob
      const compressedFile = new File([result.blob], result.fileName, { type: 'image/webp' });


      setUploads(prev => ({
        ...prev,
        [type]: {
          file: compressedFile,
          preview: result.url
        }
      }));
    } catch (error) {
      console.error('Error compressing image:', error);
      toast({
        variant: "destructive",
        title: "Error",
        description: "Failed to process image. Please try again."
      });
      event.target.value = '';
    }
  };


  const handleRemoveFile = async (type: keyof UploadState) => {
    const upload = uploads[type];

    // If URL exists (meaning the file was uploaded previously), remove it from server
    if (upload?.preview && !upload.preview.startsWith('data:')) {
      try {

        const apiUrl = `/api/upload`;

        const response = await fetch(apiUrl, {
          method: 'DELETE',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json'
          },
          body: JSON.stringify({ imageUrl: upload.preview }),
        });


        // Log server response

        if (!response.ok) {
          const errorText = await response.text();
          console.error('Server error response:', errorText);
          throw new Error(`Server response: ${response.status} ${response.statusText}. ${errorText}`);
        }

        // Check response type
        const contentType = response.headers.get('content-type');
        if (contentType && contentType.includes('application/json')) {
          const result = await response.json();
          toast({
            title: "Success",
            description: "File removed successfully",
          });
        } else {
          toast({
            title: "Success",
            description: "File removed successfully",
          });
        }
      } catch (error) {
        console.error('Error removing file:', error);
        toast({
          variant: "destructive",
          title: "Error",
          description: error instanceof Error ? error.message : String(error)
        });
      }
    }

    // UI से फाइल रिमूव करें
    setUploads(prev => {
      const newUploads = { ...prev };
      delete newUploads[type];
      return newUploads;
    });
  };

  const saveMutation = useMutation({
    mutationFn: async (data: Partial<InsertEmployee>) => {
      // Ensure department ID is present
      const departmentId = selectedDepartmentId ? parseInt(selectedDepartmentId, 10) : NaN;

      if (isNaN(departmentId)) {
        throw new Error("Please select a department");
      }

      // Create a FormData instance for file uploads
      const formData = new FormData();

      // Explicitly add department ID from state
      formData.append('departmentId', departmentId.toString());

      // Add files from uploads to FormData
      for (const [key, upload] of Object.entries(uploads)) {
        if (upload?.file) {
          // Use the appropriate field name for the server endpoint
          const fieldName = key === 'panCard' ? 'panCardDoc' :
            key === 'bankProof' ? 'bankAccountDoc' :
              key === 'aadharCard' ? 'aadharCardDoc' :
                key === 'officeMemo' ? 'officeMemoDoc' :
                  key === 'joiningReport' ? 'joiningReportDoc' :
                    key === 'termExtension' ? 'termExtensionDoc' : key;

          formData.append(fieldName, upload.file);
        }
      }

      // Add other employee data to FormData
      Object.entries(data).forEach(([key, value]) => {
        if (value !== null && value !== undefined && key !== 'departmentId') { // Skip departmentId as we already added it
          formData.append(key, String(value));
        }
      });

      // Use existing URLs if files weren't changed
      for (const [key, upload] of Object.entries(uploads)) {
        if (!upload?.file && upload?.preview && !upload.preview.startsWith('data:')) {
          const urlKey = key + 'Url';
          formData.append(urlKey, upload.preview);
        }
      }


      if (selectedEmployee) {
        await apiRequest('PATCH', `/api/employees/${selectedEmployee.id}`, formData, false);
      } else {
        await apiRequest('POST', '/api/admin/employees', formData, false);
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/admin/employees'] });
      setIsDialogOpen(false);
      setSelectedEmployee(null);
      setUploads({});
      toast({
        title: "Success",
        description: `Employee ${selectedEmployee ? 'updated' : 'created'} successfully`
      });
    },
    onError: (error) => {
      console.error("Error in saveMutation:", error);
      toast({
        variant: "destructive",
        title: "Error",
        description: error instanceof Error ? error.message : "Failed to save employee data"
      });
    }
  });

  const handleDelete = (employee: Employee) => {
    if (confirm('Are you sure you want to delete this employee?')) {
      deleteMutation.mutate(employee.id);
    }
  };

  const handleLogout = () => {
    // Clear admin data from localStorage
    serverLogout("admin");
    localStorage.removeItem("admin");
    localStorage.removeItem("adminType");
    localStorage.removeItem("adminEmail");
    localStorage.removeItem("adminUsername");
    localStorage.removeItem("adminSessionToken");
    setLocation('/admin/login');
  };

  const handleBackToDashboard = () => {
    setLocation('/admin/dashboard');
  };

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const formData = new FormData(e.currentTarget);

    // Create data object from form entries, excluding file inputs
    const data: Record<string, any> = {};
    const formDataEntries: [string, FormDataEntryValue][] = Array.from(formData.entries());
    for (const [key, value] of formDataEntries) {
      if (!['panCard', 'bankProof', 'aadharCard', 'officeMemo', 'joiningReport', 'termExtension'].includes(key)) {
        data[key] = value;
      }
    }

    // Handle isActive checkbox explicitly (since disabled inputs aren't in FormData)
    const isActiveInput = (document.getElementById('isActive') as HTMLInputElement);
    const isActiveCheckbox = isActiveInput ? isActiveInput.checked : false;
    data.isActive = isActiveCheckbox ? 'active' : 'inactive';

    // Explicitly get the aadharCard value and ensure it's included
    const aadharInputValue = (document.getElementById('aadharCard') as HTMLInputElement)?.value || '';
    data.aadharCard = aadharInputValue;

    // Log the form data for debugging

    // Use the selectedDepartmentId from state instead of form data
    const departmentId = selectedDepartmentId ? parseInt(selectedDepartmentId, 10) : NaN;
    data.departmentId = departmentId;

    if (isNaN(departmentId)) {
      toast({
        variant: "destructive",
        title: "Error",
        description: "Please select a department"
      });
      return;
    }

    if (!autoEpid && !isValidEpid(kindEpid)) {
      toast({ variant: "destructive", title: "Error", description: EPID_FORMAT_MESSAGE });
      return;
    }
    if (!employmentStatus || !statusesForEpid(kindEpid).includes(employmentStatus)) {
      toast({ variant: "destructive", title: "Error", description: "Please select a valid Employment Status for this EPID" });
      return;
    }
    if (isLetterEpid(kindEpid) && !String(data.termExpiry ?? "").trim()) {
      toast({ variant: "destructive", title: "Error", description: "Term Expiry date is required" });
      return;
    }

    if (!selectedSalaryAsstt) {
      toast({
        variant: "destructive",
        title: "Error",
        description: "Please select a salary assistant"
      });
      return;
    }

    // Wages payroll fields: letter EPIDs only
    if (isLetterEpid(kindEpid)) {
      const pe = validatePayroll(payroll);
      setPayrollErrors(pe);
      if (Object.keys(pe).length > 0) {
        toast({ variant: "destructive", title: "Error", description: Object.values(pe)[0] as string });
        return;
      }
      const pp: Record<string, any> = payrollPayload(payroll);
      if (selectedEmployee && payrollBase) {
        const base: Record<string, any> = payrollPayload(payrollBase);
        for (const k of Object.keys(pp)) if (pp[k] === base[k]) delete pp[k];
      }
      Object.assign(data, pp);
    }

    // Create a new FormData for the API request
    const apiFormData = new FormData();

    // Add all form fields to the API FormData
    Object.entries(data).forEach(([key, value]) => {
      if (value !== null && value !== undefined) {
        apiFormData.append(key, String(value));
      }
    });

    // Add files from uploads to FormData with proper field names
    for (const [key, upload] of Object.entries(uploads)) {
      if (upload?.file) {
        // Map UI field names to API field names
        const fieldName = key === 'panCard' ? 'panCardDoc' :
          key === 'bankProof' ? 'bankAccountDoc' :
            key === 'aadharCard' ? 'aadharCardDoc' :
              key === 'officeMemo' ? 'officeMemoDoc' :
                key === 'joiningReport' ? 'joiningReportDoc' :
                  key === 'termExtension' ? 'termExtensionDoc' : key;

        apiFormData.append(fieldName, upload.file);
      } else if (upload?.preview && !upload.preview.startsWith('data:')) {
        // Preserve existing URLs for files that weren't changed
        const urlKey = key + 'Url';
        apiFormData.append(urlKey, upload.preview);
      }
    }


    let newEpid = "";
    try {
      if (selectedEmployee) {
        await apiRequest('PATCH', `/api/employees/${selectedEmployee.id}`, apiFormData, false);
      } else {
        const res = await apiRequest('POST', '/api/admin/employees', apiFormData, false);
        const created = await res.json().catch(() => null);
        newEpid = created?.epid ?? "";
        if (epfLetterBlob && created?.id) {
          try {
            await uploadEpfLetter(created.id, epfLetterBlob);
          } catch {
            toast({ variant: "destructive", title: "EPF letter not uploaded", description: "The employee was created. Open Edit to upload the EPF letter again." });
          }
        }
        setEpfLetterBlob(null);
      }

      queryClient.invalidateQueries({ queryKey: ['/api/admin/employees'] });
      setIsDialogOpen(false);
      setSelectedEmployee(null);
      setUploads({});
      toast({
        title: "Success",
        description: selectedEmployee ? "Employee updated successfully" : `Employee created successfully${newEpid ? ` with EPID ${newEpid}` : ""}`
      });
    } catch (error) {
      console.error("Error saving employee:", error);
      toast({
        variant: "destructive",
        title: "Error",
        description: error instanceof Error ? error.message : "Failed to save employee data. Please check the form and try again."
      });
    }
  };

  const renderUploadPreview = (type: keyof UploadState, label: string) => {
    const upload = uploads[type];
    const isPDF = upload?.preview?.toLowerCase().endsWith('.pdf');

    return (
      <div className="space-y-2">
        <Label htmlFor={type}>{label}</Label>
        <div className="flex items-center gap-4">
          <div className="relative w-32 h-32 border rounded-lg overflow-hidden bg-slate-50">
            {upload ? (
              <>
                {isPDF ? (
                  <div className="w-full h-full flex items-center justify-center bg-slate-100">
                    <a
                      href={upload.preview}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex flex-col items-center justify-center text-primary hover:text-primary/80"
                    >
                      <svg xmlns="http://www.w3.org/2000/svg" className="w-8 h-8 mb-1" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                        <polyline points="14 2 14 8 20 8" />
                        <line x1="12" y1="18" x2="12" y2="12" />
                        <line x1="9" y1="15" x2="15" y2="15" />
                      </svg>
                      <span className="text-xs">View PDF</span>
                    </a>
                  </div>
                ) : (
                  <img
                    src={upload.preview}
                    alt={`${label} preview`}
                    className="w-full h-full object-cover"
                    onError={(e) => {
                      const target = e.target as HTMLImageElement;
                      target.src = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';
                      target.style.padding = '2rem';
                    }}
                  />
                )}
                <button
                  type="button"
                  onClick={() => handleRemoveFile(type)}
                  className="absolute top-1 right-1 p-1 bg-white rounded-full shadow-sm hover:bg-slate-100"
                >
                  <X className="w-4 h-4" />
                </button>
              </>
            ) : (
              <div className="w-full h-full flex items-center justify-center">
                <Upload className="w-8 h-8 text-slate-400" />
              </div>
            )}
          </div>
          <div className="flex-1">
            <Input
              id={type}
              name={type}
              type="file"
              accept="image/*,.pdf"
              onChange={(e) => handleFileSelect(e, type)}
              className="bg-white dark:bg-slate-800"
            />
          </div>
        </div>
      </div>
    );
  };

  const deleteMutation = useMutation({
    mutationFn: async (id: number) => {
      await apiRequest('DELETE', `/api/employees/${id}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/admin/employees'] });
      toast({
        title: "Success",
        description: "Employee deleted successfully"
      });
    },
    onError: (error: any) => {
      // e.g. 409: the employee has attendance / payroll records → disable instead
      const raw = String(error?.message || "");
      let message = raw.replace(/^\d{3}:\s*/, "");
      try { message = JSON.parse(message).message || message; } catch { /* plain text */ }
      toast({ variant: "destructive", title: "Employee not deleted", description: message || "Failed to delete employee" });
    }
  });

  const reorderMutation = useMutation({
    mutationFn: async (updates: { id: number; sortOrder: number }[]) => {
      await apiRequest('PATCH', '/api/admin/employees/reorder', { updates });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/admin/employees'] });
      // Don't show toast for reorder to keep it snappy, or show a subtle one
    },
    onError: (error) => {
      toast({ variant: "destructive", title: "Error", description: "Failed to reorder employees" });
    }
  });

  const toggleStatusMutation = useMutation({
    mutationFn: async ({ id, isActive }: { id: number; isActive: string }) => {
      await apiRequest('PATCH', `/api/employees/${id}`, { isActive });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/admin/employees'] });
      toast({
        title: "Success",
        description: "Employee status updated successfully"
      });
    },
    onError: (error) => {
      toast({
        variant: "destructive",
        title: "Error",
        description: "Failed to update employee status"
      });
    }
  });

  const handleMove = (index: number, direction: 'up' | 'down') => {
    // If there is an active text filter or non-default sort, warn user or disable
    if (sortConfig.key) return; // Only allow reorder on default sort

    const absoluteIndex = (currentPage - 1) * pageSize + index;
    const targetIndex = direction === 'up' ? absoluteIndex - 1 : absoluteIndex + 1;

    if (targetIndex < 0 || targetIndex >= filteredEmployees.length) return;

    const currentEmp = filteredEmployees[absoluteIndex];
    const targetEmp = filteredEmployees[targetIndex];

    // Verify they belong to same Pay Level and Department
    // Note: Reordering usually only makes sense within the same visual group.
    // We enforce same Pay Level. Department check is optional but recommended if list is mixed.
    if (currentEmp.payLevel !== targetEmp.payLevel) return;

    // Calculate new sort orders
    // If they have same sortOrder (e.g. both 0), we need to split them
    let newCurrentOrder = targetEmp.sortOrder;
    let newTargetOrder = currentEmp.sortOrder;

    if (currentEmp.sortOrder === targetEmp.sortOrder) {
      // If equal, we need to artificially create a gap.
      // Since list is currently sorted by EPID (fallback),
      // If moving UP, we want current < target.
      // Assign current = 0, target = 1?
      // But what about others?
      // Safer way: Swap their values if distinct. If equal, try to infer.
      // Actually, if they are equal, the ONE appearing first (targetEmp if direction is up)
      // is visually 'before'. We want to swap that.
      // So we set currentEmp.sortOrder to something 'lower' than targetEmp?

      // Let's rely on simple swapping if values exist, or assigning based on index if 0.
      // But assigning based on index is risky.

      // Simple logic:
      // If direction is UP, we want current < target.
      // If they are equal, set current = target - 1. But updates must serve both.

      // Since we are likely dealing with 0s mostly:
      // Set currentEmp.sortOrder = -1 (if 0) or swap.
      // This is tricky without reindexing everyone.

      // ALTERNATIVE: Just swap their current visual indices mapping? No, backend needs numbers.

      // Let's use a simple swap-and-increment strategy:
      // Always send updates for BOTH.
      // If equal, set current = 0, target = 1 (if moving down) or current=0, target=1 (if moving up? wait)

      // If I move UP: I want Current to be BEFORE Target.
      // So Current.SortOrder < Target.SortOrder.
      // If they were equal 0: Set Current = 0, Target = 1.
      // (Wait, if they were equal, and sorted by EPID, and I move Up... wait, if sorted by EPID, 
      // the one above has smaller EPID? OR larger?
      // Default sort: PayLevel(desc) -> SortOrder(asc) -> EPID(asc).
      // If I am below (index 1) and want to move up (index 0).
      // Means my EPID > Target EPID.
      // I want to override this. So I need SortOrder < Target SortOrder.
      // If Target is 0, I need -1.

      newCurrentOrder = targetEmp.sortOrder - 1;
      newTargetOrder = targetEmp.sortOrder; // Keep target same, move current down? No.

      // To avoid negative numbers indefinitely (though integer allows it), 
      // maybe we swap and add delta?

      // Let's try:
      // Update both to be distinct.
      // current: targetEmp.sortOrder
      // target: currentEmp.sortOrder
      // IF equal:
      //   UP: current = target - 1, target = target.
      //   DOWN: current = target + 1, target = target.
    }

    // Refined Logic for UP/DOWN with equal/unequal values:
    const updates = [];

    if (currentEmp.sortOrder === targetEmp.sortOrder) {
      if (direction === 'up') {
        // Want current < target
        newCurrentOrder = targetEmp.sortOrder - 1;
        newTargetOrder = targetEmp.sortOrder;
      } else {
        // Want current > target
        newCurrentOrder = targetEmp.sortOrder + 1;
        newTargetOrder = targetEmp.sortOrder;
      }
    } else {
      // Just swap logic? 
      // If values are 1 and 2. Swap -> 2 and 1. Correct.
      newCurrentOrder = targetEmp.sortOrder;
      newTargetOrder = currentEmp.sortOrder;
    }

    updates.push({ id: currentEmp.id, sortOrder: newCurrentOrder });
    updates.push({ id: targetEmp.id, sortOrder: newTargetOrder });

    reorderMutation.mutate(updates);
  };

  // Function to handle page change
  const handlePageChange = (newPage: number) => {
    if (newPage >= 1 && newPage <= totalPages) {
      setCurrentPage(newPage);
    }
  };


  const handleDownloadExcel = () => {
    try {
      // Create a workbook
      const wb = XLSX.utils.book_new();

      // Section views (letter-EPID fund staff): every field of the record
      if (section !== "salary") {
        const yn = (v: any) => (v === true || v === "true" ? "Yes" : v === false || v === "false" ? "No" : "");
        const CAT: Record<string, string> = { clerical_skilled: "Clerical/Skilled", semi_skilled: "Semi-skilled", unskilled: "Unskilled" };
        const rows = filteredEmployees.map((emp: any) => {
          const d: Record<string, any> = {
            'EPID': emp.epid || '', 'Name': emp.name || '', "Father's Name": emp.fatherName || '',
            'Department': emp.departmentName || '', 'Designation': emp.designation || '',
            'Dealing Assistant': emp.salary_asstt || '', 'Employment Status': emp.employmentStatus || '',
            'Active': emp.isActive === 'inactive' ? 'Disabled' : 'Active',
            'Joining Date': emp.joiningDate || '', 'Term Expiry': emp.termExpiry || '',
            'Wage Category': CAT[emp.wageCategory] || emp.wageCategory || '',
            'Monthly Fixed Wages': emp.wageMonthlyFixed ? Number(emp.wageMonthlyFixed) : '',
            'Payment Code': emp.fundCode || '',
          };
          if (exportBank) d['Bank Account'] = emp.bankAccount || '';
          Object.assign(d, { 'Bank Name': emp.bankName || '', 'Bank Branch': emp.bankBranch || '', 'IFSC': emp.ifsc || '',
            'EPF': yn(emp.epfApplicable), 'UAN': emp.uanNo || '', 'ESI': yn(emp.esiApplicable), 'ESI No.': emp.esiNo || '',
            'ESI Covered': yn(emp.esiCovered), 'MAS': yn(emp.masApplicable) });
          if (exportPan) d['PAN Number'] = emp.panNumber || '';
          if (exportAadhar) d['Aadhaar Number'] = emp.aadharCard || '';
          Object.assign(d, { 'Mobile No.': emp.mobileNo || '', 'E-mail': emp.personalEmail || '', 'Address': emp.address || '',
            'Disable Reason': emp.disableReason || '', 'Disabled w.e.f.': emp.disableWefDate || '', 'Remarks': emp.remarks || '' });
          return d;
        });
        const ws = XLSX.utils.json_to_sheet(rows);
        ws['!cols'] = Object.keys(rows[0] || {}).map((k) => ({ wch: /Name|Department|Designation|Address|Remarks/.test(k) ? 30 : 16 }));
        XLSX.utils.book_append_sheet(wb, ws, "Employees");
        XLSX.writeFile(wb, `fund-staff-${section}.xlsx`);
        toast({ title: "Success", description: `Downloaded ${filteredEmployees.length} employee records` });
        return;
      }

      // Format employee data for Excel
      const employeeData = filteredEmployees.map(emp => {
        const data: Record<string, any> = {
          'EPID': emp.epid || '',
          'Name': emp.name || '',
          'Department': emp.departmentName || '',
          'Designation': emp.designation || '',
          'Dealing Assistant': emp.salary_asstt || '',
          'Reg.No.': emp.salaryRegisterNo || '',
          'Status': emp.employmentStatus || '',
          'Joining Date': emp.joiningDate || '',
          'Office Memo No': emp.officeMemoNo || ''
        };

        if (exportBank) data['Bank Account'] = emp.bankAccount || '';
        if (exportPan) data['PAN Number'] = emp.panNumber || '';
        if (exportAadhar) data['Aadhar Number'] = emp.aadharCard || '';

        return data;
      });

      // Convert to worksheet
      const ws = XLSX.utils.json_to_sheet(employeeData);

      // Set column widths
      const colWidths = [
        { wch: 10 }, // EPID
        { wch: 25 }, // Name
        { wch: 30 }, // Department 
        { wch: 25 }, // Designation
        { wch: 25 }, // Dealing Assistant
        { wch: 15 }, // Reg.No.
        { wch: 15 }, // Status
        { wch: 15 }, // Joining Date
        { wch: 20 }  // Office Memo No
      ];

      if (exportBank) colWidths.push({ wch: 20 }); // Bank Account
      if (exportPan) colWidths.push({ wch: 15 }); // PAN Number
      if (exportAadhar) colWidths.push({ wch: 15 }); // Aadhar Number
      ws['!cols'] = colWidths;

      // Add the worksheet to the workbook
      XLSX.utils.book_append_sheet(wb, ws, "Employees");

      // Generate Excel file and download
      XLSX.writeFile(wb, "employees.xlsx");

      toast({
        title: "Success",
        description: `Downloaded ${filteredEmployees.length} employee records`
      });
    } catch (error) {
      console.error("Error generating Excel:", error);
      toast({
        variant: "destructive",
        title: "Error",
        description: "Failed to generate Excel file"
      });
    }
  };

  // Ensure filter values remain valid when options change
  useEffect(() => {
    // not before the lists are loaded (a department filter from a link would be dropped)
    if (isDepartmentsLoading || isEmployeesLoading) return;
    // Check if selected department is still in filtered options
    if (departmentFilter.length > 0) {
      const validDepartmentIds = filteredDepartments.map(dept => dept.id.toString());
      const invalidDepartments = departmentFilter.filter(id => !validDepartmentIds.includes(id));
      if (invalidDepartments.length > 0) {
        setDepartmentFilter(departmentFilter.filter(id => !invalidDepartments.includes(id)));
      }
    }

    // Check if selected dealing assistant is still in filtered options
    if (dealingAssistantFilter.length > 0) {
      const invalidAssistants = dealingAssistantFilter.filter(
        assistant => !filteredDealingAssistants.includes(assistant)
      );
      if (invalidAssistants.length > 0) {
        setDealingAssistantFilter(dealingAssistantFilter.filter(
          assistant => !invalidAssistants.includes(assistant)
        ));
      }
    }

    // Check if selected reg no is still in filtered options
    if (regNoFilter.length > 0) {
      const invalidRegNos = regNoFilter.filter(
        regNo => !filteredRegNos.includes(regNo)
      );
      if (invalidRegNos.length > 0) {
        setRegNoFilter(regNoFilter.filter(
          regNo => !invalidRegNos.includes(regNo)
        ));
      }
    }
  }, [filteredDepartments, filteredDealingAssistants, filteredRegNos, departmentFilter, dealingAssistantFilter, regNoFilter, isDepartmentsLoading, isEmployeesLoading]);

  return (
    <div className="min-h-screen flex flex-col">
      <AdminHeader />
      <div className="flex-1 container mx-auto py-6">
        <Card>
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
            <CardTitle>Employee Management</CardTitle>
            <div className="flex flex-wrap items-center gap-2 sm:gap-4">
              {canImportFund && (
                <>
                  <Button variant="outline" onClick={() => setIsImportOpen(true)}>
                    <Upload className="w-4 h-4 mr-2" />
                    Import Employees
                  </Button>
                  <FundEmployeeImportDialog open={isImportOpen} onOpenChange={setIsImportOpen} section={section} />
                </>
              )}
              {(() => {
                const adminData = JSON.parse(localStorage.getItem("admin") || "{}");
                if (adminData.userCode === 'VEW' || adminData.email === 'qasim@amu.ac.in') return null;
                return (
                  <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
                    <DialogTrigger asChild>
                      <Button
                        className="bg-gradient-to-r from-primary to-primary/90 hover:to-primary"
                        onClick={() => {
                          setSelectedEmployee(null);
                          setEmploymentStatus(isSectionLogin() ? "" : "Permanent");
                          setSelectedDepartmentId("");
                          setSelectedDesignation("");
                          setSelectedSalaryRegisterNo("");
                          setSelectedSalaryAsstt("");
                          setSelectedSalaryAsstt("");
                          setUploads({});
                          setWatchedEpid("");
                          setDuplicateEmployee(null);
                        }}
                      >
                        <Plus className="w-4 h-4 mr-2" />
                        Add Employee
                      </Button>
                    </DialogTrigger>
                    <DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto px-4">
                      <DialogHeader>
                        <DialogTitle className="text-xl font-semibold">
                          {selectedEmployee ? 'Edit Employee' : 'Add New Employee'}
                        </DialogTitle>
                      </DialogHeader>
                      <form onSubmit={handleSubmit} className="space-y-6">
                        <div className="space-y-8">
                          <div className="bg-slate-50 dark:bg-slate-900 p-4 rounded-lg">
                            <h3 className="text-lg font-semibold mb-6 text-primary">Basic Information</h3>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                              <div>
                                <Label htmlFor="epid">EPID {selectedEmployee?.epid && <span className="text-xs text-muted-foreground ml-2">(Cannot be changed)</span>}</Label>
                                <Input
                                  id="epid"
                                  name="epid"
                                  defaultValue={selectedEmployee?.epid}
                                  className={`bg-white dark:bg-slate-800 ${selectedEmployee?.epid ? 'opacity-70 cursor-not-allowed' : ''}`}
                                  required={!isSectionLogin()}
                                  maxLength={5}
                                  disabled={!!selectedEmployee?.epid}
                                  placeholder={isSectionLogin() ? `Leave blank for the next ${ownEpidLetter} number` : "5 digits or 1 letter + 4 digits"}
                                  onChange={(e) => {
                                    // 5 digits, or 1 letter followed by 4 digits
                                    let value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
                                    value = (/^[A-Z]/.test(value) ? value[0] + value.slice(1).replace(/\D/g, '') : value.replace(/\D/g, '')).slice(0, 5);
                                    e.target.value = value;
                                    // Kind changed: drop a status / dealing assistant that no longer fits
                                    if (!selectedEmployee?.epid) {
                                      const kv = value || ownEpidLetter;
                                      if (!statusesForEpid(kv).includes(employmentStatus)) {
                                        setEmploymentStatus(isLetterEpid(kv) ? "" : "Permanent");
                                      }
                                      if (!dealingAssistantAllowed(kv, selectedSalaryAsstt)) setSelectedSalaryAsstt("");
                                    }
                                    setWatchedEpid(value);
                                  }}
                                />
                                {autoEpid && (
                                  <p className="mt-1 text-xs text-muted-foreground">Left blank: the next free {ownEpidLetter} number (e.g. {ownEpidLetter}0124) is given when you save.</p>
                                )}
                                {duplicateEmployee && (
                                  <div className="mt-2 p-3 bg-amber-50 border border-amber-200 rounded-md text-sm text-amber-800 animate-in fade-in slide-in-from-top-1">
                                    <div className="font-semibold flex items-center gap-2">
                                      <AlertCircle className="h-4 w-4" />
                                      Employee Already Exists
                                    </div>
                                    <div className="mt-2 text-xs space-y-1 pl-6">
                                      <p>Name: <span className="font-medium">{duplicateEmployee.name}</span></p>
                                      <p>Department: <span className="font-medium">{duplicateEmployee.departmentName}</span></p>
                                    </div>
                                  </div>
                                )}
                              </div>
                              <div>
                                <Label htmlFor="name">Name</Label>
                                <Input
                                  id="name"
                                  name="name"
                                  defaultValue={selectedEmployee?.name}
                                  className="bg-white dark:bg-slate-800"
                                  required
                                />
                              </div>
                              <div>
                                <Label htmlFor="designation">Designation</Label>
                                <SearchableSelect
                                  options={designationOptions}
                                  value={selectedDesignation}
                                  onValueChange={setSelectedDesignation}
                                  placeholder="Select designation..."
                                  searchPlaceholder="Search designation..."
                                  emptyMessage="No designation found."
                                  className="bg-white dark:bg-slate-800"
                                />
                                <input type="hidden" name="designation" value={selectedDesignation} />
                              </div>
                              <div>
                                <Label htmlFor="payLevel">Pay Level</Label>
                                <Select
                                  value={payLevel}
                                  onValueChange={setPayLevel}
                                >
                                  <SelectTrigger className="bg-white dark:bg-slate-800">
                                    <SelectValue placeholder="Select pay level" />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {PAY_LEVELS.map((level) => (
                                      <SelectItem key={level} value={level}>
                                        {level}
                                      </SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                                <input type="hidden" name="payLevel" value={payLevel} />
                              </div>
                              <div>
                                <Label htmlFor="employmentStatus">Employment Status</Label>
                                <Select
                                  name="employmentStatus"
                                  value={employmentStatus}
                                  onValueChange={setEmploymentStatus}
                                >
                                  <SelectTrigger className="bg-white dark:bg-slate-800">
                                    <SelectValue placeholder="Select status" />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {statusOptions.map((status) => (
                                      <SelectItem key={status} value={status}>
                                        {status}
                                      </SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              </div>
                              <div className="flex items-center space-x-2">
                                <input
                                  type="checkbox"
                                  id="isActive"
                                  name="isActive"
                                  defaultChecked={(selectedEmployee?.isActive || "active").toLowerCase() === "active" || !selectedEmployee}
                                  className="h-4 w-4 text-primary focus:ring-primary border-gray-300 rounded disabled:opacity-50 disabled:cursor-not-allowed"
                                  disabled={(() => {
                                    const isReported = selectedEmployee && reportedEmployeeIds ? reportedEmployeeIds.some(id => Number(id) === selectedEmployee.id) : false;
                                    // Restriction: Cannot disable if reported AND date <= 25
                                    return (selectedEmployee?.isActive || "active").toLowerCase() === "active" && isReported && !isDayPast25;
                                  })()}
                                />
                                <Label
                                  htmlFor="isActive"
                                  className={`text-sm font-medium ${(() => {
                                    const isReported = selectedEmployee && reportedEmployeeIds ? reportedEmployeeIds.some(id => Number(id) === selectedEmployee.id) : false;
                                    return (selectedEmployee?.isActive || "active").toLowerCase() === "active" && isReported && !isDayPast25 ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer';
                                  })()}`}
                                  onClick={(e) => {
                                    const isReported = selectedEmployee && reportedEmployeeIds ? reportedEmployeeIds.some(id => Number(id) === selectedEmployee.id) : false;
                                    if ((selectedEmployee?.isActive || "active").toLowerCase() === "active" && isReported && !isDayPast25) {
                                      e.preventDefault();
                                      toast({
                                        variant: "destructive",
                                        title: "Cannot Disable Employee",
                                        description: "Admins can only disable reported employees after the 25th of the month."
                                      });
                                    }
                                  }}
                                >
                                  Employee is Active
                                </Label>
                              </div>
                              {showsTermExpiry(kindEpid, employmentStatus) && (
                                <div>
                                  <Label htmlFor="termExpiry">Term Expiry Date{isLetterEpid(kindEpid) && <span className="text-red-500"> *</span>}</Label>
                                  <Input
                                    id="termExpiry"
                                    name="termExpiry"
                                    type="date"
                                    defaultValue={selectedEmployee?.termExpiry || ""}
                                    className="bg-white dark:bg-slate-800"
                                    required
                                  />
                                </div>
                              )}
                            </div>
                          </div>

                          {isLetterEpid(kindEpid) && (
                            <WagePayrollFields
                              value={payroll}
                              onChange={(patch) => setPayroll((p) => ({ ...p, ...patch }))}
                              errors={payrollErrors}
                              designation={selectedDesignation}
                              departmentId={selectedDepartmentId}
                              // this form's department list uses department-list ids
                              fundsUrl={selectedDepartmentId ? `/api/admin/payroll/funds-of-department-name/${selectedDepartmentId}` : null}
                              bankAccountSlot={showBank ? <>{bankAccountInput}{renderUploadPreview('bankProof', 'Bank Account Proof (optional)')}</> : undefined}
                              epfLetterSlot={selectedEmployee
                                ? <EpfLetterUpload key={selectedEmployee.id} employeeId={selectedEmployee.id} url={(selectedEmployee as any).epfLetterUrl} uploadedAt={(selectedEmployee as any).epfLetterAt} isAdmin />
                                : <EpfLetterUpload isAdmin pending={epfLetterBlob} onPendingChange={setEpfLetterBlob} />}
                            />
                          )}

                          {(showPan || (showBank && !isLetterEpid(kindEpid)) || showAadhar || showCategory) && (
                            <div className="bg-slate-50 dark:bg-slate-900 p-4 rounded-lg">
                              <h3 className="text-lg font-semibold mb-6 text-primary">Identification Details</h3>
                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                                {showPan && (
                                  <div>
                                    <Label htmlFor="panNumber">PAN Number</Label>
                                    <Input
                                      id="panNumber"
                                      name="panNumber"
                                      defaultValue={selectedEmployee?.panNumber}
                                      className="bg-white dark:bg-slate-800"
                                    />
                                  </div>
                                )}
                                {/* Regular staff: all bank details together (wage staff have them under Wages payroll) */}
                                {showBank && !isLetterEpid(kindEpid) && <>{bankAccountInput}{renderUploadPreview('bankProof', 'Bank Account Proof (optional)')}</>}
                                {showBank && !isLetterEpid(kindEpid) && (
                                  <div>
                                    <Label htmlFor="bankName">Bank Name <span className="text-xs text-muted-foreground">(optional)</span></Label>
                                    <Input
                                      id="bankName"
                                      name="bankName"
                                      defaultValue={selectedEmployee?.bankName || ""}
                                      className="bg-white dark:bg-slate-800"
                                    />
                                  </div>
                                )}
                                {showBank && !isLetterEpid(kindEpid) && (
                                  <div>
                                    <Label htmlFor="ifsc">IFSC <span className="text-xs text-muted-foreground">(optional)</span></Label>
                                    <Input
                                      id="ifsc"
                                      name="ifsc"
                                      maxLength={11}
                                      defaultValue={selectedEmployee?.ifsc || ""}
                                      className="bg-white dark:bg-slate-800 uppercase"
                                    />
                                  </div>
                                )}
                                {showAadhar && (
                                  <div>
                                    <Label htmlFor="aadharCard">Adhar Number</Label>
                                    <Input
                                      id="aadharCard"
                                      name="aadharCard"
                                      defaultValue={selectedEmployee?.aadharCard || ""}
                                      className="bg-white dark:bg-slate-800"
                                      onChange={(e) => console.log("Aadhar input changed:", e.target.value)}
                                    />
                                  </div>
                                )}
                                {showCategory && (
                                  <div>
                                    <Label htmlFor="employeeCategory">Employee Category <span className="text-xs text-muted-foreground">(optional)</span></Label>
                                    <select
                                      id="employeeCategory"
                                      name="employeeCategory"
                                      defaultValue={selectedEmployee?.employeeCategory || ""}
                                      className="flex h-10 w-full rounded-md border border-input bg-white dark:bg-slate-800 px-3 py-2 text-sm"
                                    >
                                      <option value="">Not set</option>
                                      <option value="Teaching">Teaching</option>
                                      <option value="Non-Teaching">Non-Teaching</option>
                                    </select>
                                  </div>
                                )}
                              </div>
                            </div>
                          )}

                          <div className="bg-slate-50 dark:bg-slate-900 p-4 rounded-lg">
                            <h3 className="text-lg font-semibold mb-6 text-primary">Office Details</h3>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                              <div>
                                <Label htmlFor="officeMemoNo">Office Memo No.</Label>
                                <Input
                                  id="officeMemoNo"
                                  name="officeMemoNo"
                                  defaultValue={selectedEmployee?.officeMemoNo}
                                  className="bg-white dark:bg-slate-800"
                                  required
                                />
                              </div>
                              <div>
                                <Label htmlFor="joiningDate">Joining Date</Label>
                                <Input
                                  id="joiningDate"
                                  name="joiningDate"
                                  type="date"
                                  defaultValue={selectedEmployee?.joiningDate}
                                  className="bg-white dark:bg-slate-800"
                                  required
                                />
                              </div>
                              <div>
                                <Label htmlFor="joiningShift">Joining Shift</Label>
                                <Select
                                  name="joiningShift"
                                  defaultValue={selectedEmployee?.joiningShift || "FN"}
                                >
                                  <SelectTrigger className="bg-white dark:bg-slate-800">
                                    <SelectValue placeholder="Select shift" />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value="FN">FN</SelectItem>
                                    <SelectItem value="AN">AN</SelectItem>
                                  </SelectContent>
                                </Select>
                              </div>
                              {isLetterEpid(kindEpid) ? (
                                // Not used for wage / fund staff: hidden, any existing value is kept
                                <input type="hidden" name="salaryRegisterNo" value={selectedSalaryRegisterNo} />
                              ) : (
                              <div>
                                <Label htmlFor="salaryRegisterNo">Salary Register No.</Label>
                                <SearchableSelect
                                  options={registerNoOptions}
                                  value={selectedSalaryRegisterNo}
                                  onValueChange={setSelectedSalaryRegisterNo}
                                  placeholder="Select register no..."
                                  searchPlaceholder="Search register no..."
                                  emptyMessage="No register number found."
                                  className="bg-white dark:bg-slate-800"
                                />
                                <input type="hidden" name="salaryRegisterNo" value={selectedSalaryRegisterNo} />
                              </div>
                              )}

                              <div>
                                <Label htmlFor="salary_asstt">Salary Assistant <span className="text-red-500">*</span></Label>
                                <SearchableSelect
                                  options={assistantOptions}
                                  value={selectedSalaryAsstt}
                                  onValueChange={setSelectedSalaryAsstt}
                                  placeholder="Select salary assistant..."
                                  searchPlaceholder="Search salary assistant..."
                                  emptyMessage="No salary assistant found."
                                  className="bg-white dark:bg-slate-800"
                                />
                                <input type="hidden" name="salary_asstt" value={selectedSalaryAsstt} />
                              </div>
                              <div>
                                <Label htmlFor="departmentId">Department</Label>
                                <SearchableSelect
                                  options={departments.filter(dept => canTouchDept(myDeptIds, dept.id)).map(dept => ({
                                    value: dept.id.toString(),
                                    label: dept.name
                                  }))}
                                  value={selectedDepartmentId}
                                  onValueChange={(value) => {
                                    setSelectedDepartmentId(value);
                                  }}
                                  placeholder={isDepartmentsLoading ? "Loading departments..." : "Select department..."}
                                  searchPlaceholder="Search department..."
                                  emptyMessage="No department found."
                                  className="bg-white dark:bg-slate-800"
                                  disabled={isDepartmentsLoading}
                                />
                                <input type="hidden" name="departmentId" value={selectedDepartmentId} />
                                {isDepartmentsLoading ? (
                                  <p className="text-blue-500 text-xs mt-1">Loading departments...</p>
                                ) : departments.length === 0 ? (
                                  <p className="text-orange-500 text-xs mt-1">No departments available. Please add departments first.</p>
                                ) : !selectedDepartmentId ? (
                                  <p className="text-red-500 text-xs mt-1">Department is required</p>
                                ) : null}
                              </div>

                            </div>
                          </div>

                          {/* Remarks Section */}
                          <div className="bg-slate-50 dark:bg-slate-900 p-4 rounded-lg">
                            <h3 className="text-lg font-semibold mb-4 text-primary">Remarks</h3>
                            <textarea
                              name="remarks"
                              defaultValue={selectedEmployee?.remarks || ""}
                              placeholder="Add any permanent notes or remarks about this employee..."
                              rows={3}
                              className="w-full text-sm px-3 py-2 border rounded-md bg-white dark:bg-slate-800 focus:outline-none focus:ring-2 focus:ring-primary focus:border-primary resize-none"
                            />
                          </div>

                          <div className="bg-slate-50 dark:bg-slate-900 p-4 rounded-lg">
                            <h3 className="text-lg font-semibold mb-6 text-primary">Document Upload</h3>
                            <div className="grid grid-cols-1 gap-6">
                              {showPan && renderUploadPreview('panCard', 'PAN Card')}
                              {showAadhar && renderUploadPreview('aadharCard', 'Adhar Number')}
                              {renderUploadPreview('officeMemo', 'Office Memo')}
                              {renderUploadPreview('joiningReport', 'Joining Report')}
                              {showsTermExpiry(kindEpid, employmentStatus) &&
                                renderUploadPreview('termExtension', 'Term Extension Office Memo')
                              }
                            </div>
                          </div>
                        </div>

                        <Button
                          type="submit"
                          className="w-full bg-gradient-to-r from-primary to-primary/90 hover:to-primary"
                          disabled={saveMutation.isPending}
                        >
                          {saveMutation.isPending ? 'Saving...' : 'Save Employee'}
                        </Button>
                      </form>
                    </DialogContent>
                  </Dialog>
                );
              })()}
              {/* Back to Dashboard / Logout: in the shared AdminHeader menu */}
              {isAdmin && (
                <Button
                  variant="outline"
                  onClick={handleDownloadExcel}
                  className="flex items-center gap-2"
                >
                  <FileDown className="w-4 h-4" />
                  Download Excel
                </Button>
              )}
            </div>
          </CardHeader>
          <CardContent>
            {/* Search and filter bar */}
            <div className="flex flex-col md:flex-row gap-4 mb-6">
              <div className="relative flex-1">
                <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
                <Input
                  placeholder="Search by EPID, name, department or designation..."
                  value={searchTerm}
                  onChange={(e) => {
                    setSearchTerm(e.target.value);
                    setCurrentPage(1); // Reset to first page on search
                  }}
                  className="pl-8"
                />
              </div>
              <div className="w-full md:w-64">
                <MultiSelect
                  options={filteredDepartments.map(dept => ({
                    label: dept.name,
                    value: dept.id.toString()
                  }))}
                  selected={departmentFilter}
                  onChange={(values) => {
                    setDepartmentFilter(values);
                    setCurrentPage(1); // Reset to first page on filter change
                  }}
                  placeholder="Filter by department"
                  className="min-w-[180px]"
                />
              </div>
              <div className="w-full md:w-64">
                <MultiSelect
                  options={filteredDealingAssistants.map(assistant => ({
                    label: assistant,
                    value: assistant
                  }))}
                  selected={dealingAssistantFilter}
                  onChange={(values) => {
                    setDealingAssistantFilter(values);
                    setCurrentPage(1); // Reset to first page on filter change
                  }}
                  placeholder="Filter by dealing assistant"
                  className="min-w-[180px]"
                  disabled={false}
                />
              </div>
              {section === "salary" && <div className="w-full md:w-64">
                <MultiSelect
                  options={filteredRegNos.map(regNo => ({
                    label: regNo,
                    value: regNo
                  }))}
                  selected={regNoFilter}
                  onChange={(values) => {
                    setRegNoFilter(values);
                    setCurrentPage(1); // Reset to first page on filter change
                  }}
                  placeholder="Filter by Reg.No."
                  className="min-w-[180px]"
                />
              </div>}
              {isAssistant && (
                <label className="flex items-center gap-2 text-sm whitespace-nowrap cursor-pointer">
                  <Checkbox checked={myDeptOnly} onCheckedChange={(v) => { setMyDeptOnly(v === true); setCurrentPage(1); }} />
                  My departments only
                </label>
              )}
              <div className="w-full md:w-auto flex items-center gap-2">
                <span className="text-sm font-medium text-muted-foreground whitespace-nowrap hidden md:inline">Status:</span>
                <ToggleGroup
                  type="multiple"
                  value={statusFilter}
                  onValueChange={(v) => {
                    setStatusFilter(v);
                    setCurrentPage(1);
                  }}
                  className="bg-white border text-sm max-h-[40px] px-1 py-1 rounded-md shadow-sm h-10"
                >
                  <ToggleGroupItem value="active" aria-label="Toggle active" className="data-[state=on]:bg-green-100 data-[state=on]:text-green-800 h-8 px-3">
                    Active
                  </ToggleGroupItem>
                  <ToggleGroupItem value="inactive" aria-label="Toggle disabled" className="data-[state=on]:bg-orange-100 data-[state=on]:text-orange-800 h-8 px-3">
                    Disabled
                  </ToggleGroupItem>
                </ToggleGroup>
              </div>
            </div>

            {/* Top pagination */}
            {!isEmployeesLoading && filteredEmployees.length > 0 && (
              <div className="flex justify-between items-center mb-4">
                <div className="text-sm text-muted-foreground">
                  Showing {((currentPage - 1) * pageSize) + 1} to {Math.min(currentPage * pageSize, filteredEmployees.length)} of {filteredEmployees.length} employees
                </div>
                <div className="flex items-center space-x-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => handlePageChange(currentPage - 1)}
                    disabled={currentPage === 1}
                  >
                    <ChevronLeft className="h-4 w-4" />
                  </Button>
                  <div className="text-sm">
                    Page {currentPage} of {totalPages}
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => handlePageChange(currentPage + 1)}
                    disabled={currentPage === totalPages}
                  >
                    <ChevronRight className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            )}

            {isEmployeesLoading ? (
              <div className="flex items-center justify-center h-32">
                <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-gray-900" />
              </div>
            ) : filteredEmployees.length === 0 ? (
              <div className="text-center py-8 text-gray-500">
                {searchTerm || departmentFilter.length > 0 || dealingAssistantFilter.length > 0 || regNoFilter.length > 0
                  ? "No employees found matching your search criteria."
                  : "No employees found. Add your first employee using the button above."}
              </div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead
                      className="cursor-pointer hover:bg-muted/50"
                      onClick={() => handleSort("epid")}
                    >
                      EPID
                      {sortConfig.key === "epid" && (
                        <span className="ml-2">
                          {sortConfig.direction === "asc" ? "↑" : "↓"}
                        </span>
                      )}
                    </TableHead>
                    <TableHead
                      className="cursor-pointer hover:bg-muted/50"
                      onClick={() => handleSort("name")}
                    >
                      Name
                      {sortConfig.key === "name" && (
                        <span className="ml-2">
                          {sortConfig.direction === "asc" ? "↑" : "↓"}
                        </span>
                      )}
                    </TableHead>
                    <TableHead
                      className="cursor-pointer hover:bg-muted/50"
                      onClick={() => handleSort("departmentName")}
                    >
                      Department
                      {sortConfig.key === "departmentName" && (
                        <span className="ml-2">
                          {sortConfig.direction === "asc" ? "↑" : "↓"}
                        </span>
                      )}
                    </TableHead>
                    <TableHead
                      className="cursor-pointer hover:bg-muted/50"
                      onClick={() => handleSort("designation")}
                    >
                      Designation
                      {sortConfig.key === "designation" && (
                        <span className="ml-2">
                          {sortConfig.direction === "asc" ? "↑" : "↓"}
                        </span>
                      )}
                    </TableHead>

                    <TableHead
                      className="cursor-pointer hover:bg-muted/50"
                      onClick={() => handleSort("salary_asstt")}
                    >
                      Dealing Assistant
                      {sortConfig.key === "salary_asstt" && (
                        <span className="ml-2">
                          {sortConfig.direction === "asc" ? "↑" : "↓"}
                        </span>
                      )}
                    </TableHead>
                    {section === "salary" && <TableHead
                      className="cursor-pointer hover:bg-muted/50"
                      onClick={() => handleSort("salaryRegisterNo")}
                    >
                      Reg.No.
                      {sortConfig.key === "salaryRegisterNo" && (
                        <span className="ml-2">
                          {sortConfig.direction === "asc" ? "↑" : "↓"}
                        </span>
                      )}
                    </TableHead>}
                    <TableHead
                      className="cursor-pointer hover:bg-muted/50"
                      onClick={() => handleSort("employmentStatus")}
                    >
                      Employment Status
                      {sortConfig.key === "employmentStatus" && (
                        <span className="ml-2">
                          {sortConfig.direction === "asc" ? "↑" : "↓"}
                        </span>
                      )}
                    </TableHead>
                    <TableHead
                      className="cursor-pointer hover:bg-muted/50"
                      onClick={() => handleSort("isActive")}
                    >
                      Status
                      {sortConfig.key === "isActive" && (
                        <span className="ml-2">
                          {sortConfig.direction === "asc" ? "↑" : "↓"}
                        </span>
                      )}
                    </TableHead>
                    <TableHead
                      className="cursor-pointer hover:bg-muted/50"
                      onClick={() => handleSort("termExpiry")}
                    >
                      Term Expiry Date
                      {sortConfig.key === "termExpiry" && (
                        <span className="ml-2">
                          {sortConfig.direction === "asc" ? "↑" : "↓"}
                        </span>
                      )}
                    </TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {paginatedEmployees.map((employee) => (
                    <TableRow key={employee.id}>
                      <TableCell>{employee.epid}</TableCell>
                      <TableCell>{employee.name}{isLetterEpid(employee.epid) && <EpfLetterTick url={(employee as any).epfLetterUrl} />}</TableCell>

                      <TableCell>{employee.departmentName}</TableCell>
                      <TableCell>{employee.designation}</TableCell>

                      <TableCell>{employee.salary_asstt || "-"}</TableCell>
                      {section === "salary" && <TableCell>{employee.salaryRegisterNo || "-"}</TableCell>}
                      <TableCell>{employee.employmentStatus}</TableCell>
                      <TableCell>
                        <div className="flex items-center space-x-2">
                          <Checkbox
                            id={`status-${employee.id}`}
                            checked={(employee.isActive || "active").toLowerCase() === "active"}
                            disabled={(() => {
                              // Permission check
                              // Permission check
                              const adminType = localStorage.getItem("adminType");
                              const adminData = JSON.parse(localStorage.getItem("admin") || "{}");
                              const userCode = adminData.userCode;

                              if (userCode === 'VEW') return true;

                              const canEdit =
                                adminType === "super" ||
                                (adminType === "salary" && userCode === "ALL") ||
                                (adminType === "salary" && codesForUserCode(userCode).includes(employee.salary_asstt || ""));

                              if (!canEdit || !canTouchDept(myDeptIds, employee.departmentId)) return true;

                              const isReported = reportedEmployeeIds.includes(employee.id);
                              // Restriction: Cannot disable if reported AND (not admin OR date <= 25)
                              // Actually, isAdmin is true here (it's admin page).
                              // So restriction: isReported AND !isDayPast25.
                              // BUT, wait, only restricted from CHANGING TO INACTIVE.
                              // If already inactive, maybe can activate? User only said "disable".
                              // "admin dashboard se employee ko disable kiya ja sakta hai" (can be disabled).
                              // So verified restriction is for DISABLING.
                              // If currently active, and checked=true.
                              // If I click, I am trying to make it inactive (disable).
                              // So disable the checkbox if:
                              // 1. Employee is Active (checked)
                              // 2. Employee is Reported
                              // 3. Date <= 25
                              return (employee.isActive || "active").toLowerCase() === "active" && isReported && !isDayPast25;
                            })()}
                            onCheckedChange={(checked) => {
                              toggleStatusMutation.mutate({
                                id: employee.id,
                                isActive: checked ? "active" : "inactive"
                              });
                            }}
                          />
                          <Label
                            htmlFor={`status-${employee.id}`}
                            className={`text-sm cursor-pointer px-2 py-1 rounded-full font-medium ${(employee.isActive || "active").toLowerCase() === "active" ? "text-green-800 bg-green-100" : "text-orange-800 bg-orange-100"} ${(employee.isActive || "active").toLowerCase() === "active" && reportedEmployeeIds.includes(employee.id) && !isDayPast25 ? 'opacity-50 cursor-not-allowed' : ''
                              }`}
                            onClick={(e) => {
                              // Permission check
                              const adminType = localStorage.getItem("adminType");
                              const adminData = JSON.parse(localStorage.getItem("admin") || "{}");
                              const userCode = adminData.userCode;

                              if (userCode === 'VEW') {
                                e.preventDefault();
                                toast({
                                  variant: "destructive",
                                  title: "Access Denied",
                                  description: "You do not have permission to change status."
                                });
                                return;
                              }

                              const canEdit =
                                adminType === "super" ||
                                (adminType === "salary" && userCode === "ALL") ||
                                (adminType === "salary" && codesForUserCode(userCode).includes(employee.salary_asstt || ""));

                              if (!canEdit || !canTouchDept(myDeptIds, employee.departmentId)) {
                                e.preventDefault();
                                toast({
                                  variant: "destructive",
                                  title: "Access Denied",
                                  description: "You can only change status for your assigned employees."
                                });
                                return;
                              }

                              const isReported = reportedEmployeeIds.includes(employee.id);
                              if ((employee.isActive || "active").toLowerCase() === "active" && isReported && !isDayPast25) {
                                e.preventDefault();
                                toast({
                                  variant: "destructive",
                                  title: "Cannot Disable Employee",
                                  description: "Admins can only disable reported employees after the 25th of the month."
                                });
                              }
                            }}
                          >
                            {(employee.isActive || "active").toLowerCase() === "active" ? "Active" : "Disabled"}
                          </Label>
                          {employee.transferStatus === "pending" && (
                            <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-xs font-medium bg-orange-100 text-orange-800" title="Transfer Pending">
                              <ArrowRightLeft className="h-3 w-3" />
                              Transfer
                            </span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell>
                        {showsTermExpiry(employee.epid, employee.employmentStatus) &&
                          employee.termExpiry ? (
                          (() => {
                            try {
                              const date = new Date(employee.termExpiry);
                              return isNaN(date.getTime()) ? "-" : format(date, "dd MMM yyyy");
                            } catch (e) {
                              return "-";
                            }
                          })()
                        ) : (
                          "-"
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        {!sortConfig.key && (
                          <>
                            <Button
                              variant="ghost"
                              size="icon"
                              onClick={() => handleMove(paginatedEmployees.indexOf(employee), 'up')}
                              disabled={
                                paginatedEmployees.indexOf(employee) === 0 && currentPage === 1 ||
                                (paginatedEmployees.indexOf(employee) > 0 && paginatedEmployees[paginatedEmployees.indexOf(employee) - 1].payLevel !== employee.payLevel)
                              }
                              title="Move Up (Same Pay Level)"
                            >
                              <ArrowUp className="w-4 h-4" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              onClick={() => handleMove(paginatedEmployees.indexOf(employee), 'down')}
                              disabled={
                                (paginatedEmployees.indexOf(employee) === paginatedEmployees.length - 1 && currentPage === totalPages) ||
                                (paginatedEmployees.indexOf(employee) < paginatedEmployees.length - 1 && paginatedEmployees[paginatedEmployees.indexOf(employee) + 1].payLevel !== employee.payLevel)
                              }
                              title="Move Down (Same Pay Level)"
                            >
                              <ArrowDown className="w-4 h-4" />
                            </Button>
                          </>
                        )}
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => {
                            setSelectedEmployee(employee);
                            setIsHistoryOpen(true);
                          }}
                          title="View History"
                        >
                          <History className="w-4 h-4" />
                        </Button>
                        {/* Edit Button - Restricted based on User Code */}
                        {(() => {
                          const adminType = localStorage.getItem("adminType");
                          const adminData = JSON.parse(localStorage.getItem("admin") || "{}");
                          const userCode = adminData.userCode;

                          if (userCode === 'VEW') return null;

                          const canEdit =
                            adminType === "super" ||
                            (adminType === "salary" && userCode === "ALL") ||
                            (adminType === "salary" && codesForUserCode(userCode).includes(employee.salary_asstt || ""));

                          if (!canEdit || !canTouchDept(myDeptIds, employee.departmentId)) return null;

                          return (
                            <Button
                              variant="ghost"
                              size="icon"
                              onClick={() => {
                                setSelectedEmployee(employee);
                                // a stored status that does not fit the EPID kind is shown as unselected
                                setEmploymentStatus(statusesForEpid(employee.epid).includes(employee.employmentStatus) ? employee.employmentStatus : "");

                                // The department ID will be set by the useEffect when departments are available
                                setIsDialogOpen(true);
                              }}
                              title="Edit Employee"
                            >
                              <Pencil className="w-4 h-4" />
                            </Button>
                          );
                        })()}
                        {/* Reset pay-slip PIN (fund staff, section views; same rights as Edit) */}
                        {section !== "salary" && isLetterEpid(employee.epid) && (() => {
                          const adminType = localStorage.getItem("adminType");
                          const userCode = JSON.parse(localStorage.getItem("admin") || "{}").userCode;
                          if (userCode === 'VEW') return null;
                          const can = adminType === "super" || (adminType === "salary" && codesForUserCode(userCode).includes(employee.salary_asstt || ""));
                          if (!can || !canTouchDept(myDeptIds, employee.departmentId)) return null;
                          return (
                            <Button
                              variant="ghost"
                              size="icon"
                              title="Reset pay slip PIN"
                              aria-label={`Reset pay slip PIN of ${employee.name}`}
                              onClick={async () => {
                                if (!window.confirm(`Reset the pay slip PIN of ${employee.epid} ${employee.name}?\n\nThe employee then opens the Pay Slip page, chooses \"First time / Forgot PIN\", enters the Employee ID and date of joining or bank account number, and sets a new PIN.`)) return;
                                try {
                                  const res = await apiRequest("POST", `/api/admin/fund-employees/${employee.id}/reset-slip-pin`);
                                  const r = await res.json();
                                  toast({ title: "PIN reset", description: r.hadPin ? `${employee.epid} will set a new PIN on the next visit.` : `${employee.epid} had not set a PIN yet; any lock on wrong PINs is cleared.` });
                                } catch (e: any) {
                                  toast({ variant: "destructive", title: "Could not reset the PIN", description: String(e?.message || "").replace(/^\d+:\s*/, "") });
                                }
                              }}
                            >
                              <KeyRound className="w-4 h-4" />
                            </Button>
                          );
                        })()}
                        {isAdmin && canTouchDept(myDeptIds, employee.departmentId) && (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="text-red-500 hover:text-red-600 hover:bg-red-50"
                            onClick={() => handleDelete(employee)}
                          >
                            <Trash2 className="w-4 h-4" />
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}

            {/* Bottom pagination */}
            {!isEmployeesLoading && filteredEmployees.length > 0 && (
              <div className="flex justify-between items-center mt-4">
                <div className="text-sm text-muted-foreground">
                  Showing {((currentPage - 1) * pageSize) + 1} to {Math.min(currentPage * pageSize, filteredEmployees.length)} of {filteredEmployees.length} employees
                </div>
                <div className="flex items-center space-x-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => handlePageChange(currentPage - 1)}
                    disabled={currentPage === 1}
                  >
                    <ChevronLeft className="h-4 w-4" />
                  </Button>
                  <div className="text-sm">
                    Page {currentPage} of {totalPages}
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => handlePageChange(currentPage + 1)}
                    disabled={currentPage === totalPages}
                  >
                    <ChevronRight className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
      {
        selectedEmployee && (
          <EmployeeHistoryModal
            isOpen={isHistoryOpen}
            onClose={() => setIsHistoryOpen(false)}
            employeeId={selectedEmployee.id}
            employeeName={selectedEmployee.name}
          />
        )
      }
    </div >
  );
}