// Profile of wage / fund staff on the public Pay Slip page (after the PIN sign-in):
// the employee sees their own details, uploads / replaces a photo and keeps a list of
// their education. Admins (and the employee's own department) can see the photo and the
// education list from the employee record.
//  • Photo: JPEG / PNG / WebP up to 2 MB, checked by its first bytes (not by the name);
//    saved under uploads/employee-photos and always served through these routes.
//  • Education: up to 15 entries, plain text with length limits.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import multer from "multer";
import type { Express, Request, Response } from "express";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { identified } from "./wageSlipPublic";
import { sessionAdmin, sessionDepartmentId } from "./auth";
import { rateLimit } from "./security";
import { WAGE_CATEGORY_LABELS, type WageCategory } from "../shared/wagePayroll";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PHOTO_DIR = path.join(__dirname, "../uploads/employee-photos");
const PHOTO_URL = "/uploads/employee-photos";
const MAX_PHOTO = 2 * 1024 * 1024;
const MAX_EDUCATION = 15;

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_PHOTO, files: 1 } });
const clean = (v: unknown, max: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const maskAccount = (a: unknown) => { const d = String(a ?? "").replace(/\D/g, ""); return d ? `${"X".repeat(Math.max(0, d.length - 4))}${d.slice(-4)}` : null; };

/** Image kind from the file's first bytes */
function imageKind(b: Buffer): { ext: string; type: string } | null {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: ".jpg", type: "image/jpeg" };
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ext: ".png", type: "image/png" };
  if (b.length > 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return { ext: ".webp", type: "image/webp" };
  return null;
}
const TYPES: Record<string, string> = { ".jpg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" };

/** Absolute path of a stored photo URL, only inside the photo folder */
function photoPath(url: unknown): string | null {
  const u = String(url ?? "");
  if (!u.startsWith(PHOTO_URL + "/")) return null;
  const name = path.basename(u);
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return null;
  return path.join(PHOTO_DIR, name);
}
function sendPhoto(res: Response, url: unknown) {
  const p = photoPath(url);
  if (!p || !fs.existsSync(p)) return res.status(404).json({ message: "No photo." });
  res.setHeader("Content-Type", TYPES[path.extname(p).toLowerCase()] || "application/octet-stream");
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  fs.createReadStream(p).pipe(res);
}

async function educationOf(employeeId: number) {
  const r = await db.execute(sql`
    SELECT id, qualification, subject, board_university, passing_year, marks
    FROM employee_education WHERE employee_id = ${employeeId} ORDER BY passing_year DESC NULLS LAST, id`);
  return (r.rows as any[]).map((e) => ({
    id: Number(e.id), qualification: e.qualification, subject: e.subject || "", boardUniversity: e.board_university || "",
    passingYear: e.passing_year ? Number(e.passing_year) : null, marks: e.marks || "",
  }));
}

function educationInput(body: any): { value?: any; error?: string } {
  const qualification = clean(body?.qualification, 100);
  if (!qualification) return { error: "Enter the qualification (e.g. High School, B.A., ITI)." };
  const yearText = clean(body?.passingYear, 4);
  const year = yearText ? Number(yearText) : null;
  if (year !== null && (!Number.isInteger(year) || year < 1950 || year > new Date().getFullYear() + 1)) {
    return { error: "Enter a valid year of passing." };
  }
  return { value: { qualification, subject: clean(body?.subject, 100) || null, board: clean(body?.boardUniversity, 150) || null, year, marks: clean(body?.marks, 20) || null } };
}

const wrap = (fn: (req: Request, res: Response) => Promise<any>) => (req: Request, res: Response) =>
  fn(req, res).catch((e) => {
    console.error("[EmployeeProfile]", e);
    if (!res.headersSent) res.status(500).json({ message: "Something went wrong. Please try again." });
  });
const signedOut = (res: Response) => res.status(401).json({ message: "Please sign in again.", code: "SLIP_REQUIRED" });

export function registerEmployeeProfileRoutes(app: Express) {
  const base = "/api/public/wage-slip";
  app.use(`${base}/photo`, rateLimit({ windowMs: 15 * 60_000, max: 30 }));
  app.use(`${base}/education`, rateLimit({ windowMs: 15 * 60_000, max: 60 }));

  // ── The employee's own profile ────────────────────────────────────────────
  app.get(`${base}/profile`, wrap(async (req, res) => {
    const me = await identified(req);
    if (!me) return signedOut(res);
    const e = (await db.execute(sql`
      SELECT e.epid, e.name, e.father_name, e.designation, e.employment_status, e.joining_date::text AS joining_date,
             e.term_expiry::text AS term_expiry, e.wage_category, e.fund_code, e.bank_account, e.bank_name, e.bank_branch, e.ifsc,
             e.uan_no, e.esi_no, e.mobile_no, e.personal_email, e.address, e.photo_url, e.remarks, d.name AS department_name
      FROM employees e LEFT JOIN departments d ON d.id = e.department_id WHERE e.id = ${me.id}`)).rows[0] as any;
    if (!e) return signedOut(res);
    const placeholderJoining = /joining date to be updated/i.test(String(e.remarks || ""));
    res.json({
      epid: e.epid, name: e.name, fatherName: e.father_name, designation: e.designation, departmentName: e.department_name,
      employmentStatus: e.employment_status, joiningDate: placeholderJoining ? null : e.joining_date, termExpiry: e.term_expiry,
      wageCategory: WAGE_CATEGORY_LABELS[e.wage_category as WageCategory] ?? e.wage_category ?? null, paymentCode: e.fund_code,
      bankAccountMasked: maskAccount(e.bank_account), bankName: e.bank_name, bankBranch: e.bank_branch, ifsc: e.ifsc,
      uanNo: e.uan_no, esiNo: e.esi_no, mobileNo: e.mobile_no, email: e.personal_email, address: e.address,
      hasPhoto: !!photoPath(e.photo_url),
      education: await educationOf(Number(me.id)),
    });
  }));

  app.get(`${base}/photo`, wrap(async (req, res) => {
    const me = await identified(req);
    if (!me) return signedOut(res);
    const r = await db.execute(sql`SELECT photo_url FROM employees WHERE id = ${me.id}`);
    sendPhoto(res, (r.rows[0] as any)?.photo_url);
  }));

  app.post(`${base}/photo`, (req, res, next) => upload.single("photo")(req, res, (err: any) => {
    if (err) return res.status(400).json({ message: err.code === "LIMIT_FILE_SIZE" ? "The photo must be 2 MB or smaller." : "Could not read the photo." });
    next();
  }), wrap(async (req, res) => {
    const me = await identified(req);
    if (!me) return signedOut(res);
    const file = (req as any).file as Express.Multer.File | undefined;
    if (!file) return res.status(400).json({ message: "Choose a photo." });
    const kind = imageKind(file.buffer);
    if (!kind) return res.status(400).json({ message: "Use a JPG, PNG or WebP photo." });
    fs.mkdirSync(PHOTO_DIR, { recursive: true });
    const name = `photo-${me.id}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}${kind.ext}`;
    fs.writeFileSync(path.join(PHOTO_DIR, name), file.buffer);
    const old = (await db.execute(sql`SELECT photo_url FROM employees WHERE id = ${me.id}`)).rows[0] as any;
    await db.execute(sql`UPDATE employees SET photo_url = ${`${PHOTO_URL}/${name}`} WHERE id = ${me.id}`);
    const oldPath = photoPath(old?.photo_url);
    if (oldPath && fs.existsSync(oldPath)) { try { fs.unlinkSync(oldPath); } catch { /* keep going */ } }
    res.json({ ok: true });
  }));

  app.delete(`${base}/photo`, wrap(async (req, res) => {
    const me = await identified(req);
    if (!me) return signedOut(res);
    const old = (await db.execute(sql`SELECT photo_url FROM employees WHERE id = ${me.id}`)).rows[0] as any;
    await db.execute(sql`UPDATE employees SET photo_url = NULL WHERE id = ${me.id}`);
    const oldPath = photoPath(old?.photo_url);
    if (oldPath && fs.existsSync(oldPath)) { try { fs.unlinkSync(oldPath); } catch { /* keep going */ } }
    res.json({ ok: true });
  }));

  app.post(`${base}/education`, wrap(async (req, res) => {
    const me = await identified(req);
    if (!me) return signedOut(res);
    const { value: v, error } = educationInput(req.body);
    if (error) return res.status(400).json({ message: error });
    const n = Number(((await db.execute(sql`SELECT COUNT(*)::int AS n FROM employee_education WHERE employee_id = ${me.id}`)).rows[0] as any).n);
    if (n >= MAX_EDUCATION) return res.status(400).json({ message: `At most ${MAX_EDUCATION} entries can be added.` });
    await db.execute(sql`
      INSERT INTO employee_education (employee_id, qualification, subject, board_university, passing_year, marks)
      VALUES (${me.id}, ${v.qualification}, ${v.subject}, ${v.board}, ${v.year}, ${v.marks})`);
    res.json({ ok: true, education: await educationOf(Number(me.id)) });
  }));

  app.put(`${base}/education/:id`, wrap(async (req, res) => {
    const me = await identified(req);
    if (!me) return signedOut(res);
    const { value: v, error } = educationInput(req.body);
    if (error) return res.status(400).json({ message: error });
    const r = await db.execute(sql`
      UPDATE employee_education SET qualification = ${v.qualification}, subject = ${v.subject}, board_university = ${v.board},
        passing_year = ${v.year}, marks = ${v.marks}, updated_at = NOW()
      WHERE id = ${Number(req.params.id)} AND employee_id = ${me.id} RETURNING id`);
    if (!r.rows.length) return res.status(404).json({ message: "Entry not found." });
    res.json({ ok: true, education: await educationOf(Number(me.id)) });
  }));

  app.delete(`${base}/education/:id`, wrap(async (req, res) => {
    const me = await identified(req);
    if (!me) return signedOut(res);
    await db.execute(sql`DELETE FROM employee_education WHERE id = ${Number(req.params.id)} AND employee_id = ${me.id}`);
    res.json({ ok: true, education: await educationOf(Number(me.id)) });
  }));

  // ── Admins / the employee's own department: photo + education of an employee ──
  async function mayView(req: Request, employeeId: number): Promise<boolean> {
    if (await sessionAdmin(req)) return true;
    const dept = await sessionDepartmentId(req);
    if (!dept) return false;
    const r = await db.execute(sql`SELECT 1 FROM employees WHERE id = ${employeeId} AND department_id = ${dept}`);
    return r.rows.length > 0;
  }
  app.get("/api/employee-profile/:id", wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!(await mayView(req, id))) return res.status(403).json({ message: "Not allowed." });
    const r = await db.execute(sql`SELECT photo_url FROM employees WHERE id = ${id}`);
    if (!r.rows.length) return res.status(404).json({ message: "Employee not found." });
    res.json({ hasPhoto: !!photoPath((r.rows[0] as any).photo_url), education: await educationOf(id) });
  }));
  app.get("/api/employee-profile/:id/photo", wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!(await mayView(req, id))) return res.status(403).json({ message: "Not allowed." });
    const r = await db.execute(sql`SELECT photo_url FROM employees WHERE id = ${id}`);
    sendPhoto(res, (r.rows[0] as any)?.photo_url);
  }));
}
