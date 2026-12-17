// Per-admin preferences (e.g. a dealing assistant's own salary-register order).
// Stored in its own table `admin_preferences`; nothing else reads or writes it.
import type { Express, Request } from "express";
import { sql } from "drizzle-orm";
import { db } from "./db";
import type { DbStorage } from "./dbStorage";
import { sessionAdmin } from "./auth";

// Only these keys may be stored, each with a validator
const ALLOWED_KEYS: Record<string, (v: unknown) => boolean> = {
  salary_register_order: (v) =>
    Array.isArray(v) && v.length <= 5000 && v.every((x) => typeof x === "string" && x.length > 0 && x.length <= 100),
};

/**
 * The logged-in admin from the login session (same as verifyAdminSession);
 * view-only (VEW) admins may also save their OWN preferences.
 * (The old email:password token is no longer issued, so it is not read here.)
 */
async function getAdmin(req: Request, _storage: DbStorage) {
  try {
    return await sessionAdmin(req);
  } catch {
    return null;
  }
}

export function registerAdminPreferenceRoutes(app: Express, storage: DbStorage) {
  app.get("/api/admin/preferences/:key", async (req, res) => {
    const admin = await getAdmin(req, storage);
    if (!admin) return res.status(401).json({ message: "Unauthorized" });
    const key = req.params.key;
    if (!ALLOWED_KEYS[key]) return res.status(400).json({ message: "Unknown preference" });
    try {
      const r = await db.execute(sql`
        SELECT value, updated_at FROM admin_preferences WHERE admin_email = ${admin.email.toLowerCase()} AND pref_key = ${key}`);
      const row = r.rows[0] as any;
      res.set("Cache-Control", "no-store");
      res.json({ key, value: row ? row.value : null, updatedAt: row?.updated_at ? new Date(row.updated_at).toISOString() : null });
    } catch (e) {
      // Never answer "nothing saved" here: the user would then arrange from scratch
      // and overwrite the order that is still stored.
      console.error("[AdminPrefs] read failed:", e);
      res.status(500).json({ message: "Could not load preference" });
    }
  });

  app.put("/api/admin/preferences/:key", async (req, res) => {
    const admin = await getAdmin(req, storage);
    if (!admin) return res.status(401).json({ message: "Unauthorized" });
    const key = req.params.key;
    const validate = ALLOWED_KEYS[key];
    if (!validate) return res.status(400).json({ message: "Unknown preference" });
    const value = req.body?.value;
    if (!validate(value)) return res.status(400).json({ message: "Invalid value" });
    // The version the user started editing from (null = nothing was saved then).
    // If the stored value changed since (another window / PC saved), refuse instead
    // of silently overwriting the newer order with an older one.
    const hasBase = req.body && Object.prototype.hasOwnProperty.call(req.body, "baseUpdatedAt");
    const base = hasBase ? req.body.baseUpdatedAt : undefined;
    if (hasBase && base !== null && (typeof base !== "string" || isNaN(Date.parse(base)))) {
      return res.status(400).json({ message: "Invalid value" });
    }
    const email = admin.email.toLowerCase();
    try {
      if (hasBase) {
        const cur = await db.execute(sql`
          SELECT updated_at FROM admin_preferences WHERE admin_email = ${email} AND pref_key = ${key}`);
        const curAt = (cur.rows[0] as any)?.updated_at;
        const curIso = curAt ? new Date(curAt).toISOString() : null;
        if (curIso !== base) {
          return res.status(409).json({ message: "This order was changed in another window or on another computer. Close this window and open Arrange again." });
        }
      }
      const r = await db.execute(sql`
        INSERT INTO admin_preferences (admin_email, pref_key, value, updated_at)
        VALUES (${email}, ${key}, ${JSON.stringify(value)}::jsonb, NOW())
        ON CONFLICT (admin_email, pref_key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
        RETURNING updated_at`);
      const updatedAt = new Date((r.rows[0] as any).updated_at).toISOString();
      console.log(`[AdminPrefs] ${email} saved ${key} (${Array.isArray(value) ? value.length : "?"} items)`);
      res.json({ key, value, updatedAt });
    } catch (e) {
      console.error("[AdminPrefs] save failed:", e);
      res.status(500).json({ message: "Could not save preference" });
    }
  });
}
