import { useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { LAST_PAYMENT_MESSAGE, issueMessage, dmyShort, type RetirementIssue } from "@shared/retirementCheck";
import { Loader2, AlertTriangle, CalendarPlus, Scissors, LocateFixed, UserMinus, CheckCircle2 } from "lucide-react";

export interface RetirementPending {
  employee: any;
  serial: number;               // S.No. in the attendance report being created
  retireDate: string;           // YYYY-MM-DD
  issue: RetirementIssue | null;
  needsConfirm: boolean;        // last payment, not yet confirmed
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: RetirementPending[];
  departmentId?: number;
  onEmployeeUpdated: () => Promise<void>;
  onTrim: (employeeId: number) => void;
  onConfirm: (employeeId: number) => void;
  onUntick: (employeeId: number) => void;
  onLocate: (employeeId: number) => void;
}

const uploadFile = async (file: File): Promise<string> => {
  const fd = new FormData();
  fd.append("file", file);
  const res = await fetch("/api/upload", { method: "POST", body: fd });
  if (!res.ok) throw new Error("File upload failed");
  const json = await res.json();
  return json.imageUrl;
};

export function RetirementCheckDialog({ open, onOpenChange, items, departmentId, onEmployeeUpdated, onTrim, onConfirm, onUntick, onLocate }: Props) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <AlertTriangle className="h-5 w-5 text-red-600" />
            Retirement Check — {items.length} employee{items.length === 1 ? "" : "s"}
          </DialogTitle>
          <DialogDescription>
            These employees retire in or before the attendance period. Settle each one to send the report.
          </DialogDescription>
        </DialogHeader>

        {items.length === 0 ? (
          <div className="py-8 text-center text-green-700 font-medium">All employees are in order. ✓</div>
        ) : (
          <div className="space-y-3">
            {items.map((item) => (
              <RetirementCard
                key={item.employee.id}
                item={item}
                departmentId={departmentId}
                onEmployeeUpdated={onEmployeeUpdated}
                onTrim={onTrim}
                onConfirm={onConfirm}
                onUntick={onUntick}
                onLocate={(id) => { onOpenChange(false); onLocate(id); }}
              />
            ))}
          </div>
        )}
        <div className="flex justify-end pt-2">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Close</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function RetirementCard({ item, departmentId, onEmployeeUpdated, onTrim, onConfirm, onUntick, onLocate }: {
  item: RetirementPending;
  departmentId?: number;
  onEmployeeUpdated: () => Promise<void>;
  onTrim: (id: number) => void;
  onConfirm: (id: number) => void;
  onUntick: (id: number) => void;
  onLocate: (id: number) => void;
}) {
  const emp = item.employee;
  const issue = item.issue;
  const [termMode, setTermMode] = useState(false);
  const [termExpiry, setTermExpiry] = useState("");
  const [extensionFile, setExtensionFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const saveTerm = async () => {
    setError("");
    if (!departmentId) { setError("Department not found."); return; }
    if (!termExpiry) { setError("Please enter the new Term Expiry date."); return; }
    setSaving(true);
    try {
      const updates: Record<string, any> = { termExpiry };
      if (extensionFile) updates.termExtensionUrl = await uploadFile(extensionFile);
      const res = await fetch(`/api/departments/${departmentId}/employees/${emp.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(updates),
      });
      if (!res.ok) {
        const text = await res.text();
        let msg = text;
        try { const j = JSON.parse(text); msg = j.details || j.message || text; } catch { /* plain text */ }
        throw new Error(msg || `Error ${res.status}`);
      }
      await onEmployeeUpdated();
      setTermMode(false);
    } catch (e: any) {
      setError(e?.message || "Could not save.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rounded-lg border border-red-200 bg-red-50/40 p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-start gap-3">
          <div className="min-w-[2.25rem] h-9 rounded-md bg-red-600 text-white flex items-center justify-center font-bold"
            title="S.No. in this attendance report">
            {item.serial}
          </div>
          <div>
            <div className="font-semibold">{emp.name} <span className="text-muted-foreground font-normal">· EPID {emp.epid || "-"}</span></div>
            <div className="text-xs text-muted-foreground">{emp.designation} · {emp.employmentStatus}</div>
            <div className="text-xs mt-1">Retirement date: <span className="font-semibold">{dmyShort(item.retireDate)}</span></div>
          </div>
        </div>
        <Button type="button" size="sm" variant="ghost" className="h-8 text-xs" onClick={() => onLocate(emp.id)}>
          <LocateFixed className="h-3.5 w-3.5 mr-1" />Show in report
        </Button>
      </div>

      <div className="mt-2 space-y-1 text-sm">
        {issue && <div className="text-red-800">{issueMessage(issue, dmyShort)}</div>}
        {item.needsConfirm && <div className="text-amber-900">{LAST_PAYMENT_MESSAGE}</div>}
      </div>

      <div className="flex flex-wrap gap-2 mt-3">
        {issue?.kind === "after_retirement" && issue.canTrim && (
          <Button type="button" size="sm" variant="outline" className="h-8 text-xs"
            title={`Set the To Date to ${dmyShort(item.retireDate)}`} onClick={() => onTrim(emp.id)}>
            <Scissors className="h-3.5 w-3.5 mr-1" />Cut to retirement date
          </Button>
        )}
        {issue?.kind === "reemployed_term" && (
          <Button type="button" size="sm" variant={termMode ? "default" : "outline"} className="h-8 text-xs"
            onClick={() => { setError(""); setTermMode(!termMode); }}>
            <CalendarPlus className="h-3.5 w-3.5 mr-1" />Update Term
          </Button>
        )}
        {item.needsConfirm && !issue && (
          <Button type="button" size="sm" className="h-8 text-xs bg-green-600 hover:bg-green-700" onClick={() => onConfirm(emp.id)}>
            <CheckCircle2 className="h-3.5 w-3.5 mr-1" />Yes, the report will be sent before the 20th
          </Button>
        )}
        <Button type="button" size="sm" variant="ghost" className="h-8 text-xs text-red-700" onClick={() => onUntick(emp.id)}>
          <UserMinus className="h-3.5 w-3.5 mr-1" />Untick employee
        </Button>
      </div>
      {item.needsConfirm && issue && (
        <div className="mt-2 text-xs text-muted-foreground">Settle the dates above first, then confirm the Dues / No Dues report.</div>
      )}

      {termMode && (
        <div className="mt-3 rounded-md border bg-white p-3 grid gap-3 sm:grid-cols-2">
          <div>
            <Label className="text-xs">New Term Expiry Date</Label>
            <Input type="date" className="h-9" value={termExpiry} onChange={(e) => setTermExpiry(e.target.value)} />
          </div>
          <div>
            <Label className="text-xs">Term extension letter <span className="text-muted-foreground">(optional)</span></Label>
            <Input type="file" accept="image/*,application/pdf" className="h-9 text-xs"
              onChange={(e) => setExtensionFile(e.target.files?.[0] || null)} />
          </div>
          <div className="sm:col-span-2 flex justify-end">
            <Button type="button" size="sm" onClick={saveTerm} disabled={saving}>
              {saving && <Loader2 className="h-4 w-4 mr-1 animate-spin" />}Save to employee record
            </Button>
          </div>
        </div>
      )}

      {error && <div className="mt-2 text-xs text-red-700">{error}</div>}
    </div>
  );
}
