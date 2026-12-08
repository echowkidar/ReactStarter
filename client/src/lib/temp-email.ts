/** Temporary login e-mail given to a department at portal start (dept-119@placeholder). */
export function isTemporaryEmail(email?: string | null): boolean {
  if (!email) return false;
  const value = String(email).trim().toLowerCase();
  const at = value.lastIndexOf("@");
  const local = at >= 0 ? value.slice(0, at) : value;
  const domain = at >= 0 ? value.slice(at + 1) : "";
  if (/^dept[-_.]?\d+$/i.test(local)) return true;
  if (domain === "example.com" || domain === "example.org" || domain === "example.net") return true;
  if (domain.endsWith(".test") || domain.endsWith(".invalid")) return true;
  return false;
}

// ── Attendance report saved while the e-mail is still temporary ───────────────
const DRAFT_PREFIX = "attendanceResume:";
const DRAFT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface AttendanceResumeDraft {
  departmentId: number;
  savedAt: number;
  reportType: "regular" | "reporting" | "fund";
  reportKind: "main" | "supplementary";
  /** exactly what AttendanceForm passed to onSubmit */
  data: any;
}

export function saveAttendanceDraft(draft: AttendanceResumeDraft): void {
  try {
    localStorage.setItem(DRAFT_PREFIX + draft.departmentId, JSON.stringify(draft));
  } catch {
    /* storage full / blocked */
  }
}

export function clearAttendanceDraft(departmentId?: number | string | null): void {
  if (departmentId == null) return;
  try {
    localStorage.removeItem(DRAFT_PREFIX + departmentId);
  } catch {
    /* ignore */
  }
}

/** Returns the saved draft, or null. Drafts older than 7 days are removed. */
export function loadAttendanceDraft(departmentId?: number | string | null): AttendanceResumeDraft | null {
  if (departmentId == null) return null;
  try {
    const raw = localStorage.getItem(DRAFT_PREFIX + departmentId);
    if (!raw) return null;
    const draft = JSON.parse(raw) as AttendanceResumeDraft;
    if (
      !draft ||
      Number(draft.departmentId) !== Number(departmentId) ||
      typeof draft.savedAt !== "number" ||
      Date.now() - draft.savedAt > DRAFT_MAX_AGE_MS ||
      !draft.data
    ) {
      clearAttendanceDraft(departmentId);
      return null;
    }
    return draft;
  } catch {
    clearAttendanceDraft(departmentId);
    return null;
  }
}
