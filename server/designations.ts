/**
 * Designations list for the employee forms.
 *  - The built-in list (client/src/lib/designations.json) plus the designations added in the app (added_designations).
 *  - A section admin (Accounts / Bill / Students) or the Super Admin may add one; a name that already exists
 *    (ignoring case, spaces and punctuation) is refused, so the same designation is never there twice.
 *  - An added designation can be removed only while no employee has it.
 */
import type { Express, Request, Response } from "express";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { sessionAdmin, sessionDepartmentId } from "./auth";
import { sectionRoleOf } from "../shared/sections";
import { normDesignation, designationKey, DESIGNATION_MAX } from "../shared/designations";
import builtIn from "../client/src/lib/designations.json";

const BUILT_IN: string[] = (builtIn as string[]).filter((d) => designationKey(d) !== "");
const BUILT_IN_KEYS = new Map(BUILT_IN.map((d) => [designationKey(d), d] as const));

const isSuperRole = (a: any) => ["super", "super_admin", "superadmin"].includes(a?.role) && String(a?.userCode ?? "").toUpperCase() !== "VEW";
/** Section admin (not a dealing assistant) or Super Admin */
const mayAdd = (a: any) => !!a && (isSuperRole(a) || sectionRoleOf(a) === "admin");

const keySql = (col: any) => sql`REGEXP_REPLACE(UPPER(COALESCE(${col}, '')), '[^A-Z0-9]', '', 'g')`;

async function addedRows(): Promise<{ id: number; name: string; createdBy: string | null; createdAt: string }[]> {
  const r = await db.execute(sql`SELECT id, name, created_by, created_at FROM added_designations ORDER BY name`);
  return (r.rows as any[]).map((x) => ({ id: Number(x.id), name: String(x.name), createdBy: x.created_by || null, createdAt: x.created_at }));
}

/** Built-in + added, one per name, sorted */
export async function allDesignations(): Promise<string[]> {
  // the built-in list stays exactly as it is; an added name joins only if it is not already there
  const out = [...new Set(BUILT_IN)];
  for (const a of await addedRows()) if (!BUILT_IN_KEYS.has(designationKey(a.name))) out.push(a.name);
  return out.sort((x, y) => x.localeCompare(y));
}

const wrap = (fn: (req: Request, res: Response) => Promise<any>) => (req: Request, res: Response) =>
  fn(req, res).catch((err) => {
    console.error("[designations]", err);
    res.status(500).json({ message: "Something went wrong. Please try again." });
  });

export function registerDesignationRoutes(app: Express) {
  // The list for the employee forms: any admin or department login
  app.get("/api/designations", wrap(async (req, res) => {
    const admin = await sessionAdmin(req).catch(() => null);
    const dept = admin ? null : await sessionDepartmentId(req).catch(() => null);
    if (!admin && !dept) return res.status(401).json({ message: "Please log in" });
    res.json({ list: await allDesignations(), canAdd: mayAdd(admin) });
  }));

  // The added designations, with how many employees have each
  app.get("/api/admin/designations", wrap(async (req, res) => {
    const admin = await sessionAdmin(req).catch(() => null);
    if (!admin) return res.status(401).json({ message: "Please log in" });
    const rows = await addedRows();
    const counts = await db.execute(sql`SELECT ${keySql(sql`designation`)} AS k, COUNT(*)::int AS n FROM employees GROUP BY 1`);
    const byKey = new Map((counts.rows as any[]).map((c) => [String(c.k), Number(c.n)]));
    res.json({ added: rows.map((r) => ({ ...r, employees: byKey.get(designationKey(r.name)) || 0 })), builtInCount: new Set(BUILT_IN).size, canAdd: mayAdd(admin) });
  }));

  // Add a designation (section admin / Super Admin); a duplicate is refused
  app.post("/api/admin/designations", wrap(async (req, res) => {
    const admin = await sessionAdmin(req).catch(() => null);
    if (!mayAdd(admin)) return res.status(403).json({ message: "Only a section admin or the Super Admin can add a designation." });
    const name = normDesignation(req.body?.name);
    const key = designationKey(name);
    if (!key) return res.status(400).json({ message: "Enter the designation." });
    if (name.length > DESIGNATION_MAX) return res.status(400).json({ message: `Designation can be at most ${DESIGNATION_MAX} characters.` });
    const same = BUILT_IN_KEYS.get(key)
      ?? ((await db.execute(sql`SELECT name FROM added_designations WHERE ${keySql(sql`name`)} = ${key} LIMIT 1`)).rows[0] as any)?.name;
    if (same) return res.status(409).json({ message: `This designation is already in the list as "${same}".`, existing: same });
    const who = String(admin?.name || admin?.email || "admin");
    try {
      const r = await db.execute(sql`INSERT INTO added_designations (name, created_by) VALUES (${name}, ${who}) RETURNING id`);
      console.log(`[designations] added "${name}" by ${who}`);
      res.json({ id: Number((r.rows[0] as any).id), name });
    } catch (e: any) {
      // two people adding the same name at once: the unique index stops the second
      if (e?.code === "23505") return res.status(409).json({ message: "This designation is already in the list.", existing: name });
      throw e;
    }
  }));

  // Remove an added designation (only while no employee has it)
  app.delete("/api/admin/designations/:id", wrap(async (req, res) => {
    const admin = await sessionAdmin(req).catch(() => null);
    if (!mayAdd(admin)) return res.status(403).json({ message: "Only a section admin or the Super Admin can remove a designation." });
    const id = Number(req.params.id);
    const row = (await db.execute(sql`SELECT name FROM added_designations WHERE id = ${id}`)).rows[0] as any;
    if (!row) return res.status(404).json({ message: "Designation not found." });
    const used = Number(((await db.execute(sql`SELECT COUNT(*)::int AS n FROM employees WHERE ${keySql(sql`designation`)} = ${designationKey(row.name)}`)).rows[0] as any).n);
    if (used) return res.status(409).json({ message: `${used} employee(s) have this designation, so it cannot be removed.` });
    await db.execute(sql`DELETE FROM added_designations WHERE id = ${id}`);
    console.log(`[designations] removed "${row.name}" by ${admin?.name || admin?.email}`);
    res.json({ ok: true });
  }));
}
