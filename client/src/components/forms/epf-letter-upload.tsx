// Head of Department's letter recommending EPF for a wage / fund employee (letter EPID).
// The department uploads it once (EPF switch on or off); after that only the Accounts
// Section (admin) can replace or remove it. The picture is compressed before upload
// and opens large on click.
import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Upload, Trash2, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { compressImageToWebP, isImageFile } from "@/lib/image-utils";
import { apiRequest, queryClient } from "@/lib/queryClient";

/** Compress a chosen picture of the letter (large enough to read the text) */
async function compressLetter(file: File): Promise<Blob> {
  const r = await compressImageToWebP(file, 1600, 0.75);
  return r.blob;
}

/** Upload the letter for an employee that already exists */
export async function uploadEpfLetter(employeeId: number, blob: Blob): Promise<{ epfLetterUrl: string; epfLetterAt: string }> {
  const fd = new FormData();
  fd.append("file", new File([blob], `epf-letter-${employeeId}.webp`, { type: blob.type || "image/webp" }));
  const res = await apiRequest("POST", `/api/employees/${employeeId}/epf-letter`, fd, false);
  return res.json();
}

function refreshLists() {
  queryClient.invalidateQueries({
    predicate: (q) => typeof q.queryKey[0] === "string" && /\/employees/.test(q.queryKey[0] as string),
  });
}

export function EpfLetterUpload({ employeeId, url, uploadedAt, isAdmin, pending, onPendingChange, disabled }: {
  /** Existing employee: the letter is uploaded at once. Absent (new employee): kept in `pending`, uploaded after saving. */
  employeeId?: number | null;
  url?: string | null;
  uploadedAt?: string | Date | null;
  /** Accounts Section / admin: may replace or remove an uploaded letter */
  isAdmin?: boolean;
  pending?: Blob | null;
  onPendingChange?: (b: Blob | null) => void;
  disabled?: boolean;
}) {
  const [cur, setCur] = useState<{ url: string | null; at: string | Date | null }>({ url: url ?? null, at: uploadedAt ?? null });
  useEffect(() => { setCur({ url: url ?? null, at: uploadedAt ?? null }); }, [url, uploadedAt]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const pendingUrl = useObjectUrl(pending ?? null);
  const shown = cur.url ?? pendingUrl;
  const locked = !!cur.url && !isAdmin; // department: once uploaded, no more changes
  const canPick = !disabled && !busy && !locked;

  const pick = async (file: File | undefined) => {
    if (inputRef.current) inputRef.current.value = "";
    if (!file) return;
    if (!isImageFile(file)) { setError("Only image files are allowed"); return; }
    setError(null);
    setBusy(true);
    try {
      const blob = await compressLetter(file);
      if (employeeId) {
        const r = await uploadEpfLetter(employeeId, blob);
        setCur({ url: r.epfLetterUrl, at: r.epfLetterAt });
        refreshLists();
      } else {
        onPendingChange?.(blob);
      }
    } catch (e: any) {
      setError(String(e?.message || "Could not upload the letter").replace(/^\d+:\s*/, ""));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!employeeId) { onPendingChange?.(null); return; }
    if (!window.confirm("Remove the uploaded EPF letter? The department can then upload it again.")) return;
    setBusy(true);
    try {
      await apiRequest("DELETE", `/api/employees/${employeeId}/epf-letter`);
      setCur({ url: null, at: null });
      refreshLists();
    } catch (e: any) {
      setError(String(e?.message || "Could not remove the letter").replace(/^\d+:\s*/, ""));
    } finally {
      setBusy(false);
    }
  };

  const atText = cur.at ? new Date(cur.at).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "";

  return (
    <div className="space-y-2 rounded-md border border-dashed border-slate-300 dark:border-slate-600 p-3" data-testid="epf-letter-block">
      <p className="text-sm font-medium text-slate-700 dark:text-slate-200">EPF recommendation letter of the Head of Department</p>
      {shown ? (
        <div className="flex items-start gap-3">
          <button type="button" onClick={() => setOpen(true)} title="Click to view large"
            className="shrink-0 rounded border bg-white overflow-hidden hover:ring-2 hover:ring-primary">
            <img src={shown} alt="EPF letter" className="h-24 w-20 object-cover" />
          </button>
          <div className="text-xs space-y-1">
            {cur.url ? (
              <p className="flex items-center gap-1 text-green-600 dark:text-green-400 font-medium">
                <CheckCircle2 className="h-4 w-4" /> Uploaded{atText ? ` on ${atText}` : ""}
              </p>
            ) : (
              <p className="text-amber-600 dark:text-amber-400">Will be uploaded when the employee is saved.</p>
            )}
            {locked && <p className="text-slate-500">Already sent. Only the Accounts Section can change it.</p>}
            {isAdmin && cur.url && <p className="text-slate-500">Check the letter, then switch EPF on above.</p>}
          </div>
        </div>
      ) : (
        <p className="text-xs text-slate-500">
          Upload a photo / scan of the letter addressed to the Assistant Finance Officer (Accounts Section).
          The Accounts Section switches EPF on after checking it. It can be uploaded only once.
        </p>
      )}
      {(canPick || (shown && (isAdmin || !cur.url) && !disabled && !busy)) && (
        <div className="flex flex-wrap items-center gap-2">
          <input ref={inputRef} type="file" accept="image/*" className="hidden" onChange={(e) => pick(e.target.files?.[0])} data-testid="input-epf-letter" />
          {canPick && (
            <Button type="button" variant="outline" size="sm" onClick={() => inputRef.current?.click()}>
              <Upload className="h-4 w-4 mr-2" />{shown ? "Replace letter" : "Upload letter"}
            </Button>
          )}
          {shown && (isAdmin || !cur.url) && (
            <Button type="button" variant="ghost" size="sm" className="text-red-600" onClick={remove}>
              <Trash2 className="h-4 w-4 mr-1" />Remove
            </Button>
          )}
        </div>
      )}
      {busy && <p className="text-xs text-slate-500 flex items-center gap-1"><Loader2 className="h-3 w-3 animate-spin" /> Saving...</p>}
      {error && <p className="text-xs text-red-500">{error}</p>}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-4xl">
          <DialogHeader>
            <DialogTitle>EPF recommendation letter</DialogTitle>
            <DialogDescription>{cur.url ? `Uploaded${atText ? ` on ${atText}` : ""}` : "Not saved yet"}</DialogDescription>
          </DialogHeader>
          {shown && (
            <div className="max-h-[75vh] overflow-auto">
              <img src={shown} alt="EPF letter" className="w-full h-auto" />
            </div>
          )}
          {cur.url && <a href={cur.url} target="_blank" rel="noreferrer" className="text-sm text-primary underline">Open in a new tab</a>}
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Small green tick shown beside the name in employee lists */
export function EpfLetterTick({ url }: { url?: string | null }) {
  if (!url) return null;
  return (
    <span title="EPF letter of the Head of Department uploaded" className="inline-flex align-middle ml-1" data-testid="epf-letter-tick">
      <CheckCircle2 className="h-4 w-4 text-green-500" aria-label="EPF letter uploaded" />
    </span>
  );
}

function useObjectUrl(b: Blob | null): string | null {
  const [u, setU] = useState<string | null>(null);
  useEffect(() => {
    if (!b) { setU(null); return; }
    const x = URL.createObjectURL(b);
    setU(x);
    return () => URL.revokeObjectURL(x);
  }, [b]);
  return u;
}
