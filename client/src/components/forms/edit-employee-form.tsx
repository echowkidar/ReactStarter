import { useState, useEffect, useRef } from "react";
import { useForm } from "react-hook-form";
import { useQuery } from "@tanstack/react-query";
import { zodResolver } from "@hookform/resolvers/zod";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { fieldShown } from "@shared/fieldVisibility";
import { ALL_STATUSES, statusesForEpid, isLetterEpid, showsTermExpiry, requiresTermExpiry, dealingAssistantAllowed, dealingAssistantOptionsFor } from "@shared/employeeKind";
import { PAY_LEVELS } from "@/lib/pay-levels";
import { Employee, InsertEmployee, insertEmployeeSchema } from "@shared/schema";
import { useToast } from "@/hooks/use-toast";
import { AccountDigitsHint, useAccountDigitsError } from "@/components/forms/account-digits-hint";
import { Loader2, ArrowRightLeft, AlertCircle } from "lucide-react";
import { z } from "zod";
import { compressImageToWebP, isImageFile } from "@/lib/image-utils";
import { FileUpload } from "@/components/ui/file-upload";
import { SearchableSelect, ComboboxOption } from "@/components/ui/searchable-select";
import { DisableReasonModal, DisableReason, DISABLE_REASONS } from "@/components/ui/disable-reason-modal";
import { TransferModal } from "@/components/ui/transfer-modal";
import { getCurrentDepartment } from "@/lib/auth";
import { WagePayrollFields, PayrollValue, payrollFromEmployee, validatePayroll, payrollPayload } from "@/components/forms/employee-form";
import { categoryFromDesignation } from "@shared/wagePayroll";

// Import master data for designations and salary assistants
import designationsData from "@/lib/designations.json";
import salaryAssistantsData from "@/lib/salary-assistants.json";
import { EpfLetterUpload } from "@/components/forms/epf-letter-upload";

// Prepare options for searchable selects
const designationOptions: ComboboxOption[] = designationsData.map((d: string) => ({ value: d, label: d }));
const salaryAssistantOptions: ComboboxOption[] = salaryAssistantsData as ComboboxOption[];

interface EditEmployeeFormProps {
  employee: Employee;
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: () => void;
  /** Department page: merge changes made by Admin while this popup is open */
  liveUpdates?: boolean;
}

// Fields that can change on the server while the popup is open (live merge)
const LIVE_FIELDS: Array<{ key: string; label: string }> = [
  { key: "name", label: "Name" },
  { key: "designation", label: "Designation" },
  { key: "employmentStatus", label: "Employment Status" },
  { key: "payLevel", label: "Pay Level" },
  { key: "termExpiry", label: "Term Expiry" },
  { key: "panNumber", label: "PAN Number" },
  { key: "bankAccount", label: "Bank Account" },
  { key: "aadharCard", label: "Aadhar Card" },
  { key: "officeMemoNo", label: "Office Memo No." },
  { key: "joiningDate", label: "Joining Date" },
  { key: "joiningShift", label: "Joining Shift" },
  { key: "salaryRegisterNo", label: "Salary Register No." },
  { key: "salary_asstt", label: "Salary Assistant" },
  { key: "isActive", label: "Status" },
  { key: "remarks", label: "Remarks" },
];

/** Same normalisation as the form's defaultValues, so values compare correctly. */
export function liveFieldValues(emp: any): Record<string, string> {
  const status = String(emp?.isActive || "active").toLowerCase();
  return {
    name: String(emp?.name ?? ""),
    designation: String(emp?.designation ?? ""),
    employmentStatus: String(emp?.employmentStatus ?? ""),
    payLevel: String(emp?.payLevel || "L-0"),
    termExpiry: String(emp?.termExpiry || ""),
    panNumber: String(emp?.panNumber || ""),
    bankAccount: String(emp?.bankAccount || ""),
    aadharCard: String(emp?.aadharCard || ""),
    officeMemoNo: String(emp?.officeMemoNo || ""),
    joiningDate: String(emp?.joiningDate || ""),
    joiningShift: String(emp?.joiningShift || "FN"),
    salaryRegisterNo: String(emp?.salaryRegisterNo || ""),
    salary_asstt: String(emp?.salary_asstt || ""),
    isActive: status === "disabled" ? "inactive" : status,
    remarks: String(emp?.remarks || ""),
  };
}

export function EditEmployeeForm({ employee, isOpen, onClose, onSuccess, liveUpdates = false }: EditEmployeeFormProps) {
  const { toast } = useToast();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [fileErrors, setFileErrors] = useState<Record<string, string>>({});
  const [selectedDesignation, setSelectedDesignation] = useState(employee.designation || "");
  const [selectedSalaryAsstt, setSelectedSalaryAsstt] = useState(
    window.location.pathname.includes('/admin') && !dealingAssistantAllowed(employee.epid, employee.salary_asstt) ? "" : (employee.salary_asstt || "")
  );
  const [selectedSalaryRegisterNo, setSelectedSalaryRegisterNo] = useState(employee.salaryRegisterNo || "");
  // Wages payroll (letter EPIDs only)
  const [payroll, setPayroll] = useState<PayrollValue>(() => {
    const p = payrollFromEmployee(employee);
    if (!p.wageCategory) p.wageCategory = categoryFromDesignation(employee.designation) ?? "";
    return p;
  });
  const [payrollErrors, setPayrollErrors] = useState<Partial<Record<keyof PayrollValue, string>>>({});

  // Fetch all salary registers dynamically
  const { data: registers } = useQuery<{id: number; value: string; label: string; departmentId: number | null}[]>({
    queryKey: ["/api/salary-registers"],
  });

  const registerNoOptions: ComboboxOption[] = registers 
    ? registers.map(r => ({ value: r.value, label: r.label }))
    : [];

  // Always include the current employee's register number in the options so it renders correctly, even if not mapped to this department yet
  if (employee.salaryRegisterNo && !registerNoOptions.some(opt => opt.value === employee.salaryRegisterNo)) {
    registerNoOptions.push({
      value: employee.salaryRegisterNo,
      label: employee.salaryRegisterNo + " (Legacy/Unmapped)"
    });
  }

  // Fetch field visibility settings
  const { data: fieldSettings } = useQuery<Record<string, string>>({
    queryKey: ["/api/admin/settings"],
  });
  // Salary Section staff and Revolving Funds staff (letter Employee ID) have their own switches
  const showPan = fieldShown(fieldSettings, "pan", employee.epid);
  const showBank = fieldShown(fieldSettings, "bank", employee.epid);
  const showAadhar = fieldShown(fieldSettings, "aadhar", employee.epid);
  const showCategory = fieldSettings?.show_employee_category_field === "true";

  // Disable modal state
  const [showDisableModal, setShowDisableModal] = useState(false);
  const [disableReason, setDisableReason] = useState<DisableReason | "">(employee.disableReason as DisableReason || "");
  const [disableWefDate, setDisableWefDate] = useState(employee.disableWefDate || "");

  // Transfer modal state
  const [showTransferModal, setShowTransferModal] = useState(false);
  const department = getCurrentDepartment();

  // Check if employee is in current month's attendance report
  const now = new Date();
  const currentMonth = now.getMonth() + 1;
  const currentYear = now.getFullYear();


  const isAdmin = window.location.pathname.includes('/admin');

  // Department editing a wage / fund (letter-EPID) employee: filled-in values can be changed only by Accounts / Bill / Students Section
  const isDeptLetter = !isAdmin && isLetterEpid(employee.epid);
  const storedEmpty = (a: string, b: string) => {
    const v = (employee as any)?.[a] ?? (employee as any)?.[b];
    return v === null || v === undefined || String(v).trim() === "";
  };
  const lockedKeys: ReadonlySet<string> | undefined = isDeptLetter
    ? new Set<string>([
        "wageMonthlyFixed", "masApplicable",
        ...(storedEmpty("wageCategory", "wage_category") ? [] : ["wageCategory"]),
        ...(storedEmpty("fundCode", "fund_code") ? [] : ["fundCode"]),
        ...(storedEmpty("bankName", "bank_name") ? [] : ["bankName"]),
        ...(storedEmpty("bankBranch", "bank_branch") ? [] : ["bankBranch"]),
        ...(storedEmpty("ifsc", "ifsc") ? [] : ["ifsc"]),
        ...(storedEmpty("fatherName", "father_name") ? [] : ["fatherName"]),
        ...(storedEmpty("uanNo", "uan_no") ? [] : ["epfApplicable", "uanNo"]),
        ...(storedEmpty("esiNo", "esi_no") ? [] : ["esiApplicable", "esiNo", "esiCovered"]),
      ])
    : undefined;
  const lockPan = isDeptLetter && !storedEmpty("panNumber", "pan_number");
  const lockAadhar = isDeptLetter && !storedEmpty("aadharCard", "aadhar_card");
  const lockBankAccount = isDeptLetter && !storedEmpty("bankAccount", "bank_account");
  const lockedCls = 'bg-slate-100 text-slate-900 font-medium cursor-not-allowed outline-none select-none';

  const { data: reportedEmployees = [] } = useQuery<number[]>({
    queryKey: [`/api/departments/${employee.departmentId}/attendance/reported-employees`, currentMonth, currentYear],
    queryFn: async () => {
      const res = await fetch(`/api/departments/${employee.departmentId}/attendance/reported-employees?month=${currentMonth}&year=${currentYear}`);
      if (!res.ok) {
        console.error("Failed to fetch reported employees for form");
        return [];
      }
      return res.json();
    },
    enabled: !!employee.departmentId
  });

  const isReported = reportedEmployees.some(id => Number(id) === employee.id);
  const isDayPast25 = now.getDate() > 25;

  const isRestricted = isReported && (!isAdmin || !isDayPast25);

  console.log("DEBUG EditForm Restriction:", {
    employeeId: employee.id,
    departmentId: employee.departmentId,
    currentMonth,
    currentYear,
    reportedEmployees,
    isReported,
    isDayPast25,
    isAdmin,
    pathname: window.location.pathname,
    isRestricted
  });

  // File input references

  const panCardFileRef = useRef<HTMLInputElement>(null);
  const bankAccountFileRef = useRef<HTMLInputElement>(null);
  const aadharCardFileRef = useRef<HTMLInputElement>(null);
  const officeMemoFileRef = useRef<HTMLInputElement>(null);
  const joiningReportFileRef = useRef<HTMLInputElement>(null);
  const termExtensionFileRef = useRef<HTMLInputElement>(null);

  // File state tracking
  const [selectedFiles, setSelectedFiles] = useState<{
    panCardDoc: File | null,
    bankAccountDoc: File | null,
    aadharCardDoc: File | null,
    officeMemoDoc: File | null,
    joiningReportDoc: File | null,
    termExtensionDoc: File | null
  }>({
    panCardDoc: null,
    bankAccountDoc: null,
    aadharCardDoc: null,
    officeMemoDoc: null,
    joiningReportDoc: null,
    termExtensionDoc: null
  });

  // File URL State - to handle file removal or replacement
  const [fileUrls, setFileUrls] = useState({
    panCardUrl: employee.panCardUrl || "",
    bankProofUrl: employee.bankProofUrl || "",
    aadharCardUrl: employee.aadharCardUrl || "",
    officeMemoUrl: employee.officeMemoUrl || "",
    joiningReportUrl: employee.joiningReportUrl || "",
    termExtensionUrl: employee.termExtensionUrl || ""
  });

  // Transfer Rejection State
  const [rejectedRequest, setRejectedRequest] = useState<{
    rejectionRemarks: string;
    rejectedBy: string;
    toDepartmentName: string;
    processedAt: string;
  } | null>(null);

  // Fetch latest rejection info
  useEffect(() => {
    const fetchRejection = async () => {
      try {
        const response = await fetch(`/api/employees/${employee.id}/latest-rejected-transfer`, {
          headers: {
            'x-session-token': localStorage.getItem('adminSessionToken') || ''
          }
        });
        if (response.ok) {
          const data = await response.json();
          setRejectedRequest(data);
        }
      } catch (error) {
        console.error("Failed to fetch rejection info", error);
      }
    };
    fetchRejection();
  }, [employee.id]);

  // Moved logic down after watch definition
  const handleFileChange = async (file: File | null, fieldName: string) => {
    // Clear any previous errors for this field
    setFileErrors(prev => ({ ...prev, [fieldName]: "" }));

    if (!file) {
      // Clear the file and URL for this field
      setSelectedFiles(prev => ({
        ...prev,
        [fieldName]: null
      }));

      let urlField: keyof typeof fileUrls;

      // Special case for bank account proof which has a different URL field name
      if (fieldName === 'bankAccountDoc') {
        urlField = 'bankProofUrl';
      } else {
        // Normal case: convert 'typeDoc' to 'typeUrl'
        urlField = `${fieldName.replace('Doc', '')}Url` as keyof typeof fileUrls;
      }

      setFileUrls(prev => ({
        ...prev,
        [urlField]: ""
      }));
      return;
    }

    // Validate that it's an image
    if (!isImageFile(file)) {
      setFileErrors(prev => ({ ...prev, [fieldName]: "Only image files are allowed" }));
      return;
    }

    try {
      // Compress the image to WebP format
      const result = await compressImageToWebP(file);

      // Create a File object from the compressed blob for upload
      const compressedFile = new File([result.blob], result.fileName, { type: 'image/webp' });

      // Log the conversion to verify WebP format

      // Store the COMPRESSED file for upload
      setSelectedFiles(prev => ({
        ...prev,
        [fieldName]: compressedFile
      }));

      // Set the URL in fileUrls state for preview
      let urlField: keyof typeof fileUrls;

      // Special case for bank account proof which has a different URL field name
      if (fieldName === 'bankAccountDoc') {
        urlField = 'bankProofUrl';
      } else {
        // Normal case: convert 'typeDoc' to 'typeUrl'
        urlField = `${fieldName.replace('Doc', '')}Url` as keyof typeof fileUrls;
      }

      setFileUrls(prev => ({
        ...prev,
        [urlField]: result.url
      }));

    } catch (error) {
      console.error(`Error processing ${fieldName}:`, error);
      setFileErrors(prev => ({ ...prev, [fieldName]: "Failed to process image" }));
    }
  };


  // File removal handler
  const handleRemoveFile = async (fileType: string) => {

    // Get the file URL field name based on the file type
    let urlField: keyof typeof fileUrls;

    // Special case for bank account proof which has a different URL field name
    if (fileType === 'bankAccountDoc') {
      urlField = 'bankProofUrl';
    } else {
      // Normal case: convert 'typeDoc' to 'typeUrl'
      urlField = `${fileType.replace('Doc', '')}Url` as keyof typeof fileUrls;
    }

    const currentFileUrl = fileUrls[urlField];

    // Directly check if in admin or department mode
    const isAdmin = window.location.pathname.includes('/admin');

    // If file URL exists and is a SERVER URL (not base64 data URL), also remove from server
    // Base64 URLs start with "data:" and are not yet uploaded to server
    if (currentFileUrl && !currentFileUrl.startsWith('data:')) {
      try {


        // Add the complete endpoint URL here
        const apiUrl = `/api/upload`;

        const response = await fetch(apiUrl, {
          method: 'DELETE',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ imageUrl: currentFileUrl })
        });


        // Log server response

        // If response is not OK, log the error response text
        if (!response.ok) {
          const errorText = await response.text();
          console.error('Server error response:', errorText);
          throw new Error(`Server response: ${response.status} ${response.statusText}. ${errorText}`);
        }

        // When response is OK, parse JSON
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
          description: `Error removing file: ${error instanceof Error ? error.message : String(error)}`,
        });

        // Clear file URL in form despite the error
      }
    }

    // Clear file URL in form
    setFileUrls(prev => ({
      ...prev,
      [urlField]: ""
    }));

    // Reset file input
    switch (fileType) {
      case 'panCardDoc':
        if (panCardFileRef.current) panCardFileRef.current.value = '';
        break;
      case 'bankAccountDoc':
        if (bankAccountFileRef.current) bankAccountFileRef.current.value = '';
        break;
      case 'aadharCardDoc':
        if (aadharCardFileRef.current) aadharCardFileRef.current.value = '';
        break;
      case 'officeMemoDoc':
        if (officeMemoFileRef.current) officeMemoFileRef.current.value = '';
        break;
      case 'joiningReportDoc':
        if (joiningReportFileRef.current) joiningReportFileRef.current.value = '';
        break;
      case 'termExtensionDoc':
        if (termExtensionFileRef.current) termExtensionFileRef.current.value = '';
        break;
    }

    // Remove selected file
    setSelectedFiles(prev => ({
      ...prev,
      [fileType]: null
    }));
  };

  // Create a modified schema that makes URL fields optional
  const editEmployeeSchema = insertEmployeeSchema.extend({
    panCardUrl: z.string().optional(),
    bankProofUrl: z.string().optional(),
    aadharCardUrl: z.string().optional(),
    officeMemoUrl: z.string().optional(),
    joiningReportUrl: z.string().optional(),
    termExtensionUrl: z.string().optional(),
    employmentStatus: z.string().refine((v) => v === "" || (ALL_STATUSES as readonly string[]).includes(v), "Invalid status"),
  }).superRefine((d: any, ctx) => {
    if (!d.employmentStatus) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["employmentStatus"], message: "Employment Status is required" });
    } else if (!statusesForEpid(d.epid).includes(d.employmentStatus)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["employmentStatus"], message: "Select a status that matches this EPID" });
    }
    if (requiresTermExpiry(d.epid) && !String(d.termExpiry ?? "").trim()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["termExpiry"], message: "Term Expiry date is required" });
    }
  });

  const form = useForm<InsertEmployee & {
    panCardDoc?: FileList;
    bankAccountDoc?: FileList;
    aadharCardDoc?: FileList;
    officeMemoDoc?: FileList;
    joiningReportDoc?: FileList;
    termExtensionDoc?: FileList;
    panCardUrl?: string;
    bankProofUrl?: string;
    aadharCardUrl?: string;
    officeMemoUrl?: string;
    joiningReportUrl?: string;
    termExtensionUrl?: string;
  }>({
    resolver: zodResolver(editEmployeeSchema),
    defaultValues: {
      epid: employee.epid,
      name: employee.name,
      designation: employee.designation,
      // a stored status that does not fit the EPID kind is shown as unselected so the user must choose
      employmentStatus: statusesForEpid(employee.epid).includes(employee.employmentStatus) ? employee.employmentStatus : "",
      payLevel: employee.payLevel || "L-0",
      termExpiry: employee.termExpiry || "",
      panNumber: employee.panNumber || "",
      bankAccount: employee.bankAccount || "",
      aadharCard: employee.aadharCard || "",
      bankName: employee.bankName || "",
      ifsc: employee.ifsc || "",
      employeeCategory: (employee.employeeCategory as any) || "",
      officeMemoNo: employee.officeMemoNo || "",
      joiningDate: employee.joiningDate || "",
      joiningShift: employee.joiningShift || "FN",
      salaryRegisterNo: employee.salaryRegisterNo || "",
      salary_asstt: employee.salary_asstt || "",
      departmentId: employee.departmentId,

      isActive: (employee.isActive || "active").toLowerCase() === "disabled"
        ? "inactive"
        : (employee.isActive || "active").toLowerCase(),
      remarks: employee.remarks || "",
      panCardUrl: employee.panCardUrl || "",
      bankProofUrl: employee.bankProofUrl || "",
      aadharCardUrl: employee.aadharCardUrl || "",
      officeMemoUrl: employee.officeMemoUrl || "",
      joiningReportUrl: employee.joiningReportUrl || "",
      termExtensionUrl: employee.termExtensionUrl || "",
    }
  });

  const { register, handleSubmit, watch, formState: { errors } } = form;

  // ── Live merge (department page) ───────────────────────────────────────────
  // While this popup is open, Admin may change the same employee. The department's
  // own employee list is kept up to date by the live-update hook; here we compare
  // the latest server copy with the values the popup was opened with:
  //  • field not touched by the user → takes Admin's new value automatically
  //  • field changed by both         → user's value stays, Admin's value is shown
  //  • employee transferred/removed  → saving is blocked
  const liveDepartmentId = liveUpdates ? (department?.id ?? null) : null;
  const { data: liveEmployeeList, isFetched: liveListFetched } = useQuery<Employee[]>({
    queryKey: [`/api/departments/${liveDepartmentId}/employees`],
    enabled: !!liveDepartmentId && isOpen,
  });
  const liveBaseRef = useRef<Record<string, string>>(liveFieldValues(employee));
  const liveBaseFilesRef = useRef<Record<string, string>>({
    panCardUrl: employee.panCardUrl || "",
    bankProofUrl: employee.bankProofUrl || "",
    aadharCardUrl: employee.aadharCardUrl || "",
    officeMemoUrl: employee.officeMemoUrl || "",
    joiningReportUrl: employee.joiningReportUrl || "",
    termExtensionUrl: employee.termExtensionUrl || "",
  });
  const [liveUpdatedLabels, setLiveUpdatedLabels] = useState<string[]>([]);
  const [liveConflicts, setLiveConflicts] = useState<Record<string, string>>({});
  const [liveGone, setLiveGone] = useState<null | "transferred" | "removed">(null);

  const setFieldValue = (key: string, value: string) => {
    form.setValue(key as any, value as any, { shouldDirty: false });
    if (key === "designation") setSelectedDesignation(value);
    if (key === "salaryRegisterNo") setSelectedSalaryRegisterNo(value);
    if (key === "salary_asstt") setSelectedSalaryAsstt(value);
  };

  const liveServerEmployee = liveEmployeeList?.find((e) => e.id === employee.id);
  const liveServerSignature = liveServerEmployee
    ? JSON.stringify([liveFieldValues(liveServerEmployee), liveServerEmployee.departmentId,
        liveServerEmployee.panCardUrl, liveServerEmployee.bankProofUrl, liveServerEmployee.aadharCardUrl,
        liveServerEmployee.officeMemoUrl, liveServerEmployee.joiningReportUrl, liveServerEmployee.termExtensionUrl])
    : (liveListFetched ? "missing" : "");

  useEffect(() => {
    if (!liveDepartmentId || !isOpen || !liveListFetched || !Array.isArray(liveEmployeeList)) return;
    const server = liveServerEmployee;
    if (!server) { setLiveGone("removed"); return; }
    if (server.departmentId !== liveDepartmentId) { setLiveGone("transferred"); return; }
    setLiveGone(null);

    const serverValues = liveFieldValues(server);
    const base = liveBaseRef.current;
    const updated: string[] = [];
    const conflicts: Record<string, string> = {};
    for (const { key, label } of LIVE_FIELDS) {
      if (serverValues[key] === base[key]) continue; // Admin did not change this field
      const current = String((form.getValues() as any)[key] ?? "");
      if (current === base[key] || current === serverValues[key]) {
        setFieldValue(key, serverValues[key]);
        updated.push(label);
      } else {
        conflicts[key] = serverValues[key];
      }
      base[key] = serverValues[key];
    }

    // Documents: take Admin's new file only if the user has not changed that document
    const baseFiles = liveBaseFilesRef.current;
    const fileUpdates: Record<string, string> = {};
    for (const k of Object.keys(baseFiles)) {
      const serverUrl = String((server as any)[k] || "");
      if (serverUrl === baseFiles[k]) continue;
      if ((fileUrls as any)[k] === baseFiles[k]) fileUpdates[k] = serverUrl;
      baseFiles[k] = serverUrl;
    }
    if (Object.keys(fileUpdates).length > 0) {
      setFileUrls((prev) => ({ ...prev, ...fileUpdates }));
      updated.push("Documents");
    }

    if (updated.length > 0) setLiveUpdatedLabels((prev) => Array.from(new Set([...prev, ...updated])));
    if (Object.keys(conflicts).length > 0) setLiveConflicts((prev) => ({ ...prev, ...conflicts }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveServerSignature, liveDepartmentId, isOpen, liveListFetched]);

  const liveLabelOf = (key: string) => LIVE_FIELDS.find((f) => f.key === key)?.label || key;
  const applyAdminValue = (key: string) => {
    const value = liveConflicts[key];
    if (value === undefined) return;
    setFieldValue(key, value);
    setLiveConflicts((prev) => { const next = { ...prev }; delete next[key]; return next; });
  };
  const keepMyValue = (key: string) => {
    setLiveConflicts((prev) => { const next = { ...prev }; delete next[key]; return next; });
  };

  // Watch employment status to conditionally show term expiry field
  const employmentStatus = watch("employmentStatus");
  const showTermExpiry = showsTermExpiry(employee.epid, employmentStatus);
  const statusOptions = statusesForEpid(employee.epid);
  const assistantOptions = dealingAssistantOptionsFor(employee.epid, salaryAssistantOptions);

  // DUPLICATE EPID CHECK (Moved here)
  const [duplicateEmployee, setDuplicateEmployee] = useState<{ name: string; departmentName: string } | null>(null);
  const watchedEpid = watch("epid");

  useEffect(() => {
    const checkEpid = async () => {
      // If empty or same as current employee (editing self), clear warning
      if (!watchedEpid || watchedEpid.trim() === "" || (watchedEpid === employee.epid)) {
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
  }, [watchedEpid, employee.epid]);

  // Only for debugging
  useEffect(() => {
    if (Object.keys(errors).length > 0) {
      console.error("Form errors:", errors);
    }
  }, [errors]);

  const watchedAccount = watch("bankAccount");
  const digitsError = useAccountDigitsError(watchedAccount, payroll.bankName);

  const onSubmit = async (data: any) => {
    if (isLetterEpid(employee.epid) && digitsError) {
      // Same as the server: only when the account or the bank is being changed (old records still save other edits)
      const storedAcc = String((employee as any).bankAccount || "").replace(/\s+/g, "");
      const storedBank = String((employee as any).bankName || "").trim().toUpperCase();
      const changed = String(data.bankAccount || "").replace(/\s+/g, "") !== storedAcc || String(payroll.bankName || "").trim().toUpperCase() !== storedBank;
      if (changed) {
        toast({ variant: "destructive", title: "Check the bank account number", description: digitsError });
        return;
      }
    }
    if (liveGone) {
      toast({
        variant: "destructive",
        title: "Cannot save",
        description: liveGone === "transferred"
          ? "This employee has been transferred to another department by Admin."
          : "This employee is no longer in your department (transferred or removed by Admin).",
      });
      return;
    }
    const letter = isLetterEpid(employee.epid);
    if (letter) {
      const pe = validatePayroll(payroll);
      setPayrollErrors(pe);
      if (Object.keys(pe).length > 0) {
        toast({ variant: "destructive", title: "Error", description: Object.values(pe)[0] as string });
        return;
      }
    }
    try {
      setIsSubmitting(true);

      if (!selectedSalaryAsstt) {
        toast({
          variant: "destructive",
          title: "Error",
          description: "Please select a salary assistant"
        });
        setIsSubmitting(false);
        return;
      }

      // Get department info for department-specific API
      const departmentInfo = JSON.parse(localStorage.getItem("department") || "{}");
      const departmentId = departmentInfo.id || employee.departmentId;

      // Determine if we're in admin or department context
      const isAdmin = window.location.pathname.includes('/admin');

      // अब रेफरेंस और स्टेट से फाइल्स का उपयोग करें
      const files = selectedFiles;

      // Log file details for debugging


      const hasFiles = !!(
        files.panCardDoc ||
        files.bankAccountDoc ||
        files.aadharCardDoc ||
        files.officeMemoDoc ||
        files.joiningReportDoc ||
        files.termExtensionDoc
      );


      // If we have files, we need to handle them specially
      if (hasFiles) {

        // This is how Admin side does it - first upload each file, then update employee
        // We'll do the same for Department side

        // First, upload each file and get the URLs
        let panCardUrlPromise = null;
        let bankProofUrlPromise = null;
        let aadharCardUrlPromise = null;
        let officeMemoUrlPromise = null;
        let joiningReportUrlPromise = null;
        let termExtensionUrlPromise = null;

        if (files.panCardDoc) {
          const panCardFormData = new FormData();
          panCardFormData.append('file', files.panCardDoc);
          panCardUrlPromise = fetch('/api/upload', {
            method: 'POST',
            body: panCardFormData
          }).then(res => {
            return res.json();
          }).then(result => {
            return result.imageUrl;
          });
        }

        if (files.bankAccountDoc) {
          const bankFormData = new FormData();
          bankFormData.append('file', files.bankAccountDoc);
          bankProofUrlPromise = fetch('/api/upload', {
            method: 'POST',
            body: bankFormData
          }).then(res => {
            return res.json();
          }).then(result => {
            return result.imageUrl;
          });
        }

        if (files.aadharCardDoc) {
          const aadharFormData = new FormData();
          aadharFormData.append('file', files.aadharCardDoc);
          aadharCardUrlPromise = fetch('/api/upload', {
            method: 'POST',
            body: aadharFormData
          }).then(res => {
            return res.json();
          }).then(result => {
            return result.imageUrl;
          });
        }

        if (files.officeMemoDoc) {
          const memoFormData = new FormData();
          memoFormData.append('file', files.officeMemoDoc);
          officeMemoUrlPromise = fetch('/api/upload', {
            method: 'POST',
            body: memoFormData
          }).then(res => {
            return res.json();
          }).then(result => {
            return result.imageUrl;
          });
        }

        if (files.joiningReportDoc) {
          const reportFormData = new FormData();
          reportFormData.append('file', files.joiningReportDoc);
          joiningReportUrlPromise = fetch('/api/upload', {
            method: 'POST',
            body: reportFormData
          }).then(res => {
            return res.json();
          }).then(result => {
            return result.imageUrl;
          });
        }

        if (files.termExtensionDoc) {
          const termExtensionFormData = new FormData();
          termExtensionFormData.append('file', files.termExtensionDoc);
          termExtensionUrlPromise = fetch('/api/upload', {
            method: 'POST',
            body: termExtensionFormData
          }).then(res => {
            return res.json();
          }).then(result => {
            return result.imageUrl;
          });
        }

        // Wait for all uploads to complete
        const results = await Promise.all([
          panCardUrlPromise || Promise.resolve(employee.panCardUrl || ""),
          bankProofUrlPromise || Promise.resolve(employee.bankProofUrl || ""),
          aadharCardUrlPromise || Promise.resolve(employee.aadharCardUrl || ""),
          officeMemoUrlPromise || Promise.resolve(employee.officeMemoUrl || ""),
          joiningReportUrlPromise || Promise.resolve(employee.joiningReportUrl || ""),
          termExtensionUrlPromise || Promise.resolve(employee.termExtensionUrl || "")
        ]);


        // Now prepare the update data with the file URLs
        const updateData = {
          epid: data.epid,
          name: data.name,
          designation: data.designation,
          employmentStatus: data.employmentStatus,
          payLevel: data.payLevel,
          termExpiry: data.termExpiry || null,
          panNumber: data.panNumber || "",
          bankAccount: data.bankAccount || "",
          aadharCard: data.aadharCard || "",
          // Sent only when shown; hidden ones keep their stored (e.g. Oracle) value
          ...(showBank && { bankName: data.bankName || null, ifsc: (data.ifsc || "").toUpperCase() || null }),
          ...(showCategory && { employeeCategory: data.employeeCategory || null }),
          ...(letter && payrollPayload(payroll)),
          officeMemoNo: data.officeMemoNo || "",
          joiningDate: data.joiningDate || "",
          joiningShift: data.joiningShift || "FN",
          salaryRegisterNo: data.salaryRegisterNo || "",
          salary_asstt: selectedSalaryAsstt || "",
          departmentId: Number(data.departmentId),
          isActive: data.isActive || "active",
          remarks: data.remarks || "",
          // Disable reason fields (only if disabling)
          ...(data.isActive === "disabled" && {
            disableReason: disableReason,
            disableWefDate: disableWefDate,
          }),

          panCardUrl: results[0] || fileUrls.panCardUrl,
          bankProofUrl: results[1] || fileUrls.bankProofUrl,
          aadharCardUrl: results[2] || fileUrls.aadharCardUrl,
          officeMemoUrl: results[3] || fileUrls.officeMemoUrl,
          joiningReportUrl: results[4] || fileUrls.joiningReportUrl,
          termExtensionUrl: results[5] || fileUrls.termExtensionUrl
        };

        // Select the appropriate endpoint
        const apiEndpoint = isAdmin
          ? `/api/employees/${employee.id}`
          : `/api/departments/${departmentId}/employees/${employee.id}`;


        // Update the employee with the file URLs
        const response = await fetch(apiEndpoint, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            ...(isAdmin && { 'x-session-token': localStorage.getItem('adminSessionToken') || '' })
          },
          body: JSON.stringify(updateData),
        });

        if (!response.ok) {
          const errorText = await response.text();
          try {
            const parsed = JSON.parse(errorText);
            throw new Error(parsed.message || errorText);
          } catch (e) {
            throw new Error(e instanceof Error && e.message !== errorText ? e.message : `API Error: ${response.status} - ${errorText}`);
          }
        }

        const updatedEmployee = await response.json();
      } else {
        // No files - just update the employee data
        const updateData = {
          epid: data.epid,
          name: data.name,
          designation: data.designation,
          employmentStatus: data.employmentStatus,
          payLevel: data.payLevel,
          termExpiry: data.termExpiry || null,
          panNumber: data.panNumber || "",
          bankAccount: data.bankAccount || "",
          aadharCard: data.aadharCard || "",
          // Sent only when shown; hidden ones keep their stored (e.g. Oracle) value
          ...(showBank && { bankName: data.bankName || null, ifsc: (data.ifsc || "").toUpperCase() || null }),
          ...(showCategory && { employeeCategory: data.employeeCategory || null }),
          ...(letter && payrollPayload(payroll)),
          officeMemoNo: data.officeMemoNo || "",
          joiningDate: data.joiningDate || "",
          joiningShift: data.joiningShift || "FN",
          salaryRegisterNo: data.salaryRegisterNo || "",
          salary_asstt: selectedSalaryAsstt || "",
          departmentId: Number(data.departmentId),
          isActive: data.isActive || "active",
          remarks: data.remarks || "",
          // Disable reason fields (only if disabling)
          ...(data.isActive === "disabled" && {
            disableReason: disableReason,
            disableWefDate: disableWefDate,
          }),

          panCardUrl: fileUrls.panCardUrl,
          bankProofUrl: fileUrls.bankProofUrl,
          aadharCardUrl: fileUrls.aadharCardUrl,
          officeMemoUrl: fileUrls.officeMemoUrl,
          joiningReportUrl: fileUrls.joiningReportUrl,
          termExtensionUrl: fileUrls.termExtensionUrl
        };

        // Select the appropriate endpoint
        const apiEndpoint = isAdmin
          ? `/api/employees/${employee.id}`
          : `/api/departments/${departmentId}/employees/${employee.id}`;


        const response = await fetch(apiEndpoint, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            ...(isAdmin && { 'x-session-token': localStorage.getItem('adminSessionToken') || '' })
          },
          body: JSON.stringify(updateData),
        });

        if (!response.ok) {
          const errorText = await response.text();
          try {
            const parsed = JSON.parse(errorText);
            throw new Error(parsed.message || errorText);
          } catch (e) {
            throw new Error(e instanceof Error && e.message !== errorText ? e.message : `API Error: ${response.status} - ${errorText}`);
          }
        }

        const updatedEmployee = await response.json();
      }

      toast({
        title: "Success",
        description: "Employee updated successfully",
      });

      if (onSuccess) {
        onSuccess();
      }

      onClose();
    } catch (error) {
      console.error("Error updating employee:", error);
      toast({
        variant: "destructive",
        title: "Error",
        description: "Failed to update employee: " + (error instanceof Error ? error.message : String(error)),
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  // Bank Account + its proof (proof optional); shown with the other bank details
  const bankAccountFields = (
    <>
      <div>
        <label className="block text-sm font-medium text-slate-700 mb-1">Bank Account</label>
        <input
          {...register("bankAccount")}
          readOnly={lockBankAccount}
          className={`w-full p-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all ${lockBankAccount ? lockedCls : ''}`}
        />
        {errors.bankAccount && <p className="text-red-500 text-xs mt-1">{errors.bankAccount.message}</p>}
        {isLetterEpid(employee.epid) && <AccountDigitsHint account={watchedAccount} bankName={payroll.bankName} />}
      </div>
      <div className="border-l pl-4">
        <FileUpload
          label="Bank Account Proof (optional)"
          name="bankAccountDoc"
          value={fileUrls.bankProofUrl}
          onChange={(file) => handleFileChange(file, "bankAccountDoc")}
          onRemove={() => handleRemoveFile("bankAccountDoc")}
          disabled={isSubmitting}
          onlyImages={true}
          errorMessage={fileErrors.bankAccountDoc}
        />
      </div>
    </>
  );

  return (
    <>
      <Dialog open={isOpen} onOpenChange={(open) => {
        if (!open) onClose();
      }}>
        <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-xl font-semibold">Edit Employee</DialogTitle>
          </DialogHeader>
          {/* Department page: this popup handles live updates itself (see liveUpdates) */}
          {liveUpdates && <span data-live-safe hidden />}

          {liveGone && (
            <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800">
              {liveGone === "transferred"
                ? "This employee has just been transferred to another department by Admin. Your changes cannot be saved — please close this window."
                : "This employee is no longer in your department (transferred or removed by Admin). Your changes cannot be saved — please close this window."}
            </div>
          )}
          {!liveGone && liveUpdatedLabels.length > 0 && (
            <div className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900">
              Admin updated this employee while you were editing. Updated: <span className="font-medium">{liveUpdatedLabels.join(", ")}</span>.
            </div>
          )}
          {!liveGone && Object.keys(liveConflicts).length > 0 && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 space-y-2">
              <div className="font-semibold">Admin also changed fields you have edited</div>
              {Object.entries(liveConflicts).map(([key, adminValue]) => (
                <div key={key} className="flex flex-col sm:flex-row sm:items-center gap-2 justify-between border-t border-amber-200 pt-2">
                  <div>
                    <span className="font-medium">{liveLabelOf(key)}:</span>{" "}
                    Admin's value <span className="font-mono">"{adminValue || "(empty)"}"</span>,
                    {" "}yours <span className="font-mono">"{String((form.getValues() as any)[key] ?? "") || "(empty)"}"</span>
                  </div>
                  <div className="flex gap-2 shrink-0">
                    <Button type="button" size="sm" variant="outline" onClick={() => applyAdminValue(key)}>Use Admin's</Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => keepMyValue(key)}>Keep mine</Button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <form onSubmit={handleSubmit(onSubmit)} className="space-y-6" encType="multipart/form-data">
            {/* Basic Information */}
            <div className="bg-slate-50 p-4 rounded-lg">
              <h3 className="text-md font-medium mb-4 text-slate-700 border-b pb-2">Basic Information</h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <Label htmlFor="epid">EPID {employee.epid && <span className="text-xs text-muted-foreground ml-2">(Cannot be changed)</span>}</Label>
                  <Input
                    id="epid"
                    {...register("epid")}
                    maxLength={5}
                    placeholder="5 digits or 1 letter + 4 digits"
                    disabled={!!employee.epid} // Lock if editing existing employee with EPID
                    className={`w-full p-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all ${!!employee.epid ? 'bg-slate-100 text-slate-900 font-medium cursor-not-allowed' : ''}`}
                    onChange={(e) => {
                      // 5 digits, or 1 letter followed by 4 digits
                      let value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
                      value = (/^[A-Z]/.test(value) ? value[0] + value.slice(1).replace(/\D/g, '') : value.replace(/\D/g, '')).slice(0, 5);
                      e.target.value = value;
                      // Manually trigger react-hook-form change
                      register("epid").onChange({ target: { value, name: "epid" } } as any);
                    }}
                  />
                  {errors.epid && <p className="text-red-500 text-xs mt-1">{errors.epid.message}</p>}

                  {duplicateEmployee && (
                    <div className="mt-2 p-3 bg-amber-50 border border-amber-200 rounded-md text-sm text-amber-800">
                      <div className="font-semibold flex items-center gap-2">
                        <AlertCircle className="h-4 w-4" />
                        Employee Already Exists
                      </div>
                      <div className="mt-2 text-xs space-y-1 pl-6">
                        <p>Name: <span className="font-medium">{duplicateEmployee.name}</span></p>
                        <p>Department: <span className="font-medium">{duplicateEmployee.departmentName}</span></p>
                        <div className="pt-2 text-amber-700">
                          To add this employee to your department:
                          <ol className="list-decimal ml-4 mt-1 space-y-1">
                            <li>Close this form.</li>
                            <li>Go to <strong>Global Search</strong>.</li>
                            <li>Search by EPID: <strong>{watchedEpid}</strong>.</li>
                            <li>Click <strong>Request Release / Transfer</strong>.</li>
                          </ol>
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Name</label>
                  <input
                    {...register("name")}
                    readOnly={!isAdmin}
                    className={`w-full p-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all ${!isAdmin ? 'bg-slate-100 text-slate-900 font-medium cursor-not-allowed outline-none select-none' : ''}`}
                  />
                  {errors.name && <p className="text-red-500 text-xs mt-1">{errors.name.message}</p>}
                </div>

                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Designation</label>
                  <SearchableSelect
                    options={designationOptions}
                    value={selectedDesignation}
                    onValueChange={(value) => {
                      setSelectedDesignation(value);
                      form.setValue("designation", value);
                    }}
                    placeholder="Select designation..."
                    searchPlaceholder="Search designation..."
                    emptyMessage="No designation found."
                    className={`bg-white ${!isAdmin ? '!opacity-100 bg-slate-100 text-slate-900 font-medium cursor-not-allowed' : ''}`}
                    disabled={!isAdmin || isSubmitting}
                  />
                  {errors.designation && <p className="text-red-500 text-xs mt-1">{errors.designation.message}</p>}
                </div>

                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Employment Status</label>
                  {isDeptLetter ? (
                    <input
                      {...register("employmentStatus")}
                      readOnly
                      className={`w-full p-2 border border-slate-300 rounded-md transition-all ${lockedCls}`}
                    />
                  ) : (
                  <select
                    {...register("employmentStatus")}
                    className="w-full p-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all"
                  >
                    {!watch("employmentStatus") && <option value="" disabled>Select status...</option>}
                    {statusOptions.map((status) => (
                      <option key={status} value={status}>
                        {status}
                      </option>
                    ))}
                  </select>
                  )}
                  {errors.employmentStatus && <p className="text-red-500 text-xs mt-1">{errors.employmentStatus.message}</p>}
                </div>

                {!isLetterEpid(employee.epid) && <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Pay Level</label>
                  <select
                    {...register("payLevel")}
                    className="w-full p-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all"
                  >
                    {PAY_LEVELS.map((level) => (
                      <option key={level} value={level}>
                        {level}
                      </option>
                    ))}
                  </select>
                  {errors.payLevel && <p className="text-red-500 text-xs mt-1">{errors.payLevel.message}</p>}
                </div>}


                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Status</label>
                  <div className="flex items-center space-x-3 mt-2">
                    <label className="flex items-center cursor-pointer">
                      <input
                        type="radio"
                        checked={watch("isActive") === "active"}
                        onChange={() => {
                          form.setValue("isActive", "active");
                          // Clear disable fields when reactivating
                          setDisableReason("");
                          setDisableWefDate("");
                        }}
                        className="sr-only"
                      />
                      <div className={`w-4 h-4 rounded-full border-2 mr-2 ${watch("isActive") === "active"
                        ? "bg-green-500 border-green-500"
                        : "border-gray-300"
                        }`}>
                        {watch("isActive") === "active" && (
                          <div className="w-2 h-2 bg-white rounded-full mx-auto mt-0.5"></div>
                        )}
                      </div>
                      <span className="text-sm font-medium text-green-600">Active</span>
                    </label>
                    <label className={`flex items-center ${isRestricted ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}
                      onClick={(e) => {
                        if (isRestricted) {
                          e.preventDefault();
                          toast({
                            variant: "destructive",
                            title: "Cannot Disable Employee",
                            description: isAdmin
                              ? "Admins can only disable reported employees after the 25th of the month."
                              : "This employee is included in the current month's attendance report."
                          });
                        }
                      }}
                    >
                      <input
                        type="radio"
                        checked={watch("isActive") === "inactive"}
                        onChange={() => {
                          if (isRestricted) return;
                          // Open the disable reason modal instead of directly setting inactive
                          if (employee.isActive !== "inactive") {
                            setShowDisableModal(true);
                          }
                        }}
                        className="sr-only"
                        disabled={isRestricted}
                      />
                      <div className={`w-4 h-4 rounded-full border-2 mr-2 ${watch("isActive") === "inactive"
                        ? "bg-orange-500 border-orange-500"
                        : "border-gray-300"
                        }`}>
                        {watch("isActive") === "inactive" && (
                          <div className="w-2 h-2 bg-white rounded-full mx-auto mt-0.5"></div>
                        )}
                      </div>
                      <span className="text-sm font-medium text-orange-600">Disabled</span>
                    </label>
                  </div>
                  {/* Show disable reason if already inactive */}
                  {watch("isActive") === "inactive" && disableReason && (
                    <p className="text-xs text-muted-foreground mt-2">
                      Reason: {DISABLE_REASONS.find(r => r.value === disableReason)?.label || disableReason}
                      {disableWefDate && ` (WEF ${disableWefDate})`}
                    </p>
                  )}
                  {errors.isActive && <p className="text-red-500 text-xs mt-1">{errors.isActive.message}</p>}
                </div>

                {!isLetterEpid(employee.epid) && <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Salary Register No.</label>
                  <SearchableSelect
                    options={registerNoOptions}
                    value={selectedSalaryRegisterNo}
                    onValueChange={(value) => {
                      setSelectedSalaryRegisterNo(value);
                      form.setValue("salaryRegisterNo" as any, value);
                    }}
                    placeholder="Select register no..."
                    searchPlaceholder="Search register no..."
                    emptyMessage="No register number found."
                    className={`bg-white ${!isAdmin ? '!opacity-100 bg-slate-100 text-slate-900 font-medium cursor-not-allowed' : ''}`}
                    disabled={!isAdmin || isSubmitting}
                  />
                </div>}

                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Salary Assistant <span className="text-red-500">*</span></label>
                  <SearchableSelect
                    options={assistantOptions}
                    value={selectedSalaryAsstt}
                    onValueChange={(value) => {
                      setSelectedSalaryAsstt(value);
                      form.setValue("salary_asstt" as any, value);
                    }}
                    placeholder="Select salary assistant..."
                    searchPlaceholder="Search salary assistant..."
                    emptyMessage="No salary assistant found."
                    className={`bg-white ${!isAdmin ? '!opacity-100 bg-slate-100 text-slate-900 font-medium cursor-not-allowed' : ''}`}
                    disabled={!isAdmin || isSubmitting}
                  />
                </div>

                {/* Remarks Field */}
                <div className="col-span-1 sm:col-span-2">
                  <label className="block text-sm font-medium text-slate-700 mb-1">Remarks</label>
                  <textarea
                    {...register("remarks" as any)}
                    rows={2}
                    placeholder="Add any notes or remarks about this employee..."
                    className="w-full p-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all resize-none"
                    disabled={isSubmitting}
                  />
                </div>

                {/* Transfer Button - Only show for active employees without pending transfer (department side only) */}
                {department && watch("isActive") === "active" && !employee.transferStatus && (
                  <div className="col-span-1 sm:col-span-2">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => setShowTransferModal(true)}
                      className="w-full border-blue-500 text-blue-600 hover:bg-blue-50"
                    >
                      <ArrowRightLeft className="mr-2 h-4 w-4" />
                      Transfer to Another Department
                    </Button>
                  </div>
                )}

                {/* Show pending transfer status */}
                {employee.transferStatus === "pending" && (
                  <div className="col-span-1 sm:col-span-2 p-3 bg-yellow-50 border border-yellow-200 rounded-md">
                    <p className="text-sm text-yellow-800 flex items-center gap-2">
                      ⏳ This employee has a pending transfer request.
                    </p>
                  </div>
                )}

                {/* Show rejection remarks if exists */}
                {rejectedRequest && !employee.transferStatus && (
                  <div className="col-span-1 sm:col-span-2 p-3 bg-red-50 border border-red-200 rounded-md">
                    <p className="text-sm font-semibold text-red-800 mb-1">
                      Last Transfer Request Rejected by {rejectedRequest.toDepartmentName}
                    </p>
                    <p className="text-sm text-red-700 whitespace-pre-wrap">
                      {rejectedRequest.rejectionRemarks}
                    </p>
                    <p className="text-xs text-red-500 mt-2">
                      Rejected on: {new Date(rejectedRequest.processedAt!).toLocaleDateString()}
                    </p>
                  </div>
                )}
              </div>
            </div>


            {/* Wages payroll (letter EPIDs only) */}
            {isLetterEpid(employee.epid) && (
              <WagePayrollFields
                value={payroll}
                onChange={(patch) => setPayroll((p) => ({ ...p, ...patch }))}
                errors={payrollErrors}
                disabled={isSubmitting}
                lockedKeys={lockedKeys}
                note={isDeptLetter ? "Fields already filled in can be changed only by the Accounts, Bill or Students Section." : undefined}
                designation={watch("designation")}
                departmentId={employee.departmentId}
                bankAccountSlot={showBank ? bankAccountFields : undefined}
                epfLetterSlot={<EpfLetterUpload employeeId={employee.id} url={(employee as any).epfLetterUrl} uploadedAt={(employee as any).epfLetterAt} isAdmin={isAdmin} disabled={isSubmitting} />}
              />
            )}

            {isLetterEpid(employee.epid) && <EmployeeFilledPanel employeeId={employee.id} />}

            {/* Document upload fields */}
            <div className="bg-slate-50 p-4 rounded-lg">
              <h3 className="text-md font-medium mb-4 text-slate-700 border-b pb-2">Documents</h3>

              {/* Term Expiry Date and Term Extension Letter - Only for non-Permanent employees */}
              {(isLetterEpid(employee.epid) || watch("employmentStatus") !== "Permanent") && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 mb-6 pb-6 border-b">
                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">Term Expiry Date{requiresTermExpiry(employee.epid) && <span className="text-red-500"> *</span>}</label>
                    <input
                      type="date"
                      {...register("termExpiry")}
                      className="w-full p-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all"
                    />
                    {errors.termExpiry && <p className="text-red-500 text-xs mt-1">{errors.termExpiry.message}</p>}
                  </div>

                  {showsTermExpiry(employee.epid, watch("employmentStatus")) && (
                    <div className="border-l pl-4">
                      <FileUpload
                        label="Term Extension Letter"
                        name="termExtensionDoc"
                        value={fileUrls.termExtensionUrl}
                        onChange={(file) => handleFileChange(file, "termExtensionDoc")}
                        onRemove={() => handleRemoveFile("termExtensionDoc")}
                        disabled={isSubmitting}
                        onlyImages={true}
                        errorMessage={fileErrors.termExtensionDoc}
                      />
                    </div>
                  )}
                </div>
              )}

              {/* Other document fields */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                {showPan && (
                  <>
                    <div>
                      <label className="block text-sm font-medium text-slate-700 mb-1">PAN Number</label>
                      <input
                        {...register("panNumber")}
                        readOnly={lockPan}
                        className={`w-full p-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all ${lockPan ? lockedCls : ''}`}
                      />
                      {errors.panNumber && <p className="text-red-500 text-xs mt-1">{errors.panNumber.message}</p>}
                    </div>

                    <div className="border-l pl-4">
                      <FileUpload
                        label="PAN Card"
                        name="panCardDoc"
                        value={fileUrls.panCardUrl}
                        onChange={(file) => handleFileChange(file, "panCardDoc")}
                        onRemove={() => handleRemoveFile("panCardDoc")}
                        disabled={isSubmitting}
                        onlyImages={true}
                        errorMessage={fileErrors.panCardDoc}
                      />
                    </div>
                  </>
                )}

                {/* Regular staff: all bank details together here (wage staff have them under Wages payroll) */}
                {showBank && !isLetterEpid(employee.epid) && (
                  <>
                    {bankAccountFields}
                    <div>
                      <label className="block text-sm font-medium text-slate-700 mb-1">Bank Name <span className="text-xs text-slate-400">(optional)</span></label>
                      <input
                        {...register("bankName")}
                        className="w-full p-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all"
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-slate-700 mb-1">IFSC <span className="text-xs text-slate-400">(optional)</span></label>
                      <input
                        {...register("ifsc")}
                        maxLength={11}
                        className="w-full p-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all uppercase"
                      />
                      {errors.ifsc && <p className="text-red-500 text-xs mt-1">{String(errors.ifsc.message)}</p>}
                    </div>
                  </>
                )}

                {showAadhar && (
                  <>
                    <div>
                      <label className="block text-sm font-medium text-slate-700 mb-1">Aadhar Number</label>
                      <input
                        {...register("aadharCard")}
                        readOnly={lockAadhar}
                        className={`w-full p-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all ${lockAadhar ? lockedCls : ''}`}
                      />
                      {errors.aadharCard && <p className="text-red-500 text-xs mt-1">{errors.aadharCard.message}</p>}
                    </div>

                    <div className="border-l pl-4">
                      <FileUpload
                        label="Aadhar Card"
                        name="aadharCardDoc"
                        value={fileUrls.aadharCardUrl}
                        onChange={(file) => handleFileChange(file, "aadharCardDoc")}
                        onRemove={() => handleRemoveFile("aadharCardDoc")}
                        disabled={isSubmitting}
                        onlyImages={true}
                        errorMessage={fileErrors.aadharCardDoc}
                      />
                    </div>
                  </>
                )}

                {showCategory && (
                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">Employee Category <span className="text-xs text-slate-400">(optional)</span></label>
                    <select
                      {...register("employeeCategory")}
                      className="w-full p-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all bg-white"
                    >
                      <option value="">Not set</option>
                      <option value="Teaching">Teaching</option>
                      <option value="Non-Teaching">Non-Teaching</option>
                    </select>
                  </div>
                )}

                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Office Memo No</label>
                  <input
                    {...register("officeMemoNo")}
                    className="w-full p-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all"
                  />
                  {errors.officeMemoNo && <p className="text-red-500 text-xs mt-1">{errors.officeMemoNo.message}</p>}
                </div>

                <div className="border-l pl-4">
                  <FileUpload
                    label="Office Memo"
                    name="officeMemoDoc"
                    value={fileUrls.officeMemoUrl}
                    onChange={(file) => handleFileChange(file, "officeMemoDoc")}
                    onRemove={() => handleRemoveFile("officeMemoDoc")}
                    disabled={isSubmitting}
                    onlyImages={true}
                    errorMessage={fileErrors.officeMemoDoc}
                  />
                </div>

                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Joining Date</label>
                  <input
                    type="date"
                    {...register("joiningDate")}
                    readOnly={isDeptLetter}
                    className={`w-full p-2 border border-slate-300 rounded-md focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all ${isDeptLetter ? lockedCls : ''}`}
                  />
                  {errors.joiningDate && <p className="text-red-500 text-xs mt-1">{errors.joiningDate.message}</p>}
                </div>

                <div className="border-l pl-4">
                  <FileUpload
                    label="Joining Report"
                    name="joiningReportDoc"
                    value={fileUrls.joiningReportUrl}
                    onChange={(file) => handleFileChange(file, "joiningReportDoc")}
                    onRemove={() => handleRemoveFile("joiningReportDoc")}
                    disabled={isSubmitting}
                    onlyImages={true}
                    errorMessage={fileErrors.joiningReportDoc}
                  />
                </div>
              </div>
            </div>

            {/* Submit Button */}
            <div className="flex justify-end gap-2 pt-4 border-t">
              <Button
                type="button"
                variant="outline"
                onClick={onClose}
                className="w-32 px-4 py-2"
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={isSubmitting || !!liveGone}
                className="w-32 bg-blue-600 hover:bg-blue-700 text-white px-4 py-2"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Saving...
                  </>
                ) : (
                  "Save Changes"
                )}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Disable Reason Modal */}
      <DisableReasonModal
        isOpen={showDisableModal}
        onClose={() => setShowDisableModal(false)}
        onConfirm={(reason, wefDate) => {
          setDisableReason(reason);
          setDisableWefDate(wefDate);
          form.setValue("isActive", "inactive");
          setShowDisableModal(false);
        }}
        employeeName={employee.name}
      />

      {/* Transfer Modal */}
      <TransferModal
        isOpen={showTransferModal}
        onClose={() => setShowTransferModal(false)}
        onSuccess={() => {
          setShowTransferModal(false);
          onSuccess?.();
        }}
        employeeId={employee.id}
        employeeName={employee.name}
        currentDepartmentId={employee.departmentId}
        currentDepartmentName={department?.name || "Unknown"}
        hodName={department?.hodName || ""}
      />
    </>
  );
}

/** Read-only: the photo and education the employee filled in on the Pay Slip page */
function EmployeeFilledPanel({ employeeId }: { employeeId: number }) {
  const [data, setData] = useState<{ hasPhoto: boolean; education: { id: number; qualification: string; subject: string; boardUniversity: string; passingYear: number | null; marks: string }[] } | null>(null);
  const [done, setDone] = useState(false);
  useEffect(() => {
    let live = true;
    fetch(`/api/employee-profile/${employeeId}`, {
      credentials: "include",
      headers: { "x-session-token": localStorage.getItem("adminSessionToken") || "" },
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (live) setData(d); })
      .catch(() => { })
      .finally(() => { if (live) setDone(true); });
    return () => { live = false; };
  }, [employeeId]);

  const empty = done && (!data || (!data.hasPhoto && data.education.length === 0));
  return (
    <div className="bg-slate-50 p-4 rounded-lg">
      <h3 className="text-md font-medium mb-3 text-slate-700 border-b pb-2">Filled in by the employee</h3>
      {!done && <Loader2 className="h-4 w-4 animate-spin text-slate-400" />}
      {empty && <p className="text-sm text-slate-500">Nothing added yet by the employee.</p>}
      {done && data && !empty && (
        <div className="flex flex-wrap gap-4">
          {data.hasPhoto && <img src={`/api/employee-profile/${employeeId}/photo`} alt="Employee photo" className="h-20 w-20 rounded-full object-cover border" />}
          {data.education.length > 0 && (
            <ul className="text-sm text-slate-700 space-y-1 min-w-0 flex-1">
              {data.education.map((e) => (
                <li key={e.id}>
                  <span className="font-medium">{e.qualification}</span>
                  {[e.subject, e.boardUniversity, e.passingYear ? String(e.passingYear) : "", e.marks].filter(Boolean).map((t) => ` · ${t}`).join("")}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
