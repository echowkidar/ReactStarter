// Wages payroll for Revolving Funds or Other Similar Funds staff — Accounts, Bill and Students sections (and the Super Admin
// looking at one of them). Month view → roll editor. Rules: shared/wagePayroll.ts.
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import AdminHeader from "@/components/layout/admin-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useToast } from "@/hooks/use-toast";
import { AlertTriangle, ArrowLeft, Banknote, BookOpenCheck, ChevronDown, ChevronRight, Download, FileSpreadsheet, FileText, FileUp, Info, Landmark, Loader2, Pause, Pencil, Printer, ReceiptText, RefreshCw, Scale, Search, Settings, ShieldCheck, X } from "lucide-react";
import { getAdminAccess, useAdminSection, useIsSectionAssistant } from "@/lib/admin-access";
import { sectionLabel, fundWorkMonth } from "@shared/sections";
import { calculateLine, WAGE_CATEGORY_LABELS, type StatutorySet, type WageCategory } from "@shared/wagePayroll";
import { PayrollSettingsDialog, sectionQuery } from "@/components/admin/payroll-settings";
import { PayrollHistory } from "@/components/admin/payroll-history";
import { PaperActions, PaperBadges, PaperImportDialog, usePaperList } from "@/components/admin/paper-attendance";

const API = "/api/admin/payroll";

/**
 * Download a file in the same page (no blank tab that closes by itself) and return its name.
 * A server error (e.g. nothing to download) is thrown with the server's own message.
 */
async function downloadFile(url: string): Promise<string> {
  const res = await fetch(url, { credentials: "include" });
  if (!res.ok) {
    let msg = `Download failed (${res.status})`;
    try { msg = (await res.json()).message || msg; } catch { /* not JSON */ }
    throw new Error(msg);
  }
  const cd = res.headers.get("Content-Disposition") || "";
  const name = decodeURIComponent((cd.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i)?.[1] || url.split("/").pop()?.split("?")[0] || "download"));
  const blob = await res.blob();
  const href = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = href; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
  return name;
}
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const inr = (n: number | string | null | undefined) => `₹${(Number(n) || 0).toLocaleString("en-IN")}`;
const num = (n: number | string | null | undefined) => (Number(n) || 0).toLocaleString("en-IN");

type Totals = Record<string, number>;
type Warning = { code: string; text: string; block?: boolean };
type Line = Record<string, any> & { id: number; warnings: Warning[] };
type MonthDept = {
  departmentId: number; departmentName: string; staff: number; fundCode: string; fundName: string; headName: string; paymentCode: string;
  attendance: "received" | "pending" | "none";
  roll: { id: number; status: "draft" | "finalised" | "passed"; totals: Totals | null; pageNo: string | null; payBatch?: number | null } | null;
  // staff held from the main roll, paid later in the month (usually none)
  supplementary?: Array<{ id: number; status: "draft" | "finalised" | "passed"; totals: Totals | null; pageNo: string | null; payBatch?: number | null }>;
  paper?: { id: number; scan: boolean } | null;
  assistant?: { id: number; name: string } | null;
  online?: boolean;
  disabled?: Array<{ epid: string; name: string; wef: string | null }>;
  // no roll yet, attendance received: estimated gross + employer EPF/ESI (EPF counted for everyone)
  // missing / missingAmount: staff whose attendance has not come yet, counted for the full month (also on groups with a roll)
  estimate?: { employees: number; gross: number; employer: number; missing?: number; missingAmount?: number } | null;
};
type RevenueStampState = { on: boolean; amount: number; above: number; by: string | null; at: string | null };
type RollDetail = {
  roll: Record<string, any>;
  lines: Line[];
  blocking: boolean;
  noAttendance: Array<{ epid: string; name: string }>;
  // main roll not a draft: attendance received after it (new names → supplementary roll; more days → information)
  late?: { add: Array<{ epid: string; name: string; days: number }>; moreDays: Array<{ epid: string; name: string; onRolls: number; attendance: number }> };
  history: Array<{ action: string; detail: string | null; by_user: string; at: string }>;
};

/** The month being paid: previous month until the last days of the month (see fundWorkMonth) */
// ?month=&year= (link from the dashboard donut), else the month being paid
const defaultMonth = () => {
  const q = new URLSearchParams(window.location.search);
  const month = Number(q.get("month")), year = Number(q.get("year"));
  if (Number.isInteger(month) && month >= 1 && month <= 12 && Number.isInteger(year) && year >= 2000 && year <= 2100) return { month, year };
  return fundWorkMonth();
};

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  draft: { label: "Draft", cls: "bg-amber-100 text-amber-800 border-amber-200" },
  finalised: { label: "Finalised", cls: "bg-blue-100 text-blue-800 border-blue-200" },
  passed: { label: "Passed", cls: "bg-green-100 text-green-800 border-green-200" },
};
const StatusBadge = ({ status }: { status: string }) => (
  <Badge variant="outline" className={STATUS_BADGE[status]?.cls}>{STATUS_BADGE[status]?.label || status}</Badge>
);

export default function AdminPayroll() {
  const section = useAdminSection();
  const access = getAdminAccess();
  const isSuper = access.isSuperAdmin && !access.isSalaryAdmin;
  const [rollId, setRollId] = useState<number | null>(() => {
    const v = Number(new URLSearchParams(window.location.search).get("roll"));
    return Number.isInteger(v) && v > 0 ? v : null;
  });
  const [ym, setYm] = useState(defaultMonth);
  const [view, setView] = useState<"month" | "history">(() =>
    new URLSearchParams(window.location.search).get("view") === "history" ? "history" : "month");
  const changeView = (v: "month" | "history") => {
    setView(v);
    const url = new URL(window.location.href);
    if (v === "history") url.searchParams.set("view", "history"); else url.searchParams.delete("view");
    window.history.replaceState(null, "", url.toString());
  };
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<"wage" | "funds">("wage");
  const openSettings = (tab: "wage" | "funds") => { setSettingsTab(tab); setSettingsOpen(true); };

  const openRoll = (id: number | null) => {
    setRollId(id);
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("roll", String(id)); else url.searchParams.delete("roll");
    window.history.replaceState(null, "", url.toString());
  };
  // Super Admin switched to another section: an open roll belongs to the old one → back to the month list,
  // with the section's default month; the month list and history start with fresh filters (keyed by section)
  const lastSection = useRef(section);
  useEffect(() => {
    if (lastSection.current === section) return;
    lastSection.current = section;
    if (rollId) openRoll(null);
    setYm(defaultMonth());
    setSettingsOpen(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section]);

  return (
    <div className="min-h-screen bg-slate-50">
      <AdminHeader />
      <main className="max-w-[1400px] mx-auto px-4 py-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold">Wages Payroll</h1>
            {section !== "salary" && <p className="text-sm text-slate-600">{sectionLabel(section)}</p>}
          </div>
          {section !== "salary" && (
            <div className="flex flex-wrap items-center gap-2">
              {!rollId && (
                <div className="inline-flex rounded-md border bg-white p-0.5" role="tablist" aria-label="Payroll view">
                  {([["month", "Monthly payroll"], ["history", "Employee history"]] as const).map(([v, label]) => (
                    <button key={v} type="button" role="tab" aria-selected={view === v} onClick={() => changeView(v)}
                      className={`rounded px-3 py-1.5 text-sm font-medium transition-colors ${view === v ? "bg-blue-600 text-white" : "text-slate-600 hover:bg-slate-100"}`}>
                      {label}
                    </button>
                  ))}
                </div>
              )}
              <Button variant="outline" size="sm" onClick={() => openSettings("wage")}><Settings className="h-4 w-4 mr-2" /> Settings</Button>
            </div>
          )}
        </div>

        {section === "salary" ? (
          <Card><CardContent className="py-8 text-center text-slate-600">Choose Accounts, Bill or Students section from the header.</CardContent></Card>
        ) : rollId ? (
          <RollEditor key={`${section}-${rollId}`} id={rollId} section={section} onBack={() => openRoll(null)} onOpen={openRoll} />
        ) : view === "history" ? (
          <PayrollHistory key={section} section={section} onOpenRoll={(id) => openRoll(id)} />
        ) : (
          <MonthView key={section} section={section} ym={ym} setYm={setYm} onOpen={openRoll} onFunds={() => openSettings("funds")} />
        )}
      </main>
      {section !== "salary" && (
        <PayrollSettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} section={section} isSuper={isSuper} initialTab={settingsTab} />
      )}
    </div>
  );
}

// ── Month view ───────────────────────────────────────────────────────────────

const deptKey = (d: { departmentId: number; fundCode: string }) => `${d.departmentId}|${d.fundCode}`;

type FoundEmployee = { epid: string; name: string; departmentName: string; rollId: number | null; status: string | null;
  code: string; days?: number; net?: number; inactive?: boolean };

function MonthView({ section, ym, setYm, onOpen, onFunds }: {
  section: string; ym: { month: number; year: number }; setYm: (v: { month: number; year: number }) => void; onOpen: (id: number) => void;
  onFunds: () => void;
}) {
  const { toast } = useToast();
  const [creating, setCreating] = useState<string | null>(null);
  // Rebuild every draft roll of the month in one go
  const [rebuildAsk, setRebuildAsk] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);
  const rebuildAll = async () => {
    setRebuilding(true);
    try {
      const res = await apiRequest("POST", `${API}/rebuild-drafts`, { section, month: ym.month, year: ym.year });
      const { rolls } = await res.json() as { rolls: Array<{ code: string; employees?: number; before?: number; kept?: number; netBefore?: number; netAfter?: number; error?: string }> };
      queryClient.invalidateQueries({ queryKey: [`${API}/month`] }); queryClient.invalidateQueries({ queryKey: [`${API}/changes`] });
      const failed = rolls.filter((r) => r.error);
      const changed = rolls.filter((r) => !r.error && (r.netBefore !== r.netAfter || r.before !== r.employees));
      const kept = rolls.reduce((n, r) => n + (r.kept || 0), 0);
      toast({
        title: `${rolls.length - failed.length} draft roll(s) rebuilt`,
        description: [
          changed.length ? `Changed: ${changed.map((r) => `${r.code || "fund not set"} (net ${inr(r.netBefore)} → ${inr(r.netAfter)})`).join("; ")}` : "No amount changed.",
          kept ? `${kept} manual day change(s) kept.` : "",
          failed.length ? `Not rebuilt: ${failed.map((r) => `${r.code}: ${r.error}`).join("; ")}` : "",
        ].filter(Boolean).join(" "),
        variant: failed.length ? "destructive" : undefined,
      });
    } catch (e: any) {
      toast({ title: "Rebuild failed", description: e.message, variant: "destructive" });
    }
    setRebuilding(false);
    setRebuildAsk(false);
  };
  const key = [`${API}/month`, section, ym.month, ym.year];
  // payment batch picked in the cheque panel (null = the one the server suggests); the month files follow it
  const [batch, setBatch] = useState<number | null>(null);
  const [filesAll, setFilesAll] = useState(false);
  useEffect(() => { setBatch(null); setFilesAll(false); }, [ym.month, ym.year]);
  const { data, isLoading } = useQuery<{ departments: MonthDept[]; me?: { isAssistant: boolean; departmentIds: number[] | null }; revenueStamp?: RevenueStampState; remittance?: { items: number; entered: number; closed: boolean } }>({
    queryKey: key,
    queryFn: async () => (await apiRequest("GET", `${API}/month?month=${ym.month}&year=${ym.year}&${sectionQuery(section)}`)).json(),
  });
  // A dealing assistant sees the same page, but the admin-only actions are hidden
  const loginAssistant = useIsSectionAssistant();
  const isAssistant = data?.me ? data.me.isAssistant : loginAssistant;
  const allDepts = data?.departments || [];
  // Search: departments / funds / Payment Codes on this page, and employees (EPID or name) from the server
  const [search, setSearch] = useState("");
  const [term, setTerm] = useState("");
  useEffect(() => { const t = setTimeout(() => setTerm(search.trim()), 300); return () => clearTimeout(t); }, [search]);
  const [onlyDisabled, setOnlyDisabled] = useState(false);
  // Finalised / passed rolls whose attendance, rates, employee settings or bank details changed afterwards
  const { data: changesData } = useQuery<{ rolls: Array<{ rollId: number; status: string; items: Array<{ epid: string; name: string; what: string[]; newStaff?: boolean }> }> }>({
    queryKey: [`${API}/changes`, section, ym.month, ym.year],
    queryFn: async () => (await apiRequest("GET", `${API}/changes?month=${ym.month}&year=${ym.year}&${sectionQuery(section)}`)).json(),
    staleTime: 60_000,
  });
  const changesBy = useMemo(() => new Map((changesData?.rolls || []).map((r) => [r.rollId, r])), [changesData]);
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [openChanges, setOpenChanges] = useState<Set<number>>(new Set());
  const toggleChanges = (id: number) => setOpenChanges((cur) => { const n = new Set(cur); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  // Clicking a status card shows only the departments at that stage ("none" = roll not prepared)
  const [stage, setStage] = useState<null | "none" | "draft" | "finalised" | "passed">(null);
  const pickStage = (s: "none" | "draft" | "finalised" | "passed") => {
    setStage((cur) => (cur === s ? null : s));
    setTimeout(() => document.getElementById("payroll-dept-list")?.scrollIntoView({ behavior: "smooth", block: "start" }), 0);
  };
  const disabledRows = allDepts.filter((d) => (d.disabled?.length || 0) > 0);
  const disabledCount = disabledRows.reduce((n, d) => n + (d.disabled?.length || 0), 0);
  const depts = useMemo(() => {
    const t = term.toLowerCase();
    let base = onlyDisabled ? allDepts.filter((d) => (d.disabled?.length || 0) > 0) : allDepts;
    if (stage) base = base.filter((d) => (d.roll ? d.roll.status : "none") === stage || (d.supplementary || []).some((x) => x.status === stage));
    if (onlyChanged) base = base.filter((d) => d.roll && changesBy.has(d.roll.id));
    if (!t) return base;
    return base.filter((d) => [d.departmentName, d.fundName, d.paymentCode, d.fundCode]
      .some((v) => String(v || "").toLowerCase().includes(t)));
  }, [allDepts, term, onlyDisabled, stage, onlyChanged, changesBy]);
  const { data: found, isFetching: finding } = useQuery<{ results: FoundEmployee[] }>({
    queryKey: [`${API}/find`, section, ym.month, ym.year, term],
    enabled: term.length >= 2,
    queryFn: async () => (await apiRequest("GET", `${API}/find?month=${ym.month}&year=${ym.year}&q=${encodeURIComponent(term)}&${sectionQuery(section)}`)).json(),
  });
  const [importOpen, setImportOpen] = useState(false);
  const { data: paperData } = usePaperList(section, ym);
  const paperByDept = useMemo(() => new Map((paperData?.reports || []).map((r) => [r.departmentId, r])), [paperData]);

  const prepare = async (d: MonthDept) => {
    setCreating(deptKey(d));
    try {
      const res = await apiRequest("POST", `${API}/rolls`, { departmentId: d.departmentId, fundCode: d.fundCode, month: ym.month, year: ym.year, section });
      const { id } = await res.json();
      queryClient.invalidateQueries({ queryKey: [`${API}/month`] }); queryClient.invalidateQueries({ queryKey: [`${API}/changes`] });
      onOpen(id);
    } catch (e: any) {
      toast({ title: "Roll not prepared", description: e.message, variant: "destructive" });
    }
    setCreating(null);
  };

  const summary = useMemo(() => {
    const s = { passed: 0, finalised: 0, draft: 0, none: 0, gross: 0, net: 0, employer: 0, pGross: 0, pNet: 0, pEmployer: 0, estDepts: 0, estAtt: 0, estMissing: 0, missingStaff: 0 };
    for (const d of allDepts) {
      if (!d.roll) {
        s.none++;
        if (d.estimate) { s.estAtt += d.estimate.gross + d.estimate.employer; s.estDepts++; }
      }
      if (d.estimate?.missing) { s.estMissing += d.estimate.missingAmount || 0; s.missingStaff += d.estimate.missing; }
      // main roll and supplementary rolls (held staff) count alike, each in its own status
      for (const r of [...(d.roll ? [d.roll] : []), ...(d.supplementary || [])]) {
        s[r.status]++;
        const t = r.totals || {};
        s.gross += Number(t.gross) || 0;
        s.net += Number(t.net) || 0;
        s.employer += (Number(t.er_epf_total) || 0) + (Number(t.er_esi) || 0);
        if (r.status === "passed") {
          s.pGross += Number(t.gross) || 0;
          s.pNet += Number(t.net) || 0;
          s.pEmployer += (Number(t.er_epf_total) || 0) + (Number(t.er_esi) || 0);
        }
      }
    }
    return s;
  }, [allDepts]);

  const years = [ym.year - 1, ym.year, ym.year + 1];

  return (
    <>
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <Label className="text-xs">Month</Label>
          <Select value={String(ym.month)} onValueChange={(v) => setYm({ ...ym, month: Number(v) })}>
            <SelectTrigger className="w-40"><SelectValue /></SelectTrigger>
            <SelectContent>{MONTHS.map((m, i) => <SelectItem key={m} value={String(i + 1)}>{m}</SelectItem>)}</SelectContent>
          </Select>
        </div>
        <div>
          <Label className="text-xs">Year</Label>
          <Select value={String(ym.year)} onValueChange={(v) => setYm({ ...ym, year: Number(v) })}>
            <SelectTrigger className="w-28"><SelectValue /></SelectTrigger>
            <SelectContent>{years.map((y) => <SelectItem key={y} value={String(y)}>{y}</SelectItem>)}</SelectContent>
          </Select>
        </div>
        {isAssistant && (
          <Badge variant="outline" className="bg-teal-100 text-teal-800 border-teal-200">
            Dealing Assistant — {(data?.me?.departmentIds?.length ?? allDepts.length)} department{(data?.me?.departmentIds?.length ?? allDepts.length) === 1 ? "" : "s"}
          </Badge>
        )}
        <RevenueStampControl section={section} ym={ym} stamp={data?.revenueStamp} readOnly={isAssistant} />
        {data?.remittance?.closed ? (
          <Badge variant="outline" className="bg-green-100 text-green-800 border-green-200">Month closed — all paid</Badge>
        ) : (data?.remittance?.items || 0) > 0 ? (
          <Badge variant="outline" className="bg-slate-100 text-slate-700" title="Deduction payments entered, out of all to be entered">
            Deduction payments: {data!.remittance!.entered}/{data!.remittance!.items}
          </Badge>
        ) : null}
        <div className="ml-auto">
          <Button variant="outline" size="sm" onClick={() => setImportOpen(true)}>
            <FileSpreadsheet className="h-4 w-4 mr-2" /> Import paper attendance (Excel)
          </Button>
        </div>
      </div>
      {importOpen && <PaperImportDialog open={importOpen} onOpenChange={setImportOpen} section={section} ym={ym} />}

      <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-8 gap-2">
        {/* Work order, left to right: not prepared -> draft -> finalised -> passed. Click a card to list only those departments. */}
        <Stat label="Not prepared" value={summary.none} tone="red" active={stage === "none"} onClick={() => pickStage("none")}
          sub={summary.estAtt + summary.estMissing > 0 ? <span title={`Estimate (gross + employer EPF + ESI, EPF counted for everyone):
received attendance not yet on a roll ${inr(summary.estAtt)}
${summary.missingStaff} staff whose attendance has not come, full month ${inr(summary.estMissing)}`}>
            Est. {inr(summary.estAtt + summary.estMissing)}{summary.missingStaff > 0 && <><br />incl. {summary.missingStaff} awaited {inr(summary.estMissing)}</>}</span> : undefined} />
        <Stat label="Draft" value={summary.draft} tone="amber" active={stage === "draft"} onClick={() => pickStage("draft")} />
        <Stat label="Finalised" value={summary.finalised} tone="blue" active={stage === "finalised"} onClick={() => pickStage("finalised")} />
        <Stat label="Passed" value={summary.passed} tone="green" active={stage === "passed"} onClick={() => pickStage("passed")} />
        <Stat label="Total gross" value={inr(summary.gross)} hint="All prepared rolls (draft, finalised and passed)"
          sub={splitLine(summary.pGross, summary.gross)} />
        <Stat label="Total net" value={inr(summary.net)} hint="All prepared rolls (draft, finalised and passed)"
          sub={splitLine(summary.pNet, summary.net)} />
        <Stat label="Employer EPF + ESI" value={inr(summary.employer)} hint="All prepared rolls (draft, finalised and passed)"
          sub={splitLine(summary.pEmployer, summary.employer)} />
        <Stat label="Total expenditure" hint="Total gross + employer EPF + employer ESI, all prepared rolls" value={inr(summary.gross + summary.employer)} strong
          sub={splitLine(summary.pGross + summary.pEmployer, summary.gross + summary.employer)} />
      </div>

      {/* Month-end work first, so it is reached without scrolling past every department */}
      <MonthlyFiles section={section} ym={ym} onOpen={onOpen} batch={batch} setBatch={setBatch} filesAll={filesAll} setFilesAll={setFilesAll} />
      <ChequesAndRelease section={section} ym={ym} batch={batch} setBatch={(n) => { setBatch(n); setFilesAll(false); }} readOnly={isAssistant} />

      <Card id="payroll-dept-list" className="scroll-mt-4">
        <CardContent className="p-3 space-y-2">
          <div className="flex flex-wrap items-center gap-3">
          <div className="relative max-w-xl flex-1 min-w-[16rem]">
            <Search className="h-4 w-4 absolute left-2.5 top-2.5 text-slate-400" />
            <Input className="pl-8 pr-8" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search payroll"
              placeholder="Search department, fund, Payment Code, Emp ID or employee name" />
            {search && <button type="button" className="absolute right-2 top-2.5 text-slate-400 hover:text-slate-600" aria-label="Clear search" onClick={() => setSearch("")}><X className="h-4 w-4" /></button>}
          </div>
          {summary.draft > 0 && (
            <Button variant="outline" size="sm" disabled={rebuilding} onClick={() => setRebuildAsk(true)}
              title="Make every draft roll of this month again from the current attendance, employee records, bank details and rates">
              {rebuilding ? <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> : <RefreshCw className="h-4 w-4 mr-1.5" />}
              Rebuild all drafts ({summary.draft})
            </Button>
          )}
          <AlertDialog open={rebuildAsk} onOpenChange={(o) => { if (!rebuilding) setRebuildAsk(o); }}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Rebuild all {summary.draft} draft roll(s)?</AlertDialogTitle>
                <AlertDialogDescription>
                  Each draft roll of {MONTHS[ym.month - 1]} {ym.year} is made again from the current attendance and employee records
                  (rate, EPF / ESI / MAS, UAN, bank name, branch and account) and the fund's head and code.
                  Days changed by hand with a reason are kept. Finalised and passed rolls are not changed.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={rebuilding}>Cancel</AlertDialogCancel>
                <AlertDialogAction disabled={rebuilding} onClick={(e) => { e.preventDefault(); rebuildAll(); }}>
                  {rebuilding && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Rebuild
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
          {stage && (
            <button type="button" onClick={() => setStage(null)}
              className="inline-flex items-center gap-1 rounded-md border border-slate-400 bg-slate-800 px-2 py-1.5 text-xs font-medium text-white dark:border-slate-500 dark:bg-slate-200 dark:text-slate-900">
              Showing: {STAGE_LABEL[stage]} ({depts.length}) <X className="h-3.5 w-3.5" /> show all
            </button>
          )}
          {changesBy.size > 0 && (
            <button type="button" aria-pressed={onlyChanged} onClick={() => setOnlyChanged((v) => !v)}
              title="Finalised / passed rolls whose attendance, rate, EPF / ESI / MAS or bank details changed after they were made"
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-1.5 text-xs font-medium ${onlyChanged
                ? "border-amber-600 bg-amber-600 text-white" : "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200"}`}>
              <AlertTriangle className="h-3.5 w-3.5" /> Changed after finalising / passing ({changesBy.size}){onlyChanged ? " — show all" : ""}
            </button>
          )}
          {disabledCount > 0 && (
            <button type="button" aria-pressed={onlyDisabled} onClick={() => setOnlyDisabled((v) => !v)}
              title="Disabled employees still in a roll or in the received attendance of this month"
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-1.5 text-xs font-medium ${onlyDisabled
                ? "border-red-600 bg-red-600 text-white" : "border-red-300 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-200"}`}>
              <AlertTriangle className="h-3.5 w-3.5" /> Disabled employees ({disabledCount}){onlyDisabled ? " — show all" : ""}
            </button>
          )}
          </div>
          {term.length >= 2 && (
            <div className="text-sm">
              {finding && !found ? <Loader2 className="h-4 w-4 animate-spin text-slate-400" /> : (found?.results.length || 0) > 0 ? (
                <div className="rounded border divide-y dark:divide-slate-700">
                  <div className="px-3 py-1 text-xs font-medium text-slate-500 bg-slate-50 dark:bg-slate-800/60">Employees</div>
                  {found!.results.map((r) => (
                    <div key={`${r.epid}-${r.rollId ?? "none"}`} className="px-3 py-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="font-mono w-16">{r.epid}</span>
                      <span className="font-medium">{r.name}</span>
                      {r.inactive && <Badge variant="outline" className="text-red-700 border-red-300">Disabled</Badge>}
                      <span className="text-slate-500">{r.departmentName}{r.code ? <> · <span className="font-mono">{r.code}</span></> : null}</span>
                      <span className="ml-auto flex items-center gap-2">
                        {r.rollId ? <>
                          <span className="tabular-nums text-slate-600">{r.days} days · {inr(r.net || 0)}</span>
                          <StatusBadge status={r.status as any} />
                          <Button size="sm" variant="outline" className="h-7" onClick={() => onOpen(r.rollId!)}>Open roll</Button>
                        </> : <span className="text-xs text-slate-500">Not in any roll this month</span>}
                      </span>
                    </div>
                  ))}
                </div>
              ) : depts.length === 0 ? <span className="text-slate-500">Nothing found for “{term}”.</span> : null}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardContent className="p-0 overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Department / fund <button type="button" className="ml-2 text-blue-700 dark:text-blue-400 underline text-xs font-normal" onClick={onFunds}>Funds</button></TableHead>
                <TableHead className="text-right">Staff</TableHead>
                <TableHead>Attendance</TableHead>
                <TableHead>Roll</TableHead>
                <TableHead className="text-right">Employees</TableHead>
                <TableHead className="text-right">Gross</TableHead>
                <TableHead className="text-right">Net</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoading && <TableRow><TableCell colSpan={8} className="text-center py-8"><Loader2 className="h-5 w-5 animate-spin inline text-slate-400" /></TableCell></TableRow>}
              {!isLoading && depts.length === 0 && <TableRow><TableCell colSpan={8} className="text-center py-8 text-slate-500">{term ? `No department or fund matches “${term}”.` : "No departments with wage staff in this section."}</TableCell></TableRow>}
              {depts.map((d) => (
                <Fragment key={deptKey(d)}>
                <TableRow>
                  <TableCell>
                    <a className="font-medium hover:underline" href={`/admin/employees?department=${d.departmentId}&status=all`} target="_blank" rel="noopener noreferrer"
                      title="Open this department's employees (active and disabled) in a new tab">{d.departmentName}</a>
                    {d.fundCode ? (
                      <div className="text-xs text-slate-500">{d.fundName} <span className="font-mono">{d.paymentCode || d.fundCode}</span></div>
                    ) : (
                      <div className="text-xs text-amber-700 dark:text-amber-400">Fund not set <span className="text-slate-500">— set the Payment Code in the employee record</span></div>
                    )}
                    <div className="text-xs text-slate-500">{d.assistant ? `Assistant: ${d.assistant.name}` : "Not assigned"}</div>
                    {d.roll && (changesBy.get(d.roll.id)?.items || []).some((it) => it.newStaff) && (() => {
                      const fresh = changesBy.get(d.roll!.id)!.items.filter((it) => it.newStaff);
                      return (
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                          <span className="rounded bg-blue-100 px-1.5 py-0.5 font-medium text-blue-800 dark:bg-blue-900/50 dark:text-blue-200"
                            title={fresh.map((it) => `${it.epid} ${it.name}`).join("\n")}>
                            New attendance: {fresh.length} employee(s) not on any roll
                          </span>
                          <button type="button" className="text-blue-700 underline dark:text-blue-400" onClick={() => onOpen(d.roll!.id)}>
                            Open roll → add to supplementary roll
                          </button>
                        </div>
                      );
                    })()}
                    {d.roll && (changesBy.get(d.roll.id)?.items || []).some((it) => !it.newStaff) && (() => {
                      const ch = { ...changesBy.get(d.roll!.id)!, items: changesBy.get(d.roll!.id)!.items.filter((it) => !it.newStaff) };
                      const open = openChanges.has(d.roll!.id);
                      return (
                        <div className="mt-1 text-xs text-amber-800 dark:text-amber-300">
                          <button type="button" className="inline-flex items-center gap-0.5 hover:underline" onClick={() => toggleChanges(d.roll!.id)} aria-expanded={open}>
                            {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                            Changed after {ch.status === "passed" ? "passing" : "finalising"}: {ch.items.length} employee(s)
                          </button>
                          {open && (
                            <ul className="mt-1 ml-4 space-y-0.5 list-disc">
                              {ch.items.map((it) => (
                                <li key={it.epid}>
                                  <a className="hover:underline" href={`/admin/employees?edit=${encodeURIComponent(it.epid)}`} target="_blank" rel="noopener noreferrer">
                                    <span className="font-mono">{it.epid}</span> {it.name}</a>: {it.what.join("; ")}
                                </li>
                              ))}
                              <li className="list-none text-slate-500">To pay by the new details: reopen the roll, rebuild it, then finalise and pass again.</li>
                            </ul>
                          )}
                        </div>
                      );
                    })()}
                    {(d.disabled?.length || 0) > 0 && (
                      <div className="mt-1 text-xs text-red-700 dark:text-red-400" title={d.roll ? "Open the roll: the line shows what to do" : "Prepare the roll: a disabled employee's line is checked there"}>
                        <AlertTriangle className="inline h-3.5 w-3.5 mr-1 -mt-0.5" />Disabled: {d.disabled!.map((e, i) => (
                          <span key={e.epid}>{i > 0 && ", "}
                            <a className="hover:underline" href={`/admin/employees?edit=${encodeURIComponent(e.epid)}`} target="_blank" rel="noopener noreferrer">
                              <span className="font-mono">{e.epid}</span> {e.name}</a>
                            {e.wef ? ` (w.e.f. ${e.wef.split("-").reverse().join("-")})` : ""}
                          </span>
                        ))}
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="text-right">{d.staff}</TableCell>
                  <TableCell>
                    <AttendanceBadge value={d.attendance} />
                    <PaperBadges paper={d.paper || null} report={paperByDept.get(d.departmentId)} />
                  </TableCell>
                  <TableCell>{d.roll ? <StatusBadge status={d.roll.status} /> : <span className="text-slate-400">Not prepared</span>}</TableCell>
                  <TableCell className="text-right">{d.roll?.totals ? num(d.roll.totals.employees) : "—"}</TableCell>
                  <TableCell className="text-right tabular-nums">{d.roll?.totals ? inr(d.roll.totals.gross) : "—"}</TableCell>
                  <TableCell className="text-right tabular-nums">{d.roll?.totals ? inr(d.roll.totals.net) : "—"}</TableCell>
                  <TableCell className="text-right">
                    <div className="flex flex-wrap items-center justify-end gap-1">
                      <PaperActions section={section} ym={ym} departmentId={d.departmentId} departmentName={d.departmentName}
                        attendance={d.attendance} online={!!d.online} hasRoll={!!d.roll} paper={d.paper || null} />
                      {d.roll ? (
                        <Button size="sm" variant="outline" onClick={() => onOpen(d.roll!.id)}>Open</Button>
                      ) : d.attendance === "received" ? (
                        <Button size="sm" disabled={creating === deptKey(d)} onClick={() => prepare(d)}>
                          {creating === deptKey(d) &&<Loader2 className="h-4 w-4 mr-2 animate-spin" />} Prepare roll
                        </Button>
                      ) : null}
                    </div>
                  </TableCell>
                </TableRow>
                {(d.supplementary || []).map((sp) => (
                  <TableRow key={`${deptKey(d)}-s${sp.id}`} className="bg-slate-50/70 cursor-pointer hover:bg-slate-100 dark:bg-slate-800/40" onClick={() => onOpen(sp.id)}>
                    <TableCell colSpan={8} className="py-1.5 pl-8 text-sm">
                      <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="text-slate-600 dark:text-slate-400">Supplementary roll</span> ·
                        <StatusBadge status={sp.status} /> ·
                        <span>{num(sp.totals?.employees)} employees</span> ·
                        <span className="tabular-nums">Net {inr(sp.totals?.net)}</span>
                        <span className="text-blue-700 dark:text-blue-400 underline text-xs">Open</span>
                      </span>
                    </TableCell>
                  </TableRow>
                ))}
                </Fragment>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </>
  );
}

// ── Revenue stamp switch of the section ──────────────────────────────────────

function RevenueStampControl({ section, ym, stamp, readOnly = false }: { section: string; ym: { month: number; year: number }; stamp?: RevenueStampState; readOnly?: boolean }) {
  const { toast } = useToast();
  const [ask, setAsk] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  if (!stamp) return null;
  const apply = async (on: boolean) => {
    setSaving(true);
    try {
      const r = await apiRequest("PUT", `${API}/revenue-stamp`, { section, on, month: ym.month, year: ym.year });
      const j = await r.json() as { on: boolean; rolls: number; lines: number };
      queryClient.invalidateQueries({ predicate: (q) => typeof q.queryKey[0] === "string" && (q.queryKey[0] as string).startsWith(API) });
      toast({ title: `Revenue stamp ${j.on ? "on" : "off"}: ${j.rolls} roll(s), ${j.lines} employee(s) changed` });
      setAsk(null);
    } catch (e: any) { toast({ title: "Not changed", description: e.message, variant: "destructive" }); }
    setSaving(false);
  };
  const since = stamp.at ? new Date(stamp.at).toLocaleDateString("en-IN", { day: "2-digit", month: "2-digit", year: "numeric" }).replace(/\//g, "-") : "";
  return (
    <>
      <div className="flex items-center gap-2 rounded-md border bg-white px-3 py-1.5">
        <Switch checked={stamp.on} disabled={saving || readOnly} onCheckedChange={(v) => { if (!readOnly) setAsk(v); }} aria-label="Revenue stamp" title={readOnly ? "Only the section admin can change this" : undefined} />
        <div className="leading-tight">
          <div className="text-sm font-medium">Revenue stamp {inr(stamp.amount)} (payment above {inr(stamp.above)})</div>
          <div className="text-[11px] text-slate-500">{stamp.on ? `On${since ? ` since ${since}` : ""}${stamp.by ? ` by ${stamp.by}` : ""}` : "Off"}</div>
        </div>
      </div>
      <AlertDialog open={ask !== null} onOpenChange={(o) => { if (!o && !saving) setAsk(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Switch the revenue stamp {ask ? "ON" : "OFF"}?</AlertDialogTitle>
            <AlertDialogDescription>
              The {inr(stamp.amount)} will be {ask ? "added to" : "removed from"} every employee paid more than {inr(stamp.above)} in {MONTHS[ym.month - 1]} {ym.year} rolls
              that are not released yet (draft, finalised and passed). Released rolls are not changed. Cheques already entered for changed amounts must be saved again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={saving}>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={saving} onClick={(e) => { e.preventDefault(); if (ask !== null) apply(ask); }}>
              {saving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Switch {ask ? "on" : "off"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

// ── Monthly files (bank sheet, EPF ECR, ESI sheet, liability) ────────────────

type ExportSummary = {
  rolls: Record<string, number>;
  employees: number;
  totals: Totals;
  epfMembers: number;
  esiMembers: number;
  missingUan: Array<{ epid: string; name: string; rollId?: number }>;
  missingEsiNo: Array<{ epid: string; name: string; rollId?: number }>;
  missingBank: Array<{ epid: string; name: string; rollId?: number }>;
  idsChanged?: Array<{ epid: string; name: string; rollId?: number; note?: string }>;
  batch?: number | null;
  batches?: { released: Array<{ no: number; releasedAt: string | null; releasedBy: string | null; rolls: number }>; next: number | null; pendingRolls: number };
};

function MonthlyFiles({ section, ym, onOpen, batch, setBatch, filesAll, setFilesAll }: {
  section: string; ym: { month: number; year: number }; onOpen: (id: number) => void;
  batch: number | null; setBatch: (n: number | null) => void; filesAll: boolean; setFilesAll: (v: boolean) => void;
}) {
  const [openList, setOpenList] = useState<string | null>(null);
  const assistantView = useIsSectionAssistant();
  // the batch of the cheque panel (shared query), unless the whole month is chosen
  const cheq = useChequeState(section, ym, batch);
  const batches = cheq.data?.batches || [];
  const fileBatch = filesAll ? null : (batch ?? cheq.data?.batch ?? null);
  const batchQ = fileBatch ? `&batch=${fileBatch}` : "";
  const { data, isLoading } = useQuery<ExportSummary>({
    queryKey: [`${API}/exports/summary`, section, ym.month, ym.year, fileBatch],
    queryFn: async () => (await apiRequest("GET", `${API}/exports/summary?month=${ym.month}&year=${ym.year}&${sectionQuery(section)}${batchQ}`)).json(),
  });
  const passed = data?.rolls?.passed || 0;
  const t = data?.totals || {};
  const fileUrl = (name: string) => `${API}/exports/${name}?month=${ym.month}&year=${ym.year}&${sectionQuery(section)}${batchQ}`;
  // Rolls of any status this month (the whole-month Pay Register lists them all, with their status)
  const anyRoll = Object.values(data?.rolls || {}).reduce((s: number, n: any) => s + (Number(n) || 0), 0);
  const { toast } = useToast();
  const [downloading, setDownloading] = useState("");
  const get = async (name: string) => {
    setDownloading(name);
    try { toast({ title: "Downloaded", description: await downloadFile(fileUrl(name)) }); }
    catch (e: any) { toast({ title: "Not downloaded", description: e.message, variant: "destructive" }); }
    setDownloading("");
  };
  const registerFile: DownloadFile = { name: "register.xlsx", label: "Pay Register", icon: FileSpreadsheet,
    hint: fileBatch ? `Every employee with earnings, deductions, net and employer's share — only the rolls of batch ${fileBatch}. Choose the whole month for all rolls with their status.`
      : "Every employee with earnings, deductions, net and employer's share — all rolls of the month, with their status." };
  const groups: { title: string; tone: Tone; files: DownloadFile[] }[] = [
    { title: "Payment & bank", tone: "emerald", files: [
      { name: "cashbook.xlsx", label: "Cash-Book", icon: BookOpenCheck,
        hint: "For the cash book: each employee's net pay and every deduction / employer share, with the cheque (or payment) that paid it, then a summary per Payment Code." },
      { name: "bankwise.xlsx", label: "Bank-Wise letter", icon: Landmark,
        hint: "Excel letter to each bank branch: cheque at the top, then Emp ID, name, account no. and net amount." },
      { name: "bank-advice.pdf", label: "Bank Advice", icon: Printer,
        hint: "The same bank letter as a printable PDF, to send with each branch's cheque." },
      { name: "bank.xlsx", label: "Bank payment sheet", icon: Banknote,
        hint: "Branch-wise list of every payment with all details, and a summary of the cheques." },
      { name: "payment-statement.xlsx", label: "Payment & Remittance Statement", icon: Scale,
        hint: "Per paying account: the net pay cheques and every deduction payment, with a check that all that is charged to the account is paid out; also a By fund sheet." },
    ] },
    { title: "EPF & ESI", tone: "violet", files: [
      { name: "esi.xlsx", label: "ESI / EPF sheet", icon: ShieldCheck,
        hint: "Each member's EPF and ESI (employee + employer) with the cheque; also the ESIC portal upload sheet." },
      { name: "ecr.txt", label: "EPF return file (ECR)", icon: FileUp,
        hint: "Upload on the EPFO Unified Portal (employer login) every month to file the EPF return and make the challan." },
      { name: "liability.xlsx", label: "Employer liability", icon: Scale,
        hint: "Employer's EPF + ESI share per fund: what each fund must hold over and above the wages." },
    ] },
  ];
  const lists = [
    { key: "uan", title: "Missing UAN", rows: data?.missingUan || [] },
    { key: "esi", title: "Missing ESI number", rows: data?.missingEsiNo || [] },
    { key: "bank", title: "Missing bank account / branch", rows: data?.missingBank || [] },
    { key: "changed", title: "UAN / ESI no. changed", rows: data?.idsChanged || [] },
  ];

  return (
    <Card>
      <CardContent className="p-4 space-y-3">
        <div>
          <h2 className="font-semibold">Monthly files — {MONTHS[ym.month - 1]} {ym.year}</h2>
          <p className="text-xs text-slate-500">The Pay Register follows the batch chosen (for the whole month it lists every roll with its status); the bank, EPF, ESI and liability files include only rolls passed for payment.</p>
          {assistantView && (
            <p className="mt-1 text-xs text-slate-500">Pay Register, Cash-Book, Bank-wise, ESI / EPF sheet and Liability have only your departments; the bank files, ECR and Payment Statement are of the whole section.</p>
          )}
        </div>

        {isLoading ? (
          <Loader2 className="h-5 w-5 animate-spin text-slate-400" />
        ) : data && (
          <>
            <div className="flex flex-wrap gap-2 text-sm">
              <span>Rolls:</span>
              <StatusBadge status="passed" /> <b>{data.rolls.passed || 0}</b>
              <StatusBadge status="finalised" /> <b>{data.rolls.finalised || 0}</b>
              <StatusBadge status="draft" /> <b>{data.rolls.draft || 0}</b>
            </div>
            <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-slate-200 bg-slate-200 text-xs sm:grid-cols-5 xl:grid-cols-10 dark:border-slate-700 dark:bg-slate-700">
              {([
                ["Employees (passed)", num(data.employees)], ["Gross", inr(t.gross)], ["Net", inr(t.net)],
                ["Employee EPF", inr(t.epf)], ["Employee ESI", inr(t.esi)], ["MAS", inr(t.mas)],
                ["Employer EPF", inr(t.er_epf_total)], ["Employer ESI", inr(t.er_esi)],
                ["EPF members", num(data.epfMembers)], ["ESI members", num(data.esiMembers)],
              ] as [string, string][]).map(([k, v]) => (
                <div key={k} className="flex min-w-0 flex-col bg-slate-50 px-3 py-1.5 dark:bg-slate-900">
                  <dt className="truncate text-[11px] text-slate-500 dark:text-slate-400">{k}</dt>
                  <dd className="font-semibold tabular-nums text-slate-800 dark:text-slate-100">{v}</dd>
                </div>
              ))}
            </dl>

            {lists.some((l) => l.rows.length > 0) && (
              <div className="space-y-2">
                <div className="flex flex-wrap gap-2">
                  {lists.map((l) => l.rows.length > 0 && (
                    <button key={l.key} type="button" aria-expanded={openList === l.key} onClick={() => setOpenList(openList === l.key ? null : l.key)}
                      className="inline-flex items-center gap-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-xs font-medium text-amber-900">
                      {openList === l.key ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                      <AlertTriangle className="h-3.5 w-3.5" /> {l.title} ({l.rows.length})
                    </button>
                  ))}
                </div>
                {lists.filter((l) => l.key === openList && l.rows.length > 0).map((l) => (
                  <ul key={l.key} className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm columns-1 md:columns-3">
                    {l.rows.map((e) => (
                      <li key={e.epid} className="flex flex-wrap items-center gap-x-2">
                        <a className="text-blue-700 dark:text-blue-400 hover:underline" title="Open the employee record to fill it in"
                          href={`/admin/employees?edit=${encodeURIComponent(e.epid)}`} target="_blank" rel="noopener noreferrer">
                          <span className="font-mono">{e.epid}</span> {e.name}
                        </a>
                        {"note" in e && e.note ? <span className="text-xs text-slate-600 dark:text-slate-400 font-mono">{e.note as string}</span> : null}
                        {e.rollId ? <button type="button" className="text-xs text-slate-500 hover:underline" onClick={() => onOpen(e.rollId!)}>(open roll)</button> : null}
                      </li>
                    ))}
                  </ul>
                ))}
              </div>
            )}
          </>
        )}

        <TooltipProvider delayDuration={150}>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {batches.length > 0 && (
              <div className="flex items-center gap-1.5 text-xs">
                <span className="text-slate-600">Files for:</span>
                <Select value={filesAll ? "all" : String(fileBatch ?? "")} onValueChange={(v) => {
                  if (v === "all") setFilesAll(true); else { setFilesAll(false); setBatch(Number(v)); }
                }}>
                  <SelectTrigger className="h-7 w-44 text-xs"><SelectValue placeholder="Batch" /></SelectTrigger>
                  <SelectContent>
                    {batches.map((b) => <SelectItem key={b.no} value={String(b.no)}>Batch {b.no}{b.released ? "" : " (waiting)"}</SelectItem>)}
                    <SelectItem value="all">Whole month (all batches)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}
            {[{ title: "Register", tone: "sky" as Tone, files: [registerFile] }, ...groups].map((g) => (
              <div key={g.title} role="group" aria-label={g.title}
                className={`flex flex-wrap items-stretch gap-1 rounded-lg border p-0.5 ${TONES[g.tone].box}`}>
                <span className={`flex items-center rounded-md px-2 text-[10px] font-semibold uppercase tracking-wider ${TONES[g.tone].label}`}>{g.title}</span>
                {g.files.map((f) => (
                  <DownloadTile key={f.name} tone={g.tone} file={f} busy={downloading === f.name}
                    disabled={isLoading || !!downloading || (f.name === "register.xlsx" ? anyRoll === 0 : passed === 0)}
                    onClick={() => get(f.name)} />
                ))}
              </div>
            ))}
          </div>
        </TooltipProvider>
        {!isLoading && passed === 0 && <p className="text-sm text-slate-500">No roll has been passed for payment this month, so there is nothing to download yet.</p>}
      </CardContent>
    </Card>
  );
}

// ── Download tile (monthly files) ──────────────────────────────────────────────
type Tone = "sky" | "emerald" | "violet";
type DownloadFile = { name: string; label: string; hint: string; icon: React.ComponentType<{ className?: string }> };
const TONES: Record<Tone, { icon: string; hover: string; box: string; label: string }> = {
  sky: { box: "border-sky-200 bg-sky-50/70 dark:border-sky-500/30 dark:bg-sky-500/5",
    label: "bg-sky-100 text-sky-800 dark:bg-sky-500/15 dark:text-sky-300", icon: "bg-sky-100 text-sky-700 ring-sky-200 dark:bg-sky-500/15 dark:text-sky-300 dark:ring-sky-500/30",
    hover: "hover:border-sky-300 dark:hover:border-sky-500/50" },
  emerald: { box: "border-emerald-200 bg-emerald-50/70 dark:border-emerald-500/30 dark:bg-emerald-500/5",
    label: "bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300", icon: "bg-emerald-100 text-emerald-700 ring-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:ring-emerald-500/30",
    hover: "hover:border-emerald-300 dark:hover:border-emerald-500/50" },
  violet: { box: "border-violet-200 bg-violet-50/70 dark:border-violet-500/30 dark:bg-violet-500/5",
    label: "bg-violet-100 text-violet-800 dark:bg-violet-500/15 dark:text-violet-300", icon: "bg-violet-100 text-violet-700 ring-violet-200 dark:bg-violet-500/15 dark:text-violet-300 dark:ring-violet-500/30",
    hover: "hover:border-violet-300 dark:hover:border-violet-500/50" },
};

function DownloadTile({ file, tone, busy, disabled, onClick }: { file: DownloadFile; tone: Tone; busy: boolean; disabled: boolean; onClick: () => void }) {
  const ext = file.name.split(".").pop()!.toUpperCase();
  const Icon = file.icon;
  const t = TONES[tone];
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" onClick={onClick} disabled={disabled} aria-busy={busy} aria-label={`${file.label} — ${file.hint}`}
          data-testid={`download-${file.name}`}
          className={`group inline-flex h-7 items-center gap-1.5 rounded-md border border-slate-200 bg-white pl-1 pr-2 text-left shadow-sm transition-[background-color,border-color] duration-150
            hover:bg-slate-50 ${t.hover} dark:border-slate-700 dark:bg-slate-800/60 dark:hover:bg-slate-800
            focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500
            disabled:pointer-events-none disabled:opacity-50`}>
          <span className={`flex h-5 w-5 shrink-0 items-center justify-center rounded ring-1 ring-inset ${t.icon}`}>
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Icon className="h-3.5 w-3.5" />}
          </span>
          <span className="whitespace-nowrap text-xs font-medium text-slate-800 dark:text-slate-100">{file.label}</span>
          <span className="rounded border border-slate-200 px-1 font-mono text-[10px] leading-4 text-slate-500 dark:border-slate-600 dark:text-slate-400">{ext}</span>
          <Download className="h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform duration-150 group-hover:translate-y-0.5 group-hover:text-slate-700 dark:group-hover:text-slate-200" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-xs text-xs">{file.hint}</TooltipContent>
    </Tooltip>
  );
}

// ── Cheques (one per bank branch, from the AMU Deposit account) and pay-slip release ──
type ChequeGroupRow = {
  bankName: string; branch: string; ifsc: string; branchKey: string; accounts: number; amount: number;
  funds: { paymentCode: string; headName: string; accounts: number; amount: number }[];
  missingBank: boolean; employees?: { epid: string; name: string }[];
  chequeNo: string | null; chequeDate: string | null; chequeBy: string | null; chequeAt: string | null;
  chequeAmount?: number | null; amountChanged?: boolean;
  people?: ChequePerson[];
  paidFrom?: string; account?: string; // the bank account the cheque is drawn on ("" = AMU Deposit account)
};
type ChequePerson = { epid: string; name: string; department: string; paymentCode: string; account: string; net: number; rollId: number; supplementary?: boolean; batch?: number };
type DuplicateRow = { kind: "employee" | "account" | "name"; text: string; lines: ChequePerson[] };
type ChequeState = {
  batch: number | null;
  batches: { no: number; released: boolean; releasedAt: string | null; releasedBy: string | null; rolls: number }[];
  groups: ChequeGroupRow[]; duplicates?: DuplicateRow[]; blockingDuplicates?: boolean; passedEmployees: number; pendingCheques: number; changedCheques?: number; canRelease: boolean; canWithdraw?: boolean;
  release: { released: boolean; releasedAt: string | null; releasedBy: string | null };
};
const dmy = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString("en-GB").replace(/\//g, "-") : "");

// Shared by the cheque panel and the monthly files (same query key, so one request)
function useChequeState(section: string, ym: { month: number; year: number }, batch: number | null) {
  const key = [`${API}/exports/cheques`, section, ym.month, ym.year, batch];
  const q = useQuery<ChequeState>({
    queryKey: key,
    queryFn: async () => (await apiRequest("GET", `${API}/exports/cheques?month=${ym.month}&year=${ym.year}&${sectionQuery(section)}${batch ? `&batch=${batch}` : ""}`)).json(),
  });
  return { ...q, key };
}

function ChequesAndRelease({ section, ym, batch, setBatch, readOnly = false }: { section: string; ym: { month: number; year: number }; batch: number | null; setBatch: (n: number | null) => void; readOnly?: boolean }) {
  const { toast } = useToast();
  const { data, isLoading, key } = useChequeState(section, ym, batch);
  const [busy, setBusy] = useState("");
  const put = (state: ChequeState) => { if (state && Array.isArray(state.groups)) queryClient.setQueryData(key, state); };
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: [`${API}/exports`] });
    queryClient.invalidateQueries({ queryKey: [`${API}/exports/remittances`] });
    queryClient.invalidateQueries({ queryKey: [`${API}/month`] });
  };
  const save = async (g: ChequeGroupRow, chequeNo: string, chequeDate: string) => {
    setBusy(`${g.account || ""}|${g.branchKey}`);
    try {
      const r = await apiRequest("PUT", `${API}/exports/cheques`, { section, month: ym.month, year: ym.year, batch: data?.batch ?? batch, branchKey: g.branchKey, account: g.account || "", chequeNo, chequeDate });
      put(await r.json());
      refresh();
      toast({ title: "Cheque saved", description: `${chequeNo} — ${g.bankName} ${g.branch}` });
    } catch (e: any) { toast({ title: "Not saved", description: e.message, variant: "destructive" }); }
    setBusy("");
  };
  const release = async (on: boolean) => {
    setBusy("release");
    try {
      const r = await apiRequest("POST", `${API}/exports/release`, on
        ? { section, month: ym.month, year: ym.year, release: true }
        : { section, month: ym.month, year: ym.year, release: false, batch: data?.batch });
      put(await r.json());
      refresh();
      queryClient.invalidateQueries({ queryKey: [`${API}/month`] });
      toast({ title: on ? `Pay slips of batch ${data?.batch ?? ""} released` : `Batch ${data?.batch ?? ""} withdrawn`, description: on ? "Employees can now see these pay slips." : "Employees no longer see these pay slips." });
    } catch (e: any) { toast({ title: "Not done", description: e.message, variant: "destructive" }); }
    setBusy("");
  };

  if (isLoading || !data || (data.passedEmployees === 0 && !(data.batches || []).length)) return null; // shown once a roll is passed
  const rel = data.release;
  const changed = data.changedCheques || 0;
  const dupEpids = new Set((data.duplicates || []).flatMap((d) => d.lines.map((l) => l.epid)));
  const no = data.batch ?? "";
  return (
    <Card>
      <CardContent className="p-4 space-y-3">
        <div className="flex flex-wrap sm:flex-nowrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="font-semibold">Cheques &amp; pay slip release — {MONTHS[ym.month - 1]} {ym.year}</h2>
            <p className="text-xs text-slate-500">One cheque per bank branch and paying account (AMU Deposit account, or the account set on the fund, e.g. Development Fund). Enter each cheque's number and date; pay slips become visible to employees only after you release them.</p>
            <p className="text-xs text-slate-500">Rolls passed after a release go into the next batch with their own cheques and files; release it when its cheques are entered.</p>
            {readOnly && <p className="text-xs text-slate-500">Only the section admin can change this; you can see it.</p>}
          </div>
          <div className="shrink-0 text-right space-y-1 max-w-xs">
            {rel.released ? (
              <>
                <Badge className="bg-green-100 text-green-800">Batch {no} released</Badge>
                <p className="text-xs text-slate-500">Batch {no} released on {rel.releasedAt ? new Date(rel.releasedAt).toLocaleString("en-IN") : ""} by {rel.releasedBy}</p>
                {data.canWithdraw && !readOnly && (
                  <Button size="sm" variant="outline" disabled={!!busy} onClick={() => release(false)}>
                    {busy === "release" && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Withdraw batch {no}
                  </Button>
                )}
              </>
            ) : (
              <>
                <Badge className="bg-amber-100 text-amber-800">Batch {no} not released</Badge>
                {!readOnly && <div>
                  <Button size="sm" disabled={!!busy || !data.canRelease} onClick={() => release(true)}
                    title={data.canRelease ? "Make the pay slips of this batch visible to the employees"
                      : data.blockingDuplicates ? "An employee is on two passed rolls: fix it first"
                      : changed > 0 ? "Some cheque amounts changed: check and save those cheques again" : "Enter every cheque number and date first"}>
                    {busy === "release" && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Release pay slips of batch {no}
                  </Button>
                </div>}
                {!readOnly && !data.canRelease && data.blockingDuplicates && <p className="text-xs text-red-700">An employee is paid twice: see below</p>}
                {!data.canRelease && changed > 0 && <p className="text-xs text-amber-700">{changed} cheque amount(s) changed: check and Save again</p>}
                {!data.canRelease && data.pendingCheques > 0 && <p className="text-xs text-amber-700">{data.pendingCheques} cheque(s) still to enter</p>}
              </>
            )}
          </div>
        </div>
        {(data.batches || []).length > 0 && (
          <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Payment batches">
            {data.batches.map((b) => (
              <button key={b.no} type="button" role="tab" aria-selected={data.batch === b.no} onClick={() => setBatch(b.no)}
                className={`rounded-md border px-3 py-1 text-xs font-medium ${data.batch === b.no ? "border-blue-600 bg-blue-600 text-white" : "bg-white text-slate-700 hover:bg-slate-100"}`}>
                Batch {b.no} · {b.released ? `released ${dmy(b.releasedAt)}` : `waiting for release (${b.rolls} roll${b.rolls === 1 ? "" : "s"})`}
              </button>
            ))}
          </div>
        )}
        {(data.duplicates || []).length > 0 && <DuplicatesBox list={data.duplicates!} />}
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Bank / Branch</TableHead><TableHead>Funds (Payment Code) <span className="font-normal text-[11px] text-slate-400">· click a code for its employees</span></TableHead>
                <TableHead className="text-right">Accounts</TableHead><TableHead className="text-right">Cheque amount</TableHead>
                <TableHead>Cheque No.</TableHead><TableHead>Cheque Date</TableHead><TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.groups.map((g) => (
                <ChequeRow key={`${g.account || ""}|${g.branchKey}|${g.missingBank}`} g={g} busy={!g.missingBank && busy === `${g.account || ""}|${g.branchKey}`} onSave={save} dupEpids={dupEpids} readOnly={readOnly} />
              ))}
            </TableBody>
          </Table>
        </div>
        <RemittanceBlock section={section} ym={ym} batch={data.batch} readOnly={readOnly} />
      </CardContent>
    </Card>
  );
}

// ── Deductions — payments (EPF, ESI, MAS, stamp, recoveries), paid from the same account as the net pay ──
type RemitItem = {
  head: string; label: string; employees: number; amount: number; parts: { label: string; amount: number }[];
  defaultMode: "cheque" | "online" | "transfer";
  mode: string | null; refNo: string | null; refDate: string | null; challanRef: string | null; remarks: string | null;
  savedAmount: number | null; by: string | null; at: string | null; entered: boolean; amountChanged: boolean;
};
type RemitAccount = {
  account: string; paidFrom: string; label: string;
  employees: number; gross: number; net: number; employeeDeductions: number; employerShare: number; charged: number; toPay: number; paid: number; pending: number;
  balanced: boolean;
  netCheques: { count: number; entered: number; amount: number; paid: number };
  items: RemitItem[];
};
type RemitState = { batch: number; released: boolean; batches: { no: number; released: boolean }[]; items: number; entered: number; allEntered: boolean; accounts: RemitAccount[] };

function RemittanceBlock({ section, ym, batch, readOnly = false }: { section: string; ym: { month: number; year: number }; batch: number | null; readOnly?: boolean }) {
  const { toast } = useToast();
  const key = [`${API}/exports/remittances`, section, ym.month, ym.year, batch];
  const { data, isLoading } = useQuery<RemitState>({
    queryKey: key,
    queryFn: async () => (await apiRequest("GET", `${API}/exports/remittances?month=${ym.month}&year=${ym.year}&${sectionQuery(section)}${batch ? `&batch=${batch}` : ""}`)).json(),
  });
  const [busy, setBusy] = useState("");
  const send = async (acc: RemitAccount, item: RemitItem, payload: Record<string, unknown>, okTitle: string) => {
    setBusy(`${acc.account}|${item.head}`);
    try {
      const r = await apiRequest("PUT", `${API}/exports/remittances`, { section, month: ym.month, year: ym.year, batch: data?.batch ?? batch, account: acc.account || "", head: item.head, ...payload });
      const state = await r.json();
      if (state && Array.isArray(state.accounts)) queryClient.setQueryData(key, state);
      queryClient.invalidateQueries({ queryKey: [`${API}/month`] });
      toast({ title: okTitle, description: `${item.label} — ${acc.label}` });
    } catch (e: any) { toast({ title: "Not saved", description: e.message, variant: "destructive" }); }
    setBusy("");
  };
  if (isLoading || !data || data.accounts.length === 0) return null;
  return (
    <div className="space-y-3 border-t pt-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h3 className="font-semibold">Deductions — payments</h3>
          <p className="text-xs text-slate-500">The deductions of staff paid from an account are paid from that same account. EPF / ESI: one challan for the section; each account pays its share.</p>
        </div>
        <span className="text-sm">Deduction payments entered: <b>{data.entered}</b> / {data.items}</span>
      </div>
      {data.accounts.map((a) => (
        <div key={a.account || "amu"} className="rounded-md border p-3 space-y-2">
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="font-medium">{a.label}</span>
            <span className="text-xs text-slate-500">{num(a.employees)} employee{a.employees === 1 ? "" : "s"}</span>
          </div>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Head</TableHead><TableHead className="text-right">Employees</TableHead><TableHead className="text-right">Amount</TableHead>
                  <TableHead>Mode</TableHead><TableHead>No.</TableHead><TableHead>Date</TableHead><TableHead>Challan / TRRN</TableHead><TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {a.items.map((it) => (
                  <RemitRow key={it.head} item={it} readOnly={readOnly} busy={busy === `${a.account}|${it.head}`}
                    onSave={(p) => send(a, it, p, "Payment saved")} onClear={() => send(a, it, { clear: true }, "Entry cleared")} />
                ))}
              </TableBody>
            </Table>
          </div>
          <div className="flex flex-wrap items-center gap-x-2 text-xs text-slate-600">
            <span>
              Charged to this account {inr(a.charged)} (gross {inr(a.gross)} + employer share {inr(a.employerShare)}) · To pay {inr(a.toPay)} (net pay {inr(a.net)} + deductions) · Paid {inr(a.paid)} · Pending {inr(a.pending)}
            </span>
            {a.pending === 0 && <Badge variant="outline" className="bg-green-100 text-green-800 border-green-200">All paid</Badge>}
          </div>
          {!a.balanced && (
            <div className="text-xs text-red-700"><AlertTriangle className="h-3 w-3 inline mr-0.5 -mt-0.5" />Check: charged and to-pay differ by {inr(a.charged - a.toPay)} — the roll lines do not add up</div>
          )}
        </div>
      ))}
    </div>
  );
}

const REMIT_MODES = [{ v: "cheque", t: "Cheque", ph: "Cheque No" }, { v: "online", t: "Online", ph: "UTR No" }, { v: "transfer", t: "Transfer", ph: "Voucher No" }];

function RemitRow({ item, busy, onSave, onClear, readOnly = false }: { item: RemitItem; busy: boolean; onSave: (p: Record<string, unknown>) => void; onClear: () => void; readOnly?: boolean }) {
  const init = () => ({ mode: item.mode || item.defaultMode, no: item.refNo || "", date: item.refDate ? item.refDate.slice(0, 10) : "", challan: item.challanRef || "" });
  const [f, setF] = useState(init);
  useEffect(() => { setF(init()); }, [item.mode, item.refNo, item.refDate, item.challanRef]); // eslint-disable-line react-hooks/exhaustive-deps
  const hasChallan = item.head === "EPF" || item.head === "ESI";
  const base = init();
  const changed = !item.entered || f.mode !== base.mode || f.no.trim() !== base.no || f.date !== base.date || f.challan.trim() !== base.challan || item.amountChanged;
  const ph = REMIT_MODES.find((m) => m.v === f.mode)?.ph || "No";
  const tip = item.parts.map((p) => `${p.label}: ${inr(p.amount)}`).join("\n");
  return (
    <TableRow className={item.amountChanged ? "bg-amber-50" : undefined}>
      <TableCell className="whitespace-nowrap">
        <span title={tip || undefined} className={tip ? "underline decoration-dotted" : undefined}>{item.label}</span>
        {item.entered && item.by && <div className="text-[11px] text-slate-500">by {item.by}{item.at ? `, ${dmy(item.at)}` : ""}</div>}
        {item.amountChanged && (
          <div className="mt-1 max-w-[16rem] text-[11px] text-amber-800">
            <AlertTriangle className="h-3 w-3 inline mr-0.5 -mt-0.5" />Amount changed (was {inr(item.savedAmount)}) — save again
          </div>
        )}
      </TableCell>
      <TableCell className="text-right tabular-nums">{num(item.employees)}</TableCell>
      <TableCell className="text-right tabular-nums">{inr(item.amount)}</TableCell>
      {readOnly ? (
        <>
          <TableCell>{item.entered ? REMIT_MODES.find((m) => m.v === item.mode)?.t || item.mode : "—"}</TableCell>
          <TableCell className="font-mono text-sm">{item.refNo || "—"}</TableCell>
          <TableCell className="text-sm">{item.refDate ? dmy(item.refDate) : "—"}</TableCell>
          <TableCell className="font-mono text-sm">{hasChallan ? item.challanRef || "—" : ""}</TableCell>
          <TableCell />
        </>
      ) : (<>
      <TableCell>
        <Select value={f.mode} onValueChange={(v) => { if (!v) return; setF((s) => ({ ...s, mode: v })); }}>
          <SelectTrigger className="h-8 w-28" aria-label={`Mode for ${item.label}`}><SelectValue /></SelectTrigger>
          <SelectContent>{REMIT_MODES.map((m) => <SelectItem key={m.v} value={m.v}>{m.t}</SelectItem>)}</SelectContent>
        </Select>
      </TableCell>
      <TableCell><Input className="h-8 w-32" value={f.no} maxLength={30} placeholder={ph} aria-label={`${ph} for ${item.label}`} onChange={(e) => setF((s) => ({ ...s, no: e.target.value.toUpperCase() }))} /></TableCell>
      <TableCell><Input className="h-8 w-36" type="date" value={f.date} aria-label={`Date for ${item.label}`} onChange={(e) => setF((s) => ({ ...s, date: e.target.value }))} /></TableCell>
      <TableCell>
        {hasChallan && <Input className="h-8 w-36" value={f.challan} maxLength={40} placeholder={item.head === "EPF" ? "TRRN" : "Challan No"} aria-label={`Challan for ${item.label}`} onChange={(e) => setF((s) => ({ ...s, challan: e.target.value.toUpperCase() }))} />}
      </TableCell>
      <TableCell>
        <div className="flex items-center gap-2">
          <Button size="sm" variant={changed ? "default" : "outline"} disabled={busy || !f.no.trim() || !f.date || !changed}
            onClick={() => onSave({ mode: f.mode, refNo: f.no.trim(), refDate: f.date, challanRef: hasChallan ? f.challan.trim() : "", remarks: item.remarks || "" })}>
            {busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Save
          </Button>
          {item.entered && <button type="button" className="text-xs text-slate-500 hover:underline disabled:opacity-50" disabled={busy} onClick={onClear}>Clear</button>}
        </div>
      </TableCell>
      </>)}
    </TableRow>
  );
}

const rollHref = (id: number) => `/admin/payroll?roll=${id}`;

// The same person paid twice in the month (all batches)
function DuplicatesBox({ list }: { list: DuplicateRow[] }) {
  const tone = (k: DuplicateRow["kind"]) => (k === "name" ? "border-amber-300 bg-amber-50 text-amber-900" : "border-red-300 bg-red-50 text-red-900");
  const [open, setOpen] = useState(list.length <= 3); // many: a one-line summary first
  const order = { employee: 0, account: 1, name: 2 } as const;
  const sorted = [...list].sort((a, b) => order[a.kind] - order[b.kind]);
  const count = (k: DuplicateRow["kind"]) => list.filter((d) => d.kind === k).length;
  return (
    <div className="space-y-2">
      <button type="button" className="inline-flex items-center gap-1 text-xs font-semibold text-red-800 hover:underline" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        <AlertTriangle className="h-3.5 w-3.5" /> Possibly paid twice:{" "}
        {[count("employee") && `${count("employee")} same employee`, count("account") && `${count("account")} same bank account`, count("name") && `${count("name")} same name + father's name`].filter(Boolean).join(" · ")}
      </button>
      {open && sorted.map((d, i) => (
        <div key={i} className={`rounded-md border p-2 text-xs ${tone(d.kind)}`}>
          <div className="font-semibold"><AlertTriangle className="h-3.5 w-3.5 inline mr-1 -mt-0.5" />{d.text}</div>
          <ul className="mt-1 space-y-0.5">
            {d.lines.map((l, j) => (
              <li key={j}>
                <span className="font-mono">{l.epid}</span> {l.name} · {l.department} · <span className="font-mono">{l.paymentCode || "—"}</span>
                {" · "}A/c {l.account || "—"} · {inr(l.net)} · batch {l.batch ?? 1} ·{" "}
                <a className="underline" href={rollHref(l.rollId)} target="_blank" rel="noreferrer">open roll</a>
              </li>
            ))}
          </ul>
          {d.kind === "employee" && <div className="mt-1">Reopen the wrong roll and take the employee out of its attendance (or Hold the line), then pass it again.</div>}
        </div>
      ))}
    </div>
  );
}

function ChequeRow({ g, busy, onSave, dupEpids, readOnly = false }: { g: ChequeGroupRow; busy: boolean; onSave: (g: ChequeGroupRow, no: string, date: string) => void; dupEpids: Set<string>; readOnly?: boolean }) {
  const [fundsOpen, setFundsOpen] = useState(false);
  const [openFund, setOpenFund] = useState<string | null>(null); // a Payment Code whose employees are listed ("*" = all)
  const shown = openFund == null ? [] : (g.people || []).filter((p) => openFund === "*" || p.paymentCode === openFund);
  const hasDup = (g.people || []).some((p) => dupEpids.has(p.epid));
  const manyFunds = g.funds.length > 2;
  const [no, setNo] = useState(g.chequeNo || "");
  const [date, setDate] = useState(g.chequeDate ? g.chequeDate.slice(0, 10) : "");
  useEffect(() => { setNo(g.chequeNo || ""); setDate(g.chequeDate ? g.chequeDate.slice(0, 10) : ""); }, [g.chequeNo, g.chequeDate]);
  const changed = no.trim() !== (g.chequeNo || "") || date !== (g.chequeDate ? g.chequeDate.slice(0, 10) : "") || !!g.amountChanged;
  return (
    <>
    <TableRow className={g.missingBank || g.amountChanged ? "bg-amber-50" : undefined}>
      <TableCell>
        {g.missingBank ? (
          <div className="text-amber-800 text-sm">
            <AlertTriangle className="h-4 w-4 inline mr-1" />Bank details missing — no cheque
            <div className="text-xs">{(g.employees || []).map((e) => `${e.epid} ${e.name}`).join(", ")}</div>
          </div>
        ) : (
          <>
            <div className="text-sm">{[g.bankName, g.branch].filter(Boolean).join(", ")}</div>
            <div className="font-mono text-xs text-slate-500">{g.ifsc || "IFSC not given"}</div>
            <div className={`mt-0.5 inline-block rounded px-1.5 text-[11px] font-medium ${g.paidFrom ? "bg-blue-100 text-blue-800" : "bg-slate-100 text-slate-600"}`}>
              From: {g.paidFrom || "AMU Deposit account"}
            </div>
          </>
        )}
      </TableCell>
      <TableCell>
        {manyFunds && (
          <button type="button" className="inline-flex items-center gap-0.5 text-xs font-medium hover:underline" onClick={() => setFundsOpen((v) => !v)}
            aria-expanded={fundsOpen} title={fundsOpen ? "Hide the funds" : "Show the funds (Payment Codes) of this cheque"}>
            {fundsOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            {g.funds.length} funds
          </button>
        )}
        {(!manyFunds || fundsOpen) && <div className={`space-y-0.5 ${manyFunds ? "mt-0.5 ml-4" : ""}`}>
          {g.funds.map((f) => (
            <div key={f.paymentCode} className="text-xs" title={`${f.headName} — click to see the employees`}>
              <button type="button" className={`font-mono underline decoration-dotted hover:text-blue-700 ${openFund === f.paymentCode ? "text-blue-700 font-semibold" : ""}`}
                onClick={() => setOpenFund((v) => (v === f.paymentCode ? null : f.paymentCode))} aria-expanded={openFund === f.paymentCode}>
                {f.paymentCode || "—"}
              </button>
              <span className="text-slate-500"> · {num(f.accounts)} · {inr(f.amount)}</span>
            </div>
          ))}
        </div>}
      </TableCell>
      <TableCell className="text-right">
        <button type="button" className={`underline decoration-dotted hover:text-blue-700 ${openFund === "*" ? "text-blue-700 font-semibold" : ""}`}
          title="Show every employee paid by this cheque" onClick={() => setOpenFund((v) => (v === "*" ? null : "*"))}>{num(g.accounts)}</button>
        {hasDup && <div className="text-[11px] text-red-700" title="An employee of this cheque is also paid elsewhere this month (see the warning above)"><AlertTriangle className="h-3 w-3 inline" /> check</div>}
      </TableCell>
      <TableCell className="text-right tabular-nums">
        {inr(g.amount)}
        {g.amountChanged && (
          <div className="mt-1 max-w-[16rem] text-left text-[11px] text-amber-800">
            <AlertTriangle className="h-3 w-3 inline mr-0.5 -mt-0.5" />Amount changed after this cheque was entered (was {inr(g.chequeAmount)}) — check and Save again.
          </div>
        )}
      </TableCell>
      <TableCell>
        {!g.missingBank && (readOnly ? <span className="font-mono text-sm">{g.chequeNo || "—"}</span> : <Input className="h-8 w-36" value={no} maxLength={20} placeholder="Cheque No." onChange={(e) => setNo(e.target.value.toUpperCase())} />)}
      </TableCell>
      <TableCell>
        {!g.missingBank && (readOnly ? <span className="text-sm">{g.chequeDate ? dmy(g.chequeDate) : "—"}</span> : <Input className="h-8 w-40" type="date" value={date} onChange={(e) => setDate(e.target.value)} />)}
      </TableCell>
      <TableCell>
        {!g.missingBank && readOnly && g.chequeBy && <div className="text-[11px] text-slate-500">by {g.chequeBy}</div>}
        {!g.missingBank && !readOnly && (
          <div className="space-y-1">
            <Button size="sm" variant={changed ? "default" : "outline"} disabled={busy || !no.trim() || !date || !changed} onClick={() => onSave(g, no.trim(), date)}>
              {busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Save
            </Button>
            {g.chequeBy && <div className="text-[11px] text-slate-500">by {g.chequeBy}</div>}
          </div>
        )}
      </TableCell>
    </TableRow>
    {openFund != null && (
      <TableRow className="bg-slate-50 hover:bg-slate-50">
        <TableCell colSpan={7} className="py-2">
          <div className="flex items-center justify-between mb-1 text-xs font-medium">
            <span>{openFund === "*" ? "All employees of this cheque" : <>Fund <span className="font-mono">{openFund || "—"}</span></>} · {shown.length} employee(s) · {inr(shown.reduce((t, p) => t + p.net, 0))}</span>
            <button type="button" className="text-slate-500 hover:underline" onClick={() => setOpenFund(null)}>Close</button>
          </div>
          <table className="w-full text-xs">
            <thead><tr className="text-left text-slate-500">
              <th className="py-0.5 pr-2">Emp ID</th><th className="pr-2">Name</th><th className="pr-2">Department</th><th className="pr-2">Payment Code</th>
              <th className="pr-2">Account No.</th><th className="pr-2 text-right">Net</th><th />
            </tr></thead>
            <tbody>
              {shown.map((p, i) => (
                <tr key={i} className={dupEpids.has(p.epid) ? "text-red-700 font-medium" : ""}>
                  <td className="py-0.5 pr-2 font-mono">{p.epid}</td>
                  <td className="pr-2">{p.name}{p.supplementary ? <span className="ml-1 text-[10px] text-slate-500">(supplementary)</span> : null}
                    {dupEpids.has(p.epid) && <AlertTriangle className="h-3 w-3 inline ml-1" />}</td>
                  <td className="pr-2">{p.department}</td>
                  <td className="pr-2 font-mono">{p.paymentCode || "—"}</td>
                  <td className="pr-2 font-mono">{p.account || "—"}</td>
                  <td className="pr-2 text-right tabular-nums">{inr(p.net)}</td>
                  <td><a className="underline text-blue-700" href={rollHref(p.rollId)} target="_blank" rel="noreferrer">open roll</a></td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableCell>
      </TableRow>
    )}
    </>
  );
}

const STAGE_LABEL = { none: "Not prepared", draft: "Draft", finalised: "Finalised", passed: "Passed" } as const;

// Small line under a money card: how much of it is in passed rolls (the part the bank / EPF / ESI files use)
function splitLine(passed: number, total: number) {
  return <>Passed {inr(passed)}<br />Draft / Finalised {inr(total - passed)}</>;
}

const STAT_TONES = {
  red: "border-red-300 bg-red-50 text-red-800 dark:border-red-500/40 dark:bg-red-500/10 dark:text-red-300",
  amber: "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-300",
  blue: "border-sky-300 bg-sky-50 text-sky-800 dark:border-sky-500/40 dark:bg-sky-500/10 dark:text-sky-300",
  green: "border-green-300 bg-green-50 text-green-800 dark:border-green-500/40 dark:bg-green-500/10 dark:text-green-300",
} as const;

function Stat({ label, value, strong, hint, tone, sub, onClick, active }: {
  label: string; value: string | number; strong?: boolean; hint?: string;
  tone?: keyof typeof STAT_TONES; sub?: ReactNode; onClick?: () => void; active?: boolean;
}) {
  const cls = tone ? STAT_TONES[tone] : strong ? "border-blue-300 bg-blue-50 dark:border-blue-500/40 dark:bg-blue-500/10" : "";
  const body = (
    <Card className={`h-full ${cls} ${active ? "ring-2 ring-offset-1 ring-current dark:ring-offset-slate-900" : ""}`}><CardContent className="px-3 py-2">
      <div className={`truncate text-[11px] ${tone ? "font-medium" : strong ? "font-medium text-blue-700 dark:text-blue-300" : "text-slate-500"}`} title={hint ?? label}>{label}</div>
      <div className="text-base font-semibold leading-tight tabular-nums">{value}</div>
      {sub && <div className="mt-0.5 text-[10px] leading-tight text-slate-500 dark:text-slate-400 tabular-nums">{sub}</div>}
    </CardContent></Card>
  );
  if (!onClick) return body;
  return (
    <button type="button" onClick={onClick} aria-pressed={!!active} className="text-left"
      title={active ? "Show all departments" : `Show only departments: ${label}`}>{body}</button>
  );
}

function AttendanceBadge({ value }: { value: MonthDept["attendance"] }) {
  if (value === "received") return <Badge variant="outline" className="bg-green-100 text-green-800 border-green-200">Received</Badge>;
  if (value === "pending") return <Badge variant="outline" className="bg-amber-100 text-amber-800 border-amber-200">Pending</Badge>;
  return <Badge variant="outline" className="bg-slate-100 text-slate-600">Not received</Badge>;
}

// ── Roll editor ──────────────────────────────────────────────────────────────

const todayIso = () => new Date().toISOString().slice(0, 10);
const longDate = (iso: string | null | undefined) => {
  if (!iso) return "";
  const d = new Date(String(iso).slice(0, 10) + "T00:00:00");
  return isNaN(d.getTime()) ? String(iso) : d.toLocaleDateString("en-IN", { day: "2-digit", month: "long", year: "numeric" });
};

function RollEditor({ id, section, onBack, onOpen }: { id: number; section: string; onBack: () => void; onOpen: (id: number) => void }) {
  const { toast } = useToast();
  const isAssistant = useIsSectionAssistant();
  const url = `${API}/rolls/${id}`;
  const key = [url, section];
  const { data, isLoading, error, refetch } = useQuery<RollDetail>({
    queryKey: key,
    queryFn: async () => (await apiRequest("GET", `${url}?${sectionQuery(section)}`)).json(),
  });
  const [lines, setLines] = useState<Line[]>([]);
  const [busy, setBusy] = useState("");
  const [confirm, setConfirm] = useState<"rebuild" | "delete" | null>(null);
  const [reopenOpen, setReopenOpen] = useState(false);
  const [passOpen, setPassOpen] = useState(false);
  const [passEditOpen, setPassEditOpen] = useState(false);
  const [headOpen, setHeadOpen] = useState(false);
  const [showMissing, setShowMissing] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [holdLine, setHoldLine] = useState<Line | null>(null);

  useEffect(() => { if (data) setLines(data.lines); }, [data]);
  const { data: recoveryHeads } = useQuery<RecoveryHead[]>({
    queryKey: [`${API}/recovery-heads`, section],
    queryFn: async () => (await apiRequest("GET", `${API}/recovery-heads?${sectionQuery(section)}`)).json(),
  });

  if (isLoading) return <div className="py-16 text-center"><Loader2 className="h-6 w-6 animate-spin inline text-slate-400" /></div>;
  if (error || !data) return (
    <Card><CardContent className="py-8 text-center space-y-3">
      <p className="text-red-700">{(error as Error)?.message || "Roll not found."}</p>
      <Button variant="outline" onClick={onBack}>Back</Button>
    </CardContent></Card>
  );

  const roll = data.roll;
  const rates = roll.rates as { statutory: StatutorySet; stamp?: { amount: number; above: number } | null };
  const draft = roll.status === "draft";
  const isSupp = roll.kind === "supplementary";
  const related: Array<{ id: number; kind: string; status: string }> = roll.related || [];
  const mainRel = related.find((r) => r.kind === "main");
  const suppRels = related.filter((r) => r.kind === "supplementary");
  const canHold = draft && !isSupp;
  const canUnhold = draft && isSupp && mainRel?.status === "draft";
  const showStamp = !!rates.stamp || lines.some((l) => Number(l.rev_stamp) > 0);
  const showOther = draft || lines.some((l) => Number(l.other_ded) > 0);
  const colCount = 13 + (showStamp ? 1 : 0) + (showOther ? 1 : 0) + 1;
  const blocking = lines.some((l) => l.warnings?.some((w) => w.block));
  const headMissing = !roll.head_name || !roll.payment_code;
  const sum = (k: string) => lines.reduce((s, l) => s + (Number(l[k]) || 0), 0);

  const fail = (title: string) => (e: any) => toast({ title, description: e.message, variant: "destructive" });
  const body = (extra: object = {}) => ({ ...extra, section });
  const reload = async () => {
    queryClient.invalidateQueries({ queryKey: [`${API}/month`] }); queryClient.invalidateQueries({ queryKey: [`${API}/changes`] });
    await refetch();
  };
  const act = async (name: string, fn: () => Promise<unknown>, okTitle: string) => {
    setBusy(name);
    try { await fn(); toast({ title: okTitle }); await reload(); }
    catch (e: any) { fail("Not done")(e); }
    setBusy("");
  };

  const late = data.late || { add: [], moreDays: [] };
  const addLate = async () => {
    setBusy("late");
    try {
      const r = await apiRequest("POST", `${url}/add-late`, body());
      const j = await r.json() as { supplementaryId: number; added: string[] };
      queryClient.invalidateQueries({ queryKey: [`${API}/month`] }); queryClient.invalidateQueries({ queryKey: [`${API}/changes`] });
      toast({ title: "Added to the supplementary roll", description: `${j.added.length} employee(s): ${j.added.join(", ")}. Check, finalise and pass the supplementary roll.` });
      onOpen(j.supplementaryId);
    } catch (e: any) { fail("Not added")(e); }
    setBusy("");
  };

  const unhold = async (l: Line) => {
    setBusy("unhold");
    try {
      const r = await apiRequest("POST", `${url}/lines/${l.id}/unhold`, body());
      const j = await r.json() as { id: number; mainId: number; removed: boolean };
      queryClient.invalidateQueries({ queryKey: [`${API}/month`] }); queryClient.invalidateQueries({ queryKey: [`${API}/changes`] });
      toast({ title: "Moved back to the main roll", description: `${l.epid} ${l.name}` });
      if (j.removed) onOpen(j.mainId); else await refetch();
    } catch (e: any) { fail("Not done")(e); }
    setBusy("");
  };

  const musterUrl = `${API}/rolls/${id}/muster.pdf?${sectionQuery(section)}`;
  const slipsUrl = `${API}/rolls/${id}/slips.pdf?${sectionQuery(section)}`;

  return (
    <TooltipProvider>
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="ghost" size="sm" onClick={onBack}><ArrowLeft className="h-4 w-4 mr-1" /> Back</Button>
          <h2 className="text-lg font-semibold">{roll.department_name}{roll.fund_code ? <span className="text-sm font-normal text-slate-600 dark:text-slate-400"> · {roll.fund_code}</span> : null}</h2>
          <span className="text-slate-600">{MONTHS[roll.month - 1]} {roll.year} · {roll.sectionLabel}</span>
          <StatusBadge status={roll.status} />
          {isSupp && <Badge className="bg-violet-100 text-violet-800 border-violet-200">Supplementary roll</Badge>}
          {isSupp && mainRel && <button type="button" className="text-sm text-blue-700 underline" onClick={() => onOpen(mainRel.id)}>Open main roll</button>}
        </div>
        {isSupp && (
          <div className="rounded-md border border-violet-200 bg-violet-50 px-3 py-2 text-sm text-violet-900">
            Supplementary roll: staff held from the main roll of this department, or staff whose attendance came after the main roll was finalised / passed; paid later in their own batch.
            {canUnhold ? " Use “Move back to main roll” on a line to return the employee." : mainRel && mainRel.status !== "draft" ? " The main roll is no longer a draft, so staff cannot be moved back." : ""}
          </div>
        )}
        {!isSupp && suppRels.map((r) => (
          <div key={r.id} className="text-sm">
            Held / later staff: <button type="button" className="text-blue-700 underline" onClick={() => onOpen(r.id)}>supplementary roll ({STATUS_BADGE[r.status]?.label || r.status}) →</button>
          </div>
        ))}
        {!isSupp && late.add.length > 0 && (
          <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 space-y-2 dark:bg-amber-950/40 dark:text-amber-200 dark:border-amber-800">
            <div className="flex flex-wrap items-start gap-3">
              <div className="flex-1 min-w-[16rem]">
                <b>Attendance received after this roll was {roll.status}: {late.add.length} employee(s) on no roll of the month.</b>{" "}
                They go to the supplementary roll of this fund, which is passed and paid in the next batch. Staff already on a roll (e.g. paid in batch 1) are not taken again.
              </div>
              <Button size="sm" disabled={!!busy} onClick={addLate}>
                {busy === "late" && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Add {late.add.length} to supplementary roll
              </Button>
            </div>
            <ul className="columns-1 md:columns-3 text-xs">
              {late.add.map((e) => <li key={e.epid}><span className="font-mono">{e.epid}</span> {e.name} · {e.days} days</li>)}
            </ul>
          </div>
        )}
        {!isSupp && late.moreDays.length > 0 && (
          <div className="rounded-md border border-slate-300 bg-slate-50 px-3 py-2 text-xs text-slate-700 dark:bg-slate-800/60 dark:text-slate-300">
            <b>More days in the received attendance than on the rolls</b> (not added automatically; check the reports — the difference is not paid by any roll yet):
            <ul className="mt-1 columns-1 md:columns-2">
              {late.moreDays.map((e) => <li key={e.epid}><span className="font-mono">{e.epid}</span> {e.name}: {e.onRolls} on rolls, {e.attendance} in attendance</li>)}
            </ul>
          </div>
        )}

        <Card><CardContent className="p-3 flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
          <div>
            <span className="text-slate-500">Payment head: </span>
            {roll.head_name ? <b>{roll.head_name}</b> : <span className="text-red-700">not set</span>}
            <span className="text-slate-500"> · Code: </span>
            {roll.payment_code ? <b className="font-mono">{roll.payment_code}</b> : <span className="text-red-700">not set</span>}
            {draft && <button type="button" className="ml-2 text-blue-700 underline text-xs" onClick={() => setHeadOpen(true)}><Pencil className="h-3 w-3 inline mr-1" />Edit head / code for this roll</button>}
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-1 ml-auto">
            <span>Employees <b>{lines.length}</b></span>
            <span>Gross <b>{inr(sum("gross"))}</b></span>
            <span>Deductions <b>{inr(sum("epf") + sum("esi") + sum("mas") + sum("rev_stamp") + sum("other_ded"))}</b></span>
            <span>Net <b>{inr(sum("net"))}</b></span>
            <span title="Employer EPF + Employer ESI">Employer <b>{inr(sum("er_epf_total") + sum("er_esi"))}</b></span>
            <span title="Gross + employer EPF + employer ESI">Total cost <b>{inr(sum("gross") + sum("er_epf_total") + sum("er_esi"))}</b></span>
          </div>
        </CardContent></Card>

        {roll.status === "passed" && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-800 dark:border-green-500/30 dark:bg-green-500/10 dark:text-green-300">
            <span>Passed for payment on {longDate(roll.passed_on)}, Page No. {roll.page_no}</span>
            {!isAssistant && (
              <Button variant="outline" size="sm" className="h-7 px-2" onClick={() => setPassEditOpen(true)}>
                <Pencil className="h-3.5 w-3.5 mr-1" /> Edit Page No. / date
              </Button>
            )}
            {roll.slipsReleased
              ? <span className="text-xs text-slate-600 dark:text-slate-400">Pay slips of this month are released, so the roll is locked. To change it, withdraw the pay slips first.</span>
              : <span className="text-xs text-slate-600 dark:text-slate-400">Pay slips not released yet: the roll can still be reopened to change or rebuild it.</span>}
          </div>
        )}

        <Card><CardContent className="p-0 overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>S.No.</TableHead><TableHead>EPID</TableHead><TableHead>Name</TableHead><TableHead>Designation</TableHead>
                <TableHead>Category</TableHead><TableHead className="text-right">Rate</TableHead><TableHead>Days</TableHead>
                <TableHead className="text-right">Gross</TableHead><TableHead>EPF</TableHead><TableHead>ESI</TableHead><TableHead>MAS</TableHead>
                {showStamp && <TableHead>Stamp</TableHead>}
                {showOther && <TableHead>Other Ded.</TableHead>}
                <TableHead className="text-right">Net</TableHead><TableHead className="text-right">Employer</TableHead><TableHead>Checks</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {lines.map((l) => (
                <LineRow key={l.id} line={l} editable={draft} statutory={rates.statutory} revenueStamp={rates.stamp || null} showStamp={showStamp} showOther={showOther} rollId={id} section={section} recoveryHeads={recoveryHeads || []}
                  canHold={canHold} canUnhold={canUnhold} busy={!!busy} onHold={setHoldLine} onUnhold={unhold}
                  slipUrl={`${slipsUrl}&line=${l.id}`}
                  onSaved={(u) => setLines((all) => all.map((x) => (x.id === u.id ? { ...x, ...u } : x)))}
                  onError={fail("Not saved")} />
              ))}
              {lines.length === 0 && <TableRow><TableCell colSpan={colCount} className="text-center py-6 text-slate-500">No employees on this roll.</TableCell></TableRow>}
            </TableBody>
            <TableFooter>
              <TableRow className="font-semibold">
                <TableCell colSpan={6}>Total ({lines.length})</TableCell>
                <TableCell>{num(sum("days"))}</TableCell>
                <TableCell className="text-right tabular-nums">{inr(sum("gross"))}</TableCell>
                <TableCell className="tabular-nums">{inr(sum("epf"))}</TableCell>
                <TableCell className="tabular-nums">{inr(sum("esi"))}</TableCell>
                <TableCell className="tabular-nums">{inr(sum("mas"))}</TableCell>
                {showStamp && <TableCell className="tabular-nums">{inr(sum("rev_stamp"))}</TableCell>}
                {showOther && <TableCell className="tabular-nums">{inr(sum("other_ded"))}</TableCell>}
                <TableCell className="text-right tabular-nums">{inr(sum("net"))}</TableCell>
                <TableCell className="text-right tabular-nums" title={`Employer EPF ${inr(sum("er_epf_total"))} + Employer ESI ${inr(sum("er_esi"))}`}>{inr(sum("er_epf_total") + sum("er_esi"))}</TableCell>
                <TableCell />
              </TableRow>
            </TableFooter>
          </Table>
        </CardContent></Card>

        <div className="flex flex-wrap items-center gap-2">
          {draft && (
            <>
              <Button variant="outline" disabled={!!busy} onClick={() => setConfirm("rebuild")}>Rebuild from attendance</Button>
              <Button disabled={!!busy || blocking || headMissing || lines.length === 0}
                onClick={() => act("finalise", () => apiRequest("POST", `${url}/finalise`, body()), "Roll finalised")}>
                {busy === "finalise" && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Finalise
              </Button>
              <Button variant="outline" className="text-red-700" disabled={!!busy} onClick={() => setConfirm("delete")}>Delete roll</Button>
              {(blocking || headMissing) && (
                <span className="text-sm text-red-700">
                  {headMissing ? "Enter the payment head and code first. " : ""}{blocking ? "Fix the rows marked in red under Checks." : ""}
                </span>
              )}
            </>
          )}
          {roll.status === "passed" && !roll.slipsReleased && !isAssistant && (
            <Button variant="outline" onClick={() => setReopenOpen(true)}>Reopen (back to draft)</Button>
          )}
          {roll.status === "finalised" && (
            <>
              <Button variant="outline" onClick={() => setReopenOpen(true)}>Reopen</Button>
              {!isAssistant && <Button onClick={() => setPassOpen(true)}>Pass for payment</Button>}
            </>
          )}
          {isAssistant && roll.status !== "draft" && (
            <span className="text-xs text-slate-500">Passing{roll.status === "passed" ? " and reopening a passed roll are" : " is"} done by the section admin.</span>
          )}
          {roll.status !== "draft" && (
            <>
              <Button variant="outline" onClick={() => window.open(musterUrl, "_blank", "noopener")}><Printer className="h-4 w-4 mr-2" /> Print Muster Roll</Button>
              <Button variant="outline" onClick={() => downloadFile(`${musterUrl}&download=1`).then((n) => toast({ title: "Downloaded", description: n })).catch(fail("Not downloaded"))}><Download className="h-4 w-4 mr-2" /> Download</Button>
            </>
          )}
          {lines.length > 0 && (
            <>
              <Button variant="outline" onClick={() => window.open(slipsUrl, "_blank", "noopener")}><ReceiptText className="h-4 w-4 mr-2" /> Pay slips (PDF)</Button>
              <Button variant="outline" onClick={() => downloadFile(`${API}/rolls/${id}/register.xlsx?${sectionQuery(section)}`).then((n) => toast({ title: "Downloaded", description: n })).catch(fail("Not downloaded"))}>
                <FileSpreadsheet className="h-4 w-4 mr-2" /> Pay Register (Excel)
              </Button>
            </>
          )}
        </div>

        <Collapse title={`Staff without attendance this month (${data.noAttendance.length})`} open={showMissing} onToggle={() => setShowMissing((v) => !v)}>
          {data.noAttendance.length === 0 ? <p className="text-slate-500 text-sm">None.</p> : (
            <ul className="text-sm columns-1 md:columns-3">
              {data.noAttendance.map((e) => <li key={e.epid}><span className="font-mono">{e.epid}</span> {e.name}</li>)}
            </ul>
          )}
        </Collapse>
        <Collapse title={`History (${data.history.length})`} open={showHistory} onToggle={() => setShowHistory((v) => !v)}>
          <ul className="text-sm space-y-1">
            {data.history.map((h, i) => (
              <li key={i}>
                <span className="text-slate-500">{new Date(h.at).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}</span>{" "}
                <b className="capitalize">{h.action}</b> by {h.by_user}{h.detail ? ` — ${h.detail}` : ""}
              </li>
            ))}
          </ul>
        </Collapse>
      </div>

      {holdLine && (
        <HoldDialog line={holdLine} onClose={() => setHoldLine(null)}
          onSubmit={async (reason) => {
            try {
              await apiRequest("POST", `${url}/lines/${holdLine.id}/hold`, body({ reason }));
              toast({ title: "Employee held", description: `${holdLine.epid} ${holdLine.name} moved to the supplementary roll.` });
              setHoldLine(null);
              await reload();
            } catch (e: any) { fail("Not held")(e); }
          }} />
      )}
      {headOpen && (
        <RollHeadDialog rollUrl={url} section={section} headName={roll.head_name || ""} paymentCode={roll.payment_code || ""}
          onClose={() => setHeadOpen(false)} onSaved={reload} />
      )}
      {reopenOpen && <ReasonDialog note={roll.status === "passed" ? "The roll goes back to draft and leaves the month's bank, EPF and ESI files until it is passed again. The page number and date are kept for passing again." : undefined} onClose={() => setReopenOpen(false)} onSubmit={(reason) => act("reopen", () => apiRequest("POST", `${url}/reopen`, body({ reason })), "Roll reopened").then(() => setReopenOpen(false))} />}
      {passEditOpen && <PassDialog edit initialPageNo={roll.page_no || ""} initialDate={String(roll.passed_on || "").slice(0, 10)}
        onClose={() => setPassEditOpen(false)}
        onSubmit={(pageNo, passedOn) => act("passEdit", () => apiRequest("PATCH", `${url}/pass`, body({ pageNo, passedOn })), "Page No. / date corrected").then(() => setPassEditOpen(false))} />}
      {passOpen && <PassDialog initialPageNo={roll.page_no || ""} initialDate={roll.passed_on ? String(roll.passed_on).slice(0, 10) : undefined} onClose={() => setPassOpen(false)} onSubmit={(pageNo, passedOn) => act("pass", () => apiRequest("POST", `${url}/pass`, body({ pageNo, passedOn })), "Roll passed for payment").then(() => setPassOpen(false))} />}

      <AlertDialog open={confirm !== null} onOpenChange={(o) => { if (!o) setConfirm(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm === "delete" ? "Delete this roll?" : "Rebuild from attendance?"}</AlertDialogTitle>
            <AlertDialogDescription>
              {confirm === "delete" ? "The draft roll and all its lines will be deleted." : "The roll is made again from the attendance and employee records (rate, EPF / ESI / MAS, UAN, bank details). Days changed by hand with a reason are kept; EPF / ESI / MAS switches come from the employee record again."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => {
              const c = confirm;
              setConfirm(null);
              if (c === "rebuild") act("rebuild", () => apiRequest("POST", `${url}/rebuild`, body()), "Roll rebuilt");
              if (c === "delete") {
                setBusy("delete");
                apiRequest("DELETE", `${url}?${sectionQuery(section)}`)
                  .then(() => { queryClient.invalidateQueries({ queryKey: [`${API}/month`] }); queryClient.invalidateQueries({ queryKey: [`${API}/changes`] }); toast({ title: "Roll deleted" }); onBack(); })
                  .catch(fail("Not deleted"))
                  .finally(() => setBusy(""));
              }
            }}>{confirm === "delete" ? "Delete" : "Rebuild"}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </TooltipProvider>
  );
}

function Collapse({ title, open, onToggle, children }: { title: string; open: boolean; onToggle: () => void; children: React.ReactNode }) {
  return (
    <Card><CardContent className="p-3">
      <button type="button" onClick={onToggle} className="flex items-center gap-1 text-sm font-medium" aria-expanded={open}>
        {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />} {title}
      </button>
      {open && <div className="mt-2">{children}</div>}
    </CardContent></Card>
  );
}

// ── One line of the roll ─────────────────────────────────────────────────────

type RecoveryHead = { id: number; name: string; isActive: boolean; used: number; updatedBy: string | null; updatedAt: string | null };

function LineRow({ line, editable, statutory, revenueStamp, showStamp, showOther, rollId, section, slipUrl, recoveryHeads, canHold, canUnhold, busy: rollBusy, onHold, onUnhold, onSaved, onError }: {
  line: Line; editable: boolean; statutory: StatutorySet; revenueStamp: { amount: number; above: number } | null; showStamp: boolean; showOther: boolean;
  rollId: number; section: string; slipUrl: string; recoveryHeads: RecoveryHead[];
  canHold: boolean; canUnhold: boolean; busy: boolean; onHold: (l: Line) => void; onUnhold: (l: Line) => void;
  onSaved: (l: Line) => void; onError: (e: any) => void;
}) {
  const [days, setDays] = useState(String(line.days));
  const [reason, setReason] = useState(line.adjust_reason || "");
  const [saving, setSaving] = useState(false);
  const [otherAmt, setOtherAmt] = useState(Number(line.other_ded) > 0 ? String(line.other_ded) : "");
  const [otherNote, setOtherNote] = useState(line.other_ded_note || "");
  useEffect(() => { setDays(String(line.days)); setReason(line.adjust_reason || ""); }, [line.days, line.adjust_reason]);
  const [otherHead, setOtherHead] = useState<string>(line.other_ded_head_id ? String(line.other_ded_head_id) : "");
  useEffect(() => { setOtherAmt(Number(line.other_ded) > 0 ? String(line.other_ded) : ""); setOtherNote(line.other_ded_note || ""); setOtherHead(line.other_ded_head_id ? String(line.other_ded_head_id) : ""); }, [line.other_ded, line.other_ded_note, line.other_ded_head_id]);

  // Instant preview from the inputs while the save is in flight
  const fixedPm = Number(line.monthly_fixed) || 0;
  const rateIn = { basic: Number(line.basic), vda: Number(line.vda), monthlyFixed: fixedPm || null, daysInMonth: Number(line.days_in_month) || undefined, otherDeduction: Number(line.other_ded) || 0 };
  const flags = { epf: !!line.epf_on, esi: !!line.esi_on, esiCovered: !!line.esi_covered, mas: !!line.mas_on };
  const preview = (over: Partial<typeof flags> & { days?: number } = {}) =>
    calculateLine({ ...rateIn, days: over.days ?? (Number(days) || 0), ...flags, ...over, revenueStamp }, statutory);
  const shown = saving || Number(days) !== Number(line.days) ? preview() : null;
  const gross = shown ? shown.gross : Number(line.gross);
  const epf = shown ? shown.epf : Number(line.epf);
  const esi = shown ? shown.esi : Number(line.esi);
  const mas = shown ? shown.mas : Number(line.mas);
  const otherDed = Number(line.other_ded) || 0;
  const net = shown ? shown.net : Number(line.net);
  const stamp = shown ? shown.stamp : Number(line.rev_stamp) || 0;
  const erEpf = shown ? shown.erEpfTotal : Number(line.er_epf_total) || 0;
  const erEsi = shown ? shown.erEsi : Number(line.er_esi) || 0;

  const differs = Number(days) !== Number(line.attendance_days ?? line.days);

  const patch = async (change: Record<string, unknown>, optimistic: Partial<Line>) => {
    setSaving(true);
    const prev = line;
    onSaved({ ...line, ...optimistic });
    try {
      const res = await apiRequest("PATCH", `${API}/rolls/${rollId}/lines/${line.id}`, { ...change, section });
      const updated = await res.json();
      onSaved({ ...line, ...updated, id: line.id });
      queryClient.invalidateQueries({ queryKey: [`${API}/month`] }); queryClient.invalidateQueries({ queryKey: [`${API}/changes`] });
    } catch (e) {
      onSaved(prev);
      onError(e);
    }
    setSaving(false);
  };

  const saveDays = () => {
    const d = Math.round(Number(days));
    if (!Number.isFinite(d) || d < 0) { setDays(String(line.days)); return; }
    if (d === Number(line.days) && reason.trim() === String(line.adjust_reason || "").trim()) return;
    const p = calculateLine({ ...rateIn, days: d, ...flags, revenueStamp }, statutory);
    patch({ days: d, adjustReason: reason }, { days: d, adjust_reason: reason, gross: p.gross, epf: p.epf, esi: p.esi, mas: p.mas, rev_stamp: p.stamp, net: p.net, er_epf_total: p.erEpfTotal, er_esi: p.erEsi });
  };
  const saveOther = (headOverride?: string) => {
    const a = Number(otherAmt || 0);
    if (!Number.isInteger(a) || a < 0) { setOtherAmt(String(line.other_ded || "")); return; }
    const n = a > 0 ? otherNote.trim() : "";
    const headStr = typeof headOverride === "string" ? headOverride : otherHead;
    const h = a > 0 && headStr ? Number(headStr) : null;
    if (a === (Number(line.other_ded) || 0) && n === String(line.other_ded_note || "").trim() && (h ?? null) === (line.other_ded_head_id ?? null)) return;
    if (a > 0 && (!n || !h)) return; // saved once the head and the reason are filled (shown in red until then)
    const p = calculateLine({ ...rateIn, otherDeduction: a, days: Number(line.days), ...flags, revenueStamp }, statutory);
    const headName = h ? recoveryHeads.find((x) => x.id === h)?.name ?? line.other_ded_head ?? null : null;
    patch({ otherDeduction: a, otherDeductionNote: n, otherDeductionHead: h }, { other_ded: a, other_ded_note: n || null, other_ded_head_id: h, other_ded_head: headName, rev_stamp: p.stamp, net: p.net });
  };
  const toggle = (field: "epfOn" | "esiOn" | "esiCovered" | "masOn", col: string, v: boolean) => {
    const f = { ...flags, epf: field === "epfOn" ? v : flags.epf, esi: field === "esiOn" ? v : flags.esi, esiCovered: field === "esiCovered" ? v : flags.esiCovered, mas: field === "masOn" ? v : flags.mas };
    const p = calculateLine({ ...rateIn, days: Number(line.days), ...f, revenueStamp }, statutory);
    patch({ [field]: v }, { [col]: v, gross: p.gross, epf: p.epf, esi: p.esi, mas: p.mas, rev_stamp: p.stamp, net: p.net, er_epf_total: p.erEpfTotal, er_esi: p.erEsi });
  };

  const warnings = line.warnings || [];
  const rate = (Number(line.basic) || 0) + (Number(line.vda) || 0);

  return (
    <TableRow className={warnings.some((w) => w.block) ? "bg-red-50" : undefined}>
      <TableCell>{line.sno}</TableCell>
      <TableCell className="font-mono">{line.epid}</TableCell>
      <TableCell className="whitespace-nowrap">{line.name}</TableCell>
      <TableCell className="text-xs">{line.designation}</TableCell>
      <TableCell className="text-xs">{line.category ? WAGE_CATEGORY_LABELS[line.category as WageCategory] || line.category : fixedPm > 0 ? "Fixed monthly" : <span className="text-red-700">Missing</span>}</TableCell>
      <TableCell className="text-right tabular-nums">
        {fixedPm > 0 ? <span title="Fixed monthly wages, rate per day = monthly ÷ days in the month × days worked">{inr(fixedPm)}<span className="block text-[11px] text-slate-500">per month</span></span> : inr(rate)}
      </TableCell>
      <TableCell className="min-w-[110px]">
        {editable ? (
          <div className="space-y-1">
            <Input type="number" min={0} max={31} className="h-8 w-20" value={days} aria-label={`Days for ${line.epid}`}
              onChange={(e) => setDays(e.target.value)} onBlur={saveDays} />
            {differs && (
              <>
                <div className="text-[11px] text-slate-500">Attendance: {line.attendance_days}</div>
                <Input className="h-8 w-40" placeholder="Reason" value={reason} aria-label={`Reason for ${line.epid}`}
                  onChange={(e) => setReason(e.target.value)} onBlur={saveDays} />
              </>
            )}
          </div>
        ) : (
          <div>{line.days}{Number(line.days) !== Number(line.attendance_days ?? line.days) && <div className="text-[11px] text-slate-500">Attendance: {line.attendance_days}{line.adjust_reason ? ` · ${line.adjust_reason}` : ""}</div>}</div>
        )}
      </TableCell>
      <TableCell className="text-right tabular-nums">{inr(gross)}</TableCell>
      <TableCell>
        <div className="flex items-center gap-2">
          <Switch checked={!!line.epf_on} disabled={!editable} onCheckedChange={(v) => toggle("epfOn", "epf_on", v)} aria-label={`EPF for ${line.epid}`} />
          <span className="tabular-nums">{inr(epf)}</span>
        </div>
      </TableCell>
      <TableCell>
        <div className="flex items-center gap-2">
          <Switch checked={!!line.esi_on} disabled={!editable} onCheckedChange={(v) => toggle("esiOn", "esi_on", v)} aria-label={`ESI for ${line.epid}`} />
          <span className="tabular-nums">{inr(esi)}</span>
        </div>
        {!!line.esi_on && (
          <label className="mt-1 flex items-center gap-1 text-[11px] text-slate-500">
            <input type="checkbox" checked={!!line.esi_covered} disabled={!editable} onChange={(e) => toggle("esiCovered", "esi_covered", e.target.checked)} /> covered
          </label>
        )}
      </TableCell>
      <TableCell>
        <div className="flex items-center gap-2">
          <Switch checked={!!line.mas_on} disabled={!editable} onCheckedChange={(v) => toggle("masOn", "mas_on", v)} aria-label={`MAS for ${line.epid}`} />
          <span className="tabular-nums">{inr(mas)}</span>
        </div>
      </TableCell>
      {showStamp && <TableCell className="tabular-nums">{inr(stamp)}</TableCell>}
      {showOther && (
        <TableCell className="min-w-[130px]">
          {editable ? (
            <div className="space-y-1">
              <Input type="number" min={0} step={1} className="h-8 w-24" placeholder="0" value={otherAmt} aria-label={`Other deduction for ${line.epid}`}
                onChange={(e) => setOtherAmt(e.target.value)} onBlur={() => saveOther()} />
              {Number(otherAmt) > 0 && (
                <Select value={otherHead} onValueChange={(v) => { setOtherHead(v); saveOther(v); }}>
                  <SelectTrigger className={`h-8 w-40 ${!otherHead ? "border-red-500" : ""}`} aria-label={`Recovery head for ${line.epid}`}><SelectValue placeholder="Recovery head" /></SelectTrigger>
                  <SelectContent>
                    {recoveryHeads.filter((h) => h.isActive || String(h.id) === otherHead).map((h) => <SelectItem key={h.id} value={String(h.id)}>{h.name}{h.isActive ? "" : " (off)"}</SelectItem>)}
                    {otherHead && !recoveryHeads.some((h) => String(h.id) === otherHead) && <SelectItem value={otherHead}>{line.other_ded_head || "Current head"}</SelectItem>}
                  </SelectContent>
                </Select>
              )}
              {(Number(otherAmt) > 0 || otherNote) && (
                <Input className={`h-8 w-40 ${Number(otherAmt) > 0 && !otherNote.trim() ? "border-red-500" : ""}`} placeholder="For? e.g. advance recovery" maxLength={200} value={otherNote} aria-label={`Other deduction reason for ${line.epid}`}
                  onChange={(e) => setOtherNote(e.target.value)} onBlur={() => saveOther()} />
              )}
            </div>
          ) : otherDed > 0 ? (
            <div className="tabular-nums">{inr(otherDed)}{(line.other_ded_head || line.other_ded_note) && <div className="text-[11px] text-slate-500">{[line.other_ded_head, line.other_ded_note].filter(Boolean).join(" — ")}</div>}</div>
          ) : "—"}
        </TableCell>
      )}
      <TableCell className="text-right font-medium tabular-nums">{inr(net)}</TableCell>
      <TableCell className="text-right tabular-nums" title={`Employer EPF ${inr(erEpf)} + Employer ESI ${inr(erEsi)}`}>{inr(erEpf + erEsi)}</TableCell>
      <TableCell>
        <div className="flex items-center gap-1">
          <Tooltip>
            <TooltipTrigger asChild>
              <button type="button" aria-label={`Pay slip of ${line.epid}`} className="text-slate-500 hover:text-blue-700"
                onClick={() => window.open(slipUrl, "_blank", "noopener")}>
                <ReceiptText className="h-4 w-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent>Pay slip (PDF)</TooltipContent>
          </Tooltip>
          {canHold && (
            <Button type="button" variant="ghost" size="sm" className="h-6 px-1.5 text-xs text-slate-600" disabled={rollBusy || saving} onClick={() => onHold(line)}
              title="Hold this employee: move to the supplementary roll and pay later">
              <Pause className="h-3.5 w-3.5 mr-1" />Hold
            </Button>
          )}
          {canUnhold && (
            <Button type="button" variant="ghost" size="sm" className="h-6 px-1.5 text-xs text-blue-700" disabled={rollBusy || saving} onClick={() => onUnhold(line)}>
              <ArrowLeft className="h-3.5 w-3.5 mr-1" />Move back to main roll
            </Button>
          )}
          {warnings.map((w) => (
            <Tooltip key={w.code}>
              <TooltipTrigger asChild>
                <span tabIndex={0} aria-label={w.text} className={w.block ? "text-red-600" : "text-amber-600"}>
                  {w.block ? <AlertTriangle className="h-4 w-4" /> : <Info className="h-4 w-4" />}
                </span>
              </TooltipTrigger>
              <TooltipContent>{w.text}</TooltipContent>
            </Tooltip>
          ))}
        </div>
      </TableCell>
    </TableRow>
  );
}

// ── Small dialogs ────────────────────────────────────────────────────────────

function RollHeadDialog({ rollUrl, section, headName, paymentCode, onClose, onSaved }: {
  rollUrl: string; section: string; headName: string; paymentCode: string; onClose: () => void; onSaved: () => void;
}) {
  const { toast } = useToast();
  const [h, setH] = useState(headName);
  const [c, setC] = useState(paymentCode);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await apiRequest("PATCH", rollUrl, { headName: h, paymentCode: c, section });
      onSaved();
      onClose();
    } catch (e: any) {
      toast({ title: "Not saved", description: e.message, variant: "destructive" });
    }
    setBusy(false);
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader><DialogTitle>Payment head and code</DialogTitle></DialogHeader>
        <div className="space-y-3 text-sm">
          <div><Label>Payment head</Label><Input value={h} maxLength={150} onChange={(e) => setH(e.target.value)} /></div>
          <div><Label>Payment code</Label><Input value={c} maxLength={20} onChange={(e) => setC(e.target.value.toUpperCase())} /></div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={onClose}>Cancel</Button>
            <Button disabled={busy} onClick={save}>{busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Save</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function HoldDialog({ line, onClose, onSubmit }: { line: Line; onClose: () => void; onSubmit: (reason: string) => Promise<void> }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader><DialogTitle>Hold {line.name} ({line.epid})?</DialogTitle></DialogHeader>
        <div className="space-y-3 text-sm">
          <p className="text-slate-600 dark:text-slate-400">The employee moves to the supplementary roll of this department; the rest of this roll can be passed and released now. Pay the employee later from the supplementary roll.</p>
          <div><Label>Reason</Label><Input value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} /></div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
            <Button disabled={busy || !reason.trim()} onClick={async () => { setBusy(true); await onSubmit(reason.trim()); setBusy(false); }}>
              {busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Hold employee
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ReasonDialog({ onClose, onSubmit, note }: { onClose: () => void; onSubmit: (reason: string) => void; note?: string }) {
  const [reason, setReason] = useState("");
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader><DialogTitle>Reopen the roll</DialogTitle></DialogHeader>
        <div className="space-y-3 text-sm">
          {note && <p className="text-slate-600 dark:text-slate-400">{note}</p>}
          <div><Label>Reason for reopening</Label><Input value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} /></div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={onClose}>Cancel</Button>
            <Button disabled={!reason.trim()} onClick={() => onSubmit(reason.trim())}>Reopen</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function PassDialog({ onClose, onSubmit, edit, initialPageNo = "", initialDate }: {
  onClose: () => void; onSubmit: (pageNo: string, passedOn: string) => void; edit?: boolean; initialPageNo?: string; initialDate?: string;
}) {
  const [pageNo, setPageNo] = useState(initialPageNo);
  const [date, setDate] = useState(initialDate || todayIso());
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader><DialogTitle>{edit ? "Correct Page No. / date of passing" : "Pass for payment"}</DialogTitle></DialogHeader>
        <div className="space-y-3 text-sm">
          <p className="text-slate-600 dark:text-slate-400">{edit
            ? "Only the page number and date change; the amounts stay as passed. The change is kept in the roll's history."
            : "After this the roll goes into the month's bank, EPF and ESI files. It can be reopened until the pay slips are released."}</p>
          <div><Label>Page No.</Label><Input value={pageNo} maxLength={30} onChange={(e) => setPageNo(e.target.value)} /></div>
          <div><Label>Date of passing</Label><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={onClose}>Cancel</Button>
            <Button disabled={!pageNo.trim() || !date} onClick={() => onSubmit(pageNo.trim(), date)}>{edit ? "Save" : "Pass for payment"}</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
