// Wages payroll settings: daily wage rates, EPF / ESI / MAS rates and the funds (Payment Codes).
// Rates are changed by the Super Admin only; section logins see them read-only.
import { useEffect, useRef, useState } from "react";
import * as XLSX from "xlsx";
import { useQuery } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { DesignationsTab } from "@/components/forms/designation-select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Loader2, Pencil, Plus, Upload, X } from "lucide-react";
import {
  WAGE_CATEGORIES, WAGE_CATEGORY_LABELS, digitsText,
  type StatutorySet, type WageRateSet,
} from "@shared/wagePayroll";

import { useIsSectionAssistant } from "@/lib/admin-access";
import { Checkbox } from "@/components/ui/checkbox";

export const sectionQuery = (section: string) => `section=${encodeURIComponent(section)}`;

type Props = { open: boolean; onOpenChange: (o: boolean) => void; section: string; isSuper: boolean; initialTab?: "wage" | "stat" | "funds" | "banks" };

const SETTINGS_URL = "/api/admin/payroll/settings";
const today = () => new Date().toISOString().slice(0, 10);

type WageRow = { from: string } & Record<(typeof WAGE_CATEGORIES)[number], { basic: string; vda: string }>;
type StatRow = Record<keyof StatutorySet, string>;

const STAT_FIELDS: Array<[Exclude<keyof StatutorySet, "from" | "rounding">, string]> = [
  ["epfEmployeePct", "EPF employee %"], ["epsPct", "EPS % (employer)"], ["epfEmployerPct", "EPF % (employer)"],
  ["edliPct", "EDLI %"], ["epfAdminPct", "EPF admin %"], ["epfCeiling", "EPF ceiling (₹ / month)"],
  ["esiEmployeePct", "ESI employee %"], ["esiEmployerPct", "ESI employer %"], ["esiCeiling", "ESI ceiling (₹ / month)"],
  ["masAmount", "MAS (₹)"],
];

export function PayrollSettingsDialog({ open, onOpenChange, section, isSuper, initialTab }: Props) {
  const { toast } = useToast();
  const isAssistant = useIsSectionAssistant();
  const { data } = useQuery<{ wageRates: WageRateSet[]; statutory: StatutorySet[] }>({
    queryKey: [SETTINGS_URL, section],
    queryFn: async () => (await apiRequest("GET", `${SETTINGS_URL}?${sectionQuery(section)}`)).json(),
    enabled: open,
  });
  const [wage, setWage] = useState<WageRow[]>([]);
  const [stat, setStat] = useState<StatRow[]>([]);
  const [busy, setBusy] = useState("");

  useEffect(() => {
    if (!data) return;
    setWage(data.wageRates.map((s) => ({
      from: s.from,
      ...(Object.fromEntries(WAGE_CATEGORIES.map((c) => [c, { basic: String(s[c].basic), vda: String(s[c].vda) }])) as any),
    })));
    setStat(data.statutory.map((s) => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, String(v)])) as StatRow));
  }, [data]);

  const fail = (e: any) => toast({ title: "Not saved", description: e.message, variant: "destructive" });

  const saveWage = async () => {
    setBusy("wage");
    try {
      const sets = wage.map((r) => ({
        from: r.from,
        ...Object.fromEntries(WAGE_CATEGORIES.map((c) => [c, { basic: Number(r[c].basic), vda: Number(r[c].vda) }])),
      }));
      await apiRequest("PUT", `${SETTINGS_URL}/wage-rates`, { sets, section });
      queryClient.invalidateQueries({ queryKey: [SETTINGS_URL] });
      toast({ title: "Wage rates saved" });
    } catch (e) { fail(e); }
    setBusy("");
  };
  const saveStat = async () => {
    setBusy("stat");
    try {
      const sets = stat.map((r) => ({
        from: r.from, rounding: r.rounding,
        ...Object.fromEntries(STAT_FIELDS.map(([k]) => [k, Number(r[k])])),
      }));
      await apiRequest("PUT", `${SETTINGS_URL}/statutory`, { sets, section });
      queryClient.invalidateQueries({ queryKey: [SETTINGS_URL] });
      toast({ title: "EPF / ESI / MAS rates saved" });
    } catch (e) { fail(e); }
    setBusy("");
  };

  // Wage rates: the Super Admin or the Accounts Section admin (the server says who may)
  const canEditWage = !!(data as any)?.canEditWage;
  const wageNote = (
    <p className="text-xs text-slate-500">Only the Super Admin or the Accounts Section admin can change these rates. A roll uses the rates in force for its month.</p>
  );
  const readOnlyNote = !isSuper && (
    <p className="text-xs text-slate-500">Only the Super Admin can change these rates. A roll uses the rates in force for its month.</p>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-5xl max-h-[92vh] overflow-y-auto">
        <DialogHeader><DialogTitle>Payroll settings</DialogTitle></DialogHeader>
        {!data ? <div className="py-10 text-center"><Loader2 className="h-5 w-5 animate-spin inline text-slate-400" /></div> : (
          <Tabs defaultValue={initialTab || "wage"} key={initialTab || "wage"}>
            <TabsList>
              <TabsTrigger value="wage">Wage rates</TabsTrigger>
              <TabsTrigger value="stat">EPF / ESI / MAS</TabsTrigger>
              <TabsTrigger value="funds">Funds (Payment Codes)</TabsTrigger>
              <TabsTrigger value="banks">Banks</TabsTrigger>
              <TabsTrigger value="recovery">Recovery heads</TabsTrigger>
              <TabsTrigger value="assistants">Dealing assistants</TabsTrigger>
              <TabsTrigger value="designations">Designations</TabsTrigger>
            </TabsList>

            <TabsContent value="wage" className="space-y-3 text-sm">
              <p className="text-slate-600">Daily rates per category. Each set applies from its date until the next set starts.</p>
              {wage.map((r, i) => (
                <div key={i} className="rounded-lg border p-3 space-y-2">
                  <div className="flex items-end gap-2">
                    <div>
                      <Label className="text-xs">From date</Label>
                      <Input type="date" value={r.from} disabled={!canEditWage} onChange={(e) => setWage((all) => all.map((x, j) => (j === i ? { ...x, from: e.target.value } : x)))} />
                    </div>
                    {canEditWage && (
                      <Button variant="ghost" size="sm" disabled={wage.length === 1} aria-label={`Remove rate set ${i + 1}`} onClick={() => setWage((all) => all.filter((_, j) => j !== i))}><X className="h-4 w-4" /></Button>
                    )}
                  </div>
                  <div className="grid grid-cols-[1.4fr_1fr_1fr_1fr] gap-2 items-center">
                    <span /><Label className="text-xs">Basic / day</Label><Label className="text-xs">VDA / day</Label><Label className="text-xs">Rate / day</Label>
                    {WAGE_CATEGORIES.map((c) => (
                      <div key={c} className="contents">
                        <span className="font-medium">{WAGE_CATEGORY_LABELS[c]}</span>
                        <Input type="number" min={0} step="0.01" value={r[c].basic} disabled={!canEditWage} aria-label={`${WAGE_CATEGORY_LABELS[c]} basic`}
                          onChange={(e) => setWage((all) => all.map((x, j) => (j === i ? { ...x, [c]: { ...x[c], basic: e.target.value } } : x)))} />
                        <Input type="number" min={0} step="0.01" value={r[c].vda} disabled={!canEditWage} aria-label={`${WAGE_CATEGORY_LABELS[c]} VDA`}
                          onChange={(e) => setWage((all) => all.map((x, j) => (j === i ? { ...x, [c]: { ...x[c], vda: e.target.value } } : x)))} />
                        <span className="tabular-nums">₹{((Number(r[c].basic) || 0) + (Number(r[c].vda) || 0)).toLocaleString("en-IN")}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
              {canEditWage ? (
                <div className="flex gap-2">
                  <Button variant="outline" size="sm" onClick={() => setWage((all) => [...all, { ...(JSON.parse(JSON.stringify(all[all.length - 1] || {})) as WageRow), from: today() }])}>Add a rate set</Button>
                  <Button size="sm" disabled={busy === "wage"} onClick={saveWage}>{busy === "wage" && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Save</Button>
                </div>
              ) : wageNote}
            </TabsContent>

            <TabsContent value="stat" className="space-y-3 text-sm">
              <p className="text-slate-600">EPF, ESI and MAS rates and ceilings. Each set applies from its date until the next set starts.</p>
              {stat.map((r, i) => (
                <div key={i} className="rounded-lg border p-3 space-y-2">
                  <div className="flex items-end gap-2">
                    <div>
                      <Label className="text-xs">From date</Label>
                      <Input type="date" value={r.from} disabled={!isSuper} onChange={(e) => setStat((all) => all.map((x, j) => (j === i ? { ...x, from: e.target.value } : x)))} />
                    </div>
                    <div>
                      <Label className="text-xs">Rounding</Label>
                      <Select value={r.rounding} disabled={!isSuper} onValueChange={(v) => setStat((all) => all.map((x, j) => (j === i ? { ...x, rounding: v } : x)))}>
                        <SelectTrigger className="w-44"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="up">Up (next rupee)</SelectItem>
                          <SelectItem value="nearest">Nearest rupee</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    {isSuper && (
                      <Button variant="ghost" size="sm" disabled={stat.length === 1} aria-label={`Remove rate set ${i + 1}`} onClick={() => setStat((all) => all.filter((_, j) => j !== i))}><X className="h-4 w-4" /></Button>
                    )}
                  </div>
                  <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
                    {STAT_FIELDS.map(([k, label]) => (
                      <div key={k}>
                        <Label className="text-xs">{label}</Label>
                        <Input type="number" min={0} step="0.01" value={r[k]} disabled={!isSuper}
                          onChange={(e) => setStat((all) => all.map((x, j) => (j === i ? { ...x, [k]: e.target.value } : x)))} />
                      </div>
                    ))}
                  </div>
                </div>
              ))}
              {isSuper ? (
                <div className="flex gap-2">
                  <Button variant="outline" size="sm" onClick={() => setStat((all) => [...all, { ...(all[all.length - 1] || ({} as StatRow)), from: today() }])}>Add a rate set</Button>
                  <Button size="sm" disabled={busy === "stat"} onClick={saveStat}>{busy === "stat" && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Save</Button>
                </div>
              ) : readOnlyNote}
            </TabsContent>

            <TabsContent value="funds"><FundsList section={section} readOnly={isAssistant} /></TabsContent>

            <TabsContent value="banks"><BanksList section={section} readOnly={isAssistant} /></TabsContent>

            <TabsContent value="recovery"><RecoveryHeadsList section={section} readOnly={isAssistant} /></TabsContent>

            <TabsContent value="assistants"><AssistantsTab section={section} /></TabsContent>

            <TabsContent value="designations"><DesignationsTab /></TabsContent>
          </Tabs>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ── Funds (Payment Codes) ────────────────────────────────────────────────────

type Fund = {
  id: number; deptCode: string; fundName: string; paymentCode: string; headName: string; isActive: boolean; paidFrom?: string;
  departmentId: number | null; departmentName: string | null; employees: number; updatedBy: string | null;
};
type FundImportRow = { row: number; deptCode: string; fundName: string; paymentCode: string; departmentName: string | null; status: "new" | "update" | "same" | "skip" | "error"; error?: string };
type FundImportResult = { dryRun: boolean; total: number; new: number; update: number; same: number; skip: number; errors: number; notInApp: number; results: FundImportRow[] };

const FUNDS_URL = "/api/admin/payroll/funds";
const normHead = (s: any) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const FUND_COLS: Record<"deptCode" | "fundName" | "paymentCode", string[]> = {
  deptCode: ["dept", "deptcode", "departmentcode"],
  fundName: ["deptname", "departmentname", "fundname", "fund"],
  paymentCode: ["deptcodeno", "paymentcode", "code"],
};

function errMsg(e: any, fallback: string) {
  let msg = String(e?.message || fallback);
  const m = msg.match(/\{.*\}/s);
  if (m) { try { msg = JSON.parse(m[0]).message || msg; } catch { /* keep */ } }
  return msg;
}

const DEV_FUND_ACCOUNT = "Development Fund account";
const AMU_DEPOSIT = "__amu_deposit__";
const OTHER_ACCOUNT = "__other_account__";
/** Accounts other funds are already paid from (one spelling each), Development Fund account first */
function paidFromAccounts(funds: Fund[] | undefined): string[] {
  const seen = new Map<string, string>([[DEV_FUND_ACCOUNT.toUpperCase(), DEV_FUND_ACCOUNT]]);
  for (const f of Array.isArray(funds) ? funds : []) {
    const a = String(f.paidFrom || "").trim();
    if (a && !seen.has(a.toUpperCase())) seen.set(a.toUpperCase(), a);
  }
  return [...seen.values()];
}

function FundsList({ section, readOnly = false }: { section: string; readOnly?: boolean }) {
  const { toast } = useToast();
  const { data, isLoading } = useQuery<Fund[]>({
    queryKey: [FUNDS_URL, section],
    queryFn: async () => (await apiRequest("GET", `${FUNDS_URL}?${sectionQuery(section)}`)).json(),
  });
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<Fund | null>(null);
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);

  const q = search.trim().toLowerCase();
  const rows = (data || []).filter((f) => !q || [f.deptCode, f.departmentName, f.fundName, f.paymentCode, f.headName].some((v) => String(v ?? "").toLowerCase().includes(q)));

  return (
    <div className="space-y-3 text-sm">
      <p className="text-slate-600 dark:text-slate-400">
        Staff paid from Revolving Funds or Other Similar Funds are paid per fund. Each fund has its own Payment Code and a department can have several funds.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Input className="w-64" placeholder="Search department, fund or code" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search funds" />
        {readOnly ? <p className="ml-auto text-xs text-slate-500">Only the section admin can change this; you can see it.</p> : (
          <div className="ml-auto flex gap-2">
            <Button variant="outline" size="sm" onClick={() => setImporting(true)}><Upload className="h-4 w-4 mr-2" /> Import from Excel</Button>
            <Button size="sm" onClick={() => setAdding(true)}><Plus className="h-4 w-4 mr-2" /> Add fund</Button>
          </div>
        )}
      </div>
      {isLoading ? <div className="py-6 text-center"><Loader2 className="h-5 w-5 animate-spin inline text-slate-400" /></div> : (
        <div className="max-h-[50vh] overflow-auto border rounded-md">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Dept code</TableHead><TableHead>Department</TableHead><TableHead>Fund name</TableHead>
                <TableHead>Payment Code</TableHead><TableHead>Payment Head (printed)</TableHead>
                <TableHead className="text-right">Staff</TableHead><TableHead>Active</TableHead><TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((f) => (
                <TableRow key={f.id} className={f.isActive ? undefined : "opacity-60"}>
                  <TableCell className="font-mono">{f.deptCode}</TableCell>
                  <TableCell>{f.deptCode === "ALL" ? <span className="text-slate-500">All departments</span> : f.departmentName || <span className="text-slate-400">not in app</span>}</TableCell>
                  <TableCell>{f.fundName}</TableCell>
                  <TableCell className="font-mono">{f.paymentCode}</TableCell>
                  <TableCell>{f.headName}
                    {f.paidFrom ? <div className="text-xs font-medium text-blue-700">Paid from: {f.paidFrom} (separate cheque)</div> : null}</TableCell>
                  <TableCell className="text-right">{f.employees}</TableCell>
                  <TableCell>{f.isActive ? "Yes" : "No"}</TableCell>
                  <TableCell className="text-right">{!readOnly && <Button variant="ghost" size="sm" onClick={() => setEditing(f)} aria-label={`Edit fund ${f.paymentCode}`}><Pencil className="h-4 w-4" /></Button>}</TableCell>
                </TableRow>
              ))}
              {rows.length === 0 && <TableRow><TableCell colSpan={8} className="text-center text-slate-500">{data?.length ? "No fund matches the search." : "No funds yet. Import the Accounts Section's department list or add a fund."}</TableCell></TableRow>}
            </TableBody>
          </Table>
        </div>
      )}
      {editing && <FundDialog fund={editing} section={section} accounts={paidFromAccounts(data)} onClose={() => setEditing(null)} />}
      {adding && <FundDialog fund={null} section={section} accounts={paidFromAccounts(data)} onClose={() => setAdding(false)} />}
      {importing && <FundImport section={section} onClose={() => setImporting(false)} onDone={(n) => toast({ title: "Funds imported", description: `${n} funds added or updated` })} />}
    </div>
  );
}

// ── Banks (bank + branch spellings for wage staff) ───────────────────────────

type BankRow = { id: number; bankName: string; branchName: string; ifsc: string | null; isActive: boolean; employees: number };
type BankNotInList = { bankName: string; branchName: string; ifsc: string; employees: number; rollLines?: number };
type BankDraft = { id?: number; bankName: string; branchName: string; ifsc: string; isActive: boolean };

type BankDigitsRule = { bankName: string; digits: number[]; isDefault: boolean };
type BadAccount = {
  employeeId: number; epid: string; name: string; department: string; active: boolean; bankName: string; branchName: string;
  digits: number; nonDigits: boolean; expected: number[]; accountEnd: string;
};

const BANKS_URL = "/api/admin/payroll/banks";
const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;

function BanksList({ section, readOnly = false }: { section: string; readOnly?: boolean }) {
  const { toast } = useToast();
  const { data, isLoading } = useQuery<{ list: BankRow[]; notInList: BankNotInList[]; banks?: BankDigitsRule[]; badAccounts?: BadAccount[] }>({
    queryKey: [BANKS_URL, section],
    queryFn: async () => (await apiRequest("GET", `${BANKS_URL}?${sectionQuery(section)}`)).json(),
  });
  const banks = data?.banks || [];
  const badAccounts = data?.badAccounts || [];
  const [draft, setDraft] = useState<BankDraft | null>(null);
  const [target, setTarget] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState("");

  const list = data?.list || [];
  const notInList = data?.notInList || [];
  const active = list.filter((b) => b.isActive);
  const label = (b: BankRow) => `${b.bankName} — ${b.branchName}${b.ifsc ? ` (${b.ifsc})` : ""}`;
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: [BANKS_URL] });
    queryClient.invalidateQueries({ queryKey: ["/api/bank-branches"] });
  };

  const correct = async (n: BankNotInList) => {
    const key = `${n.bankName}|${n.branchName}`;
    const to = list.find((b) => String(b.id) === target[key]);
    if (!to) return;
    const what = [n.employees > 0 && `${n.employees} staff record(s)`, n.rollLines && `${n.rollLines} roll line(s) of months not released`]
      .filter(Boolean).join(" and ");
    if (!window.confirm(`Correct ${what} from "${n.bankName} / ${n.branchName}" to "${to.bankName} / ${to.branchName}"?`)) return;
    setBusyKey(key);
    try {
      const r = await (await apiRequest("POST", `${BANKS_URL}/correct`, { section, bankName: n.bankName, branchName: n.branchName, toId: to.id })).json();
      refresh();
      toast({ title: "Corrected", description: `${r?.updatedEmployees ?? 0} employees corrected` });
    } catch (e: any) {
      toast({ title: "Not corrected", description: errMsg(e, "Not corrected"), variant: "destructive" });
    }
    setBusyKey("");
  };

  return (
    <div className="space-y-3 text-sm">
      <p className="text-slate-600 dark:text-slate-400">
        Wage staff pick their bank and branch from this list in the employee forms, so each branch has one spelling. Changing a row here also corrects the staff who have it.
      </p>
      {readOnly && <p className="text-xs text-slate-500">You can add a new branch; changes to the list are made by the section admin.</p>}
      <div className="flex justify-end">
        <Button size="sm" onClick={() => setDraft({ bankName: "", branchName: "", ifsc: "", isActive: true })}><Plus className="h-4 w-4 mr-2" /> Add bank branch</Button>
      </div>
      {isLoading ? <div className="py-6 text-center"><Loader2 className="h-5 w-5 animate-spin inline text-slate-400" /></div> : (
        <div className="max-h-[40vh] overflow-auto border rounded-md">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Bank</TableHead><TableHead>Branch</TableHead><TableHead>IFSC</TableHead>
                <TableHead className="text-right">Staff</TableHead><TableHead>Status</TableHead><TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.map((b) => (
                <TableRow key={b.id} className={b.isActive ? undefined : "opacity-60"}>
                  <TableCell>{b.bankName}</TableCell>
                  <TableCell>{b.branchName}</TableCell>
                  <TableCell className="font-mono">{b.ifsc || "—"}</TableCell>
                  <TableCell className="text-right">{b.employees}</TableCell>
                  <TableCell><Badge variant={b.isActive ? "default" : "secondary"}>{b.isActive ? "Active" : "Inactive"}</Badge></TableCell>
                  <TableCell className="text-right">
                    {!readOnly && (
                      <Button variant="ghost" size="sm" aria-label={`Edit ${b.bankName} ${b.branchName}`}
                        onClick={() => setDraft({ id: b.id, bankName: b.bankName, branchName: b.branchName, ifsc: b.ifsc || "", isActive: b.isActive })}><Pencil className="h-4 w-4" /></Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
              {list.length === 0 && <TableRow><TableCell colSpan={6} className="text-center text-slate-500">No bank branches yet. Add one.</TableCell></TableRow>}
            </TableBody>
          </Table>
        </div>
      )}

      {notInList.length > 0 && (
        <div className="space-y-2 pt-2">
          <h3 className="font-semibold">Spellings on staff records or rolls not in the list</h3>
          <p className="rounded-md border border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200 px-3 py-2 text-xs">
            Correct each to a row of the list, or add it to the list if it is right. A spelling only on rolls (staff 0) is from a roll made before the staff record was corrected; Correct fixes those rolls of months not released yet.
          </p>
          <div className="max-h-[40vh] overflow-x-auto overflow-y-auto border rounded-md">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Bank</TableHead><TableHead>Branch</TableHead><TableHead>IFSC</TableHead>
                  <TableHead className="text-right">Staff</TableHead><TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {notInList.map((n) => {
                  const key = `${n.bankName}|${n.branchName}`;
                  return (
                    <TableRow key={key}>
                      <TableCell>{n.bankName}</TableCell>
                      <TableCell>{n.branchName}</TableCell>
                      <TableCell className="font-mono">{n.ifsc || "—"}</TableCell>
                      <TableCell className="text-right">{n.employees}{n.rollLines ? <div className="text-[11px] text-slate-500 whitespace-nowrap">{n.rollLines} on rolls</div> : null}</TableCell>
                      <TableCell>
                        <div className="flex items-center justify-end gap-2 min-w-[28rem]">
                          {!readOnly && (
                            <Select value={target[key] || ""} onValueChange={(v) => { if (!v) return; setTarget((t) => ({ ...t, [key]: v })); }}>
                              <SelectTrigger className="w-64" aria-label="Correct to"><SelectValue placeholder="Correct to…" /></SelectTrigger>
                              <SelectContent>
                                {active.map((b) => <SelectItem key={b.id} value={String(b.id)}>{label(b)}</SelectItem>)}
                              </SelectContent>
                            </Select>
                          )}
                          {!readOnly && (
                            <Button size="sm" disabled={!target[key] || busyKey === key} onClick={() => correct(n)}>
                              {busyKey === key && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Correct
                            </Button>
                          )}
                          <Button variant="outline" size="sm"
                            onClick={() => setDraft({ bankName: n.bankName, branchName: n.branchName, ifsc: (n.ifsc || "").split(",")[0].trim().toUpperCase(), isActive: true })}>Add to list</Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </div>
      )}
      {banks.length > 0 && (
        <div className="space-y-2 pt-2">
          <h3 className="font-semibold">Account number digits</h3>
          <p className="text-xs text-slate-600 dark:text-slate-400">
            Each bank's savings account numbers have a fixed number of digits. A wage staff account number of another length is not accepted. Leave empty for no check. Defaults from bank formats: SBI 11, Bank of Baroda 14, Canara 13, Central Bank 10, Indian Bank 10 (e-Allahabad 11), Union Bank 15 — change only if your passbooks show otherwise.
          </p>
          <div className="border rounded-md divide-y">
            {banks.map((b) => (
              <AccountDigitsRow key={`${b.bankName}|${b.digits.join(",")}`} bank={b} section={section} readOnly={readOnly} onSaved={refresh} />
            ))}
          </div>
        </div>
      )}

      {badAccounts.length > 0 && (
        <div className="space-y-2 pt-2">
          <h3 className="font-semibold">Account numbers to check ({badAccounts.length})</h3>
          <p className="rounded-md border border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200 px-3 py-2 text-xs">
            Correct each from the employee's passbook in Employees (edit the employee). Their pay still goes out; fix before the next roll.
          </p>
          <div className="max-h-[40vh] overflow-x-auto overflow-y-auto border rounded-md">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>EPID</TableHead><TableHead>Name</TableHead><TableHead>Department</TableHead>
                  <TableHead>Bank / Branch</TableHead><TableHead>Digits found</TableHead><TableHead>Expected</TableHead><TableHead>Account ends with</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {badAccounts.map((a) => (
                  <TableRow key={a.employeeId}>
                    <TableCell className="font-mono">{a.epid}</TableCell>
                    <TableCell>{a.name}{!a.active && <Badge variant="secondary" className="ml-2">Inactive</Badge>}</TableCell>
                    <TableCell>{a.department}</TableCell>
                    <TableCell>{a.bankName}{a.branchName ? ` / ${a.branchName}` : ""}</TableCell>
                    <TableCell>{a.nonDigits ? "has letters/symbols" : a.digits}</TableCell>
                    <TableCell>{digitsText(a.expected)}</TableCell>
                    <TableCell className="font-mono">…{a.accountEnd}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      )}
      {draft && <BankDialog draft={draft} section={section} onClose={() => setDraft(null)} onSaved={refresh} />}
    </div>
  );
}

function AccountDigitsRow({ bank, section, readOnly, onSaved }: { bank: BankDigitsRule; section: string; readOnly: boolean; onSaved: () => void }) {
  const { toast } = useToast();
  const [text, setText] = useState(bank.digits.join(", "));
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await apiRequest("PUT", `${BANKS_URL}/account-digits`, { section, bankName: bank.bankName, digits: text.trim() });
      onSaved();
      toast({ title: "Saved", description: `${bank.bankName}: ${text.trim() ? `${text.trim()} digits` : "no digit check"}` });
    } catch (e: any) {
      toast({ title: "Not saved", description: errMsg(e, "Not saved"), variant: "destructive" });
    }
    setBusy(false);
  };
  return (
    <div className="flex flex-wrap items-center gap-2 px-3 py-2">
      <span className="flex-1 min-w-[12rem]">{bank.bankName}</span>
      <Input className="w-32" value={text} disabled={readOnly} placeholder="no check" aria-label={`Digits for ${bank.bankName}`}
        onChange={(e) => setText(e.target.value)} />
      <span className="w-16 text-xs text-slate-500">{bank.isDefault ? "default" : "changed"}</span>
      {!readOnly && (
        <Button size="sm" disabled={busy || text.trim() === bank.digits.join(", ")} onClick={save}>
          {busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Save
        </Button>
      )}
    </div>
  );
}

// ── Dealing assistants (which assistant handles which department) ───────────

type RollCounts = { draft: number; finalised: number; passed: number };
type AssistantsData = {
  me: { isAssistant: boolean; departmentIds: number[] | null };
  month?: number; year?: number;
  assistants: Array<{ id: number; name: string; departments: number; rolls?: RollCounts }>;
  unassigned?: { departments: number; rolls: RollCounts };
  departments: Array<{ departmentId: number; name: string; staff: number; adminId: number | null; updatedBy: string | null; updatedAt: string | null; rolls?: RollCounts }>;
};
const rollsText = (r?: RollCounts) => `Draft ${r?.draft ?? 0} · Finalised ${r?.finalised ?? 0} · Passed ${r?.passed ?? 0}`;
const ASSISTANTS_URL = "/api/admin/payroll/assistants";
const SECTION_ADMIN = "__admin__";

function AssistantsTab({ section }: { section: string }) {
  const { toast } = useToast();
  const { data, isLoading } = useQuery<AssistantsData>({
    queryKey: [ASSISTANTS_URL, section],
    queryFn: async () => (await apiRequest("GET", `${ASSISTANTS_URL}?${sectionQuery(section)}`)).json(),
  });
  const [search, setSearch] = useState("");
  const [unassignedOnly, setUnassignedOnly] = useState(false);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [giveTo, setGiveTo] = useState("");
  const [busy, setBusy] = useState(false);

  const readOnly = !!data?.me?.isAssistant;
  const assistants = data?.assistants || [];
  const departments = data?.departments || [];
  const nameOf = (id: number | null) => assistants.find((a) => a.id === id)?.name;
  const q = search.trim().toLowerCase();
  const rows = departments.filter((d) => (!q || d.name.toLowerCase().includes(q)) && (!unassignedOnly || d.adminId == null));

  const save = async (departmentIds: number[], adminId: number | null) => {
    if (departmentIds.length === 0) return;
    setBusy(true);
    try {
      await apiRequest("PUT", ASSISTANTS_URL, { section, departmentIds, adminId });
      queryClient.invalidateQueries({ queryKey: [ASSISTANTS_URL] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/payroll/month"] });
      toast({ title: "Saved", description: `${departmentIds.length} department(s) ${adminId == null ? "taken back to the section admin" : `given to ${nameOf(adminId) || "the assistant"}`}` });
      setPicked(new Set());
    } catch (e: any) { toast({ title: "Not saved", description: errMsg(e, "Not saved"), variant: "destructive" }); }
    setBusy(false);
  };
  const toggle = (id: number, on: boolean) => setPicked((s) => { const n = new Set(s); if (on) n.add(id); else n.delete(id); return n; });
  const allShown = rows.length > 0 && rows.every((d) => picked.has(d.departmentId));

  if (isLoading) return <div className="py-6 text-center"><Loader2 className="h-5 w-5 animate-spin inline text-slate-400" /></div>;
  return (
    <div className="space-y-3 text-sm">
      <p className="text-slate-600 dark:text-slate-400">
        {readOnly
          ? "These are the departments given to you. You make, edit and finalise their rolls."
          : "Give each department to a dealing assistant, who then makes and finalises its rolls. Departments not given stay with the section admin."}
      </p>
      {!readOnly && assistants.length === 0 && (
        <p className="rounded-md border border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200 px-3 py-2 text-xs">
          No dealing assistants yet. The Super Admin adds them in Users (role Section → Dealing Assistant).
        </p>
      )}
      {!readOnly && assistants.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {assistants.map((a) => <Badge key={a.id} variant="secondary">{a.name} — {a.departments} department{a.departments === 1 ? "" : "s"} — {rollsText(a.rolls)}</Badge>)}
          {data?.unassigned && <Badge variant="outline">Not assigned — {data.unassigned.departments} department{data.unassigned.departments === 1 ? "" : "s"} — {rollsText(data.unassigned.rolls)}</Badge>}
        </div>
      )}
      {data?.month && data?.year && <p className="text-xs text-slate-500">Rolls of {new Date(data.year, data.month - 1, 1).toLocaleString("en-IN", { month: "long", year: "numeric" })}.</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Input className="w-56" placeholder="Search department" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search departments" />
        {!readOnly && (
          <>
            <label className="flex items-center gap-2"><Checkbox checked={unassignedOnly} onCheckedChange={(v) => setUnassignedOnly(v === true)} /> Not assigned only</label>
            <div className="ml-auto flex items-center gap-2">
              <span className="text-xs text-slate-500">{picked.size} selected</span>
              <Select value={giveTo} onValueChange={(v) => { if (!v) return; setGiveTo(v); }}>
                <SelectTrigger className="w-48" aria-label="Give to"><SelectValue placeholder="Give to…" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={SECTION_ADMIN}>— Section admin —</SelectItem>
                  {assistants.map((a) => <SelectItem key={a.id} value={String(a.id)}>{a.name}</SelectItem>)}
                </SelectContent>
              </Select>
              <Button size="sm" disabled={busy || picked.size === 0 || !giveTo} onClick={() => save([...picked], giveTo === SECTION_ADMIN ? null : Number(giveTo))}>
                {busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Assign
              </Button>
            </div>
          </>
        )}
      </div>
      <div className="max-h-[50vh] overflow-auto border rounded-md">
        <Table>
          <TableHeader>
            <TableRow>
              {!readOnly && <TableHead className="w-8"><Checkbox checked={allShown} onCheckedChange={(v) => setPicked((s) => { const n = new Set(s); rows.forEach((d) => (v === true ? n.add(d.departmentId) : n.delete(d.departmentId))); return n; })} aria-label="Select all shown" /></TableHead>}
              <TableHead>Department</TableHead><TableHead className="text-right">Staff</TableHead>
              <TableHead className="text-right">Draft</TableHead><TableHead className="text-right">Finalised</TableHead><TableHead className="text-right">Passed</TableHead>{!readOnly && <TableHead>Assistant</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((d) => (
              <TableRow key={d.departmentId}>
                {!readOnly && <TableCell><Checkbox checked={picked.has(d.departmentId)} onCheckedChange={(v) => toggle(d.departmentId, v === true)} aria-label={`Select ${d.name}`} /></TableCell>}
                <TableCell>{d.name}</TableCell>
                <TableCell className="text-right">{d.staff}</TableCell>
                <TableCell className="text-right">{d.rolls?.draft ?? 0}</TableCell>
                <TableCell className="text-right">{d.rolls?.finalised ?? 0}</TableCell>
                <TableCell className="text-right">{d.rolls?.passed ?? 0}</TableCell>
                {!readOnly && (
                  <TableCell>
                    <Select value={d.adminId == null ? SECTION_ADMIN : String(d.adminId)} disabled={busy}
                      onValueChange={(v) => { if (!v) return; save([d.departmentId], v === SECTION_ADMIN ? null : Number(v)); }}>
                      <SelectTrigger className="w-56" aria-label={`Assistant for ${d.name}`}><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value={SECTION_ADMIN}>— Section admin —</SelectItem>
                        {assistants.map((a) => <SelectItem key={a.id} value={String(a.id)}>{a.name}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </TableCell>
                )}
              </TableRow>
            ))}
            {rows.length === 0 && <TableRow><TableCell colSpan={7} className="text-center text-slate-500">{departments.length ? "No department matches." : "No departments."}</TableCell></TableRow>}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}

// ── Recovery heads (what an "Other Deduction" on a roll line is for) ─────────

type RecoveryHeadRow = { id: number; name: string; isActive: boolean; used: number; updatedBy: string | null; updatedAt: string | null };
const RECOVERY_URL = "/api/admin/payroll/recovery-heads";

function RecoveryHeadsList({ section, readOnly = false }: { section: string; readOnly?: boolean }) {
  const { toast } = useToast();
  const { data, isLoading } = useQuery<RecoveryHeadRow[]>({
    queryKey: [RECOVERY_URL, section],
    queryFn: async () => (await apiRequest("GET", `${RECOVERY_URL}?${sectionQuery(section)}`)).json(),
  });
  const [dialog, setDialog] = useState<{ id?: number; name: string } | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const toggle = async (h: RecoveryHeadRow, isActive: boolean) => {
    setBusyId(h.id);
    try {
      await apiRequest("PUT", RECOVERY_URL, { section, id: h.id, name: h.name, isActive });
      queryClient.invalidateQueries({ queryKey: [RECOVERY_URL] });
    } catch (e: any) { toast({ title: "Not saved", description: errMsg(e, "Not saved"), variant: "destructive" }); }
    setBusyId(null);
  };
  return (
    <div className="space-y-3 text-sm">
      <p className="text-slate-600 dark:text-slate-400">
        Heads are never deleted; switch one off to stop using it. Each head is credited / paid separately in Deduction payments.
      </p>
      {readOnly ? <p className="text-xs text-slate-500">Only the section admin can change this; you can see it.</p> : (
        <div className="flex justify-end">
          <Button size="sm" onClick={() => setDialog({ name: "" })}><Plus className="h-4 w-4 mr-2" /> Add recovery head</Button>
        </div>
      )}
      {isLoading ? <div className="py-6 text-center"><Loader2 className="h-5 w-5 animate-spin inline text-slate-400" /></div> : (
        <div className="max-h-[50vh] overflow-auto border rounded-md">
          <Table>
            <TableHeader>
              <TableRow><TableHead>Name</TableHead><TableHead className="text-right">In use</TableHead><TableHead>Active</TableHead><TableHead /></TableRow>
            </TableHeader>
            <TableBody>
              {(data || []).map((h) => (
                <TableRow key={h.id} className={h.isActive ? undefined : "opacity-60"}>
                  <TableCell>{h.name}</TableCell>
                  <TableCell className="text-right">{h.used}</TableCell>
                  <TableCell>{readOnly ? (h.isActive ? "Yes" : "No") : <Switch checked={h.isActive} disabled={busyId === h.id} onCheckedChange={(v) => toggle(h, v)} aria-label={`Active: ${h.name}`} />}</TableCell>
                  <TableCell className="text-right">{!readOnly && <Button variant="ghost" size="sm" onClick={() => setDialog({ id: h.id, name: h.name })} aria-label={`Rename ${h.name}`}><Pencil className="h-4 w-4" /></Button>}</TableCell>
                </TableRow>
              ))}
              {(data || []).length === 0 && <TableRow><TableCell colSpan={4} className="text-center text-slate-500">No recovery heads yet. Add one to use Other Deduction on a roll.</TableCell></TableRow>}
            </TableBody>
          </Table>
        </div>
      )}
      {dialog && <RecoveryHeadDialog draft={dialog} section={section} isActive={(data || []).find((h) => h.id === dialog.id)?.isActive ?? true} onClose={() => setDialog(null)} />}
    </div>
  );
}

function RecoveryHeadDialog({ draft, section, isActive, onClose }: { draft: { id?: number; name: string }; section: string; isActive: boolean; onClose: () => void }) {
  const { toast } = useToast();
  const [name, setName] = useState(draft.name);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await apiRequest("PUT", RECOVERY_URL, { section, id: draft.id, name: name.trim(), isActive });
      queryClient.invalidateQueries({ queryKey: [RECOVERY_URL] });
      toast({ title: "Saved" });
      onClose();
    } catch (e: any) { toast({ title: "Not saved", description: errMsg(e, "Not saved"), variant: "destructive" }); }
    setBusy(false);
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-sm">
        <DialogHeader><DialogTitle>{draft.id != null ? "Rename recovery head" : "Add recovery head"}</DialogTitle></DialogHeader>
        <div className="space-y-3 text-sm">
          <div><Label>Name</Label><Input value={name} maxLength={80} placeholder="e.g. Advance Recovery" onChange={(e) => setName(e.target.value)} /></div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={onClose}>Cancel</Button>
            <Button disabled={busy || !name.trim()} onClick={save}>{busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Save</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function BankDialog({ draft, section, onClose, onSaved }: { draft: BankDraft; section: string; onClose: () => void; onSaved: () => void }) {
  const { toast } = useToast();
  const editing = draft.id != null;
  const [bankName, setBankName] = useState(draft.bankName);
  const [branchName, setBranchName] = useState(draft.branchName);
  const [ifsc, setIfsc] = useState(draft.ifsc);
  const [isActive, setIsActive] = useState(draft.isActive);
  const [busy, setBusy] = useState(false);
  const ifscBad = ifsc.length > 0 && !IFSC_RE.test(ifsc);
  const save = async () => {
    setBusy(true);
    try {
      const r = await (await apiRequest("PUT", BANKS_URL, {
        section, id: draft.id, bankName: bankName.trim().toUpperCase(), branchName: branchName.trim().toUpperCase(), ifsc: ifsc.trim().toUpperCase(), isActive,
      })).json();
      onSaved();
      const n = Number(r?.updatedEmployees) || 0;
      toast({ title: `Saved${n > 0 ? `, ${n} employees corrected` : ""}` });
      onClose();
    } catch (e: any) {
      toast({ title: "Not saved", description: errMsg(e, "Not saved"), variant: "destructive" });
    }
    setBusy(false);
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader><DialogTitle>{editing ? "Edit bank branch" : "Add bank branch"}</DialogTitle></DialogHeader>
        <div className="space-y-3 text-sm">
          <div><Label>Bank Name</Label><Input value={bankName} maxLength={100} className="uppercase" onChange={(e) => setBankName(e.target.value.toUpperCase())} /></div>
          <div><Label>Branch Name</Label><Input value={branchName} maxLength={100} className="uppercase" onChange={(e) => setBranchName(e.target.value.toUpperCase())} /></div>
          <div>
            <Label>IFSC – optional</Label>
            <Input value={ifsc} maxLength={11} className="font-mono uppercase" placeholder="e.g. SBIN0001234" onChange={(e) => setIfsc(e.target.value.replace(/\s+/g, "").toUpperCase())} />
            {ifscBad && <p className="text-xs text-red-600 dark:text-red-400 mt-1">IFSC must be 11 characters: 4 letters, 0, then 6 letters or digits.</p>}
          </div>
          {editing && <label className="flex items-center gap-2"><Switch checked={isActive} onCheckedChange={setIsActive} /> Active</label>}
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={onClose}>Cancel</Button>
            <Button disabled={busy || ifscBad || !bankName.trim() || !branchName.trim()} onClick={save}>{busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Save</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function FundDialog({ fund, section, accounts, onClose }: { fund: Fund | null; section: string; accounts: string[]; onClose: () => void }) {
  const { toast } = useToast();
  const [deptCode, setDeptCode] = useState(fund?.deptCode || "");
  const [fundName, setFundName] = useState(fund?.fundName || "");
  const [paymentCode, setPaymentCode] = useState(fund?.paymentCode || "");
  const [headName, setHeadName] = useState(fund?.headName || "");
  const [isActive, setIsActive] = useState(fund?.isActive ?? true);
  const [paidFrom, setPaidFrom] = useState(fund?.paidFrom || "");
  // the dropdown: AMU Deposit (empty), a known account, or another one typed in
  const known = accounts.find((a) => a.toUpperCase() === paidFrom.trim().toUpperCase());
  const [otherAcct, setOtherAcct] = useState(!!paidFrom.trim() && !known);
  const acctSel = otherAcct ? OTHER_ACCOUNT : !paidFrom.trim() ? AMU_DEPOSIT : known ?? OTHER_ACCOUNT;
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      const saved = await (await apiRequest("PUT", FUNDS_URL, {
        paidFrom: paidFrom.trim(),
        deptCode: deptCode.trim().toUpperCase(), fundName: fundName.trim(), paymentCode: paymentCode.replace(/\s+/g, "").toUpperCase(),
        headName: headName.trim() || `Revolving Fund of ${fundName.trim()}`, isActive, section,
      })).json().catch(() => ({}));
      queryClient.invalidateQueries({ queryKey: [FUNDS_URL] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/payroll/month"] });
      const n = Number(saved?.rollsUpdated) || 0;
      toast({ title: "Fund saved", description: n > 0 ? `Payment head updated on ${n} roll(s) not yet released.` : undefined });
      onClose();
    } catch (e: any) {
      toast({ title: "Not saved", description: errMsg(e, "Not saved"), variant: "destructive" });
    }
    setBusy(false);
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader><DialogTitle>{fund ? `Fund – ${fund.paymentCode}` : "Add fund"}</DialogTitle></DialogHeader>
        <div className="space-y-3 text-sm">
          <div><Label>Department code</Label><Input value={deptCode} maxLength={10} disabled={!!fund} placeholder="e.g. MED" onChange={(e) => setDeptCode(e.target.value.toUpperCase())} />
            <p className="mt-0.5 text-xs text-slate-500">ALL = a fund that staff of any department can be paid from.</p></div>
          <div><Label>Fund name</Label><Input value={fundName} maxLength={150} onChange={(e) => setFundName(e.target.value)} /></div>
          <div><Label>Payment Code</Label><Input value={paymentCode} maxLength={20} disabled={!!fund} placeholder="e.g. 4DE09645" onChange={(e) => setPaymentCode(e.target.value.toUpperCase())} /></div>
          <div>
            <Label>Payment Head (printed){!fund && " – optional"}</Label>
            <Input value={headName} maxLength={150} placeholder={fundName ? `Revolving Fund of ${fundName}` : "Revolving Fund of <fund name>"} onChange={(e) => setHeadName(e.target.value)} />
          </div>
          <div>
            <Label>Paid from (bank account)</Label>
            <Select value={acctSel} onValueChange={(v) => {
              if (!v) return;
              if (v === OTHER_ACCOUNT) { setOtherAcct(true); if (!otherAcct) setPaidFrom(""); return; }
              setOtherAcct(false);
              setPaidFrom(v === AMU_DEPOSIT ? "" : v);
            }}>
              <SelectTrigger data-testid="select-paid-from"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value={AMU_DEPOSIT}>AMU Deposit account (normal cheque)</SelectItem>
                {accounts.map((a) => <SelectItem key={a} value={a}>{a}</SelectItem>)}
                <SelectItem value={OTHER_ACCOUNT}>Other account… (type its name)</SelectItem>
              </SelectContent>
            </Select>
            {otherAcct && (
              <Input className="mt-2" value={paidFrom} maxLength={60} placeholder="Name of the bank account, e.g. Hostel Fund account" autoFocus
                onChange={(e) => setPaidFrom(e.target.value)} data-testid="input-paid-from-other" />
            )}
            <p className="mt-0.5 text-xs text-slate-500">Funds paid from an account other than the AMU Deposit account (e.g. Development Fund account) get their own cheque per bank branch. Funds with the same account share a cheque.</p>
          </div>
          {fund && <label className="flex items-center gap-2"><Switch checked={isActive} onCheckedChange={setIsActive} /> Active</label>}
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={onClose}>Cancel</Button>
            <Button disabled={busy || !deptCode.trim() || !fundName.trim() || !paymentCode.trim()} onClick={save}>{busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Save</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function FundImport({ section, onClose, onDone }: { section: string; onClose: () => void; onDone: (n: number) => void }) {
  const { toast } = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [rows, setRows] = useState<Array<{ deptCode: string; fundName: string; paymentCode: string }>>([]);
  const [fileName, setFileName] = useState("");
  const [res, setRes] = useState<FundImportResult | null>(null);
  const [busy, setBusy] = useState(false);

  const call = async (payload: typeof rows, dryRun: boolean) => {
    try {
      return (await (await apiRequest("POST", `${FUNDS_URL}/import`, { rows: payload, dryRun, section })).json()) as FundImportResult;
    } catch (e: any) {
      toast({ title: "Import failed", description: errMsg(e, "Import failed"), variant: "destructive" });
      return null;
    }
  };

  const handleFile = async (file: File) => {
    setRes(null); setRows([]); setFileName(file.name);
    const parsed: typeof rows = [];
    try {
      const wb = XLSX.read(await file.arrayBuffer(), { type: "array" });
      const data: any[][] = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: false, defval: "" });
      const head = (data[0] || []).map(normHead);
      const idx: Record<string, number> = {};
      const missing: string[] = [];
      for (const k of Object.keys(FUND_COLS) as Array<keyof typeof FUND_COLS>) {
        const i = head.findIndex((h) => FUND_COLS[k].includes(h));
        if (i < 0) missing.push(k === "deptCode" ? "DEPT" : k === "fundName" ? "DEPT_NAME" : "DEPT_CODE_NO"); else idx[k] = i;
      }
      if (missing.length) { toast({ title: "Column missing", description: `Missing column(s): ${missing.join(", ")}`, variant: "destructive" }); return; }
      for (const r of data.slice(1)) {
        const o = { deptCode: String(r[idx.deptCode] ?? "").trim(), fundName: String(r[idx.fundName] ?? "").trim(), paymentCode: String(r[idx.paymentCode] ?? "").trim() };
        if (o.deptCode || o.fundName || o.paymentCode) parsed.push(o);
      }
    } catch {
      toast({ title: "Could not read the file", description: "Use an .xlsx, .xls or .csv file.", variant: "destructive" });
      return;
    }
    if (!parsed.length) { toast({ title: "No data", description: "The file has no data rows.", variant: "destructive" }); return; }
    setRows(parsed);
    setBusy(true);
    const r = await call(parsed, true);
    setBusy(false);
    if (r) setRes(r);
  };

  const importable = res ? res.new + res.update : 0;
  const doImport = async () => {
    setBusy(true);
    const r = await call(rows, false);
    setBusy(false);
    if (!r) return;
    queryClient.invalidateQueries({ queryKey: [FUNDS_URL] });
    queryClient.invalidateQueries({ queryKey: ["/api/admin/payroll/month"] });
    onDone(r.new + r.update);
    onClose();
  };

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
        <DialogHeader><DialogTitle>Import funds from Excel</DialogTitle></DialogHeader>
        <div className="space-y-3 text-sm">
          <p className="text-slate-600 dark:text-slate-400">
            Use the Accounts Section's department list. Columns: DEPT (department code), DEPT_NAME (fund name) and DEPT_CODE_NO (Payment Code). Rows without a Payment Code are ignored.
          </p>
          <div className="flex items-center gap-2">
            <Button variant="outline" disabled={busy} onClick={() => fileRef.current?.click()}><Upload className="h-4 w-4 mr-2" /> Choose file</Button>
            <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) handleFile(f); }} />
            {fileName && <span className="text-slate-500">{fileName}</span>}
            {busy && <Loader2 className="h-4 w-4 animate-spin text-slate-400" />}
          </div>
          {res && (
            <>
              <div className="flex flex-wrap gap-4">
                <span>New: <b>{res.new}</b></span>
                <span>Changed: <b>{res.update}</b></span>
                <span>Unchanged: <b>{res.same}</b></span>
                <span className="text-red-700 dark:text-red-400">Errors: <b>{res.errors}</b></span>
                <span className="text-amber-700 dark:text-amber-400">Not in app: <b>{res.notInApp}</b></span>
              </div>
              {res.notInApp > 0 && (
                <p className="text-xs text-amber-700 dark:text-amber-400">
                  Not in app: the department code was not found in the app's department list. The fund is still saved and links automatically when the department is added.
                </p>
              )}
              <div className="max-h-[40vh] overflow-auto border rounded-md">
                <Table>
                  <TableHeader><TableRow><TableHead>Row</TableHead><TableHead>Dept code</TableHead><TableHead>Fund name</TableHead><TableHead>Payment Code</TableHead><TableHead>Department</TableHead><TableHead>Result</TableHead></TableRow></TableHeader>
                  <TableBody>
                    {res.results.filter((r) => r.status !== "skip").map((r) => (
                      <TableRow key={r.row}>
                        <TableCell>{r.row}</TableCell>
                        <TableCell className="font-mono">{r.deptCode}</TableCell>
                        <TableCell>{r.fundName}</TableCell>
                        <TableCell className="font-mono">{r.paymentCode}</TableCell>
                        <TableCell>{r.departmentName || <span className="text-amber-700 dark:text-amber-400">not in app</span>}</TableCell>
                        <TableCell>
                          {r.status === "error" ? <span className="text-red-700 dark:text-red-400">{r.error}</span>
                            : r.status === "new" ? <span className="text-green-700 dark:text-green-400">New</span>
                            : r.status === "update" ? <span className="text-blue-700 dark:text-blue-400">Changed</span>
                            : <span className="text-slate-500">Unchanged</span>}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={onClose}>Cancel</Button>
            <Button disabled={busy || importable === 0} onClick={doImport}>Import {importable} funds</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
