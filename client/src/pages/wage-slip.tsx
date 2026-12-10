// Pay slip — the page for Revolving Funds or Other Similar Funds staff (no login).
// The employee proves who they are with the Employee ID plus the date of joining or the bank
// account number, then sees and prints the pay slips of the months the section has passed.
// First visit: Employee ID + date of joining / bank account, then the employee sets a 6-digit PIN.
// Later: Employee ID + PIN ("Remember me" keeps the device signed in for 100 days).
// Forgot PIN: the details again, then a new PIN is e-mailed to the e-mail on record.
import { retryImage } from "@/lib/retry-image";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { ArrowLeft, ChevronRight, Download, KeyRound, Loader2, LogOut, Pencil, Printer, ReceiptText, Trash2 } from "lucide-react";

const TURNSTILE_SITE_KEY = "0x4AAAAAACZTOpxqkHGef-Qz";
/** Cloudflare security check, loaded on demand (same as the claim forms and login pages) */
const turnstile = (): any => (window as any).turnstile;

const API = "/api/public/wage-slip";

type Employee = { epid: string; name: string; designation: string; departmentName: string };
type SlipItem = { lineId: number; month: number; year: number; label: string; net: number; days: number; departmentName: string };
type Slip = {
  epid: string; name: string; designation: string; departmentName: string; month: number; year: number; category: string;
  basic: number; vda: number; days: number; gross: number; epf: number; esi: number; mas: number; totalDeductions: number; net: number;
  revStamp?: number;
  otherDed?: number;
  otherDedNote?: string | null;
  erEpf: number; erEsi: number; uanNo: string | null; esiNo: string | null; bankName: string | null; bankBranch?: string | null; bankAccountMasked: string | null; ifsc: string | null;
  headName: string | null; paymentCode: string | null; pageNo: string | null; passedOn: string | null; generatedAt: string;
  dealingCode?: string | null; sectionLabel?: string | null; panNumber?: string | null; salaryRegisterNo?: string | null; payLevel?: string | null;
  bankAccount?: string | null;
  chequeNo?: string | null; chequeDate?: string | null; // YYYY-MM-DD
  periods?: { from: string; to: string; days: number }[]; // attendance periods, DD-MM-YYYY
  monthlyFixed?: number | null; daysInMonth?: number | null; // fixed monthly wages
};

const MONTHS = ["", "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const inr = (n: number | string | null | undefined) => `₹${(Number(n) || 0).toLocaleString("en-IN")}`;
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const longDate = (iso: string | null | undefined) => {
  if (!iso) return "";
  const d = new Date(String(iso).slice(0, 10) + "T00:00:00");
  return isNaN(d.getTime()) ? String(iso) : d.toLocaleDateString("en-IN", { day: "2-digit", month: "long", year: "numeric" });
};

// ── Amount in words (Indian numbering: thousand, lakh, crore) ────────────────
const ONES = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen", "Seventeen", "Eighteen", "Nineteen"];
const TENS = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
const below100 = (n: number) => (n < 20 ? ONES[n] : `${TENS[Math.floor(n / 10)]}${n % 10 ? " " + ONES[n % 10] : ""}`);
const below1000 = (n: number) => {
  const h = Math.floor(n / 100), r = n % 100;
  return [h ? `${ONES[h]} Hundred` : "", r ? below100(r) : ""].filter(Boolean).join(" ");
};
function wholeInWords(n: number): string {
  if (n === 0) return "Zero";
  const parts: string[] = [];
  const crore = Math.floor(n / 10000000); n %= 10000000;
  const lakh = Math.floor(n / 100000); n %= 100000;
  const thousand = Math.floor(n / 1000); n %= 1000;
  if (crore) parts.push(`${wholeInWords(crore)} Crore`);
  if (lakh) parts.push(`${below100(lakh)} Lakh`);
  if (thousand) parts.push(`${below100(thousand)} Thousand`);
  if (n) parts.push(below1000(n));
  return parts.join(" ");
}
/** "Rupees Twelve Thousand Five Hundred and Fifty Paise Only" */
export function amountInWords(amount: number): string {
  const total = Math.round((Number(amount) || 0) * 100);
  const rupees = Math.floor(total / 100), paise = total % 100;
  return `Rupees ${wholeInWords(rupees)}${paise ? ` and ${below100(paise)} Paise` : ""} Only`;
}

/** Calls the pay slip API; throws an Error carrying the server's message (and its code) */
async function api(method: string, path: string, body?: unknown): Promise<any> {
  const isForm = typeof FormData !== "undefined" && body instanceof FormData;
  const res = await fetch(`${API}${path}`, {
    method,
    credentials: "include",
    headers: body && !isForm ? { "Content-Type": "application/json" } : undefined,
    body: body ? (isForm ? (body as FormData) : JSON.stringify(body)) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.message || "Something went wrong. Please try again."), { code: data.code, status: res.status });
  return data;
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-slate-50">
      <style>{`
        @media print {
          body * { visibility: hidden !important; }
          #wage-slip-print, #wage-slip-print * { visibility: visible !important; }
          #wage-slip-print { position: absolute; left: 0; top: 0; width: 100%; box-shadow: none !important; border-radius: 0 !important; }
          #wage-slip-print, #wage-slip-print * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
          .ws-keep { break-inside: avoid; }
          @page { size: A4 portrait; margin: 10mm; }
        }
      `}</style>
      <header className="bg-white border-b print:hidden">
        <div className="max-w-3xl mx-auto px-4 py-3 flex items-center gap-3">
          <img src="/logo_favicon/favicon-32x32.png" onError={retryImage} alt="" className="h-8 w-8" />
          <div>
            <h1 className="text-base font-semibold leading-tight">Pay Slip — Revolving Funds or Other Similar Funds</h1>
            <p className="text-xs text-slate-500">Aligarh Muslim University</p>
          </div>
          <a href="/" className="ml-auto flex shrink-0 items-center gap-1 rounded-md border px-2.5 py-1.5 text-sm text-slate-700 hover:bg-slate-50 hover:text-slate-900">
            <ArrowLeft className="h-4 w-4" /><span className="hidden sm:inline">Back to</span> Home
          </a>
        </div>
      </header>
      <main className="max-w-3xl mx-auto px-4 py-6 space-y-4">{children}</main>
    </div>
  );
}

export default function WageSlipPage() {
  const { toast } = useToast();
  const [loading, setLoading] = useState(true);
  const [employee, setEmployee] = useState<Employee | null>(null);
  const [slips, setSlips] = useState<SlipItem[]>([]);
  const [open, setOpen] = useState<number | null>(null);
  // Signing in: the Employee ID first, then the PIN (PIN set) or the details check (first time / forgot PIN)
  const [screen, setScreen] = useState<"id" | "pin" | "details" | "set-pin">("id");
  const [epid, setEpid] = useState("");
  const [detailsFor, setDetailsFor] = useState<"first" | "forgot">("first");
  const [notice, setNotice] = useState("");
  const [tab, setTab] = useState<"slips" | "profile">("slips");
  const [hasPhoto, setHasPhoto] = useState(false);
  const [photoV, setPhotoV] = useState(0);

  const reset = () => { setEmployee(null); setSlips([]); setOpen(null); setScreen("id"); setTab("slips"); setHasPhoto(false); };
  const fail = (error: any) => {
    if (error?.code === "SLIP_REQUIRED") {
      reset();
      toast({ title: "Session ended, please sign in again", variant: "destructive" });
      return;
    }
    toast({ title: error?.message || "Something went wrong", variant: "destructive" });
  };

  const loadMe = async () => {
    const me = await api("GET", "/me");
    setEmployee(me.employee);
    setSlips(me.slips || []);
    api("GET", "/profile").then((p) => setHasPhoto(!!p.hasPhoto)).catch(() => { });
  };

  useEffect(() => {
    loadMe().catch(() => { /* not identified yet */ }).finally(() => setLoading(false));
  }, []);

  if (loading) return <Shell><div className="flex justify-center py-16"><Loader2 className="h-6 w-6 animate-spin text-slate-400" /></div></Shell>;
  const enter = async () => { try { setNotice(""); setScreen("id"); await loadMe(); } catch (e) { fail(e); } };
  // back to the start; with a message (a PIN was e-mailed) straight to the PIN step of the same ID
  const toLogin = (msg = "") => { setNotice(msg); setScreen(msg && epid ? "pin" : "id"); };
  if (!employee && screen === "set-pin") {
    return <Shell><SetPin onDone={enter} onRestart={() => toLogin()} /></Shell>;
  }
  if (!employee && screen === "details") {
    return <Shell><Identify initialEpid={epid} mode={detailsFor} onEpid={setEpid} onSetPin={() => setScreen("set-pin")} onBack={toLogin} /></Shell>;
  }
  if (!employee && screen === "pin") {
    return <Shell><PinLogin epid={epid} notice={notice} onDone={(step) => (step === "set-pin" ? setScreen("set-pin") : enter())}
      onChangeId={() => { setNotice(""); setScreen("id"); }}
      onForgot={() => { setNotice(""); setDetailsFor("forgot"); setScreen("details"); }} /></Shell>;
  }
  if (!employee) {
    return <Shell><EpidStep initial={epid} notice={notice} onNext={(id, next) => {
      setEpid(id); setNotice("");
      if (next === "pin") setScreen("pin"); else { setDetailsFor("first"); setScreen("details"); }
    }} /></Shell>;
  }

  return (
    <Shell>
      <Card className="print:hidden">
        <CardContent className="py-4 flex flex-wrap items-center gap-x-6 gap-y-2">
          <Avatar name={employee.name} src={hasPhoto ? `${API}/photo?v=${photoV}` : null} className="h-12 w-12 text-base" />
          <div className="flex-1 min-w-[180px]">
            <p className="font-semibold">{employee.name}</p>
            <p className="text-sm text-slate-600">{employee.designation} · {employee.departmentName}</p>
            <p className="text-xs text-slate-500">Employee ID {employee.epid}</p>
          </div>
          <Button variant="outline" size="sm" onClick={async () => { await api("POST", "/logout").catch(() => { }); reset(); }}>
            <LogOut className="h-4 w-4 mr-1" /> Sign out
          </Button>
        </CardContent>
      </Card>

      <div className="flex gap-2 print:hidden" role="tablist">
        {([["slips", "Pay slips"], ["profile", "My profile"]] as const).map(([k, label]) => (
          <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}
            className={`rounded-md border px-4 py-1.5 text-sm font-medium ${tab === k ? "bg-blue-600 border-blue-600 text-white" : "bg-white text-slate-700 hover:bg-slate-50"}`}>
            {label}
          </button>
        ))}
      </div>

      {tab === "profile" ? (
        <ProfileTab hasPhoto={hasPhoto} onPhoto={(v) => { setHasPhoto(v); setPhotoV((n) => n + 1); }} onError={fail} />
      ) : open === null ? (
        <Card>
          <CardHeader className="pb-2"><CardTitle className="text-base">Your pay slips</CardTitle></CardHeader>
          <CardContent>
            {slips.length === 0 && (
              <p className="text-sm text-slate-600 py-2">No pay slip is available yet. Slips appear after the section has paid the month's wages and released the pay slips.</p>
            )}
            <div className="divide-y">
              {slips.map((s) => (
                <button key={s.lineId} onClick={() => setOpen(s.lineId)}
                  className="w-full text-left py-3 px-1 flex items-center gap-3 rounded hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500">
                  <ReceiptText className="h-5 w-5 text-blue-600 shrink-0" />
                  <div className="flex-1 min-w-0">
                    <p className="font-medium">{s.label}</p>
                    <p className="text-xs text-slate-500 truncate">{s.departmentName} · {s.days} days</p>
                  </div>
                  <div className="text-right">
                    <p className="text-xs text-slate-500">Net</p>
                    <p className="font-semibold tabular-nums">{inr(s.net)}</p>
                  </div>
                  <ChevronRight className="h-4 w-4 text-slate-400 shrink-0" />
                </button>
              ))}
            </div>
          </CardContent>
        </Card>
      ) : (
        <SlipView key={open} lineId={open} onBack={() => setOpen(null)} onError={fail} />
      )}
    </Shell>
  );
}

// ── My profile ───────────────────────────────────────────────────────────────

function Avatar({ name, src, className = "" }: { name: string; src: string | null; className?: string }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [src]);
  const initials = name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join("").toUpperCase();
  return src && !broken
    ? <img src={src} alt="" onError={() => setBroken(true)} className={`shrink-0 rounded-full object-cover border bg-slate-100 ${className}`} />
    : <div className={`shrink-0 rounded-full bg-blue-100 text-blue-700 font-semibold flex items-center justify-center ${className}`}>{initials || "?"}</div>;
}

type Edu = { id: number; qualification: string; subject: string; boardUniversity: string; passingYear: number | null; marks: string };
type Profile = {
  epid: string; name: string; fatherName: string | null; designation: string | null; departmentName: string | null; employmentStatus: string | null;
  joiningDate: string | null; termExpiry: string | null; wageCategory: string | null; paymentCode: string | null; bankAccountMasked: string | null;
  bankName: string | null; bankBranch: string | null; ifsc: string | null; uanNo: string | null; esiNo: string | null; mobileNo: string | null;
  email: string | null; address: string | null; hasPhoto: boolean; education: Edu[];
};
const EMPTY_EDU = { qualification: "", subject: "", boardUniversity: "", passingYear: "", marks: "" };

function ProfileTab({ hasPhoto, onPhoto, onError }: { hasPhoto: boolean; onPhoto: (has: boolean) => void; onError: (e: any) => void }) {
  const [p, setP] = useState<Profile | null>(null);
  const [edu, setEdu] = useState<Edu[]>([]);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoMsg, setPhotoMsg] = useState("");
  const [photoKey, setPhotoKey] = useState(0);
  const [form, setForm] = useState(EMPTY_EDU);
  const [editing, setEditing] = useState<number | "new" | null>(null);
  const [eduBusy, setEduBusy] = useState(false);
  const [eduMsg, setEduMsg] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api("GET", "/profile").then((d) => { setP(d); setEdu(d.education || []); }).catch(onError);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!p) return <Card className="print:hidden"><CardContent className="py-10 text-center"><Loader2 className="h-5 w-5 animate-spin inline text-slate-400" /></CardContent></Card>;

  const rows: [string, string | null][] = [
    ["Name", p.name], ["Father's Name", p.fatherName], ["Employee ID", p.epid], ["Department", p.departmentName],
    ["Designation", p.designation], ["Employment Status", p.employmentStatus], ["Date of Joining", dmy(p.joiningDate)],
    ["Term Expiry", dmy(p.termExpiry)], ["Wage Category", p.wageCategory], ["Payment Code", p.paymentCode],
    ["Bank Account", p.bankAccountMasked], ["Bank Name", p.bankName], ["Branch", p.bankBranch], ["IFSC", p.ifsc],
    ["UAN", p.uanNo], ["ESI No.", p.esiNo], ["Mobile No.", p.mobileNo], ["E-mail", p.email], ["Address", p.address],
  ];

  const pickPhoto = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    ev.target.value = "";
    if (!file) return;
    setPhotoMsg("");
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) { setPhotoMsg("Use a JPG, PNG or WebP photo."); return; }
    if (file.size > 2 * 1024 * 1024) { setPhotoMsg("The photo must be 2 MB or smaller."); return; }
    setPhotoBusy(true);
    try {
      const fd = new FormData();
      fd.append("photo", file);
      await api("POST", "/photo", fd);
      onPhoto(true); setPhotoKey((n) => n + 1);
    } catch (e: any) {
      if (e?.code === "SLIP_REQUIRED") { onError(e); return; }
      setPhotoMsg(e.message);
    }
    setPhotoBusy(false);
  };
  const removePhoto = async () => {
    if (!window.confirm("Remove your photo?")) return;
    setPhotoMsg(""); setPhotoBusy(true);
    try { await api("DELETE", "/photo"); onPhoto(false); }
    catch (e: any) { if (e?.code === "SLIP_REQUIRED") { onError(e); return; } setPhotoMsg(e.message); }
    setPhotoBusy(false);
  };

  const startAdd = () => { setForm(EMPTY_EDU); setEduMsg(""); setEditing("new"); };
  const startEdit = (e: Edu) => {
    setForm({ qualification: e.qualification, subject: e.subject, boardUniversity: e.boardUniversity, passingYear: e.passingYear ? String(e.passingYear) : "", marks: e.marks });
    setEduMsg(""); setEditing(e.id);
  };
  const saveEdu = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setEduMsg("");
    if (!form.qualification.trim()) { setEduMsg("Enter the qualification (e.g. High School, B.A., ITI)."); return; }
    if (form.passingYear && !/^\d{4}$/.test(form.passingYear)) { setEduMsg("Enter the year of passing as 4 digits."); return; }
    setEduBusy(true);
    try {
      const r = editing === "new" ? await api("POST", "/education", form) : await api("PUT", `/education/${editing}`, form);
      setEdu(r.education || []); setEditing(null); setForm(EMPTY_EDU);
    } catch (e: any) {
      if (e?.code === "SLIP_REQUIRED") { onError(e); return; }
      setEduMsg(e.message);
    }
    setEduBusy(false);
  };
  const delEdu = async (e: Edu) => {
    if (!window.confirm(`Delete "${e.qualification}"?`)) return;
    setEduMsg("");
    try { const r = await api("DELETE", `/education/${e.id}`); setEdu(r.education || []); }
    catch (err: any) { if (err?.code === "SLIP_REQUIRED") { onError(err); return; } setEduMsg(err.message); }
  };
  const set = (k: keyof typeof EMPTY_EDU) => (ev: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => ({ ...f, [k]: k === "passingYear" ? ev.target.value.replace(/\D/g, "").slice(0, 4) : ev.target.value }));

  return (
    <div className="space-y-4 print:hidden">
      <Card>
        <CardHeader className="pb-2"><CardTitle className="text-base">My details</CardTitle></CardHeader>
        <CardContent>
          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3">
            {rows.map(([label, v]) => <Field key={label} label={label} value={dash(v)} />)}
          </dl>
          <p className="mt-4 text-xs text-slate-500">To correct any of these details, please contact your Department or Section.</p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2"><CardTitle className="text-base">Photo</CardTitle></CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-center gap-4">
            <Avatar name={p.name} src={hasPhoto ? `${API}/photo?v=${photoKey}` : null} className="h-24 w-24 text-2xl" />
            <div className="flex flex-wrap gap-2">
              <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp" className="hidden" onChange={pickPhoto} />
              <Button size="sm" disabled={photoBusy} onClick={() => fileRef.current?.click()}>
                {photoBusy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}{hasPhoto ? "Change photo" : "Upload photo"}
              </Button>
              {hasPhoto && <Button size="sm" variant="outline" disabled={photoBusy} onClick={removePhoto}>Remove photo</Button>}
            </div>
          </div>
          <p className="text-xs text-slate-500">JPG, PNG or WebP, up to 2 MB.</p>
          {photoMsg && <Alert kind="error">{photoMsg}</Alert>}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2 flex-row items-center justify-between space-y-0">
          <CardTitle className="text-base">Education</CardTitle>
          {editing === null && <Button size="sm" variant="outline" onClick={startAdd}>Add education</Button>}
        </CardHeader>
        <CardContent className="space-y-4">
          {edu.length === 0 && editing === null && <p className="text-sm text-slate-600">No education added yet.</p>}
          {edu.length > 0 && (
            <div className="divide-y">
              {edu.map((e) => (
                <div key={e.id} className="py-2.5 flex items-start gap-3">
                  <div className="flex-1 min-w-0 text-sm">
                    <p className="font-medium text-slate-900 break-words">{e.qualification}{e.passingYear ? ` (${e.passingYear})` : ""}</p>
                    <p className="text-slate-600 break-words">{[e.subject, e.boardUniversity, e.marks && `Marks / Grade: ${e.marks}`].filter(Boolean).join(" · ") || "—"}</p>
                  </div>
                  <Button size="icon" variant="ghost" aria-label="Edit" onClick={() => startEdit(e)}><Pencil className="h-4 w-4" /></Button>
                  <Button size="icon" variant="ghost" aria-label="Delete" onClick={() => delEdu(e)}><Trash2 className="h-4 w-4 text-red-600" /></Button>
                </div>
              ))}
            </div>
          )}
          {editing !== null && (
            <form onSubmit={saveEdu} className="space-y-3 rounded-lg border bg-slate-50 p-3">
              <p className="text-sm font-medium">{editing === "new" ? "Add education" : "Edit education"}</p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5"><Label htmlFor="ed-q">Qualification *</Label>
                  <Input id="ed-q" maxLength={100} value={form.qualification} onChange={set("qualification")} placeholder="e.g. High School, Intermediate, B.A., ITI" /></div>
                <div className="space-y-1.5"><Label htmlFor="ed-s">Subject / Stream</Label>
                  <Input id="ed-s" maxLength={100} value={form.subject} onChange={set("subject")} /></div>
                <div className="space-y-1.5"><Label htmlFor="ed-b">Board / University</Label>
                  <Input id="ed-b" maxLength={150} value={form.boardUniversity} onChange={set("boardUniversity")} /></div>
                <div className="space-y-1.5"><Label htmlFor="ed-y">Year of passing</Label>
                  <Input id="ed-y" inputMode="numeric" maxLength={4} value={form.passingYear} onChange={set("passingYear")} placeholder="e.g. 2010" /></div>
                <div className="space-y-1.5"><Label htmlFor="ed-m">Marks / Grade</Label>
                  <Input id="ed-m" maxLength={20} value={form.marks} onChange={set("marks")} /></div>
              </div>
              <div className="flex gap-2">
                <Button type="submit" size="sm" disabled={eduBusy}>{eduBusy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}Save</Button>
                <Button type="button" size="sm" variant="outline" onClick={() => { setEditing(null); setEduMsg(""); }}>Cancel</Button>
              </div>
            </form>
          )}
          {eduMsg && <Alert kind="error">{eduMsg}</Alert>}
        </CardContent>
      </Card>
    </div>
  );
}

// ── Sign in ──────────────────────────────────────────────────────────────────

/** Cloudflare security check; a token is used once, so reset() after every try */
function useCaptcha() {
  const ref = useRef<HTMLDivElement>(null);
  const local = ["localhost", "127.0.0.1"].includes(window.location.hostname);
  const [token, setToken] = useState<string | null>(local ? "local" : null);
  useEffect(() => {
    if (local) return;
    const render = () => {
      if (turnstile() && ref.current && !ref.current.hasChildNodes()) {
        turnstile().render(ref.current, {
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
  const reset = () => { if (!local && turnstile() && ref.current) { turnstile().reset(ref.current); setToken(null); } };
  return { ref, token, reset };
}

function PinInput({ id, value, onChange, autoFocus }: { id: string; value: string; onChange: (v: string) => void; autoFocus?: boolean }) {
  return (
    <Input id={id} type="password" inputMode="numeric" autoComplete="off" maxLength={6} autoFocus={autoFocus}
      className="w-44 text-center text-lg tracking-[0.4em]" value={value}
      onChange={(e) => onChange(e.target.value.replace(/\D/g, "").slice(0, 6))} />
  );
}

function Remember({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex items-start gap-2 text-sm text-slate-700 cursor-pointer">
      <input type="checkbox" className="mt-0.5 h-4 w-4" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>Remember me on this device for 100 days<span className="block text-xs text-slate-500">Do not tick this on a shared or public computer.</span></span>
    </label>
  );
}

const Alert = ({ kind, children }: { kind: "error" | "info"; children: React.ReactNode }) => (
  <p role={kind === "error" ? "alert" : "status"}
    className={kind === "error"
      ? "text-sm text-red-700 bg-red-50 border border-red-200 rounded px-3 py-2"
      : "text-sm text-blue-800 bg-blue-50 border border-blue-200 rounded px-3 py-2"}>{children}</p>
);

const epidInput = (epid: string, setEpid: (v: string) => void) => (
  <div className="space-y-1.5">
    <Label htmlFor="ws-epid">Employee ID</Label>
    <Input id="ws-epid" maxLength={5} autoComplete="off" autoCapitalize="characters" value={epid}
      onChange={(e) => setEpid(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""))} placeholder="e.g. R0001" required />
  </div>
);

/** Step 1: the Employee ID alone; the server says whether the PIN or the details check comes next */
function EpidStep({ initial, notice, onNext }: { initial: string; notice: string; onNext: (epid: string, next: "pin" | "details") => void }) {
  const [epid, setEpid] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ok = /^[A-Z]\d{4}$/.test(epid);

  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setError(""); setBusy(true);
    try {
      const r = await api("POST", "/start", { epid });
      onNext(epid, r.next === "pin" ? "pin" : "details");
    } catch (e: any) {
      setError(e.message);
    }
    setBusy(false);
  };

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-lg">View your pay slip</CardTitle>
        <p className="text-sm text-slate-600">For Revolving Funds or Other Similar Funds staff. Enter your Employee ID to begin.</p>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} className="space-y-4 max-w-sm">
          {notice && <Alert kind="info">{notice}</Alert>}
          {epidInput(epid, setEpid)}
          {error && <Alert kind="error">{error}</Alert>}
          <Button type="submit" className="h-10 w-full sm:w-auto" disabled={busy || !ok}>
            {busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Continue
          </Button>
          <p className="text-xs text-slate-500">If you have set a PIN you will be asked for it next. The first time, you will confirm your details and set a PIN.</p>
        </form>
      </CardContent>
    </Card>
  );
}

/** Step 2 (a PIN is set): the 6-digit PIN for the chosen Employee ID */
function PinLogin({ epid, notice, onDone, onChangeId, onForgot }: {
  epid: string; notice: string; onDone: (step: string | null) => void; onChangeId: () => void; onForgot: () => void;
}) {
  const [pin, setPin] = useState("");
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const captcha = useCaptcha();
  const ok = pin.length === 6 && !!captcha.token;

  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setError(""); setBusy(true);
    try {
      const r = await api("POST", "/login", { epid, pin, remember, turnstileToken: captcha.token });
      onDone(r.step || null);
    } catch (e: any) {
      setError(e.message); setPin(""); captcha.reset();
    }
    setBusy(false);
  };

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-lg">Enter your PIN</CardTitle>
        <p className="text-sm text-slate-600">
          Employee ID <span className="font-mono font-medium">{epid}</span>{" "}
          <button type="button" className="text-blue-700 underline text-xs" onClick={onChangeId}>Not you? Change</button>
        </p>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} className="space-y-4 max-w-sm">
          {notice && <Alert kind="info">{notice}</Alert>}
          <div className="space-y-1.5">
            <Label htmlFor="ws-pin">6-digit PIN</Label>
            <PinInput id="ws-pin" value={pin} onChange={setPin} autoFocus />
          </div>
          <Remember checked={remember} onChange={setRemember} />
          <div ref={captcha.ref} />
          {error && <Alert kind="error">{error}</Alert>}
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center">
            <Button type="button" variant="outline" className="h-10 w-full sm:w-auto" onClick={onChangeId} disabled={busy}>
              <ArrowLeft className="h-4 w-4 mr-1" /> Back
            </Button>
            <Button type="submit" className="h-10 w-full sm:w-auto" disabled={busy || !ok}>
              {busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Sign in
            </Button>
          </div>
          <div className="border-t pt-3 text-sm text-slate-600">
            Forgot your PIN?{" "}
            <button type="button" className="text-blue-700 underline" onClick={onForgot}>Get a new PIN</button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

/** Employee ID + date of joining or bank account: first PIN, or a new PIN by e-mail */
function Identify({ initialEpid, mode, onEpid, onSetPin, onBack }: {
  initialEpid: string; mode: "first" | "forgot"; onEpid: (epid: string) => void; onSetPin: () => void; onBack: (msg?: string) => void;
}) {
  const [epid, setEpidState] = useState(initialEpid);
  const setEpid = (v: string) => { setEpidState(v); onEpid(v); };
  const [joiningDate, setJoiningDate] = useState("");
  const [useAccount, setUseAccount] = useState(false);
  const [bankAccount, setBankAccount] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [hasPin, setHasPin] = useState(false);
  const captcha = useCaptcha();

  const epidOk = /^[A-Z]\d{4}$/.test(epid);
  const detailOk = useAccount ? bankAccount.length >= 6 : !!joiningDate;

  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setError(""); setBusy(true);
    try {
      const r = await api("POST", "/identify", { epid, turnstileToken: captcha.token, ...(useAccount ? { bankAccount } : { joiningDate }) });
      if (r.step === "set-pin") onSetPin();
      else setHasPin(true);
    } catch (e: any) {
      setError(e.message); captcha.reset();
    }
    setBusy(false);
  };
  const sendPin = async () => {
    setError(""); setBusy(true);
    try {
      const r = await api("POST", "/forgot-pin");
      onBack(`A new PIN has been sent to ${r.sentTo}. Sign in with it; you will then choose your own PIN.`);
    } catch (e: any) {
      if (e?.code === "SLIP_REQUIRED") { setHasPin(false); captcha.reset(); }
      setError(e.message);
    }
    setBusy(false);
  };

  if (hasPin) {
    return (
      <Card>
        <CardHeader className="pb-2"><CardTitle className="text-lg flex items-center gap-2"><KeyRound className="h-5 w-5 text-blue-600" />You already have a PIN</CardTitle></CardHeader>
        <CardContent className="space-y-4 max-w-md">
          <p className="text-sm text-slate-600">Sign in with your Employee ID and PIN. If you have forgotten it, we can e-mail a new PIN to your e-mail address on record.</p>
          {error && <Alert kind="error">{error}</Alert>}
          <div className="flex flex-wrap gap-3">
            <Button onClick={sendPin} disabled={busy}>{busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} E-mail me a new PIN</Button>
            <Button variant="outline" onClick={() => onBack()}>Back to sign in</Button>
          </div>
          <p className="text-xs text-slate-500">No e-mail on record? Ask your Section to reset your PIN; you can then set a new one here.</p>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-lg">{mode === "forgot" ? "Forgot your PIN" : "First time here? Set up your PIN"}</CardTitle>
        <p className="text-sm text-slate-600">{mode === "forgot"
          ? "Confirm who you are with your date of joining or bank account number. A new PIN will then be e-mailed to you."
          : "No PIN is set for this Employee ID yet. Confirm who you are with your date of joining or bank account number, then choose your PIN."}</p>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} className="space-y-4 max-w-sm">
          {epidInput(epid, setEpid)}
          {!useAccount ? (
            <div className="space-y-1.5">
              <Label htmlFor="ws-doj">Date of joining</Label>
              <Input id="ws-doj" type="date" value={joiningDate} max={today()} onChange={(e) => setJoiningDate(e.target.value)} required />
              <button type="button" className="text-xs text-blue-700 underline" onClick={() => setUseAccount(true)}>
                Use my bank account number instead
              </button>
            </div>
          ) : (
            <div className="space-y-1.5">
              <Label htmlFor="ws-acct">Bank account number</Label>
              <Input id="ws-acct" inputMode="numeric" maxLength={25} autoComplete="off" value={bankAccount}
                onChange={(e) => setBankAccount(e.target.value.replace(/\D/g, ""))} placeholder="Digits only" required />
              <p className="text-xs text-slate-500">The salary account number on record, in full.</p>
              <button type="button" className="text-xs text-blue-700 underline" onClick={() => setUseAccount(false)}>
                Use date of joining instead
              </button>
            </div>
          )}
          <div ref={captcha.ref} />
          {error && <Alert kind="error">{error}</Alert>}
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" disabled={busy || !captcha.token || !epidOk || !detailOk}>
              {busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Continue
            </Button>
            <button type="button" className="text-sm text-slate-600 underline" onClick={() => onBack()}>Back to sign in</button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

/** Choose a 6-digit PIN (first time, or after signing in with an e-mailed PIN) */
function SetPin({ onDone, onRestart }: { onDone: () => void; onRestart: () => void }) {
  const [pin, setPin] = useState("");
  const [confirm, setConfirm] = useState("");
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setError(""); setBusy(true);
    try {
      await api("POST", "/set-pin", { pin, confirm, remember });
      onDone();
    } catch (e: any) {
      if (e?.code === "SLIP_REQUIRED") { onRestart(); return; }
      setError(e.message);
    }
    setBusy(false);
  };

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-lg flex items-center gap-2"><KeyRound className="h-5 w-5 text-blue-600" />Set your PIN</CardTitle>
        <p className="text-sm text-slate-600">Choose a 6-digit PIN. From now on you sign in with your Employee ID and this PIN, so that nobody else can see your pay slip. Do not share it.</p>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} className="space-y-4 max-w-sm">
          <div className="space-y-1.5">
            <Label htmlFor="ws-newpin">New PIN</Label>
            <PinInput id="ws-newpin" value={pin} onChange={setPin} autoFocus />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ws-newpin2">Enter the PIN again</Label>
            <PinInput id="ws-newpin2" value={confirm} onChange={setConfirm} />
            <p className="text-xs text-slate-500">Avoid easy PINs such as 123456 or 111111.</p>
          </div>
          <Remember checked={remember} onChange={setRemember} />
          {error && <Alert kind="error">{error}</Alert>}
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" disabled={busy || pin.length !== 6 || confirm.length !== 6}>
              {busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Save PIN
            </Button>
            <button type="button" className="text-sm text-slate-600 underline" onClick={onRestart}>Cancel</button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

// ── One slip ─────────────────────────────────────────────────────────────────

const MON3 = ["", "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const amt = (n: number | null | undefined) =>
  (Number.isFinite(Number(n)) ? Number(n) : 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dmy = (iso: string | null | undefined) => (iso ? String(iso).slice(0, 10).split("-").reverse().join("-") : "");
const dash = (v: unknown) => (v === null || v === undefined || String(v).trim() === "" ? "—" : String(v));

function Field({ label, value, mono }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-[10.5px] font-medium uppercase tracking-[0.08em] text-slate-500">{label}</dt>
      <dd className={`mt-0.5 text-[13.5px] font-semibold text-slate-900 break-words ${mono ? "tabular-nums" : ""}`}>{value}</dd>
    </div>
  );
}

function AmountTable({ title, rows, totalLabel, total, accent }: {
  title: string; rows: [string, number][]; totalLabel: string; total: number; accent: "blue" | "rose";
}) {
  const bar = accent === "blue" ? "bg-blue-600" : "bg-rose-500";
  return (
    <div className="ws-keep overflow-hidden rounded-xl border border-slate-200 bg-white">
      <div className="flex items-center gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2.5">
        <span className={`h-3.5 w-1 rounded-full ${bar}`} />
        <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-slate-600">{title}</span>
        <span className="ml-auto text-[11px] font-medium uppercase tracking-[0.1em] text-slate-400">Amount (₹)</span>
      </div>
      <table className="w-full text-[13.5px]">
        <tbody>
          {rows.map(([label, value]) => (
            <tr key={label} className="border-b border-slate-100 last:border-0">
              <td className="px-4 py-2.5 text-slate-700">{label}</td>
              <td className="px-4 py-2.5 text-right tabular-nums text-slate-900">{amt(value)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="border-t border-slate-200 bg-slate-50">
            <td className="px-4 py-2.5 font-semibold text-slate-900">{totalLabel}</td>
            <td className="px-4 py-2.5 text-right font-semibold tabular-nums text-slate-900">{amt(total)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

function SlipDocument({ slip }: { slip: Slip }) {
  const section = (slip.sectionLabel || "Accounts Section").trim();
  const monthName = `${MONTHS[slip.month]} ${slip.year}`;
  const lastDay = new Date(slip.year, slip.month, 0).getDate();
  const mm = String(slip.month).padStart(2, "0");
  const fmtDays = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
  const periods = slip.periods?.length ? slip.periods : [{ from: `01-${mm}-${slip.year}`, to: `${lastDay}-${mm}-${slip.year}`, days: slip.days }];
  const days = Number.isInteger(slip.days) ? String(slip.days) : slip.days.toFixed(1);
  const rate = Math.round((slip.basic + slip.vda) * 100) / 100;
  const head = [slip.headName, slip.paymentCode ? `(${slip.paymentCode})` : ""].filter(Boolean).join(" ");
  const account = slip.bankAccount ?? slip.bankAccountMasked;

  return (
    <article id="wage-slip-print" className="ws-doc overflow-hidden rounded-2xl border border-slate-200 bg-white text-slate-900 shadow-[0_1px_2px_rgba(15,23,42,0.06),0_12px_32px_-12px_rgba(15,23,42,0.18)]">
      {/* Letterhead */}
      <header className="relative bg-gradient-to-br from-[#0f2a5f] via-[#1e3a8a] to-[#1d4ed8] px-5 py-5 text-white sm:px-8">
        <div className="pointer-events-none absolute inset-0 opacity-[0.08] [background-image:radial-gradient(circle_at_85%_-20%,#fff_0,transparent_45%)]" />
        <div className="relative flex flex-wrap items-center gap-4">
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-white/95 p-1.5 shadow-sm">
            <img src="/logo_favicon/favicon-32x32.png" onError={retryImage} alt="" className="h-full w-full object-contain" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-[17px] font-bold leading-tight tracking-wide sm:text-lg">Aligarh Muslim University</p>
            <p className="text-[12.5px] text-blue-100">Finance &amp; Accounts Department, Aligarh</p>
            <p className="text-[12.5px] font-semibold text-white">({section})</p>
          </div>
          <div className="text-right">
            <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-blue-200">Pay Slip</p>
            <p className="text-lg font-bold leading-tight">{monthName}</p>
          </div>
        </div>
      </header>

      <div className="space-y-5 px-5 py-6 sm:px-8">
        {/* Employee + net pay */}
        <section className="flex flex-wrap items-start gap-4">
          <div className="min-w-[220px] flex-1">
            <h2 className="text-xl font-bold tracking-tight text-slate-900">{slip.name}</h2>
            <p className="mt-0.5 text-[13.5px] text-slate-600">{slip.designation}</p>
            <p className="text-[13.5px] text-slate-600">{slip.departmentName}</p>
          </div>
          <div className="ws-keep rounded-xl border border-emerald-200 bg-emerald-50 px-5 py-3 text-right">
            <p className="text-[10.5px] font-semibold uppercase tracking-[0.12em] text-emerald-700">Net Pay</p>
            <p className="text-2xl font-bold tabular-nums text-emerald-700">₹{amt(slip.net)}</p>
          </div>
        </section>

        {/* Employee details */}
        <dl className="ws-keep grid grid-cols-2 gap-x-6 gap-y-4 rounded-xl border border-slate-200 bg-slate-50 p-4 sm:grid-cols-4 sm:p-5">
          <Field label="Employee ID" value={slip.epid} />
          <div className="col-span-2">
            <Field label="Pay Period" value={
              <span className="block space-y-0.5 tabular-nums">
                {periods.map((p, i) => <span key={i} className="block">{p.from} to {p.to} ({fmtDays(p.days)} days)</span>)}
                {periods.length > 1 && <span className="block text-[12.5px] font-medium text-slate-600">Total: {days} days</span>}
              </span>
            } />
          </div>
          {Number(slip.monthlyFixed) > 0
            ? <Field label="Monthly Rate" value={`₹${amt(slip.monthlyFixed)}`} mono />
            : <Field label="Rate per Day" value={`₹${amt(rate)}`} mono />}
          <Field label="PAN" value={dash(slip.panNumber)} />
          <Field label="UAN" value={dash(slip.uanNo)} mono />
          <Field label="ESI No." value={dash(slip.esiNo)} mono />
        </dl>

        {/* Earnings and deductions */}
        <section className="grid gap-4 sm:grid-cols-2 print:grid-cols-2">
          <AmountTable title="Earnings" accent="blue" totalLabel="Gross Earnings" total={slip.gross}
            rows={Number(slip.monthlyFixed) > 0
              ? [[`Fixed Wages (₹${amt(slip.monthlyFixed)} p.m., ${days} of ${slip.daysInMonth || lastDay} days)`, slip.gross]]
              : [[`Basic Wages (₹${amt(slip.basic)} × ${days} days)`, slip.basic * slip.days], [`VDA (₹${amt(slip.vda)} × ${days} days)`, slip.vda * slip.days]]} />
          <AmountTable title="Deductions" accent="rose" totalLabel="Total Deductions" total={slip.totalDeductions}
            rows={[["EPF (Employee)", slip.epf], ["ESI (Employee)", slip.esi], ["MAS", slip.mas],
              ...(Number(slip.revStamp) > 0 ? [["Revenue Stamp", Number(slip.revStamp)] as [string, number]] : []),
              ...(Number(slip.otherDed) > 0 ? [[`Other Deduction${slip.otherDedNote ? ` (${slip.otherDedNote})` : ""}`, Number(slip.otherDed)] as [string, number]] : [])]} />
        </section>

        {/* Net pay */}
        <section className="ws-keep relative overflow-hidden rounded-xl border border-emerald-200 bg-emerald-50">
          <span className="absolute inset-y-0 left-0 w-1.5 bg-emerald-600" />
          <div className="flex flex-wrap items-center gap-x-6 gap-y-1 py-4 pl-6 pr-5">
            <div className="flex-1 min-w-[200px]">
              <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-emerald-700">Net Pay (Gross − Deductions)</p>
              <p className="mt-0.5 text-[13px] text-slate-600">{amountInWords(slip.net)}</p>
            </div>
            <p className="text-2xl font-bold tabular-nums text-emerald-700">₹{amt(slip.net)}</p>
          </div>
        </section>

        {/* Payment details */}
        <section className="ws-keep rounded-xl border border-slate-200">
          <div className="border-b border-slate-200 bg-slate-50 px-4 py-2.5">
            <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-slate-600">Payment Details</span>
          </div>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-4 p-4 sm:grid-cols-4 sm:p-5">
            <Field label="Bank" value={dash(slip.bankName)} />
            <Field label="Branch" value={dash(slip.bankBranch)} />
            <Field label="Account No." value={dash(account)} mono />
            <Field label="IFSC" value={dash(slip.ifsc)} mono />
            <Field label="Payment Head" value={dash(head)} />
            <Field label="Cheque No." value={dash(slip.chequeNo)} mono />
            <Field label="Cheque Date" value={dash(dmy(slip.chequeDate))} mono />
            <Field label="Passed On" value={dash(dmy(slip.passedOn))} mono />
            <Field label="Page No." value={dash(slip.pageNo)} mono />
          </dl>
        </section>

        <p className="text-[12.5px] text-slate-600">
          <span className="font-medium text-slate-700">Employer contribution</span> (paid by the fund, not deducted from wages):
          EPF ₹{amt(slip.erEpf)} · ESI ₹{amt(slip.erEsi)}
        </p>
      </div>

      {/* Footer */}
      <footer className="flex flex-wrap items-end gap-x-6 gap-y-2 border-t border-slate-200 bg-slate-50 px-5 py-4 text-[12px] text-slate-600 sm:px-8">
        <div className="flex-1 min-w-[220px] space-y-0.5">
          <p>Authorised for issue by the <span className="font-semibold text-slate-800">{section}</span>.</p>
          <p>Any error must be brought to the notice of the {section}.</p>
        </div>
        <p className="text-[11px] text-slate-500">Computer generated pay slip; no signature required. Generated on {slip.generatedAt}.</p>
      </footer>
    </article>
  );
}

function SlipView({ lineId, onBack, onError }: { lineId: number; onBack: () => void; onError: (e: any) => void }) {
  const [slip, setSlip] = useState<Slip | null>(null);
  useEffect(() => {
    api("GET", `/slip/${lineId}`).then(setSlip).catch((e) => { onError(e); onBack(); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lineId]);

  if (!slip) return <Card><CardContent className="py-10 text-center"><Loader2 className="h-5 w-5 animate-spin inline text-slate-400" /></CardContent></Card>;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 print:hidden">
        <Button variant="ghost" size="sm" onClick={onBack}><ArrowLeft className="h-4 w-4 mr-1" /> All months</Button>
        <div className="ml-auto flex gap-2">
          <Button variant="outline" size="sm" onClick={() => window.print()}><Printer className="h-4 w-4 mr-1" /> Print</Button>
          <Button size="sm" onClick={() => window.open(`${API}/slip/${lineId}/pdf?download=1`, "_blank", "noopener")}>
            <Download className="h-4 w-4 mr-1" /> Download PDF
          </Button>
        </div>
      </div>
      <SlipDocument slip={slip} />
    </div>
  );
}
