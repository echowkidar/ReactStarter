// Online claim forms — the employee's page (no login).
// The employee proves who they are with the Permanent ID and date of joining,
// fills a form, prints it, signs it and hands it to the department.
import { retryImage } from "@/lib/retry-image";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { logout as departmentLogout } from "@/lib/auth";
import { logoutAdmin } from "@/components/layout/admin-header";
import { ThemeToggle } from "@/components/theme-toggle";
import { ArrowLeft, CheckCircle2, ChevronRight, FileText, Loader2, LogOut, Pencil, Printer, Search, Send, Upload, XCircle } from "lucide-react";
import {
  CEA_APPROVALS, CEA_CLASSES, CEA_REPEAT_REASONS, CEA_AGE_LIMIT, CEA_AGE_LIMIT_DISABLED, ceaOverAge, ceaClassCheck, ceaRepeatText, SPOUSE_EMPLOYMENT, type CeaApproval, type SpouseEmployment,
  CLAIM_STATUS_HELP, CLAIM_STATUS_LABELS, CONVEYANCE_VEHICLES, DEFAULT_CONVEYANCE_RATES, EMPLOYEE_EDITABLE, HRA_OPTIONS,
  claimSummary, conveyanceAmounts, localToday, monthLabel, quarterMonths,
  type ClaimForm, type ClaimFormType, type ClaimStatus, type ConveyanceMonthReason, type ConveyanceRate,
} from "@shared/claimForms";

const TURNSTILE_SITE_KEY = "0x4AAAAAACZTOpxqkHGef-Qz";
/** Cloudflare security check, loaded on demand (typed in pages/auth/login.tsx) */
const turnstile = (): any => (window as any).turnstile;

type FormInfo = { type: ClaimFormType; title: string; shortTitle: string; description: string; needsUndertaking: boolean };
type Employee = { name: string; epid: string; designation: string; departmentName: string; payLevel: string | null; joiningDate: string | null };

/** Calls the forms API; throws an Error carrying the server's message (and its code) */
async function api(method: string, path: string, body?: unknown): Promise<any> {
  const isForm = body instanceof FormData;
  const res = await fetch(`/api/public/forms${path}`, {
    method,
    credentials: "include",
    headers: body && !isForm ? { "Content-Type": "application/json" } : undefined,
    body: body ? (isForm ? (body as FormData) : JSON.stringify(body)) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.message || "Something went wrong. Please try again."), { code: data.code, status: res.status });
  return data;
}

const STATUS_COLOURS: Record<ClaimStatus, string> = {
  draft: "bg-slate-100 text-slate-700",
  submitted: "bg-amber-100 text-amber-800",
  sent: "bg-blue-100 text-blue-800",
  returned_department: "bg-orange-100 text-orange-800",
  returned_employee: "bg-red-100 text-red-800",
  accepted: "bg-emerald-100 text-emerald-800",
  processed: "bg-green-100 text-green-800",
  rejected: "bg-red-100 text-red-800",
  cancelled: "bg-slate-100 text-slate-500",
};

export function ClaimStatusBadge({ status }: { status: ClaimStatus }) {
  return <Badge variant="outline" className={`${STATUS_COLOURS[status]} border-0 font-medium whitespace-nowrap`}>{CLAIM_STATUS_LABELS[status]}</Badge>;
}

const HOME_LINK = (
  <a href="/" className="flex shrink-0 items-center gap-1 rounded-md border border-input px-2.5 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
    <ArrowLeft className="h-4 w-4" /><span className="hidden sm:inline">Back to</span> Home
  </a>
);

function Shell({ children, right = HOME_LINK }: { children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-slate-50">
      <header className="sticky top-0 z-30 border-b bg-white print:hidden">
        <div className="max-w-3xl mx-auto px-4 py-3 flex items-center gap-3">
          <img src="/logo_favicon/favicon-32x32.png" onError={retryImage} alt="" className="h-8 w-8" />
          <div className="min-w-0">
            <h1 className="text-base font-semibold leading-tight"><span className="hidden sm:inline">Salary Section — </span>Online Claim Forms</h1>
            <p className="text-xs text-slate-500">Aligarh Muslim University</p>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <ThemeToggle />
            {right}
          </div>
        </div>
      </header>
      <main className="max-w-3xl mx-auto px-4 py-6 space-y-4">{children}</main>
    </div>
  );
}

function PageBar({ label, onBack }: { label: string; onBack: () => void }) {
  return (
    <div className="flex items-center print:hidden">
      <Button variant="outline" className="h-10" onClick={onBack}><ArrowLeft className="h-4 w-4 mr-1" />{label}</Button>
    </div>
  );
}

function FormActions({ ready, busy, onSave, onBack, hint }: {
  ready: boolean; busy: boolean; onSave: () => void | Promise<void>; onBack: () => void; hint?: string;
}) {
  return (
    <div className="sticky bottom-0 z-20 -mx-6 -mb-6 mt-2 rounded-b-lg border-t bg-white px-6 py-3 print:hidden">
      {!ready && !busy && <p className="text-xs text-slate-500 mb-2">{hint ?? "Fill in all the required details and tick the declaration to save."}</p>}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button variant="outline" className="h-10 w-full sm:w-auto" onClick={onBack} disabled={busy}>Back without saving</Button>
        <Button className="h-10 w-full sm:w-auto" disabled={!ready || busy} onClick={() => { void onSave(); }}>
          {busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Save and continue
        </Button>
      </div>
    </div>
  );
}

export default function ClaimFormsPage() {
  const { toast } = useToast();
  const [loading, setLoading] = useState(true);
  const [enabled, setEnabled] = useState(false);
  const [forms, setForms] = useState<FormInfo[]>([]);
  const [employee, setEmployee] = useState<Employee | null>(null);
  const [claims, setClaims] = useState<ClaimForm[]>([]);
  // a department login filling the forms for the employee (its name), or null
  const [filledBy, setFilledBy] = useState<string | null>(null);
  const [filledByType, setFilledByType] = useState<"department" | "staff" | "admin" | null>(null);
  // what is open: the list, a new form of one type, or one existing claim
  const [view, setView] = useState<{ kind: "home" } | { kind: "new"; type: ClaimFormType } | { kind: "claim"; id: number; edit?: boolean }>({ kind: "home" });

  // A new page (list, form, edit) starts at the top, with its back button in view
  useEffect(() => { window.scrollTo({ top: 0 }); }, [view.kind, (view as any).id, (view as any).type, (view as any).edit]);

  const fail = (error: any) => {
    if (error?.code === "CLAIMANT_REQUIRED") {
      setEmployee(null);
      setView({ kind: "home" });
    }
    toast({ title: error?.message || "Something went wrong", variant: "destructive" });
  };

  useEffect(() => {
    (async () => {
      try {
        const config = await api("GET", "/config");
        setEnabled(!!config.enabled);
        setForms(config.forms || []);
        if (config.enabled) {
          try {
            const me = await api("GET", "/me");
            setEmployee(me.employee);
            setClaims(me.claims);
            setFilledBy(me.filledBy || null);
            setFilledByType(me.filledByType || null);
          } catch { /* not identified yet */ }
        }
      } catch { /* shown as closed */ }
      setLoading(false);
    })();
  }, []);

  const putClaim = (claim: ClaimForm) => setClaims((list) => [claim, ...list.filter((c) => c.id !== claim.id)].sort((a, b) => b.id - a.id));

  if (loading) return <Shell><div className="flex justify-center py-16"><Loader2 className="h-6 w-6 animate-spin text-slate-400" /></div></Shell>;
  if (!enabled) {
    return (
      <Shell>
        <Card><CardContent className="py-10 text-center text-slate-600">
          Online claim forms are not open at present. Please contact your Department or the Salary Section.
        </CardContent></Card>
      </Shell>
    );
  }
  if (!employee) {
    return (
      <Shell>
        <Identify onDone={(e, c) => { setEmployee(e); setClaims(c); setFilledBy(null); setView({ kind: "home" }); }} />
        <TrackStatus />
      </Shell>
    );
  }

  const openClaim = view.kind === "claim" ? claims.find((c) => c.id === view.id) : undefined;

  return (
    <Shell right={filledBy ? (
      // Filled on behalf by a department / staff / admin login: back to its Claim Forms page, or log out fully
      <div className="flex items-center gap-2">
        <Button variant="outline" className="h-10 shrink-0" title="Finish filling for this employee and go back to Claim Forms"
          aria-label="Finish filling for this employee and go back to Claim Forms" onClick={async () => {
            await api("POST", "/logout").catch(() => { });
            window.location.href = filledByType === "admin" ? "/admin/claim-forms" : "/dashboard/forms";
          }}>
          <ArrowLeft className="h-4 w-4 mr-1" /><span className="hidden sm:inline">Back to</span>Claim Forms
        </Button>
        <Button variant="outline" className="h-10 shrink-0 border-red-300 text-red-700 hover:bg-red-50 hover:text-red-800"
          title="Close the forms and log out" aria-label="Close the forms and log out" onClick={async () => {
            if (!window.confirm("Log out? You will need to sign in again.")) return;
            await api("POST", "/logout").catch(() => { });
            if (filledByType === "admin") {
              logoutAdmin((to) => { window.location.href = to; });
            } else {
              departmentLogout(true);
            }
          }}>
          <LogOut className="h-4 w-4 mr-1" /><span className="hidden sm:inline">Close &amp;</span>Logout
        </Button>
      </div>
    ) : (
      <Button variant="outline" className="h-10 shrink-0" title="Close the forms and log out"
        aria-label="Close the forms and log out" onClick={async () => {
          await api("POST", "/logout").catch(() => { });
          setEmployee(null); setClaims([]); setView({ kind: "home" });
        }}>
        <LogOut className="h-4 w-4 mr-1" /><span className="hidden sm:inline">Close &amp;</span>Logout
      </Button>
    )}>
      <Card>
        <CardContent className="py-3 flex flex-wrap items-center gap-x-6 gap-y-2">
          <div className="flex-1 min-w-[220px]">
            <p className="font-semibold">{employee.name}</p>
            <p className="text-sm text-slate-600">{employee.designation} · {employee.departmentName}</p>
            <p className="text-xs text-slate-500">Permanent ID {employee.epid}</p>
          </div>
          {filledBy && (
            <p className="w-full rounded-md bg-blue-50 border border-blue-200 px-3 py-2 text-sm text-blue-800">
              Being filled by <b>{filledBy}</b> on behalf of this employee. The employee must sign the printed form.
            </p>
          )}
        </CardContent>
      </Card>

      {view.kind === "home" && (
        <>
          <Card>
            <CardHeader className="pb-2"><CardTitle className="text-base">Fill a new form</CardTitle></CardHeader>
            <CardContent className="grid gap-3 sm:grid-cols-2">
              {forms.map((f) => (
                <button key={f.type} onClick={() => setView({ kind: "new", type: f.type })}
                  className="text-left min-h-[44px] flex items-start justify-between gap-3 rounded-lg border bg-white p-4 hover:border-blue-500 hover:bg-blue-50 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500">
                  <div>
                    <p className="font-semibold flex items-center gap-2"><FileText className="h-4 w-4 text-blue-600" />{f.title}</p>
                    <p className="text-sm text-slate-600 mt-1">{f.description}</p>
                  </div>
                  <span className="flex shrink-0 items-center gap-0.5 text-xs font-medium text-blue-700 pt-0.5">Fill form <ChevronRight className="h-4 w-4" /></span>
                </button>
              ))}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2"><CardTitle className="text-base">Your forms</CardTitle></CardHeader>
            <CardContent>
              {claims.length === 0 && <p className="text-sm text-slate-500 py-2">You have not filled any form yet.</p>}
              <div className="divide-y">
                {claims.map((c) => (
                  <button key={c.id} onClick={() => setView({ kind: "claim", id: c.id })}
                    className="w-full text-left py-3 flex flex-wrap items-center gap-x-4 gap-y-1 hover:bg-slate-50 px-1 rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500">
                    <div className="flex-1 min-w-[200px]">
                      <p className="font-medium">{forms.find((f) => f.type === c.formType)?.title || c.formType}</p>
                      <p className="text-xs text-slate-500">{c.refNo} · {c.periodLabel}</p>
                      {c.filledBy && <p className="text-xs text-blue-600">Filled by department</p>}
                    </div>
                    <ClaimStatusBadge status={c.status} />
                    <ChevronRight className="h-4 w-4 shrink-0 text-slate-400" />
                  </button>
                ))}
              </div>
            </CardContent>
          </Card>
        </>
      )}

      {view.kind === "new" && <PageBar label="All forms" onBack={() => setView({ kind: "home" })} />}
      {view.kind === "claim" && openClaim && view.edit && <PageBar label="Back to the form" onBack={() => setView({ kind: "claim", id: openClaim.id })} />}
      {view.kind === "claim" && openClaim && !view.edit && <PageBar label="All forms" onBack={() => setView({ kind: "home" })} />}

      {view.kind === "new" && view.type === "conveyance" && (
        <ConveyanceEditor
          employee={employee} onCancel={() => setView({ kind: "home" })} onError={fail}
          onSave={async (bills) => {
            // one bill per quarter; a quarter that fails is reported, the others are kept
            const made: ClaimForm[] = [];
            try {
              for (const data of bills) {
                const claim = await api("POST", "/claims", { formType: "conveyance", data });
                made.push(claim);
                putClaim(claim);
              }
            } catch (e) { fail(e); }
            if (made.length === 1 && bills.length === 1) setView({ kind: "claim", id: made[0].id });
            else if (made.length) setView({ kind: "home" });
          }}
        />
      )}

      {view.kind === "new" && view.type === "pca" && (
        <PcaEditor
          employee={employee} onCancel={() => setView({ kind: "home" })} onError={fail}
          onSave={async (data) => {
            try {
              const claim = await api("POST", "/claims", { formType: "pca", data });
              putClaim(claim);
              setView({ kind: "claim", id: claim.id });
            } catch (e) { fail(e); }
          }}
        />
      )}

      {view.kind === "new" && view.type === "cea" && (
        <CeaEditor
          employee={employee} onCancel={() => setView({ kind: "home" })} onError={fail}
          onSave={async (data) => {
            try {
              const claim = await api("POST", "/claims", { formType: "cea", data });
              putClaim(claim);
              setView({ kind: "claim", id: claim.id });
            } catch (e) { fail(e); }
          }}
        />
      )}

      {view.kind === "new" && view.type !== "conveyance" && view.type !== "pca" && view.type !== "cea" && (
        <ClaimEditor
          info={forms.find((f) => f.type === view.type)!} employee={employee}
          onCancel={() => setView({ kind: "home" })}
          onSave={async (data) => {
            try {
              const claim = await api("POST", "/claims", { formType: view.type, data });
              putClaim(claim);
              setView({ kind: "claim", id: claim.id });
            } catch (e) { fail(e); }
          }}
        />
      )}

      {view.kind === "claim" && openClaim && view.edit && openClaim.formType === "conveyance" && (
        <ConveyanceEditor
          employee={employee} initial={openClaim.data} fixedQuarter={openClaim.data.quarter}
          onCancel={() => setView({ kind: "claim", id: openClaim.id })} onError={fail}
          onSave={async (bills) => {
            try {
              putClaim(await api("PUT", `/claims/${openClaim.id}`, { data: bills[0] }));
              setView({ kind: "claim", id: openClaim.id });
            } catch (e) { fail(e); }
          }}
        />
      )}

      {view.kind === "claim" && openClaim && view.edit && openClaim.formType === "pca" && (
        <PcaEditor
          employee={employee} initial={openClaim.data} fixedPeriod={openClaim.data.period}
          onCancel={() => setView({ kind: "claim", id: openClaim.id })} onError={fail}
          onSave={async (data) => {
            try {
              putClaim(await api("PUT", `/claims/${openClaim.id}`, { data }));
              setView({ kind: "claim", id: openClaim.id });
            } catch (e) { fail(e); }
          }}
        />
      )}

      {view.kind === "claim" && openClaim && view.edit && openClaim.formType === "cea" && (
        <CeaEditor
          employee={employee} initial={openClaim.data} fixedSession={openClaim.data.session}
          onCancel={() => setView({ kind: "claim", id: openClaim.id })} onError={fail}
          onSave={async (data) => {
            try {
              putClaim(await api("PUT", `/claims/${openClaim.id}`, { data }));
              setView({ kind: "claim", id: openClaim.id });
            } catch (e) { fail(e); }
          }}
        />
      )}

      {view.kind === "claim" && openClaim && view.edit && openClaim.formType !== "conveyance" && openClaim.formType !== "pca" && openClaim.formType !== "cea" && (
        <ClaimEditor
          info={forms.find((f) => f.type === openClaim.formType)!} employee={employee} initial={openClaim.data}
          onCancel={() => setView({ kind: "claim", id: openClaim.id })}
          onSave={async (data) => {
            try {
              putClaim(await api("PUT", `/claims/${openClaim.id}`, { data }));
              setView({ kind: "claim", id: openClaim.id });
            } catch (e) { fail(e); }
          }}
        />
      )}

      {view.kind === "claim" && openClaim && !view.edit && (
        <ClaimView
          claim={openClaim} info={forms.find((f) => f.type === openClaim.formType)!}
          onEdit={() => setView({ kind: "claim", id: openClaim.id, edit: true })}
          onChange={putClaim} onError={fail}
        />
      )}
    </Shell>
  );
}

// ── Who are you? ─────────────────────────────────────────────────────────────

function Identify({ onDone }: { onDone: (e: Employee, claims: ClaimForm[]) => void }) {
  const [epid, setEpid] = useState("");
  const [joiningDate, setJoiningDate] = useState("");
  const [useAccount, setUseAccount] = useState(false);
  const [accountLast4, setAccountLast4] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const captchaRef = useRef<HTMLDivElement>(null);
  const local = ["localhost", "127.0.0.1"].includes(window.location.hostname);

  // Same security check as the login pages (not on a developer's own computer)
  useEffect(() => {
    if (local) { setToken("local"); return; }
    const render = () => {
      if (turnstile() && captchaRef.current && !captchaRef.current.hasChildNodes()) {
        turnstile().render(captchaRef.current, {
          sitekey: TURNSTILE_SITE_KEY,
          callback: (t: string) => setToken(t),
          "expired-callback": () => setToken(null),
        });
      }
    };
    if (turnstile()) { render(); return; }
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js";
    script.async = true;
    script.onload = render;
    document.head.appendChild(script);
  }, [local]);

  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setError("");
    setBusy(true);
    try {
      const r = await api("POST", "/identify", {
        epid: epid.trim(), turnstileToken: token,
        ...(useAccount ? { accountLast4 } : { joiningDate }),
      });
      onDone(r.employee, r.claims);
    } catch (e: any) {
      setError(e.message);
      if (!local && turnstile() && captchaRef.current) { turnstile().reset(captchaRef.current); setToken(null); }
    }
    setBusy(false);
  };

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-lg">Fill a claim form</CardTitle>
        <p className="text-sm text-slate-600">NPA, HRA, PCA, Conveyance Allowance and Children Education Allowance (CEA) forms can be filled here. Enter your details to begin.</p>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} className="space-y-4 max-w-sm">
          <div className="space-y-1.5">
            <Label htmlFor="epid">Permanent ID Number</Label>
            <Input id="epid" inputMode="numeric" maxLength={5} autoComplete="off" value={epid}
              onChange={(e) => setEpid(e.target.value.replace(/\D/g, ""))} placeholder="5 digits" required />
          </div>
          {!useAccount ? (
            <div className="space-y-1.5">
              <Label htmlFor="doj">Date of joining</Label>
              <Input id="doj" type="date" value={joiningDate} max={localToday()}
                onChange={(e) => setJoiningDate(e.target.value)} required />
              <button type="button" className="text-sm rounded-sm text-blue-700 underline underline-offset-2 hover:text-blue-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ring-offset-background" onClick={() => setUseAccount(true)}>
                Use last four digits of salary account instead
              </button>
            </div>
          ) : (
            <div className="space-y-1.5">
              <Label htmlFor="acct">Last four digits of your salary account number</Label>
              <Input id="acct" inputMode="numeric" maxLength={4} autoComplete="off" value={accountLast4}
                onChange={(e) => setAccountLast4(e.target.value.replace(/\D/g, ""))} placeholder="4 digits" required />
              <button type="button" className="text-sm rounded-sm text-blue-700 underline underline-offset-2 hover:text-blue-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ring-offset-background" onClick={() => setUseAccount(false)}>
                Use date of joining instead
              </button>
            </div>
          )}
          <div ref={captchaRef} />
          {error && <p role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded px-3 py-2">{error}</p>}
          <Button type="submit" className="h-10 w-full sm:w-auto" disabled={busy || !token || epid.length !== 5}>
            {busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Continue
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

function TrackStatus() {
  const [refNo, setRefNo] = useState("");
  const [epid, setEpid] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<any>(null);
  const [error, setError] = useState("");
  const check = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setError(""); setResult(null); setBusy(true);
    try { setResult(await api("POST", "/track", { refNo, epid })); } catch (e: any) { setError(e.message); }
    setBusy(false);
  };
  return (
    <Card>
      <CardHeader className="pb-2"><CardTitle className="text-base">Check the status of a form</CardTitle></CardHeader>
      <CardContent>
        <form onSubmit={check} className="flex flex-wrap items-end gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="track-ref">Reference number</Label>
            <Input id="track-ref" value={refNo} onChange={(e) => setRefNo(e.target.value)} placeholder="NPA/2026/000123" className="w-48" required />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="track-epid">Permanent ID Number</Label>
            <Input id="track-epid" inputMode="numeric" maxLength={5} value={epid} onChange={(e) => setEpid(e.target.value.replace(/\D/g, ""))} className="w-32" required />
          </div>
          <Button type="submit" variant="outline" className="h-10" disabled={busy}><Search className="h-4 w-4 mr-1" /> Check</Button>
        </form>
        {error && <p role="alert" className="text-sm text-red-700 mt-3">{error}</p>}
        {result && (
          <div className="mt-3 rounded border bg-slate-50 px-3 py-2 text-sm">
            <p className="font-medium">{result.form} · {result.refNo}</p>
            <p className="mt-1"><ClaimStatusBadge status={result.status} /> <span className="text-slate-600 ml-1">{result.help}</span></p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ── Filling a form ───────────────────────────────────────────────────────────

const NPA_STATEMENTS = [
  "I am not involved in any kind of Private Practice whatsoever.",
  "I have submitted my Undertaking regarding private practice in the Department (copy enclosed).",
  "I have possessed essential qualification as per current NPA rules.",
  "I undertake to intimate if any change in the particulars mentioned above which affect my eligibility of NPA.",
];

function ClaimEditor({ info, employee, initial, onSave, onCancel }: {
  info: FormInfo; employee: Employee; initial?: Record<string, any>;
  onSave: (data: Record<string, any>) => Promise<void>; onCancel: () => void;
}) {
  const [wefDate, setWefDate] = useState<string>(initial?.wefDate || "");
  const [option, setOption] = useState<string>(initial?.option || "");
  const [declared, setDeclared] = useState(false);
  const [busy, setBusy] = useState(false);
  // NPA is only for some departments and pay levels: ask the server before the form is filled
  const [npaCheck, setNpaCheck] = useState<{ eligible: boolean; message?: string } | null>(info.type === "npa" ? null : { eligible: true });
  useEffect(() => {
    if (info.type !== "npa") return;
    api("GET", "/npa").then(setNpaCheck).catch(() => setNpaCheck({ eligible: true }));
  }, [info.type]);
  const ready = !!wefDate && declared && (info.type !== "hra" || !!option);

  if (!npaCheck) return <Card><CardContent className="py-10 text-center"><Loader2 className="h-5 w-5 animate-spin inline text-slate-400" /></CardContent></Card>;
  if (!npaCheck.eligible) {
    return (
      <Card>
        <CardHeader className="pb-2"><CardTitle className="text-lg">{info.title}</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          <p role="alert" className="rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">{npaCheck.message}</p>
          <Button variant="outline" className="h-10" onClick={onCancel}><ArrowLeft className="h-4 w-4 mr-1" />Back to all forms</Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-lg">{info.title}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-5">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm rounded border bg-slate-50 px-3 py-2">
          <dt className="text-slate-500">Name</dt><dd className="font-medium">{employee.name}</dd>
          <dt className="text-slate-500">ID No.</dt><dd className="font-medium">{employee.epid}</dd>
          <dt className="text-slate-500">Designation</dt><dd className="font-medium">{employee.designation}</dd>
          <dt className="text-slate-500">Deptt. / Office</dt><dd className="font-medium">{employee.departmentName}</dd>
        </dl>
        <p className="text-xs text-slate-500 -mt-3">These details come from the office record. If something is wrong, please contact your Department.</p>

        <div className="space-y-1.5 max-w-xs">
          <Label htmlFor="wef">With Effect From</Label>
          <Input id="wef" type="date" value={wefDate} min={employee.joiningDate || undefined} onChange={(e) => setWefDate(e.target.value)} required />
        </div>

        {info.type === "npa" && (
          <div className="space-y-2">
            <p className="text-sm font-medium">I certified that:</p>
            <ol className="text-sm space-y-1 list-[lower-roman] pl-6">
              {NPA_STATEMENTS.map((s) => <li key={s}>{s}</li>)}
            </ol>
            <p className="text-sm">I am aware that if at any stage the information/documents furnished above is found to be false, all payment will be refunded by me to the institution.</p>
          </div>
        )}

        {info.type === "hra" && (
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">I certified that:</legend>
            <p className="text-sm">1) I have not been provided with University accommodation</p>
            <p className="text-sm">2) Choose the one that applies to you:</p>
            <div className="space-y-2 pl-4">
              {Object.entries(HRA_OPTIONS).map(([key, label]) => (
                <label key={key} className={`flex items-start gap-2 rounded border px-3 py-2 text-sm cursor-pointer ${option === key ? "border-blue-500 bg-blue-50" : "bg-white"}`}>
                  <input type="radio" name="hra-option" className="mt-1" checked={option === key} onChange={() => setOption(key)} />
                  <span>{label}</span>
                </label>
              ))}
            </div>
          </fieldset>
        )}

        <label className="flex items-start gap-2 text-sm cursor-pointer">
          <Checkbox checked={declared} onCheckedChange={(v) => setDeclared(v === true)} className="mt-0.5" aria-label="I have read the above and it is correct to the best of my knowledge" />
          <span>I have read the above and it is correct to the best of my knowledge.</span>
        </label>

        <FormActions ready={ready} busy={busy} onBack={onCancel} onSave={async () => {
          setBusy(true);
          await onSave(info.type === "hra" ? { wefDate, option, declared: true } : { wefDate, declared: true });
          setBusy(false);
        }} />
      </CardContent>
    </Card>
  );
}

// ── H.P.C.A. / P.C.A. claim form ─────────────────────────────────────────────

type PcaInfo = {
  eligible: boolean; message?: string; confirmation?: string; employmentStatus?: string;
  periods?: Array<{ key: string; label: string; claimedRef: string | null }>;
  last?: { joiningDate: string; joiningSession: string } | null;
};

const PCA_STATEMENTS = [
  "I am aware that if, at any stage, the information / documents furnished by me are found to be false, or incorrect, I shall be liable to refund all payments received, alongwith any applicable penalties, to the AMU.",
  "I am regularly performing duties that involve continuous routine contact with patients affected with communicable diseases / I am handling infected materials, instruments and equipment which can spread infection as my primary duty working in healthcare delivery.",
  "My exposure to infected materials /patients contact is of regular and continuous nature, not occasional.",
];

function PcaEditor({ employee, initial, fixedPeriod, onSave, onCancel, onError }: {
  employee: Employee; initial?: Record<string, any>; fixedPeriod?: string;
  onSave: (data: Record<string, any>) => Promise<void>; onCancel: () => void; onError: (e: any) => void;
}) {
  const [info, setInfo] = useState<PcaInfo | null>(null);
  const [period, setPeriod] = useState<string>(fixedPeriod || "");
  const [confirmation, setConfirmation] = useState<string>(initial?.confirmation || "");
  const [joiningDate, setJoiningDate] = useState<string>(initial?.joiningDate || "");
  const [joiningSession, setJoiningSession] = useState<string>(initial?.joiningSession || "");
  const [transferred, setTransferred] = useState<boolean>(!!initial?.transferFrom);
  const [transferFrom, setTransferFrom] = useState<string>(initial?.transferFrom || "");
  const [transferDate, setTransferDate] = useState<string>(initial?.transferDate || "");
  const [declared, setDeclared] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api("GET", "/pca").then((r: PcaInfo) => {
      setInfo(r);
      if (!initial) {
        setConfirmation(r.confirmation || "");
        if (r.last) { setJoiningDate(r.last.joiningDate || ""); setJoiningSession(r.last.joiningSession || ""); }
      }
    }).catch(onError);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!info) return <Card><CardContent className="py-10 text-center"><Loader2 className="h-5 w-5 animate-spin inline text-slate-400" /></CardContent></Card>;
  if (!info.eligible) {
    return (
      <Card>
        <CardHeader className="pb-2"><CardTitle className="text-lg">H.P.C.A. / P.C.A. Claim Form</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          <p role="alert" className="rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">{info.message}</p>
          <Button variant="outline" className="h-10" onClick={onCancel}><ArrowLeft className="h-4 w-4 mr-1" />Back to all forms</Button>
        </CardContent>
      </Card>
    );
  }

  const periods = (info.periods || []).filter((p) => !fixedPeriod || p.key === fixedPeriod);
  const ready = !!period && confirmation.trim().length >= 3 && !!joiningDate && !!joiningSession && declared
    && (!transferred || (transferFrom.trim().length > 0 && !!transferDate));

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-lg">H.P.C.A. / P.C.A. Claim Form</CardTitle>
      </CardHeader>
      <CardContent className="space-y-5">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm rounded border bg-slate-50 px-3 py-2">
          <dt className="text-slate-500">Name of employee</dt><dd className="font-medium">{employee.name}</dd>
          <dt className="text-slate-500">Employee ID Number</dt><dd className="font-medium">{employee.epid}</dd>
          <dt className="text-slate-500">Present Designation | Pay Level</dt><dd className="font-medium">{employee.designation}{employee.payLevel ? ` | ${employee.payLevel}` : ""}</dd>
          <dt className="text-slate-500">Name of the Department / Office</dt><dd className="font-medium">{employee.departmentName}</dd>
        </dl>

        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Period for which HPCA / PCA is claimed</legend>
          <div className="space-y-2">
            {periods.map((p) => {
              const taken = !!p.claimedRef && !fixedPeriod;
              return (
                <label key={p.key} className={`flex items-center gap-2 rounded border px-3 py-2 text-sm ${taken ? "text-slate-400" : "cursor-pointer"} ${period === p.key ? "border-blue-500 bg-blue-50" : "bg-white"}`}>
                  <input type="radio" name="pca-period" checked={period === p.key} disabled={taken || !!fixedPeriod} onChange={() => setPeriod(p.key)} />
                  <span className="font-medium">{p.label}</span>
                  {taken && <span className="text-xs">— already filled ({p.claimedRef})</span>}
                </label>
              );
            })}
          </div>
        </fieldset>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="pca-confirm">Date of Confirmation / Term of Probation</Label>
            <Input id="pca-confirm" value={confirmation} maxLength={60} onChange={(e) => setConfirmation(e.target.value)}
              placeholder="e.g. 15-03-2019, or On probation up to 30-06-2027" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pca-join">Date of joining in JNMCH, AKTCH, ZH Dental College (Clinic), University Health Service</Label>
            <Input id="pca-join" type="date" value={joiningDate} max={localToday()} onChange={(e) => setJoiningDate(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="pca-session">Forenoon / Afternoon (FN/AN)</Label>
            <select id="pca-session" value={joiningSession} onChange={(e) => setJoiningSession(e.target.value)}
              className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm">
              <option value="">Choose…</option>
              <option value="FN">Forenoon (FN)</option>
              <option value="AN">Afternoon (AN)</option>
            </select>
          </div>
        </div>

        <div className="space-y-2">
          <label className="flex items-center gap-2 text-sm cursor-pointer">
            <input type="checkbox" checked={transferred} onChange={(e) => { setTransferred(e.target.checked); if (!e.target.checked) { setTransferFrom(""); setTransferDate(""); } }} />
            <span>I was transferred here from another department / office</span>
          </label>
          {transferred && (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="pca-from">Name of the previous department / office</Label>
                <Input id="pca-from" value={transferFrom} maxLength={80} onChange={(e) => setTransferFrom(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="pca-tdate">Date of transfer</Label>
                <Input id="pca-tdate" type="date" value={transferDate} max={localToday()} onChange={(e) => setTransferDate(e.target.value)} />
              </div>
            </div>
          )}
        </div>

        <ol className="text-sm space-y-1 list-decimal pl-6">
          {PCA_STATEMENTS.map((line) => <li key={line}>{line}</li>)}
        </ol>
        <label className="flex items-start gap-2 text-sm cursor-pointer">
          <Checkbox checked={declared} onCheckedChange={(v) => setDeclared(v === true)} className="mt-0.5"
            aria-label="I have read the above and it is correct to the best of my knowledge" />
          <span>I have read the above and it is correct to the best of my knowledge.</span>
        </label>

        <FormActions ready={ready} busy={busy} onBack={onCancel} onSave={async () => {
          setBusy(true);
          await onSave({ period, confirmation: confirmation.trim(), joiningDate, joiningSession, transferFrom: transferred ? transferFrom.trim() : "", transferDate: transferred ? transferDate : "", declared: true });
          setBusy(false);
        }} />
      </CardContent>
    </Card>
  );
}

// ── Conveyance Allowance Bill ────────────────────────────────────────────────

type ConveyanceInfo = {
  eligible: boolean; message?: string; rates?: ConveyanceRate[]; vacationStaff?: boolean;
  quarters?: Array<{ start: string; label: string; months: string[]; claimedRef: string | null; paidMonths: string[] }>;
  last?: { address: string; vehicleType: string; vehicleRegNo: string } | null;
};
type MonthEntry = { visits: string; reason: ConveyanceMonthReason | null };

const CONVEYANCE_STATEMENTS = [
  "My residence is a distance of more than one Km. from the place of visit.",
  "The visits were out side duty hours and no vehicle was provided by the hospital.",
  "I did not avail leave for than 15 days in the month of claim I have visited hospital for patient care for more than twenty times in a month besides my normal duty hours.",
  "No other type of conveyance Allowance is being drawn by me.",
  "I am maintaining a visit book of the visits made by me indicating the date, time and place of visit and it has been certified by the Chairman.",
  "I have not claimed the said allowance before, for the aforesaid period nor I will claim it a subsequently.",
];

/**
 * Fill one bill, or several quarters at once (each quarter becomes its own bill with its
 * own reference). `fixedQuarter` = changing an existing bill: its quarter stays.
 */
function ConveyanceEditor({ employee, initial, fixedQuarter, onSave, onCancel, onError }: {
  employee: Employee; initial?: Record<string, any>; fixedQuarter?: string;
  onSave: (bills: Record<string, any>[]) => Promise<void>; onCancel: () => void; onError: (e: any) => void;
}) {
  const [info, setInfo] = useState<ConveyanceInfo | null>(null);
  const [chosen, setChosen] = useState<string[]>(fixedQuarter ? [fixedQuarter] : []);
  const [entries, setEntries] = useState<Record<string, MonthEntry>>(() => {
    const start: Record<string, MonthEntry> = {};
    for (const m of (initial?.months || []) as any[]) start[m.month] = { visits: String(m.visits ?? ""), reason: m.amount > 0 ? null : m.reason };
    return start;
  });
  const [address, setAddress] = useState<string>(initial?.address || "");
  const [vehicleType, setVehicleType] = useState<string>(initial?.vehicleType || "");
  const [vehicleRegNo, setVehicleRegNo] = useState<string>(initial?.vehicleRegNo || "");
  const [declared, setDeclared] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api("GET", "/conveyance").then((r: ConveyanceInfo) => {
      setInfo(r);
      // details of the last bill save typing them again
      if (!initial && r.last) {
        setAddress(r.last.address || "");
        setVehicleType(r.last.vehicleType || "");
        setVehicleRegNo(r.last.vehicleRegNo || "");
      }
    }).catch(onError);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!info) return <Card><CardContent className="py-10 text-center"><Loader2 className="h-5 w-5 animate-spin inline text-slate-400" /></CardContent></Card>;
  if (!info.eligible) {
    return (
      <Card>
        <CardHeader className="pb-2"><CardTitle className="text-lg">Conveyance Allowance Bill</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          <p role="alert" className="rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">{info.message}</p>
          <Button variant="outline" className="h-10" onClick={onCancel}><ArrowLeft className="h-4 w-4 mr-1" />Back to all forms</Button>
        </CardContent>
      </Card>
    );
  }

  const rates = info.rates || DEFAULT_CONVEYANCE_RATES;
  const quarters = info.quarters || [];
  const entry = (month: string): MonthEntry => entries[month] || { visits: "", reason: null };
  const setEntry = (month: string, change: Partial<MonthEntry>) => setEntries((all) => ({ ...all, [month]: { ...entry(month), ...change } }));
  const bill = (quarter: string) => {
    const months = quarterMonths(quarter).map((month) => ({ month, visits: Number(entry(month).visits) || 0, reason: entry(month).reason }));
    return conveyanceAmounts(months, rates, vehicleType);
  };
  const bills = chosen.map((q) => ({ quarter: q, ...bill(q) }));
  const total = bills.reduce((sum, b) => sum + b.amount, 0);
  const ready = chosen.length > 0 && bills.every((b) => b.eligibleMonths > 0) && address.trim().length >= 5 && !!vehicleType && vehicleRegNo.trim().length >= 4 && declared;

  return (
    <Card>
      <CardHeader className="pb-2"><CardTitle className="text-lg">Conveyance Allowance Bill</CardTitle></CardHeader>
      <CardContent className="space-y-5">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm rounded border bg-slate-50 px-3 py-2">
          <dt className="text-slate-500">Name of the Doctor</dt><dd className="font-medium">{employee.name}</dd>
          <dt className="text-slate-500">Perm. I.D. No.</dt><dd className="font-medium">{employee.epid}</dd>
          <dt className="text-slate-500">Designation</dt><dd className="font-medium">{employee.designation}</dd>
          <dt className="text-slate-500">Deptt.</dt><dd className="font-medium">{employee.departmentName}</dd>
        </dl>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor="ca-address">Local Residential Address</Label>
            <Input id="ca-address" value={address} maxLength={120} onChange={(e) => setAddress(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ca-vehicle">Type of Vehicle</Label>
            <select id="ca-vehicle" value={vehicleType} onChange={(e) => setVehicleType(e.target.value)}
              className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm">
              <option value="">Choose…</option>
              {CONVEYANCE_VEHICLES.map((v) => <option key={v} value={v}>{v}</option>)}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ca-reg">Reg. No.</Label>
            <Input id="ca-reg" value={vehicleRegNo} maxLength={20} onChange={(e) => setVehicleRegNo(e.target.value.toUpperCase())} />
          </div>
        </div>

        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Period for which Conveyance Allowance is claimed</legend>
          {!fixedQuarter && <p className="text-xs text-slate-500">A quarter can be claimed after it is over. You may choose more than one; each becomes a separate bill.</p>}
          <div className="space-y-2">
            {quarters.filter((q) => !fixedQuarter || q.start === fixedQuarter).map((q) => {
              const allPaid = q.paidMonths.length === q.months.length;
              const taken = (!!q.claimedRef && !fixedQuarter) || allPaid;
              const on = chosen.includes(q.start);
              const worked = on ? bill(q.start) : null;
              return (
                <div key={q.start} className={`rounded border ${on ? "border-blue-500 bg-blue-50/40" : "bg-white"}`}>
                  <label className={`flex items-center gap-2 px-3 py-2 text-sm ${taken ? "text-slate-400" : "cursor-pointer"}`}>
                    <input type="checkbox" checked={on} disabled={taken || !!fixedQuarter}
                      onChange={(e) => setChosen((list) => (e.target.checked ? [...list, q.start] : list.filter((x) => x !== q.start)).sort())} />
                    <span className="font-medium">{q.label}</span>
                    {taken && <span className="text-xs">{allPaid ? "— already paid" : `— already filled (${q.claimedRef})`}</span>}
                  </label>
                  {on && (
                    <div className="px-3 pb-3 space-y-2">
                      {q.months.map((month) => {
                        const paid = q.paidMonths.includes(month);
                        const x = entry(month);
                        return (
                          <div key={month} className="grid grid-cols-[7rem_1fr] sm:grid-cols-[8rem_7rem_1fr] items-center gap-2 text-sm">
                            <span>{monthLabel(month)}</span>
                            {paid ? <span className="col-span-1 sm:col-span-2 text-amber-800">Already paid — cannot be claimed</span> : (
                              <>
                                <Input type="number" inputMode="numeric" min={0} max={200} placeholder="Visits" aria-label={`Number of visits in ${monthLabel(month)}`}
                                  value={x.reason ? "" : x.visits} disabled={!!x.reason} onChange={(e) => setEntry(month, { visits: e.target.value })} />
                                <select aria-label={`${monthLabel(month)}: claimed or not`} value={x.reason || ""}
                                  onChange={(e) => setEntry(month, { reason: (e.target.value || null) as ConveyanceMonthReason | null })}
                                  className="col-span-2 sm:col-span-1 h-10 rounded-md border border-input bg-background px-2 text-sm">
                                  <option value="">Claimed (more than 20 visits)</option>
                                  <option value="vacation">Not claimed — on vacation</option>
                                  <option value="leave">Not claimed — leave for more than 15 days</option>
                                  <option value="visits">Not claimed — 20 visits or fewer</option>
                                </select>
                              </>
                            )}
                          </div>
                        );
                      })}
                      {worked && (
                        <p className={`text-sm ${worked.eligibleMonths ? "text-slate-700" : "text-red-700"}`}>
                          {worked.eligibleMonths
                            ? <>Amount of Claim: <span className="font-semibold">Rs. {worked.amount.toLocaleString("en-IN")}</span> for {worked.eligibleMonths} month{worked.eligibleMonths > 1 ? "s" : ""}</>
                            : "Enter more than 20 visits for at least one month of this quarter."}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {chosen.length > 1 && <p className="text-sm font-medium">Total of {chosen.length} bills: Rs. {total.toLocaleString("en-IN")}</p>}
          <p className="text-xs text-slate-500">Dearness allowance on this amount is added by the Salary Section.</p>
        </fieldset>

        <div className="space-y-2">
          <p className="text-sm font-medium">CERTIFIED THAT :</p>
          <ol className="text-sm space-y-1 list-decimal pl-6">
            {CONVEYANCE_STATEMENTS.map((line) => <li key={line}>{line}</li>)}
          </ol>
        </div>
        <label className="flex items-start gap-2 text-sm cursor-pointer">
          <Checkbox checked={declared} onCheckedChange={(v) => setDeclared(v === true)} className="mt-0.5"
            aria-label="I hereby declare that the above statement is true to the best of my knowledge and belief and based on record" />
          <span>I hereby declare that the above statement is true to the best of my knowledge and belief and based on record.</span>
        </label>

        <FormActions ready={ready} busy={busy} onBack={onCancel} onSave={async () => {
          setBusy(true);
          await onSave(bills.map((b) => ({ quarter: b.quarter, address: address.trim(), vehicleType, vehicleRegNo: vehicleRegNo.trim(), months: b.months, declared: true })));
          setBusy(false);
        }} />
      </CardContent>
    </Card>
  );
}

// ── Children Education Allowance (CEA) / Hostel Subsidy ──────────────────────

type CeaInfo = {
  eligible: boolean; message?: string;
  children?: Array<{ key: string; name: string; dob: string; relation: "S" | "D"; eligible: boolean; history: Array<{ session: string; className: string; failed?: boolean }> }>;
  sessions?: Array<{ session: string; claimedRef: string | null; approval: string; ratesEntered: boolean }>;
  schools?: Array<{ id: number; name: string; location: string; recognised: boolean }>;
  notRecognisedMessage?: string;
  spouse?: { name: string; details: string } | null;
};
type CeaEntry = {
  className: string; schoolId: number | null; result: "passed" | "failed"; hostel: boolean; hostelDistanceKm: string;
  disabled: boolean; disabilityNature: string; disabilityCertDate: string; disabilityPercent: string; repeatReason: string;
};
const EMPTY_CEA_ENTRY: CeaEntry = {
  className: "", schoolId: null, result: "passed", hostel: false, hostelDistanceKm: "",
  disabled: false, disabilityNature: "", disabilityCertDate: "", disabilityPercent: "", repeatReason: "",
};

const CEA_STATEMENTS = [
  "I or my wife / husband has not claimed this re-imbursement from any other source and will not claim the same in future.",
  "My child is studying in a School / Jr. College / Institution which is recognized and/or affiliated to Board of Education / University.",
  "I am claiming the CEA in respect of my two eldest surviving children only. The information furnished above is complete and correct; if it is found false or incorrect, I am liable for disciplinary action and recovery of payment.",
];

const selectClass = "h-10 w-full rounded-md border border-input bg-background px-3 text-sm";

type SchoolOption = { id: number; name: string; location: string; recognised: boolean };

/** Lower case, letters and digits only, "saint" written as "st" */
const schoolWords = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean).map((w) => (w === "saint" ? "st" : w));

/** Every typed word is found in the name, in any order; "hms" also finds "H.M.S." */
function schoolMatches(name: string, query: string): boolean {
  const typed = schoolWords(query);
  if (!typed.length) return true;
  const words = schoolWords(name);
  const spaced = words.join(" ");
  const joined = words.join("");
  return typed.every((t) => spaced.includes(t) || joined.includes(t));
}

/** Search box with the matching schools listed under it; a click chooses one */
function SchoolPicker({ id, childName, schools, chosen, query, onQuery, onChoose }: {
  id: string; childName: string; schools: SchoolOption[]; chosen: SchoolOption | undefined;
  query: string; onQuery: (q: string) => void; onChoose: (id: number | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const matches = useMemo(() => schools.filter((s) => schoolMatches(s.name, query)), [schools, query]);
  const label = (s: SchoolOption) => `${s.name}${s.location === "outside" ? " (outside Aligarh)" : ""}`;

  if (chosen && !open) {
    return (
      <div className="flex items-center gap-2 rounded-md border border-input bg-background px-3 py-2 text-sm">
        <CheckCircle2 className="h-4 w-4 text-green-600 shrink-0" />
        <span id={id} className="flex-1">{label(chosen)}</span>
        <Button type="button" variant="outline" size="sm" onClick={() => { onQuery(""); setActive(0); setOpen(true); }}>Change</Button>
      </div>
    );
  }
  const pick = (s: SchoolOption) => { onChoose(s.id); setOpen(false); };
  return (
    <div className="relative">
      <div className="relative">
        <Search className="h-4 w-4 absolute left-3 top-3 text-slate-400" />
        <Input id={id} aria-label={`Search the school of ${childName}`} className="pl-9" autoComplete="off"
          placeholder="Type part of the school's name, e.g. aligarh public"
          role="combobox" aria-expanded={open} aria-controls={`${id}-list`}
          value={query}
          onFocus={() => setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 150)}
          onChange={(ev) => { onQuery(ev.target.value); setActive(0); setOpen(true); }}
          onKeyDown={(ev) => {
            if (ev.key === "ArrowDown") { ev.preventDefault(); setOpen(true); setActive((a) => Math.min(a + 1, matches.length - 1)); }
            else if (ev.key === "ArrowUp") { ev.preventDefault(); setActive((a) => Math.max(a - 1, 0)); }
            else if (ev.key === "Enter" && open && matches[active]) { ev.preventDefault(); pick(matches[active]); }
            else if (ev.key === "Escape") setOpen(false);
          }} />
      </div>
      {open && (
        <div id={`${id}-list`} role="listbox" className="absolute z-20 mt-1 w-full max-h-72 overflow-y-auto rounded-md border border-input bg-background shadow-lg">
          <p className="px-3 py-1.5 text-xs text-slate-500 border-b">
            {matches.length ? `${matches.length} school${matches.length === 1 ? "" : "s"} found — click to choose` : "No school found."}
          </p>
          {matches.map((s, i) => (
            <button key={s.id} type="button" role="option" aria-selected={i === active}
              onMouseDown={(ev) => ev.preventDefault()} onClick={() => pick(s)} onMouseEnter={() => setActive(i)}
              className={`block w-full text-left px-3 py-2 text-sm ${i === active ? "bg-blue-100 text-blue-900" : ""}`}>
              {label(s)}
            </button>
          ))}
          {!matches.length && (
            <p className="px-3 py-2 text-xs text-slate-600">If the school is not in the list, please contact the Salary Section.</p>
          )}
        </div>
      )}
    </div>
  );
}

function CeaEditor({ employee, initial, fixedSession, onSave, onCancel, onError }: {
  employee: Employee; initial?: Record<string, any>; fixedSession?: string;
  onSave: (data: Record<string, any>) => Promise<void>; onCancel: () => void; onError: (e: any) => void;
}) {
  const [info, setInfo] = useState<CeaInfo | null>(null);
  const [session, setSession] = useState<string>(fixedSession || "");
  const [entries, setEntries] = useState<Record<string, CeaEntry>>(() => {
    const start: Record<string, CeaEntry> = {};
    for (const c of (initial?.children || []) as any[]) {
      start[c.childKey] = {
        className: c.className || "", schoolId: c.schoolId ?? null, result: c.result === "failed" ? "failed" : "passed",
        hostel: !!c.hostel, hostelDistanceKm: c.hostel ? String(c.hostelDistanceKm ?? "") : "",
        disabled: !!c.disabled, disabilityNature: c.disabilityNature || "", disabilityCertDate: c.disabilityCertDate || "",
        disabilityPercent: c.disabled ? String(c.disabilityPercent ?? "") : "", repeatReason: c.repeatReason || "",
      };
    }
    return start;
  });
  const [chosen, setChosen] = useState<string[]>(() => ((initial?.children || []) as any[]).map((c) => c.childKey));
  const [filters, setFilters] = useState<Record<string, string>>({});
  const [spouseEmployment, setSpouseEmployment] = useState<string>(initial?.spouseEmployment || "");
  const [spouseName, setSpouseName] = useState<string>(initial?.spouseName || "");
  const [spouseDetails, setSpouseDetails] = useState<string>(initial?.spouseDetails || "");
  const [received, setReceived] = useState<string>(String(initial?.amountAlreadyReceived ?? 0));
  const [declared, setDeclared] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api("GET", "/cea").then((r: CeaInfo) => {
      setInfo(r);
      if (!initial && r.spouse) { setSpouseName(r.spouse.name || ""); setSpouseDetails(r.spouse.details || ""); }
    }).catch(onError);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!info) return <Card><CardContent className="py-10 text-center"><Loader2 className="h-5 w-5 animate-spin inline text-slate-400" /></CardContent></Card>;
  if (!info.eligible) {
    return (
      <Card>
        <CardHeader className="pb-2"><CardTitle className="text-lg">Children Education Allowance (CEA) / Hostel Subsidy</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          <p role="alert" className="rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">{info.message}</p>
          <Button variant="outline" className="h-10" onClick={onCancel}><ArrowLeft className="h-4 w-4 mr-1" />Back to all forms</Button>
        </CardContent>
      </Card>
    );
  }

  const schools = info.schools || [];
  const sessions = (info.sessions || []).filter((s) => !fixedSession || s.session === fixedSession);
  const chosenSession = sessions.find((s) => s.session === session);
  const prevSession = session ? `${Number(session.slice(0, 4)) - 1}-${Number(session.slice(0, 4))}` : "";
  const entry = (key: string): CeaEntry => entries[key] || EMPTY_CEA_ENTRY;
  const setEntry = (key: string, change: Partial<CeaEntry>) => setEntries((all) => ({ ...all, [key]: { ...entry(key), ...change } }));
  const schoolOf = (key: string) => schools.find((s) => s.id === entry(key).schoolId);
  const repeats = (key: string) => {
    const child = info.children?.find((c) => c.key === key);
    return !!child && !!entry(key).className && !!session && !!ceaClassCheck(child.history, session, entry(key).className).repeat;
  };
  const notRecognised = chosen.some((k) => schoolOf(k) && !schoolOf(k)!.recognised);
  /** Age on 1 April of the chosen session when over the limit (20; 22 with disability), else null */
  const overAge = (key: string) => {
    const child = info.children?.find((c) => c.key === key);
    return child && session ? ceaOverAge(child.dob, session, entry(key).disabled) : null;
  };
  const childReady = (key: string) => {
    const e = entry(key);
    return overAge(key) === null && !!e.className && !!e.schoolId && !!schoolOf(key)?.recognised
      && (!e.hostel || Number(e.hostelDistanceKm) > 0)
      && (!e.disabled || (e.disabilityNature.trim() && e.disabilityCertDate && Number(e.disabilityPercent) > 0))
      && (!repeats(key) || !!e.repeatReason);
  };
  const ready = !!chosenSession && chosenSession.ratesEntered && !!spouseEmployment
    && (spouseEmployment === "none" || (spouseName.trim().length > 0 && spouseDetails.trim().length > 0))
    && chosen.length > 0 && chosen.every(childReady) && !notRecognised && declared;

  const save = async () => {
    setBusy(true);
    await onSave({
      session, spouseEmployment,
      spouseName: spouseEmployment === "none" ? "" : spouseName.trim(),
      spouseDetails: spouseEmployment === "none" ? "" : spouseDetails.trim(),
      amountAlreadyReceived: Number(received) || 0,
      children: (info.children || []).filter((c) => chosen.includes(c.key)).map((c) => {
        const e = entry(c.key);
        return {
          childKey: c.key, className: e.className, schoolId: e.schoolId, result: e.result,
          hostel: e.hostel, hostelDistanceKm: e.hostel ? Number(e.hostelDistanceKm) : 0,
          disabled: e.disabled, disabilityNature: e.disabled ? e.disabilityNature.trim() : "",
          disabilityCertDate: e.disabled ? e.disabilityCertDate : "", disabilityPercent: e.disabled ? Number(e.disabilityPercent) : 0,
          repeatReason: repeats(c.key) ? e.repeatReason : "",
        };
      }),
      declared: true,
    });
    setBusy(false);
  };

  return (
    <Card>
      <CardHeader className="pb-2"><CardTitle className="text-lg">Children Education Allowance (CEA) / Hostel Subsidy</CardTitle></CardHeader>
      <CardContent className="space-y-5">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm rounded border bg-slate-50 px-3 py-2">
          <dt className="text-slate-500">Name of employee</dt><dd className="font-medium">{employee.name}</dd>
          <dt className="text-slate-500">Employee ID Number</dt><dd className="font-medium">{employee.epid}</dd>
          <dt className="text-slate-500">Designation</dt><dd className="font-medium">{employee.designation}</dd>
          <dt className="text-slate-500">Department / Office</dt><dd className="font-medium">{employee.departmentName}</dd>
        </dl>

        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Academic session</legend>
          <div className="space-y-2">
            {sessions.map((s) => {
              const taken = !!s.claimedRef && !fixedSession;
              const noRate = !s.ratesEntered;
              const off = taken || noRate;
              return (
                <label key={s.session} className={`flex items-center gap-2 rounded border px-3 py-2 text-sm ${off ? "text-slate-400" : "cursor-pointer"} ${session === s.session ? "border-blue-500 bg-blue-50" : "bg-white"}`}>
                  <input type="radio" name="cea-session" checked={session === s.session} disabled={off || !!fixedSession} onChange={() => setSession(s.session)} />
                  <span className="font-medium">{s.session}</span>
                  {taken && <span className="text-xs">— already filled ({s.claimedRef})</span>}
                  {!taken && noRate && <span className="text-xs">— rate not entered yet; contact the Salary Section</span>}
                </label>
              );
            })}
          </div>
          {chosenSession?.approval && (
            <p role="note" className="rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">{chosenSession.approval}</p>
          )}
        </fieldset>

        <fieldset className="space-y-3">
          <legend className="text-sm font-medium">Children</legend>
          <p className="text-xs text-slate-500">Tick the children you are claiming for. CEA can be claimed for the two eldest surviving children only (both twins if the second birth gave twins), up to class 12 or {CEA_AGE_LIMIT} years of age, whichever is earlier ({CEA_AGE_LIMIT_DISABLED} years for a child with disability).</p>
          {(info.children || []).map((c) => {
            const on = chosen.includes(c.key);
            const e = entry(c.key);
            const school = schoolOf(c.key);
            return (
              <div key={c.key} className={`rounded border ${on ? "border-blue-500 bg-blue-50/40" : "bg-white"} ${c.eligible ? "" : "opacity-60 bg-slate-50"}`}>
                <label className={`flex flex-wrap items-center gap-2 px-3 py-2 text-sm ${c.eligible ? "cursor-pointer" : "text-slate-500"}`}>
                  <input type="checkbox" checked={on} disabled={!c.eligible} aria-label={`Claim for ${c.name}`}
                    onChange={(ev) => setChosen((list) => ev.target.checked ? [...list, c.key] : list.filter((x) => x !== c.key))} />
                  <span className="font-medium">{c.name}</span>
                  <span className="text-xs text-slate-500">{c.relation === "S" ? "Son" : "Daughter"} · born {c.dob.split("-").reverse().join("-")}</span>
                  {!c.eligible && <span className="text-xs">— not one of the two eldest children</span>}
                </label>
                {on && overAge(c.key) !== null && (
                  <p role="alert" className="mx-3 mb-2 rounded border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800">
                    {c.name} was {overAge(c.key)} years old on 1 April {session.slice(0, 4)}. CEA is admissible only up to {CEA_AGE_LIMIT} years
                    of age ({CEA_AGE_LIMIT_DISABLED} for a child with disability), so it cannot be claimed for this child for this session.
                  </p>
                )}
                {on && (
                  <div className="px-3 pb-3 space-y-3">
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <Label htmlFor={`cea-class-${c.key}`}>Class</Label>
                        <select id={`cea-class-${c.key}`} value={e.className} onChange={(ev) => setEntry(c.key, { className: ev.target.value })} className={selectClass}>
                          <option value="">Choose…</option>
                          {CEA_CLASSES.map((x) => <option key={x} value={x}>{x}</option>)}
                        </select>
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor={`cea-result-${c.key}`}>Result of the session</Label>
                        <select id={`cea-result-${c.key}`} value={e.result} onChange={(ev) => setEntry(c.key, { result: ev.target.value as "passed" | "failed" })} className={selectClass}>
                          <option value="passed">Passed</option>
                          <option value="failed">Failed</option>
                        </select>
                      </div>
                      <div className="space-y-1.5 sm:col-span-2">
                        <Label htmlFor={`cea-school-${c.key}`}>School</Label>
                        <SchoolPicker
                          id={`cea-school-${c.key}`} childName={c.name} schools={schools} chosen={school}
                          query={filters[c.key] || ""} onQuery={(q) => setFilters((f) => ({ ...f, [c.key]: q }))}
                          onChoose={(id) => { setEntry(c.key, { schoolId: id }); setFilters((f) => ({ ...f, [c.key]: "" })); }} />
                        {school && !school.recognised && (
                          <p role="alert" className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
                            {info.notRecognisedMessage || "As per the Directorate of School Education (DSE), this school is not recognised. Please contact the school or the DSE."}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="space-y-2">
                      <label className="flex items-center gap-2 text-sm cursor-pointer">
                        <input type="checkbox" checked={e.hostel} onChange={(ev) => setEntry(c.key, { hostel: ev.target.checked, hostelDistanceKm: ev.target.checked ? e.hostelDistanceKm : "" })} />
                        <span>Studying in a hostel</span>
                      </label>
                      {e.hostel && (
                        <div className="space-y-1.5 max-w-xs">
                          <Label htmlFor={`cea-km-${c.key}`}>Distance of the hostel from your residence (km)</Label>
                          <Input id={`cea-km-${c.key}`} type="number" inputMode="decimal" min={0} value={e.hostelDistanceKm} onChange={(ev) => setEntry(c.key, { hostelDistanceKm: ev.target.value })} />
                        </div>
                      )}
                    </div>

                    <div className="space-y-2">
                      <label className="flex items-center gap-2 text-sm cursor-pointer">
                        <input type="checkbox" checked={e.disabled} onChange={(ev) => setEntry(c.key, { disabled: ev.target.checked })} />
                        <span>Child with disability</span>
                      </label>
                      {e.disabled && (
                        <div className="grid gap-3 sm:grid-cols-3">
                          <div className="space-y-1.5">
                            <Label htmlFor={`cea-dnature-${c.key}`}>Nature of disability</Label>
                            <Input id={`cea-dnature-${c.key}`} maxLength={80} value={e.disabilityNature} onChange={(ev) => setEntry(c.key, { disabilityNature: ev.target.value })} />
                          </div>
                          <div className="space-y-1.5">
                            <Label htmlFor={`cea-ddate-${c.key}`}>Date of the certificate</Label>
                            <Input id={`cea-ddate-${c.key}`} type="date" max={localToday()} value={e.disabilityCertDate} onChange={(ev) => setEntry(c.key, { disabilityCertDate: ev.target.value })} />
                          </div>
                          <div className="space-y-1.5">
                            <Label htmlFor={`cea-dpct-${c.key}`}>Percentage of disability</Label>
                            <Input id={`cea-dpct-${c.key}`} type="number" inputMode="decimal" min={0} max={100} value={e.disabilityPercent} onChange={(ev) => setEntry(c.key, { disabilityPercent: ev.target.value })} />
                          </div>
                        </div>
                      )}
                    </div>

                    {repeats(c.key) && (
                      <div className="space-y-1.5">
                        <Label htmlFor={`cea-repeat-${c.key}`}>Reason (only if the child failed)</Label>
                        <select id={`cea-repeat-${c.key}`} value={e.repeatReason} onChange={(ev) => setEntry(c.key, { repeatReason: ev.target.value })} className={selectClass}>
                          <option value="">Choose…</option>
                          {Object.entries(CEA_REPEAT_REASONS).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                        </select>
                        <p className="text-xs text-amber-800">
                          {ceaRepeatText(c.name, e.className, ceaClassCheck(c.history, session, e.className).repeat!)} If the child failed, choose the reason;
                          the marksheet must be uploaded after you save the form. Otherwise CEA cannot be claimed for this child for this class.
                        </p>
                      </div>
                    )}
                    {!!e.className && !!session && ceaClassCheck(c.history, session, e.className).needsTenthProof && (
                      <div className="rounded border border-blue-300 bg-blue-50 px-3 py-2 text-xs text-blue-900">
                        CEA for a diploma is admissible only when it is taken after class 10. After you save the form, please upload the class 10
                        marksheet or pass certificate of {c.name} (needed only once).
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </fieldset>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5 sm:col-span-2 max-w-xs">
            <Label htmlFor="cea-spouse-emp">Is your spouse employed?</Label>
            <select id="cea-spouse-emp" value={spouseEmployment} onChange={(e) => setSpouseEmployment(e.target.value)} className={selectClass}>
              <option value="">Choose…</option>
              {(Object.keys(SPOUSE_EMPLOYMENT) as SpouseEmployment[]).map((k) => <option key={k} value={k}>{SPOUSE_EMPLOYMENT[k]}</option>)}
            </select>
          </div>
          {spouseEmployment && spouseEmployment !== "none" && (
            <>
              <div className="space-y-1.5">
                <Label htmlFor="cea-spouse-name">Name of spouse</Label>
                <Input id="cea-spouse-name" maxLength={80} value={spouseName} onChange={(e) => setSpouseName(e.target.value)} />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="cea-spouse-details">Designation, office and B.U./PID No.</Label>
                <Input id="cea-spouse-details" maxLength={200} value={spouseDetails} onChange={(e) => setSpouseDetails(e.target.value)} />
              </div>
            </>
          )}
          <div className="space-y-1.5 sm:col-span-2 max-w-xs">
            <Label htmlFor="cea-received">Amount of CEA / Hostel Subsidy already received for this session (if any)</Label>
            <Input id="cea-received" type="number" inputMode="decimal" min={0} value={received} onChange={(e) => setReceived(e.target.value)} />
          </div>
        </div>

        <div className="space-y-2">
          <p className="text-sm font-medium">Declaration</p>
          <ol className="text-sm space-y-1 list-decimal pl-6">
            {CEA_STATEMENTS.map((line) => <li key={line}>{line}</li>)}
          </ol>
        </div>
        <label className="flex items-start gap-2 text-sm cursor-pointer">
          <Checkbox checked={declared} onCheckedChange={(v) => setDeclared(v === true)} className="mt-0.5"
            aria-label="I make the above declaration" />
          <span>I make the above declaration.</span>
        </label>
        {notRecognised && <p className="text-sm text-red-700">The form cannot be saved while a chosen school is not recognised.</p>}

        <FormActions ready={ready} busy={busy} onBack={onCancel} onSave={save} />
      </CardContent>
    </Card>
  );
}

// ── One form: print, sign, upload, submit, status ────────────────────────────

function Step({ n, done, title, children }: { n: number; done?: boolean; title: string; children?: React.ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className={`mt-0.5 h-6 w-6 shrink-0 rounded-full flex items-center justify-center text-xs font-semibold ${done ? "bg-green-600 text-white" : "bg-slate-200 text-slate-700"}`}>
        {done ? <CheckCircle2 className="h-4 w-4" /> : n}
      </span>
      <div className="flex-1 pb-4">
        <p className="font-medium text-sm">{title}</p>
        <div className="text-sm text-slate-600 mt-1 space-y-2">{children}</div>
      </div>
    </li>
  );
}

function ClaimView({ claim, info, onEdit, onChange, onError }: {
  claim: ClaimForm; info: FormInfo; onEdit: () => void;
  onChange: (c: ClaimForm) => void; onError: (e: any) => void;
}) {
  const [busy, setBusy] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const ceaFileRef = useRef<HTMLInputElement>(null);
  const ceaKind = useRef("");
  // CEA: the uploads each child needs, and which of them are there for this revision of the form
  const ceaChildren: any[] = claim.formType === "cea" ? (claim.data.children || []) : [];
  const ceaItems = ceaChildren.flatMap((c, i) => [
    { kind: `school_certificate_${i}`, label: `School certificate (Annexure B) – ${c.name}` },
    ...(c.repeatReason ? [{ kind: `marksheet_${i}`, label: `Marksheet – ${c.name}` }] : []),
    ...(c.needsTenthProof ? [{ kind: `tenth_marksheet_${i}`, label: `Class 10 marksheet / pass certificate – ${c.name}` }] : []),
  ]);
  const ceaHave = new Set((claim.files || []).filter((f) => f.isCurrent && f.revision === claim.revision).map((f) => f.kind));
  const ceaMissing = ceaItems.filter((x) => !ceaHave.has(x.kind));
  const editable = EMPLOYEE_EDITABLE.includes(claim.status);
  const pdfUrl = `/api/public/forms/claims/${claim.id}/pdf`;
  const run = async (name: string, fn: () => Promise<ClaimForm>) => {
    setBusy(name);
    try { onChange(await fn()); } catch (e) { onError(e); }
    setBusy("");
  };

  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center gap-3">
          <CardTitle className="text-lg flex-1">{info.title}</CardTitle>
          <ClaimStatusBadge status={claim.status} />
        </div>
        <p className="text-sm text-slate-600">
          Reference <span className="font-mono font-medium">{claim.refNo}</span> · {claimSummary(claim)}
          {claim.formType === "conveyance" && <> · Amount of Claim Rs. {Number(claim.data.amount || 0).toLocaleString("en-IN")}</>}
        </p>
        {claim.formType === "cea" && (
          <p className="text-sm text-slate-700">
            Total Amount Claimed Rs. {Number(claim.data.total || 0).toLocaleString("en-IN")}
            {Number(claim.data.amountAlreadyReceived) > 0 && <> · Already received Rs. {Number(claim.data.amountAlreadyReceived).toLocaleString("en-IN")} · Payable Rs. {Number(claim.data.payable || 0).toLocaleString("en-IN")}</>}
          </p>
        )}
        {claim.formType === "cea" && claim.data.approval && claim.data.approval !== "none" && (
          <p className="rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">{CEA_APPROVALS[claim.data.approval as CeaApproval]}</p>
        )}
      </CardHeader>
      <CardContent className="space-y-4">
        {claim.status === "returned_employee" && (
          <div role="alert" className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
            <p className="font-medium">Your department has returned this form.</p>
            <p>Reason: {claim.returnReason}</p>
            <p className="mt-1">Correct the form, print it again, sign it and submit it again.</p>
          </div>
        )}
        {claim.status === "rejected" && claim.returnReason && (
          <div role="alert" className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">Reason: {claim.returnReason}</div>
        )}

        {editable ? (
          <ol>
            <Step n={1} title={claim.formType === "cea" ? "Print the form, the school certificates and the self declarations" : info.needsUndertaking ? "Print the certificate and the undertaking" : "Print the form"}>
              <p>{claim.formType === "cea"
                ? "The file has the form and, for every child, the school certificate (Annexure B) and the self declaration. Print on A4 paper."
                : info.needsUndertaking ? "Both pages are in one file. Print on A4 paper." : "Print on A4 paper."}</p>
              <div className="flex flex-wrap gap-2">
                <Button asChild variant="outline" className="h-9"><a href={pdfUrl} target="_blank" rel="noopener"><Printer className="h-4 w-4 mr-1" /> Open to print</a></Button>
                <Button variant="outline" className="h-9" onClick={onEdit}><Pencil className="h-4 w-4 mr-1" /> Edit form</Button>
              </div>
              <p className="text-xs">If you edit the form after printing, print it again: the old print will not be accepted.</p>
            </Step>
            {claim.formType === "cea" ? (
              <>
                <Step n={2} title="Get the school certificate filled, signed and sealed; sign the self declaration">
                  <p>Annexure B must be filled, signed and sealed by the school of each child. Sign the self declaration of each child yourself.</p>
                </Step>
                <Step n={3} done={ceaMissing.length === 0} title="Upload the school certificate of each child">
                  <p>Scan or photograph each certificate (PDF, JPG or PNG, up to 10 MB). {ceaItems.some((x) => x.kind.startsWith("marksheet")) && "Where a child is in the same class as before, the marksheet is needed too."}</p>
                  <input ref={ceaFileRef} type="file" accept="application/pdf,image/jpeg,image/png" className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      const kind = ceaKind.current;
                      e.target.value = "";
                      if (!file || !kind) return;
                      const body = new FormData();
                      body.append("file", file);
                      run(kind, () => api("POST", `/claims/${claim.id}/files?kind=${kind}`, body));
                    }} />
                  <ul className="space-y-2">
                    {ceaItems.map((x) => {
                      const have = ceaHave.has(x.kind);
                      return (
                        <li key={x.kind} className="flex flex-wrap items-center gap-2">
                          <span className="min-w-[200px]">{x.label}</span>
                          <Button variant="outline" className="h-9" disabled={!!busy} aria-label={`${have ? "Upload again" : "Choose file"}: ${x.label}`}
                            onClick={() => { ceaKind.current = x.kind; ceaFileRef.current?.click(); }}>
                            {busy === x.kind ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Upload className="h-4 w-4 mr-1" />}
                            {have ? "Upload again" : "Choose file"}
                          </Button>
                          {have && <span className="text-green-700 flex items-center gap-1"><CheckCircle2 className="h-4 w-4" /> Uploaded</span>}
                        </li>
                      );
                    })}
                  </ul>
                </Step>
                <Step n={4} title="Submit the form">
                  <Button className="h-10" disabled={!!busy || ceaMissing.length > 0} onClick={() => run("submit", () => api("POST", `/claims/${claim.id}/submit`))}>
                    {busy === "submit" ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Send className="h-4 w-4 mr-2" />} Submit the form
                  </Button>
                  {ceaMissing.length > 0 && <p className="text-xs font-medium text-amber-800">The form can be submitted after all the uploads above are done.</p>}
                </Step>
                <Step n={5} title="Hand the signed form to your department">
                  <p>Give the printed and signed form, with the school certificates, to your department. They will get it signed by the Chairman / Head and send it to the Salary Section.</p>
                </Step>
              </>
            ) : info.needsUndertaking ? (
              <>
                <Step n={2} title="Sign both pages and get them signed by the Chairman">
                  <p>Sign the certificate and the undertaking. The Chairman signs the certificate and counter-signs the undertaking.</p>
                </Step>
                <Step n={3} done={claim.hasUndertaking} title="Upload the signed undertaking">
                  <p>Scan or photograph the signed undertaking (PDF, JPG or PNG, up to 10 MB).</p>
                  <input ref={fileRef} type="file" accept="application/pdf,image/jpeg,image/png" className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = "";
                      if (!file) return;
                      const body = new FormData();
                      body.append("file", file);
                      run("upload", () => api("POST", `/claims/${claim.id}/undertaking`, body));
                    }} />
                  <Button variant="outline" className="h-9" disabled={!!busy} onClick={() => fileRef.current?.click()}>
                    {busy === "upload" ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Upload className="h-4 w-4 mr-1" />}
                    {claim.hasUndertaking ? "Upload again" : "Choose file"}
                  </Button>
                  {claim.hasUndertaking && <p className="text-green-700">Undertaking uploaded.</p>}
                </Step>
                <Step n={4} title="Submit, then hand the signed certificate to your department">
                  <Button className="h-10" disabled={!!busy || !claim.hasUndertaking} onClick={() => run("submit", () => api("POST", `/claims/${claim.id}/submit`))}>
                    {busy === "submit" ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Send className="h-4 w-4 mr-2" />} Submit the form
                  </Button>
                  {!claim.hasUndertaking && <p className="text-xs font-medium text-amber-800">The form can be submitted after the signed undertaking is uploaded.</p>}
                </Step>
              </>
            ) : (
              <>
                <Step n={2} title="Submit the form">
                  <Button className="h-10" disabled={!!busy} onClick={() => run("submit", () => api("POST", `/claims/${claim.id}/submit`))}>
                    {busy === "submit" ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Send className="h-4 w-4 mr-2" />} Submit the form
                  </Button>
                </Step>
                <Step n={3} title="Sign the printed form and hand it to your department">
                  <p>Your department will get it signed by the Chairman / Head{claim.formType === "pca" ? " and countersigned by the CMS / CMO" : ""} and send it to the Salary Section.</p>
                </Step>
              </>
            )}
          </ol>
        ) : (
          <div className="space-y-3">
            <p className="text-sm rounded border bg-slate-50 px-3 py-2">{CLAIM_STATUS_HELP[claim.status]}</p>
            {claim.status !== "cancelled" && (
              <Button asChild variant="outline" className="h-9"><a href={pdfUrl} target="_blank" rel="noopener"><Printer className="h-4 w-4 mr-1" /> Open to print</a></Button>
            )}
          </div>
        )}

        {claim.events && claim.events.length > 0 && (
          <div>
            <p className="text-sm font-medium mb-1">History</p>
            <ul className="text-xs text-slate-600 space-y-0.5">
              {claim.events.map((e) => (
                <li key={e.id}>
                  {new Date(e.createdAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })} — {EVENT_LABELS[e.action] || e.action}
                  {e.actorType !== "employee" ? ` (${e.actorName})` : ""}
                </li>
              ))}
            </ul>
          </div>
        )}

        {["draft", "submitted", "returned_employee"].includes(claim.status) && (
          <div className="border-t pt-4 flex flex-wrap items-center justify-between gap-2 print:hidden">
            <p className="text-xs text-slate-500">Don't need this form any more? Cancelling cannot be undone.</p>
            <Button variant="outline" className="h-9 border-red-300 text-red-700 hover:bg-red-50 hover:text-red-800" disabled={!!busy}
              onClick={() => { if (window.confirm("Cancel this form? This cannot be undone.")) run("cancel", () => api("POST", `/claims/${claim.id}/cancel`)); }}>
              <XCircle className="h-4 w-4 mr-1" /> Cancel this form
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

export const EVENT_LABELS: Record<string, string> = {
  created: "Form filled",
  edited: "Form changed",
  undertaking_uploaded: "Signed undertaking uploaded",
  school_certificate_uploaded: "School certificate uploaded",
  marksheet_uploaded: "Marksheet uploaded",
  tenth_marksheet_uploaded: "Class 10 marksheet uploaded",
  submitted: "Submitted to department",
  cancelled: "Cancelled",
  signed_form_uploaded: "Signed form uploaded by department",
  returned_to_employee: "Returned to employee",
  returned_to_department: "Returned to department",
  accepted: "Accepted by Salary Section",
  processed: "Processed",
  rejected: "Rejected",
};
