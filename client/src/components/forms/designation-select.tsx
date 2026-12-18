// Designation picker for the employee forms: the built-in list plus designations added in the app.
// A section admin (Accounts / Bill / Students) or the Super Admin sees "Add new designation";
// the server refuses a name that is already in the list (ignoring case, spaces and punctuation).
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Loader2, Plus } from "lucide-react";
import { SearchableSelect, type ComboboxOption } from "@/components/ui/searchable-select";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { designationKey, normDesignation, DESIGNATION_MAX } from "@shared/designations";
import builtIn from "@/lib/designations.json";

export const DESIGNATIONS_URL = "/api/designations";
type DesignationsResp = { list: string[]; canAdd: boolean };

/** The full list (built-in until the server answers) and whether this login may add one */
export function useDesignations(): DesignationsResp {
  const { data } = useQuery<DesignationsResp>({ queryKey: [DESIGNATIONS_URL], staleTime: 60_000 });
  return { list: data?.list ?? (builtIn as string[]), canAdd: !!data?.canAdd };
}

export function errText(e: any, fallback: string) {
  let msg = String(e?.message || fallback);
  const m = msg.match(/\{.*\}/s);
  if (m) { try { msg = JSON.parse(m[0]).message || msg; } catch { /* keep */ } }
  return msg;
}

export function AddDesignationDialog({ initial = "", onClose, onAdded }: { initial?: string; onClose: () => void; onAdded?: (name: string) => void }) {
  const { toast } = useToast();
  const { list } = useDesignations();
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const key = designationKey(name);
  const existing = key ? list.find((d) => designationKey(d) === key) : undefined;
  const save = async () => {
    setBusy(true);
    try {
      const r = await (await apiRequest("POST", "/api/admin/designations", { name })).json();
      await queryClient.invalidateQueries({ queryKey: [DESIGNATIONS_URL] });
      queryClient.invalidateQueries({ queryKey: ["/api/admin/designations"] });
      toast({ title: "Designation added", description: r.name });
      onAdded?.(r.name);
      onClose();
    } catch (e: any) {
      toast({ title: "Not added", description: errText(e, "Not added"), variant: "destructive" });
    }
    setBusy(false);
  };
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-sm">
        <DialogHeader><DialogTitle>Add new designation</DialogTitle></DialogHeader>
        <div className="space-y-3 text-sm">
          <div>
            <label className="block mb-1">Designation</label>
            <Input value={name} maxLength={DESIGNATION_MAX} className="uppercase" autoFocus
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && key && !existing && !busy) { e.preventDefault(); save(); } }} />
            {name.trim() && <p className="text-xs text-slate-500 mt-1">Saved as: {normDesignation(name)}</p>}
            {existing && <p className="text-xs text-red-600 mt-1" data-testid="designation-duplicate">Already in the list as "{existing}". Choose it from the list instead.</p>}
          </div>
          <div className="flex justify-end gap-2">
            {existing && onAdded && <Button type="button" variant="outline" onClick={() => { onAdded(existing); onClose(); }}>Use "{existing}"</Button>}
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="button" disabled={busy || !key || !!existing} onClick={save}>{busy && <Loader2 className="h-4 w-4 mr-2 animate-spin" />} Add</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function DesignationSelect({ value, onValueChange, className, disabled }: {
  value?: string; onValueChange: (v: string) => void; className?: string; disabled?: boolean;
}) {
  const { list, canAdd } = useDesignations();
  const [adding, setAdding] = useState(false);
  const options: ComboboxOption[] = useMemo(() => {
    const opts = list.map((d) => ({ value: d, label: d }));
    // keep an employee's current designation selectable even if it is not in the list
    if (value && !list.includes(value)) opts.unshift({ value, label: value });
    return opts;
  }, [list, value]);
  return (
    <div>
      <SearchableSelect options={options} value={value} onValueChange={onValueChange}
        placeholder="Select designation..." searchPlaceholder="Search designation..." emptyMessage="No designation found."
        className={className} disabled={disabled} />
      {canAdd && !disabled && (
        <button type="button" className="mt-1 inline-flex items-center gap-1 text-xs text-blue-600 hover:underline dark:text-blue-400"
          onClick={() => setAdding(true)} data-testid="add-designation">
          <Plus className="h-3 w-3" /> Add new designation
        </button>
      )}
      {adding && <AddDesignationDialog onClose={() => setAdding(false)} onAdded={onValueChange} />}
    </div>
  );
}

type AddedRow = { id: number; name: string; createdBy: string | null; createdAt: string; employees: number };

/** Payroll → Settings → Designations: the designations added in the app (the built-in list stays as it is) */
export function DesignationsTab() {
  const { toast } = useToast();
  const { data } = useQuery<{ added: AddedRow[]; builtInCount: number; canAdd: boolean }>({ queryKey: ["/api/admin/designations"] });
  const [adding, setAdding] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const remove = async (r: AddedRow) => {
    if (!window.confirm(`Remove the designation "${r.name}"?`)) return;
    setBusyId(r.id);
    try {
      await apiRequest("DELETE", `/api/admin/designations/${r.id}`);
      await queryClient.invalidateQueries({ queryKey: ["/api/admin/designations"] });
      queryClient.invalidateQueries({ queryKey: [DESIGNATIONS_URL] });
      toast({ title: "Designation removed", description: r.name });
    } catch (e: any) {
      toast({ title: "Not removed", description: errText(e, "Not removed"), variant: "destructive" });
    }
    setBusyId(null);
  };
  const rows = data?.added ?? [];
  return (
    <div className="space-y-3 text-sm">
      <div className="flex items-center gap-2">
        <p className="text-slate-500 text-xs">
          {data ? `${data.builtInCount} designations are built in. ` : ""}Designations added here show in every employee form.
          The same name (ignoring case, spaces and dots) cannot be added twice.
        </p>
        {data?.canAdd && <Button type="button" size="sm" className="ml-auto" onClick={() => setAdding(true)}><Plus className="h-4 w-4 mr-1" /> Add designation</Button>}
      </div>
      <div className="border rounded-md divide-y">
        {rows.length === 0 && <p className="p-3 text-center text-slate-500">No designation added yet.</p>}
        {rows.map((r) => (
          <div key={r.id} className="flex items-center gap-3 p-2">
            <span className="font-medium">{r.name}</span>
            <span className="text-xs text-slate-500">{r.employees} employee(s){r.createdBy ? ` · added by ${r.createdBy}` : ""}</span>
            {data?.canAdd && (
              <Button type="button" size="sm" variant="outline" className="ml-auto" disabled={busyId === r.id || r.employees > 0}
                title={r.employees > 0 ? "Employees have this designation" : "Remove"} onClick={() => remove(r)}>Remove</Button>
            )}
          </div>
        ))}
      </div>
      {adding && <AddDesignationDialog onClose={() => setAdding(false)} />}
    </div>
  );
}
