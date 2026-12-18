// Detailed view of the admin Claim Forms list: more columns, sorting, extra filters,
// bulk accept / process, and the payroll entry list (print and Excel) that the dealing
// assistant types into the payroll from.
import { useEffect, useMemo, useRef, useState } from "react";
import * as XLSX from "xlsx";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { ArrowDown, ArrowUp, ArrowUpDown, Check, CheckCheck, FileSpreadsheet, Loader2, Printer, X } from "lucide-react";
import { ClaimStatusBadge } from "@/pages/claim-forms";
import { getAdminAccess } from "@/lib/admin-access";
import { codesForUserCode } from "@shared/sections";
import {
  CLAIM_FORM_DEFS, CLAIM_FORM_TYPES, CLAIM_STATUS_LABELS,
  claimSummary, formatClaimDate, localToday, monthLabel,
  type ClaimBulkResult, type ClaimForm, type ClaimFormType,
} from "@shared/claimForms";

// ── Helpers ──────────────────────────────────────────────────────────────────

const STORE_KEY = "claimFormsDetailed";
const LIST_KEY = ["/api/admin/claim-forms"];
const COUNT_KEY = ["/api/admin/claim-forms/count"];

const HRA_SHORT: Record<string, string> = { rented: "Rented", rent_contribution: "Rent contribution", own_house: "Own house" };
const PCA_SHORT: Record<string, string> = { continuing: "Continuing", new: "New", transfer: "Transfer", unknown: "Not checked" };

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

/** Natural order: "9" before "10", case-insensitive */
export function naturalCompare(a: string, b: string): number {
  return String(a).localeCompare(String(b), "en", { numeric: true, sensitivity: "base" });
}

const money = (n: unknown) => Number(n || 0).toLocaleString("en-IN");
const regNo = (c: ClaimForm) => c.currentRegisterNo || c.snapshot.salaryRegisterNo || "";
const deptOf = (c: ClaimForm) => c.currentDepartmentName || c.snapshot.departmentName || "";
const childrenOf = (c: ClaimForm): any[] => (Array.isArray(c.data.children) ? c.data.children : []);
const eligibleMonths = (c: ClaimForm) => (Array.isArray(c.data.months) ? c.data.months : []).filter((m: any) => Number(m?.amount) > 0).length;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Dealing-assistant codes this login may act on (null = all, super admin). The server
 * checks this again on every action; here it only decides which row buttons to show.
 */
function myAssistantCodes(): string[] | null {
  if (getAdminAccess().isSuperAdmin) return null;
  try {
    const code = String(JSON.parse(localStorage.getItem("admin") || "{}").userCode || "").trim().toUpperCase();
    return code && code !== "ALL" && code !== "VEW" ? codesForUserCode(code) : [];
  } catch {
    return [];
  }
}

/** The local calendar day (YYYY-MM-DD) of an ISO timestamp */
function localDay(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const dateTime = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "—");

/** What is special about a form, in a few words */
function detailsText(c: ClaimForm): string {
  switch (c.formType) {
    case "hra": return HRA_SHORT[c.data.option] || "";
    case "pca": return PCA_SHORT[c.data.category] || "";
    case "conveyance": return [c.data.vehicleType, c.data.vehicleRegNo, plural(eligibleMonths(c), "month")].filter(Boolean).join(" · ");
    case "cea": return plural(childrenOf(c).length, "child").replace("childs", "children");
    default: return "";
  }
}

/** Amount that is payable through the payroll (conveyance and CEA only) */
function amountOf(c: ClaimForm): number | null {
  return c.formType === "conveyance" || c.formType === "cea" ? Number(c.data.payable || 0) : null;
}

function childrenText(c: ClaimForm): string {
  return childrenOf(c).map((ch) => `${ch.name}${ch.className ? ` (${ch.className})` : ""}`).join(", ");
}

function dispatchText(c: ClaimForm): string {
  return [c.dispatchNo, formatClaimDate(c.dispatchDate)].filter(Boolean).join(" / ");
}

function printedOn(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getDate())}-${p(d.getMonth() + 1)}-${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// Columns of each form type in the payroll entry list (print and Excel use the same ones)
interface Col { head: string; get: (c: ClaimForm) => string | number; num?: boolean }

const TYPE_COLS: Record<ClaimFormType, Col[]> = {
  npa: [{ head: "W.e.f.", get: (c) => formatClaimDate(c.data.wefDate) }],
  hra: [
    { head: "W.e.f.", get: (c) => formatClaimDate(c.data.wefDate) },
    { head: "Certified", get: (c) => HRA_SHORT[c.data.option] || "" },
  ],
  pca: [
    { head: "Period", get: (c) => claimSummary(c) },
    { head: "Category", get: (c) => PCA_SHORT[c.data.category] || "" },
  ],
  conveyance: [
    { head: "Quarter", get: (c) => claimSummary(c) },
    { head: "Vehicle", get: (c) => String(c.data.vehicleType || "") },
    { head: "Reg. of vehicle", get: (c) => String(c.data.vehicleRegNo || "") },
    { head: "Months", get: (c) => eligibleMonths(c), num: true },
    { head: "Allowance", get: (c) => Number(c.data.amount || 0), num: true },
    { head: "DA", get: (c) => Number(c.data.da || 0), num: true },
    { head: "Payable", get: (c) => Number(c.data.payable || 0), num: true },
  ],
  cea: [
    { head: "Session", get: (c) => String(c.data.session || "") },
    { head: "Children", get: (c) => childrenText(c) },
    { head: "Claimed", get: (c) => Number(c.data.total || 0), num: true },
    { head: "Already received", get: (c) => Number(c.data.amountAlreadyReceived || 0), num: true },
    { head: "Payable", get: (c) => Number(c.data.payable || 0), num: true },
  ],
};
/** Columns of TYPE_COLS that get a total row, by head */
const TOTAL_HEADS: Record<ClaimFormType, string[]> = {
  npa: [], hra: [], pca: [],
  conveyance: ["Allowance", "DA", "Payable"],
  cea: ["Claimed", "Already received", "Payable"],
};

const COMMON_COLS: Col[] = [
  { head: "Reg. No.", get: regNo },
  { head: "Employee ID", get: (c) => c.epid },
  { head: "Name", get: (c) => c.snapshot.name },
  { head: "Designation", get: (c) => c.snapshot.designation },
  { head: "Department", get: deptOf },
];

/** Forms grouped by type (in the fixed order), each group in payroll order: Register No., then Employee ID */
function groupForPayroll(rows: ClaimForm[]): Array<{ type: ClaimFormType; items: ClaimForm[] }> {
  return CLAIM_FORM_TYPES
    .map((type) => ({
      type,
      items: rows.filter((c) => c.formType === type)
        .sort((a, b) => naturalCompare(regNo(a), regNo(b)) || naturalCompare(a.epid, b.epid)),
    }))
    .filter((g) => g.items.length > 0);
}

function sumOf(items: ClaimForm[], col: Col): number {
  return items.reduce((s, c) => s + Number(col.get(c) || 0), 0);
}

function printPayrollList(rows: ClaimForm[], filtersText: string): boolean {
  const w = window.open("", "_blank");
  if (!w) return false;
  const groups = groupForPayroll(rows);
  let grand = 0;

  const sections = groups.map(({ type, items }) => {
    const typeCols = TYPE_COLS[type];
    const totals = TOTAL_HEADS[type];
    const heads = ["S.No.", ...COMMON_COLS.map((c) => c.head), ...typeCols.map((c) => c.head), "Reference", "Dispatch No. / Date", "Entered"];
    const body = items.map((c, i) => {
      const cells = [
        `<td class="c">${i + 1}</td>`,
        ...COMMON_COLS.map((col) => `<td>${esc(col.get(c))}</td>`),
        ...typeCols.map((col) => (col.num ? `<td class="r">${esc(money(col.get(c)))}</td>` : `<td>${esc(col.get(c))}</td>`)),
        `<td class="ref">${esc(c.refNo)}</td>`,
        `<td>${esc(dispatchText(c))}</td>`,
        `<td class="tick"></td>`,
      ];
      return `<tr>${cells.join("")}</tr>`;
    }).join("");

    let totalRow = "";
    if (totals.length) {
      const first = typeCols.findIndex((c) => totals.includes(c.head));
      const lead = 1 + COMMON_COLS.length + first;
      const mid = typeCols.slice(first).map((col) => (totals.includes(col.head) ? `<td class="r">${esc(money(sumOf(items, col)))}</td>` : "<td></td>")).join("");
      totalRow = `<tr class="tot"><td colspan="${lead}" class="r">TOTAL (${items.length})</td>${mid}<td colspan="3"></td></tr>`;
      const payable = typeCols.find((c) => c.head === "Payable");
      if (payable) grand += sumOf(items, payable);
    }

    return `<h2>${esc(CLAIM_FORM_DEFS[type].title)} (${items.length})</h2>
      <table><thead><tr>${heads.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${body}${totalRow}</tbody></table>`;
  }).join("");

  const hasMoney = groups.some((g) => TOTAL_HEADS[g.type].length > 0);
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>Claim Forms - Payroll Entry List</title>
    <style>
      @page { size: A4 landscape; margin: 10mm }
      body { font-family: Arial, Helvetica, sans-serif; font-size: 9.5pt; margin: 0; color: #000 }
      h1 { font-size: 14pt; margin: 0 0 3px }
      h2 { font-size: 11pt; margin: 14px 0 4px; page-break-after: avoid }
      .meta { margin: 0 0 2px; font-size: 9pt; color: #222 }
      table { width: 100%; border-collapse: collapse; margin-bottom: 6px }
      th, td { border: 1px solid #444; padding: 2px 4px; vertical-align: top; text-align: left; overflow-wrap: anywhere }
      th { background: #ddd; -webkit-print-color-adjust: exact; print-color-adjust: exact; font-size: 9pt }
      thead { display: table-header-group }
      tr { page-break-inside: avoid }
      .r { text-align: right; white-space: nowrap } .c { text-align: center }
      .ref { font-family: "Courier New", monospace; font-size: 8pt }
      .tick { width: 14mm }
      .tot td { font-weight: bold; background: #f0f0f0; -webkit-print-color-adjust: exact; print-color-adjust: exact }
      .foot { margin-top: 14px; page-break-inside: avoid }
      .sign { display: flex; justify-content: flex-end; gap: 60px; margin-top: 46px }
      .sign div { border-top: 1px solid #000; padding-top: 3px; min-width: 55mm; text-align: center }
    </style></head><body>
    <h1>Claim Forms &mdash; Payroll Entry List</h1>
    <p class="meta">${esc(filtersText)}</p>
    <p class="meta">Printed on ${esc(printedOn())} &middot; Forms: ${rows.length}</p>
    ${sections}
    <div class="foot">
      ${hasMoney ? `<p><b>Grand total payable (Conveyance + CEA): Rs. ${esc(money(grand))}</b></p>` : ""}
      <div class="sign"><div>Dealing Assistant</div><div>Section Officer</div></div>
    </div>
    <script>setTimeout(function(){window.print()},300)</script></body></html>`);
  w.document.close();
  return true;
}

function exportExcel(rows: ClaimForm[]) {
  const wb = XLSX.utils.book_new();
  for (const { type, items } of groupForPayroll(rows)) {
    const typeCols = TYPE_COLS[type];
    const heads = [...COMMON_COLS.map((c) => c.head), ...typeCols.map((c) => c.head), "Reference", "Dispatch No.", "Dispatch date", "Status", "Paybill month"];
    const data = items.map((c) => [
      ...COMMON_COLS.map((col) => col.get(c)),
      ...typeCols.map((col) => col.get(c)),
      c.refNo, c.dispatchNo || "", formatClaimDate(c.dispatchDate), CLAIM_STATUS_LABELS[c.status] || c.status, c.processedMonth ? monthLabel(c.processedMonth) : "",
    ]);
    const ws = XLSX.utils.aoa_to_sheet([heads, ...data]);
    ws["!cols"] = heads.map((h) => ({ wch: Math.max(h.length + 2, 12) }));
    XLSX.utils.book_append_sheet(wb, ws, CLAIM_FORM_DEFS[type].shortTitle);
  }
  XLSX.writeFile(wb, `claim-forms-payroll-${localToday()}.xlsx`);
}

// ── Sorting ──────────────────────────────────────────────────────────────────

type SortKey = "regNo" | "epid" | "name" | "dept" | "form" | "for" | "amount" | "ref" | "dispatch" | "received" | "asst" | "status" | "month";
interface SortState { key: SortKey; dir: "asc" | "desc" }

function sortValue(c: ClaimForm, key: SortKey): string | number | null {
  const v: Record<SortKey, string | number | null | undefined> = {
    regNo: regNo(c), epid: c.epid, name: c.snapshot.name, dept: deptOf(c),
    form: CLAIM_FORM_DEFS[c.formType]?.shortTitle, for: c.periodKey, amount: amountOf(c),
    ref: c.refNo, dispatch: c.dispatchDate, received: c.sentAt, asst: c.currentDealingAssistant,
    status: CLAIM_STATUS_LABELS[c.status], month: c.processedMonth,
  };
  const x = v[key];
  return x === undefined || x === "" ? null : x;
}

function compareBy(a: ClaimForm, b: ClaimForm, { key, dir }: SortState): number {
  const x = sortValue(a, key), y = sortValue(b, key);
  if (x === null && y === null) return 0;
  if (x === null) return 1;   // empty values go last, whatever the direction
  if (y === null) return -1;
  const r = typeof x === "number" && typeof y === "number" ? x - y : naturalCompare(String(x), String(y));
  return dir === "asc" ? r : -r;
}

interface Stored { sort: SortState; dept: string; from: string; to: string; month: string }
const DEFAULTS: Stored = { sort: { key: "received", dir: "desc" }, dept: "all", from: "", to: "", month: "" };

function loadStored(): Stored {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY) || "{}");
    return {
      sort: s.sort && typeof s.sort.key === "string" && (s.sort.dir === "asc" || s.sort.dir === "desc") ? s.sort : DEFAULTS.sort,
      dept: typeof s.dept === "string" ? s.dept : "all",
      from: typeof s.from === "string" ? s.from : "",
      to: typeof s.to === "string" ? s.to : "",
      month: typeof s.month === "string" ? s.month : "",
    };
  } catch {
    return DEFAULTS;
  }
}

const COLUMNS: Array<{ key: SortKey | null; label: string; className?: string }> = [
  { key: "regNo", label: "Reg. No." },
  { key: "epid", label: "ID" },
  { key: "name", label: "Name" },
  { key: "dept", label: "Department" },
  { key: "form", label: "Form" },
  { key: "for", label: "For" },
  { key: null, label: "Details" },
  { key: "amount", label: "Amount", className: "text-right" },
  { key: "ref", label: "Reference" },
  { key: "dispatch", label: "Dispatch" },
  { key: "received", label: "Received" },
  { key: "asst", label: "D. Asst." },
  { key: "status", label: "Status" },
  { key: "month", label: "Paybill month" },
];

// ── Component ────────────────────────────────────────────────────────────────

export interface ClaimFormsDetailedProps {
  claims: ClaimForm[];
  isLoading: boolean;
  onOpen: (id: number) => void;
  canAct: boolean;
  filtersLabel: string;
}

export function ClaimFormsDetailed({ claims, isLoading, onOpen, canAct, filtersLabel }: ClaimFormsDetailedProps) {
  const { toast } = useToast();
  const [stored] = useState(loadStored);
  const [sort, setSort] = useState<SortState>(stored.sort);
  const [dept, setDept] = useState(stored.dept);
  const [from, setFrom] = useState(stored.from);
  const [to, setTo] = useState(stored.to);
  const [month, setMonth] = useState(stored.month);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  /** Forms waiting for the paybill month before they are marked as processed (null = dialog closed) */
  const [processIds, setProcessIds] = useState<number[] | null>(null);
  const [myCodes] = useState(myAssistantCodes);
  const mayAct = (c: ClaimForm) => canAct && (myCodes === null || myCodes.includes(String(c.currentDealingAssistant || "").toUpperCase()));
  const [processMonth, setProcessMonth] = useState(localToday().slice(0, 7));
  const [skipped, setSkipped] = useState<ClaimBulkResult["skipped"] | null>(null);
  const headerBox = useRef<HTMLInputElement>(null);

  useEffect(() => {
    try { localStorage.setItem(STORE_KEY, JSON.stringify({ sort, dept, from, to, month })); } catch { /* storage may be blocked */ }
  }, [sort, dept, from, to, month]);

  const departments = useMemo(() => Array.from(new Set(claims.map(deptOf).filter(Boolean))).sort(naturalCompare), [claims]);

  const rows = useMemo(() => {
    return claims
      .filter((c) => {
        if (dept !== "all" && deptOf(c) !== dept) return false;
        if (from || to) {
          const day = localDay(c.sentAt);
          if (!day || (from && day < from) || (to && day > to)) return false;
        }
        if (month && c.processedMonth !== month) return false;
        return true;
      })
      .sort((a, b) => compareBy(a, b, sort) || b.id - a.id);
  }, [claims, dept, from, to, month, sort]);

  // Forget selected forms that are no longer in the list
  useEffect(() => {
    setSelected((old) => {
      if (old.size === 0) return old;
      const visible = new Set(rows.map((c) => c.id));
      const next = new Set(Array.from(old).filter((id) => visible.has(id)));
      return next.size === old.size ? old : next;
    });
  }, [rows]);

  const selectedRows = useMemo(() => rows.filter((c) => selected.has(c.id)), [rows, selected]);
  const allSelected = rows.length > 0 && selectedRows.length === rows.length;
  useEffect(() => {
    if (headerBox.current) headerBox.current.indeterminate = selectedRows.length > 0 && !allSelected;
  }, [selectedRows.length, allSelected]);

  const acceptable = selectedRows.filter((c) => mayAct(c) && c.status === "sent");
  const processable = selectedRows.filter((c) => mayAct(c) && (c.status === "sent" || c.status === "accepted"));

  const summary = useMemo(() => {
    const total = (t: ClaimFormType) => rows.filter((c) => c.formType === t).reduce((s, c) => s + Number(c.data.payable || 0), 0);
    const has = (t: ClaimFormType) => rows.some((c) => c.formType === t);
    return [
      plural(rows.length, "form"),
      has("conveyance") ? `Conveyance Rs. ${money(total("conveyance"))} payable` : "",
      has("cea") ? `CEA Rs. ${money(total("cea"))} payable` : "",
    ].filter(Boolean).join(" · ");
  }, [rows]);

  const extraFiltersText = [
    dept !== "all" ? `Department: ${dept}` : "",
    from ? `Received from: ${formatClaimDate(from)}` : "",
    to ? `Received to: ${formatClaimDate(to)}` : "",
    month ? `Paybill month: ${monthLabel(month)}` : "",
  ].filter(Boolean).join(" · ");

  const hasExtra = dept !== "all" || !!from || !!to || !!month;
  const clearExtra = () => { setDept("all"); setFrom(""); setTo(""); setMonth(""); };

  const toggleSort = (key: SortKey) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === "asc" ? "desc" : "asc" } : { key, dir: "asc" }));

  const toggleRow = (id: number, on: boolean) =>
    setSelected((old) => { const next = new Set(old); if (on) next.add(id); else next.delete(id); return next; });

  const toggleAll = (on: boolean) => setSelected(on ? new Set(rows.map((c) => c.id)) : new Set());

  const printRows = selectedRows.length ? selectedRows : rows;
  const doPrint = () => {
    if (printRows.length === 0) return;
    const text = [filtersLabel, extraFiltersText, selectedRows.length ? "Selected forms only" : ""].filter(Boolean).join(" · ");
    if (!printPayrollList(printRows, text)) toast({ title: "Allow pop-ups to print", variant: "destructive" });
  };
  const doExcel = () => {
    if (printRows.length === 0) return;
    try { exportExcel(printRows); } catch (e: any) { toast({ title: "Could not make the Excel file", description: e?.message, variant: "destructive" }); }
  };

  const runBulk = async (action: "accept" | "process", ids: number[]) => {
    if (ids.length === 0) return;
    setBusy(true);
    try {
      const body: Record<string, unknown> = { action, ids };
      if (action === "process") body.month = processMonth;
      const result: ClaimBulkResult = await (await apiRequest("POST", "/api/admin/claim-forms/bulk", body)).json();
      const done = result.done?.length ?? 0;
      const skip = result.skipped || [];
      const verb = action === "accept" ? "accepted" : "processed";
      toast({ title: `${plural(done, "form")} ${verb}`, description: skip.length ? `${skip.length} skipped. See the list.` : undefined });
      if (skip.length) setSkipped(skip);
      const finished = new Set(result.done || []);
      setSelected((old) => new Set(Array.from(old).filter((id) => !finished.has(id))));
      setProcessIds(null);
      queryClient.invalidateQueries({ queryKey: LIST_KEY });
      queryClient.invalidateQueries({ queryKey: COUNT_KEY });
    } catch (e: any) {
      toast({ title: "Failed", description: e?.message, variant: "destructive" });
    }
    setBusy(false);
  };

  const showBoxes = canAct;
  const colCount = COLUMNS.length + (showBoxes ? 2 : 0);

  return (
    <div className="space-y-3">
      <div className="rounded-lg border bg-white p-3 space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1">
            <Label htmlFor="cfd-dept" className="text-xs">Department</Label>
            <Select value={dept} onValueChange={setDept}>
              <SelectTrigger id="cfd-dept" className="w-64"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All</SelectItem>
                {departments.map((d) => <SelectItem key={d} value={d}>{d}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label htmlFor="cfd-from" className="text-xs">Received from</Label>
            <Input id="cfd-from" type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} className="w-40" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="cfd-to" className="text-xs">Received to</Label>
            <Input id="cfd-to" type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} className="w-40" />
          </div>
          <div className="space-y-1">
            <Label htmlFor="cfd-month" className="text-xs">Paybill month</Label>
            <Input id="cfd-month" type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="w-44" />
          </div>
          <Button variant="outline" size="sm" disabled={!hasExtra} onClick={clearExtra}><X className="h-4 w-4 mr-1" /> Clear</Button>
          <div className="ml-auto flex flex-wrap gap-2">
            <Button variant="outline" size="sm" disabled={rows.length === 0} onClick={doPrint}>
              <Printer className="h-4 w-4 mr-1" /> Print payroll list{selectedRows.length ? ` (${selectedRows.length} selected)` : ""}
            </Button>
            <Button variant="outline" size="sm" disabled={rows.length === 0} onClick={doExcel}>
              <FileSpreadsheet className="h-4 w-4 mr-1" /> Excel
            </Button>
          </div>
        </div>
        <p className="text-sm text-slate-600" aria-live="polite">{isLoading ? "Loading…" : summary}</p>
      </div>

      {showBoxes && selectedRows.length > 0 && (
        <div className="sticky top-2 z-30 flex flex-wrap items-center gap-2 rounded-lg border border-blue-300 bg-blue-50 px-3 py-2 shadow-sm" role="region" aria-label="Selected forms">
          <span className="text-sm font-medium">{selectedRows.length} selected</span>
          <Button size="sm" disabled={busy || acceptable.length === 0} onClick={() => runBulk("accept", acceptable.map((c) => c.id))}>
            {busy ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Check className="h-4 w-4 mr-1" />} Accept ({acceptable.length})
          </Button>
          <Button size="sm" variant="outline" disabled={busy || processable.length === 0} onClick={() => setProcessIds(processable.map((c) => c.id))}>
            <CheckCheck className="h-4 w-4 mr-1" /> Mark as processed ({processable.length})
          </Button>
          <Button size="sm" variant="outline" onClick={doPrint}><Printer className="h-4 w-4 mr-1" /> Print selected</Button>
          <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>Clear</Button>
        </div>
      )}

      <div className="rounded-lg border bg-white overflow-auto max-h-[75vh]">
        <table className="w-full text-sm border-collapse">
          <thead>
            <tr>
              {showBoxes && (
                <th scope="col" className="sticky top-0 z-10 bg-slate-100 border-b px-2 py-2 w-8">
                  <input ref={headerBox} type="checkbox" checked={allSelected} disabled={rows.length === 0}
                    onChange={(e) => toggleAll(e.target.checked)} aria-label="Select all forms shown" />
                </th>
              )}
              {COLUMNS.map((col) => {
                const active = col.key !== null && sort.key === col.key;
                return (
                  <th key={col.label} scope="col"
                    aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : col.key ? "none" : undefined}
                    className={`sticky top-0 z-10 bg-slate-100 border-b px-2 py-2 text-left font-medium text-slate-700 whitespace-nowrap ${col.className || ""}`}>
                    {col.key ? (
                      <button type="button" onClick={() => toggleSort(col.key!)}
                        className="inline-flex items-center gap-1 rounded-sm hover:text-slate-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500">
                        {col.label}
                        {!active ? <ArrowUpDown className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
                          : sort.dir === "asc" ? <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" /> : <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />}
                      </button>
                    ) : col.label}
                  </th>
                );
              })}
              {showBoxes && <th scope="col" className="sticky top-0 z-10 bg-slate-100 border-b px-2 py-2 text-left font-medium text-slate-700">Action</th>}
            </tr>
          </thead>
          <tbody>
            {isLoading && <tr><td colSpan={colCount} className="text-center py-8"><Loader2 className="h-5 w-5 animate-spin inline text-slate-400" /></td></tr>}
            {!isLoading && rows.length === 0 && <tr><td colSpan={colCount} className="text-center py-8 text-slate-500">No forms match these filters.</td></tr>}
            {rows.map((c) => {
              const amount = amountOf(c);
              return (
                <tr key={c.id} tabIndex={0} className="cursor-pointer border-b hover:bg-slate-50 focus:outline-none focus-visible:bg-blue-50 align-top"
                  onClick={() => onOpen(c.id)}
                  onKeyDown={(e) => { if (e.key === "Enter" && e.target === e.currentTarget) onOpen(c.id); }}>
                  {showBoxes && (
                    <td className="px-2 py-1.5" onClick={(e) => e.stopPropagation()}>
                      <input type="checkbox" checked={selected.has(c.id)} onChange={(e) => toggleRow(c.id, e.target.checked)} aria-label={`Select ${c.refNo}`} />
                    </td>
                  )}
                  <td className="px-2 py-1.5 whitespace-nowrap">{regNo(c) || "—"}</td>
                  <td className="px-2 py-1.5 whitespace-nowrap">{c.epid}</td>
                  <td className="px-2 py-1.5"><span className="font-medium">{c.snapshot.name}</span><span className="block text-xs text-slate-500">{c.snapshot.designation}</span></td>
                  <td className="px-2 py-1.5">{deptOf(c)}</td>
                  <td className="px-2 py-1.5 whitespace-nowrap">{CLAIM_FORM_DEFS[c.formType]?.shortTitle}</td>
                  <td className="px-2 py-1.5">{claimSummary(c)}</td>
                  <td className="px-2 py-1.5">{detailsText(c) || "—"}</td>
                  <td className="px-2 py-1.5 text-right whitespace-nowrap">{amount === null ? "—" : money(amount)}</td>
                  <td className="px-2 py-1.5 font-mono text-xs whitespace-nowrap">{c.refNo}</td>
                  <td className="px-2 py-1.5 text-xs whitespace-nowrap">{dispatchText(c) || "—"}</td>
                  <td className="px-2 py-1.5 text-xs whitespace-nowrap">{dateTime(c.sentAt)}</td>
                  <td className="px-2 py-1.5">{c.currentDealingAssistant || "—"}</td>
                  <td className="px-2 py-1.5"><ClaimStatusBadge status={c.status} /></td>
                  <td className="px-2 py-1.5 whitespace-nowrap">{c.processedMonth ? monthLabel(c.processedMonth) : "—"}</td>
                  {showBoxes && (
                    <td className="px-2 py-1.5" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                      {mayAct(c) && (c.status === "sent" || c.status === "accepted") ? (
                        <div className="flex flex-col gap-1">
                          {c.status === "sent" && (
                            <Button size="sm" className="h-7 px-2 text-xs" disabled={busy} aria-label={`Accept ${c.refNo}`}
                              onClick={() => runBulk("accept", [c.id])}><Check className="h-3.5 w-3.5 mr-1" /> Accept</Button>
                          )}
                          <Button size="sm" variant="outline" className="h-7 px-2 text-xs whitespace-nowrap" disabled={busy} aria-label={`Mark ${c.refNo} as processed`}
                            onClick={() => setProcessIds([c.id])}><CheckCheck className="h-3.5 w-3.5 mr-1" /> Processed</Button>
                        </div>
                      ) : <span className="text-slate-400">—</span>}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <Dialog open={!!processIds} onOpenChange={(o) => { if (!busy && !o) setProcessIds(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>Mark {plural(processIds?.length || 0, "form")} as processed</DialogTitle></DialogHeader>
          <div className="space-y-3 text-sm">
            <Label htmlFor="cfd-process-month">Paybill month in which they were given effect</Label>
            <Input id="cfd-process-month" type="month" value={processMonth} onChange={(e) => setProcessMonth(e.target.value)} className="w-48" />
            <p className="text-slate-600">The payroll itself is updated by you in the payroll system; this only records it here.</p>
            <div className="flex gap-2">
              <Button disabled={busy || !processMonth || !processIds?.length} onClick={() => runBulk("process", processIds || [])}>
                {busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Mark as processed
              </Button>
              <Button variant="outline" disabled={busy} onClick={() => setProcessIds(null)}>Cancel</Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={!!skipped} onOpenChange={(o) => { if (!o) setSkipped(null); }}>
        <DialogContent className="max-w-lg">
          <DialogHeader><DialogTitle>{skipped ? plural(skipped.length, "form") : ""} skipped</DialogTitle></DialogHeader>
          <ul className="max-h-72 overflow-y-auto divide-y rounded border text-sm">
            {(skipped || []).map((s) => (
              <li key={s.id} className="px-3 py-1.5"><span className="font-mono text-xs">{s.refNo}</span> — {s.reason}</li>
            ))}
          </ul>
          <Button variant="outline" size="sm" className="self-start" onClick={() => setSkipped(null)}>Close</Button>
        </DialogContent>
      </Dialog>
    </div>
  );
}
