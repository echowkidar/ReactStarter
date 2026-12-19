import express, { Express, Request } from "express";
import { createServer } from "http";
import path from "path";
import { fileURLToPath } from 'url';
import multer from "multer";
import { DbStorage } from "./dbStorage";
import {
  Department,
  Employee,
  AttendanceReport,
  AttendanceEntry,
  insertEmployeeSchema,
  insertAttendanceReportSchema,
  insertAttendanceEntrySchema,
  insertDepartmentSchema,
  DepartmentName,
  InsertDepartment,
  InsertDepartmentName,
  attendanceEntries,
  departments,
  employeeGroups,
  employeeGroupMembers,
  employees,
  salaryRegisters,
  insertSalaryRegisterSchema
} from "../shared/schema";
import { splitPeriodAtMonthStart, isHandEnteredDaysDesignation } from "../shared/entryPeriods";
import fs from "fs";
import crypto from "crypto";
import { sql, eq, and, isNotNull, inArray } from "drizzle-orm";
import { db } from "./db";
import {
  registerReportingEmployeeRoutes,
  checkReportingGuard,
  validateReportEntries,
  getActiveAttachmentMap,
} from "./reportingEmployees";
import { registerAdminPreferenceRoutes } from "./adminPreferences";
import { registerSettingsPinRoutes, requireSettingsUnlock } from "./settingsPin";
import { registerOracleSyncRoutes } from "./oracleSync";
import { registerPaybillRoutes } from "./paybillSync";
import { rateLimit, safeUploadName } from "./security";
import { createResetToken, isResetTokenValid, clearResetToken } from "./passwordReset";
import { touchStaff, endActive, activeUsersFor, activeHistory, saveSnapshot, ensureSnapshotColumns } from "./activeUsers";
import { verifyAdminSession, requireBodyDepartment, passwordFingerprint, regenerateKeeping, saveSession, sessionAdmin, sessionDepartmentId, sessionStaff, SESSION_COOKIE, cookieDomainFor } from "./auth";
import { findStaffForLogin, registerStaffRoutes } from "./dakStaff";
import { buildHistoryView } from "./employeeHistoryView";
import { getFieldVisibility, maskEmployee, stripHiddenUpdates, ALL_HIDDEN } from "./fieldVisibility";
import { normaliseReportKind, findMainReport } from "../shared/reportKind";
import { employeeKindError, isLetterEpid } from "../shared/employeeKind";
import { normalizePayrollFields } from "../shared/wagePayroll";
import { applyBankList } from "./bankBranches";
import { applyDepartmentEditRules } from "./departmentEditRules";
import { codesForUserCode, epidLetterOf, isSectionLoginCode, sectionOfAdmin, sectionRoleOf } from "../shared/sections";

/** A section login (Accounts / Bill / Students admin or dealing assistant) gives its staff only its own section's code */
async function sectionCodeRefusal(req: any, asstt: unknown, before?: unknown): Promise<string | null> {
  const a: any = await sessionAdmin(req).catch(() => null);
  if (!sectionRoleOf(a)) return null;
  const c = String(asstt ?? "").trim().toUpperCase();
  if (!c || c === String(before ?? "").trim().toUpperCase()) return null;
  const codes = codesForUserCode(a.userCode);
  return codes.includes(c) ? null : `Choose your own section's dealing assistant (${codes.join(" / ")}).`;
}

/** One at a time, so two people saving together never get the same new EPID */
let epidQueue: Promise<unknown> = Promise.resolve();
function withEpidLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = epidQueue.then(fn, fn);
  epidQueue = run.catch(() => undefined);
  return run;
}
/** Next free EPID of a section's series (e.g. B0001, B0002…): above every such number of current staff and of past payrolls */
async function nextFundEpid(letter: string): Promise<string> {
  const re = `^${letter}[0-9]{4}$`;
  const r: any = await db.execute(sql`
    SELECT COALESCE(MAX(n), 0) AS n FROM (
      SELECT substring(upper(trim(epid)) from 2)::int AS n FROM employees WHERE upper(trim(epid)) ~ ${re}
      UNION ALL
      SELECT substring(upper(trim(epid)) from 2)::int AS n FROM wage_roll_lines WHERE upper(trim(epid)) ~ ${re}
    ) t`);
  const n = Number(r.rows?.[0]?.n ?? 0) + 1;
  if (n > 9999) throw new Error(`No free ${letter} number is left (${letter}9999 is used). Please type the EPID.`);
  return `${letter}${String(n).padStart(4, "0")}`;
}
import { isFundReportOpen, fundReportMonth, fundStaffCount, fundSupplementaryAllowed as fundSupplementaryAllowedFor, useUpFundSupplementary } from "./fundReports";

// Helper: Check if employee's current-month attendance BLOCKS transfer.
// Logic:
//   - If any period covers the ENTIRE month (from 1st to last day) â†’ block transfer.
//   - If only partial periods exist (e.g. 1st to 7th) â†’ allow transfer.
//   - If no attendance this month â†’ allow transfer.
async function checkEmployeeAttendanceBlocksTransfer(
  storage: DbStorage, employeeId: number
): Promise<{ blocked: boolean; message?: string }> {
  const now = new Date();
  const currentMonth = now.getMonth() + 1;
  const currentYear = now.getFullYear();

  const monthNames = ['', 'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];

  // Last day of current month
  const lastDayOfMonth = new Date(currentYear, currentMonth, 0).getDate();

  // Format helpers for DD-MM-YY comparison (format used in periods JSON)
  const pad = (n: number) => n.toString().padStart(2, '0');
  const fullMonthStart = `${pad(1)}-${pad(currentMonth)}-${currentYear.toString().slice(-2)}`;
  const fullMonthEnd = `${pad(lastDayOfMonth)}-${pad(currentMonth)}-${currentYear.toString().slice(-2)}`;

  const result = await db.execute(sql`
    SELECT ae.periods, ar.month, ar.year, ar.status, d.name as department_name
    FROM attendance_entries ae
    JOIN attendance_reports ar ON ae.report_id = ar.id
    LEFT JOIN departments d ON ar.department_id = d.id
    WHERE ae.employee_id = ${employeeId}
      AND ar.month = ${currentMonth}
      AND ar.year = ${currentYear}
      AND ar.status != 'cancelled'
  `);

  for (const row of result.rows as any[]) {
    let periods: any[] = [];
    try {
      periods = typeof row.periods === 'string' ? JSON.parse(row.periods) : (row.periods || []);
    } catch (e) {
      continue;
    }

    for (const period of periods) {
      if (period.fromDate === fullMonthStart && period.toDate === fullMonthEnd) {
        return {
          blocked: true,
          message: `Cannot transfer: Full month attendance for ${monthNames[currentMonth]} ${currentYear} has already been created/sent by department "${row.department_name || 'Unknown'}" (Status: ${row.status}). You may request this transfer next month (after the new month begins), or contact the department directly to cancel the attendance report first.`
        };
      }
    }
  }

  return { blocked: false };
}

// Helper: while a department has one-time Supplementary Report permission, its
// already-sent report of the current month must not be cancelled (department-side).
async function supplementaryBlocksCancel(report: { departmentId: number; month: number; year: number }): Promise<string | null> {
  try {
    const department = await storage.getDepartment(report.departmentId);
    if (!department?.allowSupplementaryReport) return null;
    const ist = new Date(Date.now() + 5.5 * 3600 * 1000);
    const isCurrentMonth = report.month === ist.getUTCMonth() + 1 && report.year === ist.getUTCFullYear();
    if (!isCurrentMonth) return null;
    return "Supplementary report permission is active for this month. Please create the supplementary report — the already sent report cannot be cancelled now.";
  } catch {
    return null;
  }
}

// ── Designation as it was when an attendance entry was made ─────────────────
// Entries keep the employee's designation / status / pay level of that time
// (attendance_entries.*_at_report). Everything that shows, filters or exports
// reports reads the employee through withEntrySnapshot(), so a later promotion
// or change of the employee record does not alter old reports.
type EntrySnapshot = { designation: string | null; employmentStatus: string | null; payLevel: string | null };

export function withEntrySnapshot<E extends Record<string, any> | undefined>(entry: any, employee: E): E {
  if (!employee || !entry) return employee;
  const d = entry.designationAtReport, s = entry.employmentStatusAtReport, p = entry.payLevelAtReport;
  if (d == null && s == null && p == null) return employee;
  return {
    ...employee,
    ...(d != null ? { designation: d } : {}),
    ...(s != null ? { employmentStatus: s } : {}),
    ...(p != null ? { payLevel: p } : {}),
    // the employee's present values, in case a screen wants to show both
    currentDesignation: employee.designation,
    currentEmploymentStatus: employee.employmentStatus,
    currentPayLevel: employee.payLevel,
  } as E;
}

// When Admin edits a SENT report, the edit page deletes all entries and saves them
// again. Keep the original designation of each employee for that re-save, so that
// editing an old report does not replace it with today's designation.
const entrySnapshotStash = new Map<string, EntrySnapshot & { at: number }>();
const STASH_TTL_MS = 30 * 60 * 1000;
function stashKey(reportId: number, employeeId: number) { return `${reportId}:${employeeId}`; }
function takeStashedSnapshot(reportId: number, employeeId: number): EntrySnapshot | null {
  const key = stashKey(reportId, employeeId);
  const v = entrySnapshotStash.get(key);
  if (!v) return null;
  entrySnapshotStash.delete(key);
  return Date.now() - v.at <= STASH_TTL_MS ? v : null;
}

// Helper: parse DD-MM-YY -> Date
export const parseDDMMYY = (dateStr: string): Date | null => {
  if (!dateStr || typeof dateStr !== 'string') return null;
  const parts = dateStr.split('-').map(Number);
  if (parts.length !== 3) return null;
  const [d, m, y] = parts;
  if (isNaN(d) || isNaN(m) || isNaN(y)) return null;
  return new Date(2000 + y, m - 1, d);
};

import { v4 as uuid } from "uuid";
import { setupTestEmailAccount, sendPasswordResetEmail, sendAttendanceNotification, sendNoticeEmail, sendTicketResolutionEmail } from "./emailService";

// Fix for __dirname in ES modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Initialize database storage
const storage = new DbStorage();

// ============ Login Security: Turnstile & Rate Limiting ============
const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 30 * 60 * 1000; // 30 minutes

// Verify Cloudflare Turnstile token
async function verifyTurnstile(token: string, ip: string): Promise<boolean> {
  // Allow development bypass tokens from localhost
  // Test tokens only work on a developer machine, never in production
  if ((token === 'development-bypass' || token === 'error-bypass') && process.env.NODE_ENV !== 'production') {
    return true;
  }

  const secretKey = process.env.TURNSTILE_SECRET_KEY;
  if (!secretKey) {
    console.warn('TURNSTILE_SECRET_KEY not set, skipping verification');
    return true; // Skip in development if not configured
  }

  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        secret: secretKey,
        response: token,
        remoteip: ip
      })
    });
    const data = await response.json() as { success: boolean };
    return data.success;
  } catch (error) {
    console.error('Turnstile verification error:', error);
    return false;
  }
}

// Lock key = email + client IP: wrong passwords from one place cannot lock the
// account for the real user somewhere else.
function lockKey(email: unknown, req: Request): string {
  const ip = String(req.ip || req.socket.remoteAddress || 'unknown');
  return `${String(email || '').trim().toLowerCase()}|${ip}`;
}

// Check if account is locked
async function isAccountLocked(identifier: string): Promise<{ locked: boolean; remainingMs?: number }> {
  try {
    const { db } = await import("./db");
    const { sql } = await import("drizzle-orm");
    const normId = (identifier || '').trim().toLowerCase();

    const result = await db.execute(sql`
      SELECT locked_until,
             GREATEST(0, ROUND(EXTRACT(EPOCH FROM (locked_until - NOW())) * 1000)) as remaining_ms
      FROM login_attempts 
      WHERE LOWER(TRIM(identifier)) = ${normId} 
      AND locked_until IS NOT NULL 
      AND locked_until > NOW()
    `);

    if (result.rows.length > 0) {
      const remainingMs = Number(result.rows[0].remaining_ms) || 0;
      return { locked: true, remainingMs };
    }
    return { locked: false };
  } catch (error) {
    console.error('Error checking account lock:', error);
    return { locked: false };
  }
}

// Record failed login attempt
async function recordFailedAttempt(identifier: string): Promise<{ locked: boolean; attemptsRemaining: number }> {
  try {
    const { db } = await import("./db");
    const { sql } = await import("drizzle-orm");
    const normId = (identifier || '').trim().toLowerCase();

    // Get current attempt count
    const existing = await db.execute(sql`
      SELECT id, attempt_count FROM login_attempts WHERE LOWER(TRIM(identifier)) = ${normId}
    `);

    if (existing.rows.length > 0) {
      const currentCount = (existing.rows[0].attempt_count as number) + 1;
      const shouldLock = currentCount >= MAX_LOGIN_ATTEMPTS;

      await db.execute(sql`
        UPDATE login_attempts 
        SET attempt_count = ${currentCount},
            last_attempt_at = NOW(),
            locked_until = ${shouldLock ? sql`NOW() + INTERVAL '30 minutes'` : sql`NULL`}
        WHERE LOWER(TRIM(identifier)) = ${normId}
      `);

      return {
        locked: shouldLock,
        attemptsRemaining: Math.max(0, MAX_LOGIN_ATTEMPTS - currentCount)
      };
    } else {
      // First attempt
      await db.execute(sql`
        INSERT INTO login_attempts (identifier, attempt_count, last_attempt_at)
        VALUES (${normId}, 1, NOW())
      `);
      return { locked: false, attemptsRemaining: MAX_LOGIN_ATTEMPTS - 1 };
    }
  } catch (error) {
    console.error('Error recording failed attempt:', error);
    return { locked: false, attemptsRemaining: MAX_LOGIN_ATTEMPTS };
  }
}

// Clear login attempts on successful login
async function clearLoginAttempts(identifier: string): Promise<void> {
  try {
    const { db } = await import("./db");
    const { sql } = await import("drizzle-orm");
    const normId = (identifier || '').trim().toLowerCase();
    await db.execute(sql`DELETE FROM login_attempts WHERE LOWER(TRIM(identifier)) = ${normId}`);
  } catch (error) {
    console.error('Error clearing login attempts:', error);
  }
}
// ============ End Login Security ============

// Active users tracking: see ./activeUsers

// Define the type expected by the client components for this route
// Note: Adjust fields based on what's *actually* needed by the client dropdowns

export async function registerRoutes(app: Express) {
  const httpServer = createServer(app);

  // Initialize test email service (in development)
  try {
    await setupTestEmailAccount();
  } catch (error) {
    console.error("Failed to setup test email account:", error);
  }

  // NOTE: Admin seeding removed for security - passwords should not be in source code
  // Admins must be manually created in the database 'admins' table
  // Admin check (verifyAdminSession) now uses the login session — see auth.ts

  // Rate limits per client IP (on top of the per-account lock)
  app.use(["/api/auth/login", "/api/auth/admin/login"],
    rateLimit({ windowMs: 15 * 60_000, max: 30, message: "Too many login attempts from this network. Please wait 15 minutes." }));
  app.use(["/api/auth/forgot-password", "/api/auth/admin/forgot-password"],
    rateLimit({ windowMs: 60 * 60_000, max: 10, message: "Too many reset requests. Please try again later." }));
  app.use(["/api/auth/reset-password", "/api/auth/admin/reset-password", "/api/auth/verify-reset-token"],
    rateLimit({ windowMs: 15 * 60_000, max: 30 }));
  app.use("/api/auth/admin/change-password",
    rateLimit({ windowMs: 15 * 60_000, max: 10, message: "Too many attempts. Please wait 15 minutes." }));

  // Initialize notices tables
  try {
    const { db } = await import("./db");
    const { sql } = await import("drizzle-orm");

    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS notices (
        id SERIAL PRIMARY KEY,
        subject TEXT NOT NULL,
        message TEXT NOT NULL,
        image_url TEXT,
        is_global BOOLEAN NOT NULL DEFAULT true,
        created_by TEXT NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);

    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS notice_recipients (
        id SERIAL PRIMARY KEY,
        notice_id INTEGER NOT NULL,
        department_id INTEGER NOT NULL
      )
    `);

    // Create visitors table for analytics
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS visitors (
        id SERIAL PRIMARY KEY,
        visitor_id TEXT NOT NULL,
        ip_address TEXT,
        user_agent TEXT,
        screen_resolution TEXT,
        timezone TEXT,
        language TEXT,
        visited_at TIMESTAMP NOT NULL DEFAULT NOW(),
        page_visited TEXT,
        department_id INTEGER
      )
    `);

    // Create active_user_snapshots table for graph history
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS active_user_snapshots (
        id SERIAL PRIMARY KEY,
        count INTEGER NOT NULL,
        admin_count INTEGER NOT NULL,
        department_count INTEGER NOT NULL,
        timestamp TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
    await ensureSnapshotColumns();

    // Create login_attempts table for brute force protection
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS login_attempts (
        id SERIAL PRIMARY KEY,
        identifier TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 1,
        last_attempt_at TIMESTAMP NOT NULL DEFAULT NOW(),
        locked_until TIMESTAMP
      )
    `);

    // Create salary_registers table
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS salary_registers (
        id SERIAL PRIMARY KEY,
        value TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        department_id INTEGER,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      )
    `);
  } catch (error) {
    console.error("Error initializing tables:", error);
  }

  // Admin auth routes
  app.post("/api/auth/admin/login", async (req, res) => {
    const { email, password, turnstileToken } = req.body;
    const clientIp = req.headers['x-forwarded-for'] as string || req.socket.remoteAddress || '';

    try {
      // Check if account is locked
      const lockStatus = await isAccountLocked(lockKey(email, req));
      if (lockStatus.locked) {
        const remainingMinutes = Math.ceil((lockStatus.remainingMs || 0) / 60000);
        return res.status(429).json({
          message: `Account locked. Try again in ${remainingMinutes} minutes.`,
          locked: true,
          remainingMinutes
        });
      }

      // Verify Turnstile CAPTCHA
      if (turnstileToken) {
        const isValidCaptcha = await verifyTurnstile(turnstileToken, clientIp);
        if (!isValidCaptcha) {
          return res.status(400).json({ message: "CAPTCHA verification failed. Please try again." });
        }
      } else if (process.env.TURNSTILE_SECRET_KEY) {
        // Only require CAPTCHA if configured
        return res.status(400).json({ message: "CAPTCHA verification required." });
      }

      const admin = await storage.getAdminByEmail(email);

      // Verify password
      if (!admin || admin.password !== password) {
        const attemptResult = await recordFailedAttempt(lockKey(email, req));
        if (attemptResult.locked) {
          return res.status(429).json({
            message: "Too many failed attempts. Account locked for 30 minutes.",
            locked: true,
            remainingMinutes: 30
          });
        }
        return res.status(401).json({
          message: `Invalid admin credentials. ${attemptResult.attemptsRemaining} attempts remaining.`,
          attemptsRemaining: attemptResult.attemptsRemaining
        });
      }

      // Clear failed attempts on successful login
      await clearLoginAttempts(lockKey(email, req));

      // Map DB role to frontend adminType
      const adminType = (admin.role === 'salary_admin' || admin.role === 'salary') ? 'salary' : 'super';

      // Start the login session (httpOnly cookie). The token below is only a
      // "logged in" marker for the browser; it carries no password.
      await regenerateKeeping(req);
      req.session.adminId = admin.id;
      req.session.adminPwFp = passwordFingerprint(admin.password);
      await saveSession(req);
      const sessionToken = crypto.randomBytes(24).toString('base64url');

      return res.json({
        role: "admin",
        adminType: adminType,
        adminName: admin.name || "Admin",
        userCode: admin.userCode,
        sectionRole: sectionRoleOf(admin),
        sessionToken: sessionToken,
        message: "Admin logged in successfully"
      });
    } catch (error) {
      console.error("Admin login error:", error);
      return res.status(500).json({ message: "Internal server error" });
    }
  });

  // Verify admin session (called on page load)
  // Who is logged in on this browser (used by the pages on load)
  app.get("/api/auth/session", async (req, res) => {
    try {
      const admin = await sessionAdmin(req);
      const departmentId = await sessionDepartmentId(req);
      res.json({
        admin: admin ? { id: admin.id, email: admin.email, name: admin.name, role: admin.role, userCode: admin.userCode, sectionRole: sectionRoleOf(admin) } : null,
        departmentId,
        staff: departmentId ? sessionStaff(req) : null,
      });
    } catch (error) {
      console.error("Session check error:", error);
      res.status(500).json({ message: "Could not check the login" });
    }
  });

  // Log out: { who: "admin" | "department" } ends that login; without it, both
  app.post("/api/auth/logout", async (req, res) => {
    const who = req.body?.who;
    if (who === "admin" || !who) { delete req.session.adminId; delete req.session.adminPwFp; }
    if (who === "department" || !who) {
      delete req.session.departmentId; delete req.session.deptPwFp;
      delete req.session.staffId; delete req.session.staffPwFp;
    }
    if (!req.session.adminId && !req.session.departmentId) {
      return req.session.destroy(() => {
        // Old host-only cookie and the shared-domain cookie
        res.clearCookie(SESSION_COOKIE);
        const domain = cookieDomainFor(req);
        if (domain) res.clearCookie(SESSION_COOKIE, { domain });
        res.json({ success: true });
      });
    }
    await saveSession(req).catch(() => {});
    res.json({ success: true });
  });

  app.post("/api/auth/admin/verify-session", async (req, res) => {
    try {
      const admin = await sessionAdmin(req);
      if (!admin) {
        return res.status(401).json({ valid: false, message: "Session expired - please log in again" });
      }

      // Map DB role to frontend adminType
      const adminType = (admin.role === 'salary_admin' || admin.role === 'salary') ? 'salary' : 'super';

      return res.json({
        valid: true,
        admin: {
          email: admin.email,
          name: admin.name || "Admin",
          role: adminType,
          userCode: admin.userCode,
          sectionRole: sectionRoleOf(admin)
        }
      });
    } catch (error) {
      console.error("Session verification error:", error);
      return res.status(500).json({ valid: false, message: "Verification failed" });
    }
  });

  // Clear entries route (Placed early to avoid shadowing)
  app.post("/api/attendance/:reportId/clear-entries", async (req, res) => {
    try {
      await storage.deleteEntriesForReport(Number(req.params.reportId));
      res.json({ message: "Entries cleared successfully" });
    } catch (error) {
      console.error("Error clearing entries:", error);
      res.status(500).json({ message: "Failed to clear entries" });
    }
  });

  // ============ Active Users Tracking Endpoints ============
  // Heartbeat - clients call this every 30 seconds to stay active

  app.post("/api/heartbeat", async (req, res) => {
    try {
      // Who this is comes from the login session, not from the browser
      const admin = await sessionAdmin(req);
      const deptId = admin ? null : await sessionDepartmentId(req);
      await touchStaff(req, admin, deptId, deptId ? sessionStaff(req) : null);
    } catch (error) {
      console.error("Heartbeat error:", error);
    }
    return res.json({ success: true });
  });

  // Logout - remove this browser session from active users
  app.post("/api/heartbeat/logout", async (req, res) => {
    endActive(req);
    return res.json({ success: true });
  });

  // Active users (admins only, via the /api/admin gate); super admins listed only for a super admin
  app.get("/api/admin/active-users", async (req, res) => {
    try {
      return res.json(activeUsersFor(await sessionAdmin(req)));
    } catch (error) {
      console.error("Error getting active users:", error);
      return res.status(500).json({ message: "Failed to get active users" });
    }
  });

  // Get active users history (for graph) - sourced from active_user_snapshots (Session State)
  app.get("/api/admin/active-users/history", async (req, res) => {
    try {
      // Per time bucket: count of each type and who was online (super admins only for a super admin)
      return res.json(await activeHistory(String(req.query.period || "6h"), await sessionAdmin(req)));
    } catch (error) {
      console.error("Error getting active users history:", error);
      return res.status(500).json({ message: "Failed to get history" });
    }
  });

  // Snapshot task - Every 1 minute
  setInterval(async () => {
    try {
      await saveSnapshot(); // counts per type + who was online; rows older than 35 days removed
    } catch (err) {
      console.error("Error saving active user snapshot:", err);
    }
  }, 60 * 1000); // Every 1 minute
  // ============ End Active Users Tracking Endpoints ============

  // ============ Visitor Analytics Endpoints ============
  // Track a visitor - called on page load
  app.post("/api/visitors/track", async (req, res) => {
    try {
      const { visitorId, screenResolution, timezone, language, pageVisited, departmentId } = req.body;

      if (!visitorId) {
        return res.status(400).json({ message: "visitorId is required" });
      }

      // Get IP from request (considering proxy headers)
      const ipAddress = req.headers['x-forwarded-for'] as string ||
        req.headers['x-real-ip'] as string ||
        req.socket.remoteAddress || '';
      const userAgent = req.headers['user-agent'] || '';

      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");

      // Insert visit record
      await db.execute(sql`
        INSERT INTO visitors (visitor_id, ip_address, user_agent, screen_resolution, timezone, language, page_visited, department_id, visited_at)
        VALUES (${visitorId}, ${ipAddress}, ${userAgent}, ${screenResolution || null}, ${timezone || null}, ${language || null}, ${pageVisited || null}, ${departmentId || null}, NOW())
      `);

      return res.json({ success: true });
    } catch (error) {
      console.error("Error tracking visitor:", error);
      return res.status(500).json({ message: "Failed to track visitor" });
    }
  });

  // Get visitor stats for admin dashboard
  app.get("/api/admin/visitor-stats", async (req, res) => {
    try {
      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");

      const now = new Date();
      const currentYear = now.getFullYear();
      const currentMonth = now.getMonth() + 1;

      // Calculate previous month
      const prevMonth = currentMonth === 1 ? 12 : currentMonth - 1;
      const prevYear = currentMonth === 1 ? currentYear - 1 : currentYear;

      // Get unique visitors for current month (by visitor_id fingerprint)
      const currentMonthResult = await db.execute(sql`
        SELECT COUNT(DISTINCT visitor_id) as unique_count, COUNT(*) as total_visits
        FROM visitors
        WHERE EXTRACT(YEAR FROM visited_at) = ${currentYear}
        AND EXTRACT(MONTH FROM visited_at) = ${currentMonth}
      `);

      // Get unique visitors for previous month
      const prevMonthResult = await db.execute(sql`
        SELECT COUNT(DISTINCT visitor_id) as unique_count, COUNT(*) as total_visits
        FROM visitors
        WHERE EXTRACT(YEAR FROM visited_at) = ${prevYear}
        AND EXTRACT(MONTH FROM visited_at) = ${prevMonth}
      `);

      // Get unique IPs for comparison (to show shared IP users)
      const currentMonthIPs = await db.execute(sql`
        SELECT COUNT(DISTINCT ip_address) as unique_ips
        FROM visitors
        WHERE EXTRACT(YEAR FROM visited_at) = ${currentYear}
        AND EXTRACT(MONTH FROM visited_at) = ${currentMonth}
      `);

      const prevMonthIPs = await db.execute(sql`
        SELECT COUNT(DISTINCT ip_address) as unique_ips
        FROM visitors
        WHERE EXTRACT(YEAR FROM visited_at) = ${prevYear}
        AND EXTRACT(MONTH FROM visited_at) = ${prevMonth}
      `);

      const currentStats = currentMonthResult.rows[0] as any || { unique_count: 0, total_visits: 0 };
      const prevStats = prevMonthResult.rows[0] as any || { unique_count: 0, total_visits: 0 };
      const currentIPs = currentMonthIPs.rows[0] as any || { unique_ips: 0 };
      const prevIPs = prevMonthIPs.rows[0] as any || { unique_ips: 0 };

      return res.json({
        currentMonth: {
          year: currentYear,
          month: currentMonth,
          uniqueVisitors: parseInt(currentStats.unique_count) || 0,
          totalVisits: parseInt(currentStats.total_visits) || 0,
          uniqueIPs: parseInt(currentIPs.unique_ips) || 0,
        },
        previousMonth: {
          year: prevYear,
          month: prevMonth,
          uniqueVisitors: parseInt(prevStats.unique_count) || 0,
          totalVisits: parseInt(prevStats.total_visits) || 0,
          uniqueIPs: parseInt(prevIPs.unique_ips) || 0,
        }
      });
    } catch (error) {
      console.error("Error getting visitor stats:", error);
      return res.status(500).json({ message: "Failed to get visitor stats" });
    }
  });
  // ============ End Visitor Analytics Endpoints ============

  // ============ n8n Webhook Proxy ============
  app.post("/api/chat-webhook", async (req, res) => {
    const n8nUrl = process.env.N8N_WEBHOOK_URL;

    if (!n8nUrl) {
      console.error("N8N_WEBHOOK_URL not configured");
      return res.status(500).json({ message: "Chat service not configured" });
    }

    try {
      const response = await fetch(n8nUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(req.body),
      });

      const data = await response.json();
      return res.json(data);
    } catch (error) {
      console.error("Error proxying chat request:", error);
      return res.status(500).json({ message: "Failed to process chat request" });
    }
  });

  // Password reset routes
  app.post("/api/auth/forgot-password", async (req, res) => {
    const { email } = req.body;

    try {
      // Check if email exists in departments (same answer either way: no account guessing)
      const department = await storage.getDepartmentByEmail(email);
      if (!department) {
        return res.json({ message: "If this email is registered, a password reset link has been sent to it" });
      }

      // Generate reset token (expires in 1 hour)
      const resetToken = uuid();
      const tokenExpiry = new Date(Date.now() + 3600000); // 1 hour from now

      // Store token in database
      await storage.storeResetToken(department.id, resetToken, tokenExpiry);

      // Create reset URL
      const baseUrl = process.env.NODE_ENV === 'production'
        ? 'https://salarysection.com'
        : 'http://localhost:5001';

      const resetUrl = `${baseUrl}/reset-password?token=${resetToken}&email=${encodeURIComponent(email)}`;

      // Send email with reset link
      const emailResult = await sendPasswordResetEmail(email, resetUrl, false);

      const response: any = {
        message: "Password reset link has been sent to your email"
      };

      // For development only - include reset token and preview URL
      if (process.env.NODE_ENV !== 'production') {
        response.resetToken = resetToken;
        response.resetUrl = resetUrl;

        if (emailResult.previewUrl) {
          response.emailPreviewUrl = emailResult.previewUrl;
        }

        // Include isEthereal flag for UI customization
        response.isEthereal = emailResult.isEthereal;
      }

      return res.json(response);
    } catch (error) {
      console.error("Forgot password error:", error);
      return res.status(500).json({ message: "Failed to process password reset request" });
    }
  });

  app.post("/api/auth/reset-password", async (req, res) => {
    const { email, token, newPassword } = req.body;

    try {
      // Validate that all required fields are present
      if (!email || !token || !newPassword) {
        return res.status(400).json({ message: "Missing required fields" });
      }

      // Find department by email
      const department = await storage.getDepartmentByEmail(email);
      if (!department) {
        return res.status(400).json({ message: "Invalid or expired token" });
      }

      // Verify token validity
      const isValidToken = await storage.validateResetToken(department.id, token);
      if (!isValidToken) {
        return res.status(400).json({ message: "Invalid or expired token" });
      }

      // Update password
      await storage.updateDepartment(department.id, { password: newPassword });

      // Clear used token
      await storage.clearResetToken(department.id);

      return res.json({ message: "Password has been reset successfully" });
    } catch (error) {
      console.error("Reset password error:", error);
      return res.status(500).json({ message: "Failed to reset password" });
    }
  });

  // Admin forgot/reset password routes
  app.post("/api/auth/admin/forgot-password", async (req, res) => {
    const { email } = req.body;

    try {
      // Query database for admin email (same answer either way: no account guessing)
      const admin = typeof email === 'string' ? await storage.getAdminByEmail(email) : undefined;

      if (!admin) {
        return res.json({ message: "If this email is registered, a password reset link has been sent to it" });
      }

      // Reset token (1 hour), stored hashed in the database
      const resetToken = await createResetToken('admin', admin.email);

      // Create reset URL
      const baseUrl = process.env.NODE_ENV === 'production'
        ? 'https://salarysection.com'
        : 'http://localhost:5001';

      const resetUrl = `${baseUrl}/admin/reset-password?token=${resetToken}&email=${encodeURIComponent(email)}`;

      // Send email with reset link
      const emailResult = await sendPasswordResetEmail(email, resetUrl, true);

      const response: any = {
        message: "Password reset link has been sent to your email"
      };

      // For development only - include reset token and preview URL
      if (process.env.NODE_ENV !== 'production') {
        response.resetToken = resetToken;
        response.resetUrl = resetUrl;

        if (emailResult.previewUrl) {
          response.emailPreviewUrl = emailResult.previewUrl;
        }

        // Include isEthereal flag for UI customization
        response.isEthereal = emailResult.isEthereal;
      }

      return res.json(response);
    } catch (error) {
      console.error("Admin forgot password error:", error);
      return res.status(500).json({ message: "Failed to process admin password reset request" });
    }
  });

  app.post("/api/auth/admin/reset-password", async (req, res) => {
    const { email, token, newPassword } = req.body;

    try {
      // Validate that all required fields are present
      if (!email || !token || !newPassword || typeof newPassword !== 'string') {
        return res.status(400).json({ message: "Missing required fields" });
      }
      if (newPassword.length < 6) {
        return res.status(400).json({ message: "Password must be at least 6 characters" });
      }

      const admin = await storage.getAdminByEmail(email);
      if (!admin || !(await isResetTokenValid('admin', admin.email, token))) {
        return res.status(400).json({ message: "Invalid or expired token" });
      }

      // Save the new password; old logins of this admin end (session check)
      await storage.updateAdmin(admin.id, { password: newPassword });
      await clearResetToken('admin', admin.email);

      return res.json({ message: "Admin password has been reset successfully" });
    } catch (error) {
      console.error("Admin reset password error:", error);
      return res.status(500).json({ message: "Failed to reset admin password" });
    }
  });

  // Logged-in admin changes their own password (current password needed).
  // This login stays; the admin's other logins end (session password check).
  app.post("/api/auth/admin/change-password", async (req, res) => {
    try {
      const admin = await sessionAdmin(req);
      if (!admin) return res.status(401).json({ message: "Please log in again" });

      const { currentPassword, newPassword, confirmPassword } = req.body || {};
      if (typeof currentPassword !== "string" || typeof newPassword !== "string" || !currentPassword || !newPassword) {
        return res.status(400).json({ message: "Please fill in all fields" });
      }
      if (String(admin.password) !== currentPassword) {
        return res.status(400).json({ message: "Current password is not correct" });
      }
      if (newPassword.length < 8) {
        return res.status(400).json({ message: "New password must be at least 8 characters" });
      }
      if (newPassword.trim() !== newPassword) {
        return res.status(400).json({ message: "New password cannot start or end with a space" });
      }
      if (typeof confirmPassword === "string" && confirmPassword !== newPassword) {
        return res.status(400).json({ message: "New password and confirmation do not match" });
      }
      if (newPassword === currentPassword) {
        return res.status(400).json({ message: "New password must be different from the current one" });
      }

      const updated = await storage.updateAdmin(admin.id, { password: newPassword });
      req.session.adminPwFp = passwordFingerprint(updated.password);
      await saveSession(req);
      return res.json({ message: "Password changed" });
    } catch (error) {
      console.error("Admin change password error:", error);
      return res.status(500).json({ message: "Could not change the password" });
    }
  });

  // Endpoint to verify reset token validity (for frontend check)
  app.post("/api/auth/verify-reset-token", async (req, res) => {
    const { email, token, isAdmin } = req.body;

    if (!email || !token) {
      return res.status(400).json({ valid: false, message: "Missing fields" });
    }

    try {
      if (isAdmin) {
        // Validation for Admin (token stored hashed in the database)
        const valid = await isResetTokenValid('admin', email, token);
        return res.status(200).json(valid ? { valid: true } : { valid: false, message: "Invalid or expired token" });
      } else {
        // Validation for Department
        const department = await storage.getDepartmentByEmail(email);
        if (!department) {
          return res.status(200).json({ valid: false, message: "Invalid or expired token" });
        }

        const isValid = await storage.validateResetToken(department.id, token);
        // validateResetToken checks both equality and expiry

        return res.json({ valid: isValid });
      }
    } catch (error) {
      console.error("Token verification error:", error);
      return res.status(500).json({ valid: false, message: "Server error" });
    }
  });

  // Auth routes
  // Self-registration is closed: it could take over an existing department's login.
  // Department logins are created by an admin (Users page).
  app.post("/api/auth/register", (_req, res) => {
    res.status(403).json({ message: "Registration is closed. Please contact the Salary Section to get a login." });
  });

  // Auth routes
  app.post("/api/auth/login", async (req, res) => {
    try {
      const { email, password, turnstileToken } = req.body;
      const clientIp = req.headers['x-forwarded-for'] as string || req.socket.remoteAddress || '';

      // Check if account is locked
      const lockStatus = await isAccountLocked(lockKey(email, req));
      if (lockStatus.locked) {
        const remainingMinutes = Math.ceil((lockStatus.remainingMs || 0) / 60000);
        return res.status(429).json({
          message: `Account locked. Try again in ${remainingMinutes} minutes.`,
          locked: true,
          remainingMinutes
        });
      }

      // Verify Turnstile CAPTCHA
      if (turnstileToken) {
        const isValidCaptcha = await verifyTurnstile(turnstileToken, clientIp);
        if (!isValidCaptcha) {
          return res.status(400).json({ message: "CAPTCHA verification failed. Please try again." });
        }
      } else if (process.env.TURNSTILE_SECRET_KEY) {
        return res.status(400).json({ message: "CAPTCHA verification required." });
      }

      const department = await storage.getDepartmentByEmail(email);

      // Not a department e-mail: maybe a staff login of a department (e-Office)
      if (!department) {
        const staff = await findStaffForLogin(email, String(password ?? ""));
        if (staff) {
          await clearLoginAttempts(lockKey(email, req));
          await regenerateKeeping(req);
          req.session.departmentId = Number(staff.department_id);
          req.session.staffId = Number(staff.id);
          req.session.staffPwFp = passwordFingerprint(staff.password_hash);
          delete req.session.deptPwFp;
          await saveSession(req);
          const dept = await storage.getDepartment(Number(staff.department_id));
          return res.json({
            success: true,
            department: {
              id: dept!.id,
              name: dept!.name,
              email: dept!.email,
              hodName: dept!.hodName,
              hodTitle: dept!.hodTitle
            },
            staff: { id: Number(staff.id), name: staff.name, role: staff.role, email: staff.email, designation: staff.designation },
          });
        }
      }

      if (!department) {
        const attemptResult = await recordFailedAttempt(lockKey(email, req));
        if (attemptResult.locked) {
          return res.status(429).json({
            message: "Too many failed attempts. Account locked for 30 minutes.",
            locked: true,
            remainingMinutes: 30
          });
        }
        return res.status(401).json({
          message: `Invalid credentials. ${attemptResult.attemptsRemaining} attempts remaining.`,
          attemptsRemaining: attemptResult.attemptsRemaining
        });
      }

      // Make sure both passwords are strings
      const storedPassword = String(department.password);
      const providedPassword = String(password);

      if (storedPassword !== providedPassword) {
        const attemptResult = await recordFailedAttempt(lockKey(email, req));
        if (attemptResult.locked) {
          return res.status(429).json({
            message: "Too many failed attempts. Account locked for 30 minutes.",
            locked: true,
            remainingMinutes: 30
          });
        }
        return res.status(401).json({
          message: `Invalid credentials. ${attemptResult.attemptsRemaining} attempts remaining.`,
          attemptsRemaining: attemptResult.attemptsRemaining
        });
      }

      // Clear failed attempts on successful login
      await clearLoginAttempts(lockKey(email, req));

      // Start the login session (httpOnly cookie)
      await regenerateKeeping(req);
      req.session.departmentId = department.id;
      req.session.deptPwFp = passwordFingerprint(department.password);
      await saveSession(req);

      // Update last login timestamp
      try {
        const { db } = await import("./db");
        const { sql } = await import("drizzle-orm");
        await db.execute(sql`UPDATE departments SET last_login = NOW() WHERE id = ${department.id}`);
      } catch (err) {
        console.error('Failed to update lastLogin:', err);
      }

      // Return the department data
      res.json({
        success: true,
        department: {
          id: department.id,
          name: department.name,
          email: department.email,
          hodName: department.hodName,
          hodTitle: department.hodTitle
        }
      });
    } catch (error) {
      console.error('Login error:', error);
      res.status(500).json({ message: "Login failed" });
    }
  });

  // Ensure uploads directory exists with proper permissions
  const uploadDir = path.join(__dirname, '../uploads');

  try {
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true, mode: 0o755 });
    } else {
      // Check if directory is writable
      try {
        // Try to write a test file to verify permissions
        const testFile = path.join(uploadDir, '_test_write.txt');
        fs.writeFileSync(testFile, 'test');
        fs.unlinkSync(testFile);
      } catch (err) {
        console.error("Upload directory exists but is not writable:", err);
      }
    }
  } catch (err) {
    console.error("Error checking/creating uploads directory:", err);
  }

  // Configure multer for file uploads
  const fileStorage = multer.diskStorage({
    destination: function (req, file, cb) {
      cb(null, uploadDir);
    },
    filename: function (req, file, cb) {
      // Extension from the checked file type, never from the user's file name
      cb(null, safeUploadName(file.fieldname.replace(/[^A-Za-z0-9_-]/g, ''), file));
    }
  });

  const upload = multer({
    storage: fileStorage,
    fileFilter: (req, file, cb) => {
      const allowedTypes = ['image/jpeg', 'image/png', 'image/gif', 'application/pdf', 'image/webp'];


      if (allowedTypes.includes(file.mimetype)) {
        cb(null, true);
      } else {
        console.error(`File rejected: ${file.originalname} (${file.mimetype}) - Invalid mimetype`);
        cb(null, false);
      }
    },
    limits: {
      fileSize: 10 * 1024 * 1024 // 10MB limit
    }
  });

  // Uploaded files are served in index.ts (behind the login / ownership check)

  // Multi-file upload fields configuration
  const documentFields = [
    { name: 'panCardDoc', maxCount: 1 },
    { name: 'bankAccountDoc', maxCount: 1 },
    { name: 'aadharCardDoc', maxCount: 1 },
    { name: 'officeMemoDoc', maxCount: 1 },
    { name: 'joiningReportDoc', maxCount: 1 },
    { name: 'termExtensionDoc', maxCount: 1 }
  ];

  // Get all department names (for UI lists, etc.)
  app.get("/api/department-names", async (req, res) => {
    try {
      const names = await storage.getAllDepartmentNames();
      res.json(names);
    } catch (error) {
      console.error("Error fetching department names:", error);
      res.status(500).json({ message: "Failed to fetch department names" });
    }
  });

  // Get available departments (for registration dropdown)
  app.get("/api/departments", async (req, res) => {

    try {
      let departmentList: Array<{ id: number; name: string; code?: string | null; email?: string | null; attendancePermitted?: boolean; employeeCount?: number; lastLogin?: Date | string | null }> = [];

      if (req.query.registeredOnly === 'true') {
        const registeredDepartments = await storage.getAllDepartments();
        const employeeCounts = await storage.getEmployeeCountsByDepartment();

        departmentList = registeredDepartments.map(dept => ({
          id: dept.id,
          name: dept.name,
          code: null,
          email: dept.email,
          attendancePermitted: dept.attendancePermitted,
          allowSupplementaryReport: dept.allowSupplementaryReport,
          allowReportingEmployees: !!(dept as any).allowReportingEmployees,
          employeeCount: employeeCounts.get(dept.id) || 0,
          lastLogin: dept.lastLogin || null
        }));
      } else {
        // Simply fetch all departments from department_names table
        const allDepartmentNames = await storage.getAllDepartmentNames();
        departmentList = allDepartmentNames.map(deptName => ({
          id: deptName.id,
          name: deptName.name,
          code: deptName.code
        }));
      }

      // Log sample of results
      if (departmentList.length > 0) {
      }

      res.json(departmentList);

    } catch (error) {
      console.error('[GET /api/departments] Error:', error);
      res.status(500).json({
        message: "Failed to fetch departments",
        error: error instanceof Error ? error.message : String(error)
      });
    }
  });

  // Check if EPID exists
  app.get("/api/employees/check-epid", async (req, res) => {
    try {
      const epid = req.query.epid as string;
      if (!epid) {
        return res.json({ exists: false });
      }

      const employee = await storage.getEmployeeByEpid(epid);

      if (employee) {
        const department = await storage.getDepartment(employee.departmentId);
        return res.json({
          exists: true,
          employee: {
            name: employee.name,
            departmentName: department?.name || "Unknown Department"
          }
        });
      }

      return res.json({ exists: false });
    } catch (error) {
      console.error("Error checking EPID:", error);
      res.status(500).json({ message: "Failed to check EPID" });
    }
  });

  // Get employees for a department
  app.get("/api/departments/:departmentId/employees", async (req, res) => {
    try {
      const departmentId = Number(req.params.departmentId);

      // Verify department exists
      const department = await storage.getDepartment(departmentId);
      if (!department) {
        return res.status(404).json({ message: "Department not found" });
      }

      const employees = await storage.getEmployeesByDepartment(departmentId);

      // Fetch app settings to check field visibility
      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");
      const fieldVis = await getFieldVisibility();

      // Reporting employees: which of these employees currently report at another department
      let reportingMap = new Map<number, any>();
      try {
        reportingMap = await getActiveAttachmentMap(employees.map(e => e.id));
        if (reportingMap.size > 0) {
          const hostIds = [...new Set([...reportingMap.values()].map((a: any) => a.hostDepartmentId))];
          const hostRows = await db.execute(sql`SELECT id, name FROM departments WHERE id IN (${sql.join(hostIds.map(i => sql`${i}`), sql`, `)})`);
          const hostNames = new Map((hostRows.rows as any[]).map(r => [Number(r.id), r.name]));
          for (const a of reportingMap.values()) (a as any).hostDepartmentName = hostNames.get((a as any).hostDepartmentId) || 'Unknown';
        }
      } catch (e) {
        console.error('[Reporting] Could not load reporting info for employee list:', e);
      }

      // Transform the response to match the expected format and filter sensitive fields
      const transformedEmployees = employees.map(emp => ({
        ...emp,
        ...(reportingMap.has(emp.id) ? {
          reportingAt: {
            id: reportingMap.get(emp.id).id,
            hostDepartmentId: reportingMap.get(emp.id).hostDepartmentId,
            hostDepartmentName: reportingMap.get(emp.id).hostDepartmentName,
            fromDate: reportingMap.get(emp.id).fromDate,
          }
        } : {}),
        departmentName: department.name,
      })).map(emp => maskEmployee(emp, fieldVis)); // hide fields switched off in Settings

      res.json(transformedEmployees);
    } catch (error) {
      console.error('Error fetching department employees:', error);
      res.status(500).json({ message: "Failed to fetch employees" });
    }
  });

  // Create employee (department)
  app.post("/api/departments/:departmentId/employees", upload.fields(documentFields), async (req, res) => {
    try {
      const departmentId = Number(req.params.departmentId);

      // Debug uploaded files in development mode
      if (process.env.NODE_ENV !== 'production') {
        if (req.files) {
          Object.entries(req.files as { [fieldname: string]: Express.Multer.File[] }).forEach(([key, files]) => {
            files.forEach(file => {
            });
          });
        }
      }

      // Handle uploaded files
      const files = req.files as { [fieldname: string]: Express.Multer.File[] };
      const employeeData = {
        ...req.body,
        departmentId,
        isActive: "active",
        // Preserve existing URLs if files aren't being updated
        panCardUrl: files?.panCardDoc ? `/uploads/${files.panCardDoc[0].filename}` : req.body.panCardUrl || null,
        bankProofUrl: files?.bankAccountDoc ? `/uploads/${files.bankAccountDoc[0].filename}` : req.body.bankProofUrl || null,
        aadharCardUrl: files?.aadharCardDoc ? `/uploads/${files.aadharCardDoc[0].filename}` : req.body.aadharCardUrl || null,
        officeMemoUrl: files?.officeMemoDoc ? `/uploads/${files.officeMemoDoc[0].filename}` : req.body.officeMemoUrl || null,
        joiningReportUrl: files?.joiningReportDoc ? `/uploads/${files.joiningReportDoc[0].filename}` : req.body.joiningReportUrl || null,
        termExtensionUrl: files?.termExtensionDoc ? `/uploads/${files.termExtensionDoc[0].filename}` : req.body.termExtensionUrl || null
      };

      // Log URLs in development mode
      if (process.env.NODE_ENV !== 'production') {
      }

      if (typeof employeeData.epid === "string") employeeData.epid = employeeData.epid.trim().toUpperCase();
      if (employeeData.epid) {
        const existingEmployee = await storage.getEmployeeByEpid(employeeData.epid);
        if (existingEmployee) {
          const dept = await storage.getDepartment(existingEmployee.departmentId);
          return res.status(400).json({
            message: `Duplicate EPID: This employee ID is already assigned to ${existingEmployee.name}, ${existingEmployee.designation || 'No Designation'}, ${dept?.name || 'Unknown Department'}`,
            details: 'Duplicate EPID'
          });
        }
      }

      const parsedData = insertEmployeeSchema.parse(employeeData);
      const kindError = employeeKindError(parsedData, () => true)
        ?? normalizePayrollFields(parsedData as any, isLetterEpid(parsedData.epid))
        ?? (isLetterEpid(parsedData.epid) ? await applyBankList(parsedData as any) : null);
      if (kindError) return res.status(400).json({ message: kindError, details: kindError });

      const employee = await storage.createEmployee(parsedData);
      res.status(201).json(employee);
    } catch (error) {
      console.error('Error creating employee:', error);
      if (error instanceof Error) {
        res.status(400).json({
          message: "Invalid employee data",
          details: error.message,
          stack: error.stack
        });
      } else {
        res.status(400).json({
          message: "Invalid employee data",
          details: String(error)
        });
      }
    }
  });

  // Update employee (admin)
  app.patch("/api/employees/:id", upload.fields(documentFields), async (req, res) => {
    try {
      const employeeId = Number(req.params.id);

      // Get current employee state for audit logging
      const currentEmployee = await storage.getEmployee(employeeId);
      if (!currentEmployee) {
        return res.status(404).json({ message: "Employee not found" });
      }

      // Handle uploaded files
      const files = req.files as { [fieldname: string]: Express.Multer.File[] };
      const updates = {
        ...req.body,
        // Only update URLs if new files are uploaded
        ...(files?.panCardDoc && { panCardUrl: `/uploads/${files.panCardDoc[0].filename}` }),
        ...(files?.bankAccountDoc && { bankProofUrl: `/uploads/${files.bankAccountDoc[0].filename}` }),
        ...(files?.aadharCardDoc && { aadharCardUrl: `/uploads/${files.aadharCardDoc[0].filename}` }),
        ...(files?.officeMemoDoc && { officeMemoUrl: `/uploads/${files.officeMemoDoc[0].filename}` }),
        ...(files?.joiningReportDoc && { joiningReportUrl: `/uploads/${files.joiningReportDoc[0].filename}` }),
        ...(files?.termExtensionDoc && { termExtensionUrl: `/uploads/${files.termExtensionDoc[0].filename}` })
      };
      delete (updates as any).epfLetterUrl; delete (updates as any).epfLetterAt; // only via /api/employees/:id/epf-letter

      // Guard: Block department change if employee has attendance in current month
      // The form may send departments.id (edit-employee-form) or department_names.id (admin employees page)
      if (updates.departmentId) {
        const sentDeptId = Number(updates.departmentId);

        // If sent value equals current departments.id, department is NOT changing
        if (sentDeptId !== currentEmployee.departmentId) {
          // Could be a department_names.id â€” check if it resolves to the same department
          const currentDept = await storage.getDepartment(currentEmployee.departmentId);
          const deptNameResult = await db.execute(sql`
            SELECT dept_name FROM department_names WHERE id = ${sentDeptId} LIMIT 1
          `);

          let isDepartmentActuallyChanging = true;

          // If the sent ID is a department_names entry, compare names
          if (deptNameResult.rows.length > 0 && currentDept) {
            const sentDeptName = (deptNameResult.rows[0] as any).dept_name;
            if (sentDeptName === currentDept.name) {
              isDepartmentActuallyChanging = false; // Same department, different ID system
            }
          }

          if (isDepartmentActuallyChanging) {
            const attendanceCheck = await checkEmployeeAttendanceBlocksTransfer(storage, employeeId);
            if (attendanceCheck.blocked) {
              return res.status(400).json({ message: attendanceCheck.message });
            }

            // --- Auto-Cancel Transfer Request Logic ---
            // If the admin is forcing a department change, any pending transfer requests should be auto-cancelled
            const pendingRequest = await storage.getTransferRequestByEmployee(employeeId);
            if (pendingRequest) {
              const adminInitiator = ((req as any).user?.email) || "System Admin";
              const autoRemark = `Auto-cancelled by ${adminInitiator} because employee's department was changed manually via Admin Dashboard.`;

              await storage.updateTransferRequest(pendingRequest.id, {
                status: 'cancelled',
                remarks: pendingRequest.remarks ? `${pendingRequest.remarks}\n\n[ADMIN CANCELLED]: ${autoRemark}` : `[ADMIN CANCELLED]: ${autoRemark}`,
                processedAt: new Date()
              });

              // Clear the employee's badge flag
              updates.transferStatus = null;
            }
          }
        }
      }
      if (typeof updates.epid === "string") updates.epid = updates.epid.trim().toUpperCase();
      if (updates.epid && updates.epid !== currentEmployee.epid) {
        const existingEmployee = await storage.getEmployeeByEpid(updates.epid);
        if (existingEmployee && existingEmployee.id !== employeeId) {
          const dept = await storage.getDepartment(existingEmployee.departmentId);
          return res.status(400).json({
            message: `Duplicate EPID: This employee ID is already assigned to ${existingEmployee.name}, ${existingEmployee.designation || 'No Designation'}, ${dept?.name || 'Unknown Department'}`,
            details: 'Duplicate EPID'
          });
        }
      }

      // Hidden fields reach the form blank — never let that blank overwrite the stored value
      const safeUpdates = stripHiddenUpdates(updates, await getFieldVisibility(), updates.epid ?? (currentEmployee as any)?.epid);
      if (Object.keys(safeUpdates).length === 0) return res.json(currentEmployee); // nothing left to change

      // EPID kind rules (letter EPID → fund statuses, ACC/BIL/STU/OTH, term expiry required).
      // Only fields that actually change are judged, so old records stay editable otherwise.
      if (typeof safeUpdates.epid === "string") safeUpdates.epid = safeUpdates.epid.trim().toUpperCase();
      {
        const cur: any = currentEmployee;
        const payErr = ("salary_asstt" in safeUpdates ? await sectionCodeRefusal(req, (safeUpdates as any).salary_asstt, cur.salary_asstt) : null)
          ?? normalizePayrollFields(safeUpdates, isLetterEpid(safeUpdates.epid ?? cur.epid), cur)
          ?? (isLetterEpid(safeUpdates.epid ?? cur.epid) ? await applyBankList(safeUpdates, cur) : null);
        if (payErr) return res.status(400).json({ message: payErr, details: payErr });
        const norm = (v: any) => String(v ?? "").trim().toUpperCase();
        const merged = { ...cur, ...safeUpdates };
        const kindError = employeeKindError(merged, (f) =>
          f in safeUpdates && norm((safeUpdates as any)[f]) !== norm(cur[f]));
        if (kindError) return res.status(400).json({ message: kindError, details: kindError });
      }
      const employee = await storage.updateEmployee(employeeId, safeUpdates);

      // Log changes
      // Attempt to get user info, default to generic admin if not present
      // Note: req.user is usually populated by auth middleware
      let user = (req as any).user;
      const session = (req as any).session;

      // The admin of the login session (the email:password token below is no longer issued)
      if (!user) {
        const sAdmin = await sessionAdmin(req).catch(() => null);
        if (sAdmin) user = { email: sAdmin.email, role: sAdmin.role, name: sAdmin.name };
      }

      // Older clients: x-session-token as base64 email:password
      const sessionToken = req.headers['x-session-token'];

      if (!user && typeof sessionToken === 'string' && sessionToken) {
        try {
          const decoded = Buffer.from(sessionToken, 'base64').toString('utf-8');

          // Format is email:password (simple basic auth style used in this app)
          const parts = decoded.split(':');
          if (parts.length >= 2) {
            const email = parts[0];
            const password = parts.slice(1).join(':'); // Handle passwords with colons

            const admin = await storage.getAdminByEmail(email);
            if (admin) {
              if (admin.password === password) {
                user = {
                  email: admin.email,
                  role: admin.role, // Should be 'super_admin' or 'salary_admin'
                  name: admin.name
                };
              } else {
              }
            } else {
            }
          }
        } catch (e) {
          console.error('Token parsing failed', e);
        }
      }

      // Log changes only if NOT Super Admin (as requested)
      // Check for both 'super' and 'super_admin' (correct DB value)
      const role = user?.role || session?.admin?.role;

      if (role !== 'super' && role !== 'super_admin') {
        const changedBy = user?.email || session?.admin?.email || 'salary.fo@amu.ac.in';
        const changedByRole = role || 'salary_admin';

        await storage.logEmployeeChanges(
          employeeId,
          currentEmployee,
          safeUpdates,
          changedBy,
          changedByRole,
          undefined // No department ID for admin updates
        );
      }

      res.json(employee);
    } catch (error) {
      console.error('Error updating employee:', error);
      res.status(400).json({ message: "Invalid employee update" });
    }
  });

  // Add this new route for department employee updates
  app.patch("/api/departments/:departmentId/employees/:id", upload.fields(documentFields), async (req, res) => {
    try {
      const departmentId = Number(req.params.departmentId);
      const employeeId = Number(req.params.id);

      // Verify employee belongs to department
      const employee = await storage.getEmployee(employeeId);
      if (!employee || employee.departmentId !== departmentId) {
        return res.status(404).json({ message: "Employee not found in department" });
      }

      // Get department info for audit logging
      const department = await storage.getDepartment(departmentId);


      // Log files received (if any)
      if (req.files && Object.keys(req.files).length > 0) {
        const filesInfo = Object.entries(req.files as { [fieldname: string]: Express.Multer.File[] })
          .map(([key, files]) => {
            return `${key}: ${files.map(f => `${f.filename} (${f.size} bytes, ${f.mimetype})`).join(', ')}`;
          });
        filesInfo.forEach(info => console.log(`- ${info}`));
      } else {
      }

      // Log body data

      // Handle uploaded files exactly like admin route
      const files = req.files as { [fieldname: string]: Express.Multer.File[] };
      let updates: any = {
        ...req.body,
        // Only update URLs if new files are uploaded (same as admin side)
        ...(files?.panCardDoc && { panCardUrl: `/uploads/${files.panCardDoc[0].filename}` }),
        ...(files?.bankAccountDoc && { bankProofUrl: `/uploads/${files.bankAccountDoc[0].filename}` }),
        ...(files?.aadharCardDoc && { aadharCardUrl: `/uploads/${files.aadharCardDoc[0].filename}` }),
        ...(files?.officeMemoDoc && { officeMemoUrl: `/uploads/${files.officeMemoDoc[0].filename}` }),
        ...(files?.joiningReportDoc && { joiningReportUrl: `/uploads/${files.joiningReportDoc[0].filename}` }),
        ...(files?.termExtensionDoc && { termExtensionUrl: `/uploads/${files.termExtensionDoc[0].filename}` })
      };
      delete updates.epfLetterUrl; delete updates.epfLetterAt; // only via /api/employees/:id/epf-letter

      // Hidden fields reach the form blank — never let that blank overwrite the stored value
      updates = stripHiddenUpdates(updates, await getFieldVisibility(), updates.epid ?? (employee as any)?.epid);
      if (Object.keys(updates).length === 0) return res.json(employee); // nothing left to change

      // EPID kind rules + payroll fields (same checks as the admin update route)
      {
        const cur: any = employee;
        const epidAfter = typeof updates.epid === "string" ? updates.epid.trim().toUpperCase() : cur.epid;
        if (typeof updates.epid === "string") updates.epid = epidAfter;
        const payErr = normalizePayrollFields(updates, isLetterEpid(epidAfter), cur)
          ?? (isLetterEpid(epidAfter) ? await applyBankList(updates, cur) : null);
        if (payErr) return res.status(400).json({ message: payErr, details: payErr });
        // What a department may change (see server/departmentEditRules.ts)
        const ruled = applyDepartmentEditRules(cur, updates);
        if (ruled.dropped.length) console.log(`[DeptEdit] ${cur.epid}: not allowed for a department, kept as stored: ${ruled.dropped.join(", ")}`);
        updates = ruled.updates;
        const norm = (v: any) => String(v ?? "").trim().toUpperCase();
        const kindError = employeeKindError({ ...cur, ...updates }, (f) =>
          f in updates && norm((updates as any)[f]) !== norm(cur[f]));
        if (kindError) return res.status(400).json({ message: kindError, details: kindError });
      }
      if (Object.keys(updates).length === 0) return res.json(employee);

      // Handle disable with reason and WEF date
      if (updates.isActive === 'disabled' && employee.isActive !== 'disabled') {
        // Validate disable reason and WEF date
        if (!updates.disableReason) {
          return res.status(400).json({ message: "Disable reason is required when disabling an employee" });
        }
        if (!updates.disableWefDate) {
          return res.status(400).json({ message: "With Effect From (WEF) date is required when disabling an employee" });
        }
        // Add disable metadata
        updates.disabledAt = new Date();
        updates.disabledBy = department?.email || 'unknown';
      }


      // Log changes before update (for audit trail)
      await storage.logEmployeeChanges(
        employeeId,
        employee,
        updates,
        department?.email || 'unknown',
        'department',
        departmentId
      );

      if (updates.epid && updates.epid !== employee.epid) {
        const existingEmployee = await storage.getEmployeeByEpid(updates.epid);
        if (existingEmployee && existingEmployee.id !== employeeId) {
          const dept = await storage.getDepartment(existingEmployee.departmentId);
          return res.status(400).json({
            message: `Duplicate EPID: This employee ID is already assigned to ${existingEmployee.name}, ${existingEmployee.designation || 'No Designation'}, ${dept?.name || 'Unknown Department'}`,
            details: 'Duplicate EPID'
          });
        }
      }

      const updatedEmployee = await storage.updateEmployee(employeeId, updates);
      res.json(updatedEmployee);
    } catch (error) {
      console.error('Error updating employee from department:', error);
      if (error instanceof Error) {
        res.status(400).json({
          message: "Invalid employee update",
          details: error.message,
          stack: error.stack
        });
      } else {
        res.status(400).json({
          message: "Invalid employee update",
          details: String(error)
        });
      }
    }
  });

  // ── EPF recommendation letter (Head of Department → Accounts Section) ──────────
  // Wage / fund staff (letter EPID) only. The department uploads it once (whether EPF is on
  // or off); after that only an admin (Accounts Section) can replace or remove it.
  async function epfLetterAccess(req: any, res: any): Promise<{ emp: any; isAdmin: boolean } | null> {
    const admin = await sessionAdmin(req);
    const deptId = admin ? null : await sessionDepartmentId(req);
    if (!admin && !deptId) { res.status(401).json({ message: "Please log in again" }); return null; }
    if (admin && admin.userCode === "VEW" && req.method !== "GET") { res.status(403).json({ message: "View-only account" }); return null; }
    const emp = await storage.getEmployee(Number(req.params.id));
    if (!emp || (!admin && Number(emp.departmentId) !== Number(deptId))) { res.status(404).json({ message: "Employee not found" }); return null; }
    if (!isLetterEpid(String(emp.epid ?? ""))) { res.status(400).json({ message: "The EPF letter is only for wage / fund staff" }); return null; }
    return { emp, isAdmin: !!admin };
  }
  const removeUpload = (url?: string | null) => {
    if (!url || !url.startsWith("/uploads/")) return;
    const f = path.join(uploadDir, path.basename(url));
    fs.promises.unlink(f).catch(() => {});
  };

  app.post("/api/employees/:id/epf-letter", upload.single("file"), async (req: any, res) => {
    const file = req.file as Express.Multer.File | undefined;
    try {
      const acc = await epfLetterAccess(req, res);
      if (!acc) { if (file) removeUpload(`/uploads/${file.filename}`); return; }
      if (!file) return res.status(400).json({ message: "Choose a picture of the letter" });
      if (!file.mimetype.startsWith("image/")) {
        removeUpload(`/uploads/${file.filename}`);
        return res.status(400).json({ message: "Only image files are allowed" });
      }
      const old = (acc.emp as any).epfLetterUrl as string | null;
      if (old && !acc.isAdmin) {
        removeUpload(`/uploads/${file.filename}`);
        return res.status(409).json({ message: "The EPF letter has already been uploaded. Only the Accounts Section can change it." });
      }
      const url = `/uploads/${file.filename}`;
      const [row] = await db.update(employees).set({ epfLetterUrl: url, epfLetterAt: new Date() })
        .where(eq(employees.id, acc.emp.id)).returning({ epfLetterUrl: employees.epfLetterUrl, epfLetterAt: employees.epfLetterAt });
      if (old && old !== url) removeUpload(old);
      console.log(`[EPF letter] ${acc.emp.epid}: uploaded by ${acc.isAdmin ? "admin" : "department"}`);
      res.json(row);
    } catch (error) {
      console.error("Error uploading EPF letter:", error);
      res.status(500).json({ message: "Could not save the EPF letter" });
    }
  });

  app.delete("/api/employees/:id/epf-letter", async (req: any, res) => {
    try {
      const acc = await epfLetterAccess(req, res);
      if (!acc) return;
      if (!acc.isAdmin) return res.status(403).json({ message: "Only the Accounts Section can remove the EPF letter" });
      const old = (acc.emp as any).epfLetterUrl as string | null;
      await db.update(employees).set({ epfLetterUrl: null, epfLetterAt: null }).where(eq(employees.id, acc.emp.id));
      removeUpload(old);
      console.log(`[EPF letter] ${acc.emp.epid}: removed by admin`);
      res.json({ epfLetterUrl: null, epfLetterAt: null });
    } catch (error) {
      console.error("Error removing EPF letter:", error);
      res.status(500).json({ message: "Could not remove the EPF letter" });
    }
  });

  // Upload route (file upload handler) - with PDF compression using Ghostscript
  app.post("/api/upload", upload.single("file"), async (req: any, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "No file uploaded" });
      }


      const baseUrl = process.env.NODE_ENV === 'production'
        ? 'https://salarysection.com'
        : `http://localhost:${process.env.PORT || 5001}`;

      let finalFilename = req.file.filename;
      let finalFileUrl = `${baseUrl}/uploads/${finalFilename}`;

      // Compress PDF files using Ghostscript for aggressive compression
      if (req.file.mimetype === 'application/pdf') {
        const filePath = path.join(uploadDir, req.file.filename);
        const originalSize = fs.statSync(filePath).size;

        const compressedFilename = req.file.filename.replace(/\.pdf$/i, '-compressed.pdf');
        const compressedFilePath = path.join(uploadDir, compressedFilename);

        try {
          const { execSync } = await import('child_process');

          // Try Ghostscript compression
          // -dPDFSETTINGS=/ebook gives good compression for scanned documents
          // /screen = lowest quality, smallest size (72 dpi)
          // /ebook = medium quality (150 dpi) - good balance
          // /printer = high quality (300 dpi)
          const gsCommand = process.platform === 'win32'
            ? `gswin64c -sDEVICE=pdfwrite -dCompatibilityLevel=1.4 -dPDFSETTINGS=/ebook -dNOPAUSE -dQUIET -dBATCH -sOutputFile="${compressedFilePath}" "${filePath}"`
            : `gs -sDEVICE=pdfwrite -dCompatibilityLevel=1.4 -dPDFSETTINGS=/ebook -dNOPAUSE -dQUIET -dBATCH -sOutputFile="${compressedFilePath}" "${filePath}"`;

          execSync(gsCommand, { timeout: 60000 }); // 60 second timeout

          // Check if compressed file was created and is smaller
          if (fs.existsSync(compressedFilePath)) {
            const compressedSize = fs.statSync(compressedFilePath).size;
            const reductionPercent = Math.round((1 - compressedSize / originalSize) * 100);


            if (compressedSize < originalSize * 0.95) { // Only use if at least 5% smaller
              // Delete original and use compressed
              fs.unlinkSync(filePath);
              finalFilename = compressedFilename;
              finalFileUrl = `${baseUrl}/uploads/${compressedFilename}`;
            } else {
              // Compressed file is not significantly smaller, delete it
              fs.unlinkSync(compressedFilePath);
            }
          }
        } catch (gsError: any) {

          // Fallback to pdf-lib basic compression
          try {
            const { PDFDocument } = await import('pdf-lib');
            const existingPdfBytes = fs.readFileSync(filePath);

            const pdfDoc = await PDFDocument.load(existingPdfBytes, {
              ignoreEncryption: true,
            });

            // Remove metadata
            pdfDoc.setTitle('');
            pdfDoc.setAuthor('');
            pdfDoc.setSubject('');
            pdfDoc.setKeywords([]);
            pdfDoc.setProducer('');
            pdfDoc.setCreator('');

            const compressedPdfBytes = await pdfDoc.save({
              useObjectStreams: true,
              addDefaultPage: false,
            });

            const compressedSize = compressedPdfBytes.length;
            const reductionPercent = Math.round((1 - compressedSize / originalSize) * 100);

            if (compressedSize < originalSize) {
              fs.writeFileSync(compressedFilePath, compressedPdfBytes);
              fs.unlinkSync(filePath);
              finalFilename = compressedFilename;
              finalFileUrl = `${baseUrl}/uploads/${compressedFilename}`;
            }
          } catch (pdfLibError) {
            console.error('pdf-lib compression also failed, keeping original:', pdfLibError);
          }
        }
      }

      res.json({ imageUrl: finalFileUrl, fileUrl: finalFileUrl });
    } catch (error) {
      console.error('Error uploading file:', error);
      res.status(500).json({ error: "Failed to upload file" });
    }
  });

  // â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  // OCR & Document Quality Validation Proxy
  // Forwards the uploaded file to the external FastAPI OCR service.
  // The bearer token is kept server-side (never exposed to the client).
  // If the OCR service is unavailable the endpoint returns 503 so the
  // frontend can fall back gracefully to its existing local checks.
  // â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  const ocrUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

  app.post("/api/ocr-validate", ocrUpload.single("file"), async (req: any, res) => {
    const ocrApiUrl = process.env.OCR_API_URL;
    const ocrApiToken = process.env.OCR_API_TOKEN;

    if (!ocrApiUrl || !ocrApiToken || ocrApiToken === "CHANGE_ME") {
      return res.status(503).json({ error: "OCR service not configured" });
    }

    if (!req.file) {
      return res.status(400).json({ error: "No file provided" });
    }

    try {
      let bufferToSend = req.file.buffer;
      let filenameToSend = req.file.originalname;

      // If PDF has more than 2 pages, optimize by sending only Page 1 (header/TX ID) and Last Page (signature/stamp) to OCR
      if (req.file.mimetype === 'application/pdf') {
        try {
          const { PDFDocument } = await import('pdf-lib');
          const srcDoc = await PDFDocument.load(req.file.buffer, { ignoreEncryption: true });
          const totalPages = srcDoc.getPageCount();

          if (totalPages > 2) {
            const trimmedDoc = await PDFDocument.create();
            const [firstPage, lastPage] = await trimmedDoc.copyPages(srcDoc, [0, totalPages - 1]);
            trimmedDoc.addPage(firstPage);
            trimmedDoc.addPage(lastPage);

            const trimmedBytes = await trimmedDoc.save({ useObjectStreams: true });
            bufferToSend = Buffer.from(trimmedBytes);
            console.log(`[OCR-Validate] Optimized multi-page PDF from ${totalPages} pages (${req.file.size} bytes) to 2 pages (${bufferToSend.length} bytes) for fast OCR verification.`);
          }
        } catch (trimErr) {
          console.warn('[OCR-Validate] PDF trimming failed, falling back to original file:', trimErr);
          bufferToSend = req.file.buffer;
        }
      }

      // Build multipart/form-data body using Node 18+ native FormData
      const form = new FormData();
      form.append(
        "file",
        new Blob([bufferToSend], { type: req.file.mimetype }),
        filenameToSend
      );
      // Which report is being uploaded (sent by the attendance page). A Revolving Funds
      // report is printed as the Finance Officer's "Muster Roll for Daily Wagers"; the hint
      // tells the OCR service (ignored if it does not use it).
      const isMusterRoll = String(req.body?.reportType || "") === "fund";
      form.append("document_type", isMusterRoll ? "muster_roll" : "attendance_report");

      const upstream = await fetch(ocrApiUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ocrApiToken}`,
          // Note: do NOT set Content-Type manually — fetch sets it with boundary automatically
        },
        body: form as any,
      });

      if (!upstream.ok) {
        const text = await upstream.text().catch(() => "");
        console.error(`OCR API returned ${upstream.status}: ${text}`);
        return res.status(502).json({ error: "OCR service error", detail: text });
      }

      const data = await upstream.json();

      // ── Supplementary Attendance Report: override "wrong document" rejection ──────────────
      // The external OCR API was trained on regular attendance reports. When a Supplementary
      // Attendance Report is uploaded, the header text ("Supplementary Attendance Report")
      // confuses the model and it returns document_acceptable=false with a "wrong document" message.
      // Fix: If the ONLY reason for rejection is document type mismatch (not image quality),
      // AND a valid transaction_id was detected → override to accepted.
      if (data.document_acceptable === false || data.quality_acceptable === false) {
        const msg = (data.message || '').toLowerCase();
        const isWrongDocTypeError = (
          msg.includes('wrong document') ||
          msg.includes('upload the attendance report') ||
          msg.includes('attendance report only') ||
          msg.includes('गलत दस्तावेज़') ||
          msg.includes('केवल attendance report')
        );
        // Only override if this is a document-type error (not an image quality error)
        const hasImageQualityError = (
          msg.includes('blurry') || msg.includes('dark') || msg.includes('blank') ||
          msg.includes('low resolution') ||
          // the Muster Roll is meant to be landscape
          (msg.includes('landscape') && !isMusterRoll) ||
          msg.includes('धुंधल') || msg.includes('खाली')
        );
        const hasValidTxId = data.transaction_id_extracted || data.transaction_id || data.content_checks?.transaction_id;

        // A Muster Roll (Revolving Funds report) is a different-looking document: any
        // non-quality rejection is overridden, as long as the image itself is readable.
        if ((isWrongDocTypeError || isMusterRoll) && !hasImageQualityError) {
          console.log(`[OCR-Validate] ${isMusterRoll ? 'Muster Roll' : 'Supplementary Attendance Report'} detected (wrong-doc-type override). Accepting document.`);
          data.document_acceptable = true;
          data.quality_acceptable = true;
          // Clear the rejection message so it shows as accepted
          data.message = isMusterRoll ? 'Document accepted (Muster Roll for Daily Wagers)' : 'Document accepted (Supplementary Attendance Report)';
          data.message_hindi = isMusterRoll ? 'दस्तावेज़ स्वीकृत (मस्टर रोल)' : 'दस्तावेज़ स्वीकृत (अनुपूरक उपस्थिति रिपोर्ट)';
        }
      }
      // ────────────────────────────────────────────────────────────────────────────────────────

      // Resilient Post-processing: Recover handwritten date if OCR missed it due to digit lookalikes
      if (!data.dispatch_date_found) {
        const textToInspect = data.region_ocr_text || data.text || "";
        const dateMatch = textToInspect.match(/(?:D\.?\s*Date|Date)[\s:]*([^\n\r]+)/i);
        if (dateMatch) {
          const candidate = dateMatch[1].trim();
          const normalized = candidate
            .replace(/^[\(\[{]/, '1')       // '(' or '[' misread for '1'
            .replace(/[;:]/g, '.')          // ':' or ';' misread for '.'
            .replace(/2626$/, '2026')       // '2626' misread for '2026'
            .replace(/2o2/gi, '202')        // '2o2' misread for '202'
            .replace(/[^0-9./-]/g, '')
            .trim();

          const m = normalized.match(/(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/);
          if (m) {
            const day = parseInt(m[1], 10);
            const month = parseInt(m[2], 10);
            let year = parseInt(m[3], 10);
            if (year < 100) year += 2000;
            if (day >= 1 && day <= 31 && month >= 1 && month <= 12 && year >= 2024 && year <= 2030) {
              const recoveredDate = `${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}/${year}`;
              console.log(`[OCR-Validate] Recovered handwritten dispatch date: ${recoveredDate} from candidate: "${candidate}"`);
              data.dispatch_date_found = true;
              data.dispatch_date_extracted = recoveredDate;
            }
          }

          // Fallback: If handwriting text is clearly present after "Date" (box is not blank), mark as found so user isn't blocked
          if (!data.dispatch_date_found && candidate.length >= 2 && /[0-9A-Za-z]/.test(candidate)) {
            console.log(`[OCR-Validate] Handwritten text detected in Date box ("${candidate}"), marking date as present.`);
            data.dispatch_date_found = true;
          }

          // If date is now found and there are no image quality rejections, approve document
          if (data.dispatch_date_found && data.quality_acceptable !== false) {
            data.document_acceptable = true;
            data.message = (data.message || "")
              .replace(/Please write date on document\s*\|\s*/gi, "")
              .replace(/\s*\|\s*Please write date on document/gi, "")
              .replace(/Please write date on document/gi, "Document accepted")
              .trim() || "Document accepted";

            data.message_hindi = (data.message_hindi || "")
              .replace(/कृपया दस्तावेज़ पर दिनांक लिखें\s*\|\s*/gi, "")
              .replace(/\s*\|\s*कृपया दस्तावेज़ पर दिनांक लिखें/gi, "")
              .replace(/कृपया दस्तावेज़ पर दिनांक लिखें/gi, "दस्तावेज़ स्वीकृत")
              .trim() || "दस्तावेज़ स्वीकृत";
          }
        }
      }

      // Resilient Post-processing: Recover handwritten dispatch number if OCR missed it
      if (!data.dispatch_number_found) {
        const textToInspect = data.region_ocr_text || data.text || "";
        const noMatch = textToInspect.match(/(?:D\.?\s*No\.?|Dispatch\s*No\.?)[\s:]*([A-Za-z0-9\/\-\.]+)/i);
        if (noMatch && noMatch[1].trim().length >= 1) {
          const recoveredNo = noMatch[1].trim();
          console.log(`[OCR-Validate] Recovered handwritten dispatch number: ${recoveredNo}`);
          data.dispatch_number_found = true;
          data.dispatch_number_extracted = recoveredNo;
        } else {
          // Check if any handwritten text exists after D. No
          const genericNoMatch = textToInspect.match(/(?:D\.?\s*No\.?|Dispatch\s*No\.?)[\s:]*([^\n\r]+)/i);
          if (genericNoMatch && genericNoMatch[1].trim().length >= 1 && /[0-9A-Za-z]/.test(genericNoMatch[1])) {
            console.log(`[OCR-Validate] Handwritten text detected in Dispatch No box, marking as present.`);
            data.dispatch_number_found = true;
          }
        }

        if (data.dispatch_number_found && data.quality_acceptable !== false && data.dispatch_date_found !== false) {
          data.document_acceptable = true;
          data.message = (data.message || "")
            .replace(/Please write dispatch number on document\s*\|\s*/gi, "")
            .replace(/\s*\|\s*Please write dispatch number on document/gi, "")
            .replace(/Please write dispatch number on document/gi, "Document accepted")
            .trim() || "Document accepted";

          data.message_hindi = (data.message_hindi || "")
            .replace(/कृपया दस्तावेज़ पर डिस्पैच नंबर लिखें\s*\|\s*/gi, "")
            .replace(/\s*\|\s*कृपया दस्तावेज़ पर डिस्पैच नंबर लिखें/gi, "")
            .replace(/कृपया दस्तावेज़ पर डिस्पैच नंबर लिखें/gi, "दस्तावेज़ स्वीकृत")
            .trim() || "दस्तावेज़ स्वीकृत";
        }
      }

      return res.json(data);
    } catch (err: any) {
      console.error("OCR validate proxy error:", err);
      return res.status(503).json({ error: "OCR service unreachable", detail: err?.message });
    }
  });


  app.delete("/api/upload", async (req, res) => {
    try {

      const { imageUrl } = req.body;

      if (!imageUrl) {
        return res.status(400).json({ message: "No file URL provided" });
      }


      // Extract the filename from the URL
      // Expected format: /uploads/filename.ext
      const urlParts = imageUrl.split('/');
      const filename = urlParts[urlParts.length - 1];

      if (!filename) {
        return res.status(400).json({ message: "Invalid file URL format" });
      }

      // Get the absolute path to the uploads directory
      const uploadDir = path.join(__dirname, '../uploads');

      // Build the absolute file path
      const filePath = path.join(uploadDir, filename);

      // Double check that the file path is within the uploads directory
      if (!filePath.startsWith(uploadDir)) {
        console.error(`Security issue: File path ${filePath} is outside upload directory ${uploadDir}`);
        return res.status(400).json({ message: "Invalid file path" });
      }


      // Check if file exists
      if (!fs.existsSync(filePath)) {
        // Still return success if file doesn't exist, as the end result is the same (no file)
        return res.status(200).json({ message: "File already removed or does not exist" });
      }


      try {
        // Delete the file
        fs.unlinkSync(filePath);

        // Verify the file was deleted
        const fileStillExists = fs.existsSync(filePath);
        if (fileStillExists) {
          console.error(`Failed to delete file: ${filePath} - File still exists after deletion attempt`);
          return res.status(500).json({ message: "Failed to delete file: File still exists after deletion attempt" });
        }


        // Ensure we're sending a proper JSON response
        res.setHeader('Content-Type', 'application/json');
        return res.status(200).json({ message: "File deleted successfully" });
      } catch (unlinkError) {
        // Handle specific unlink errors
        console.error(`Error when trying to delete file ${filePath}:`, unlinkError);
        return res.status(500).json({
          message: "Failed to delete file",
          error: String(unlinkError),
          details: "Error occurred during fs.unlinkSync operation"
        });
      }
    } catch (error) {
      console.error('Error in delete file route:', error);

      // Ensure we're sending a proper JSON response
      res.setHeader('Content-Type', 'application/json');
      return res.status(500).json({
        message: "Failed to delete file",
        error: String(error)
      });
    }
  });

  // ============ Locked Users & Reset Login Provision ============
  // Get currently locked accounts / login attempts for dashboard
  app.get("/api/admin/locked-users", verifyAdminSession, async (req, res) => {
    try {
      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");

      // Query locked accounts where locked_until > NOW()
      const result = await db.execute(sql`
        SELECT id, identifier, attempt_count,
               last_attempt_at AT TIME ZONE 'UTC' as last_attempt_at,
               locked_until AT TIME ZONE 'UTC' as locked_until,
               GREATEST(1, ROUND(EXTRACT(EPOCH FROM (locked_until - NOW())) / 60)) as remaining_minutes
        FROM login_attempts
        WHERE locked_until IS NOT NULL AND locked_until > NOW()
        ORDER BY last_attempt_at DESC
      `);

      // Fetch all departments to map department name & HOD name
      const departments = await storage.getAllDepartments();
      const deptMap = new Map<string, { name: string; hodName: string }>();
      for (const d of departments) {
        if (d.email) {
          deptMap.set(d.email.trim().toLowerCase(), { name: d.name, hodName: d.hodName });
        }
      }

      // Also map admins in case an admin got locked
      const admins = await storage.getAllAdmins();
      const adminMap = new Map<string, { name: string; role: string }>();
      for (const a of admins) {
        if (a.email) {
          adminMap.set(a.email.trim().toLowerCase(), { name: a.name || 'Admin', role: a.role });
        }
      }

      const lockedUsers = (result.rows as any[]).map(row => {
        const email = String(row.identifier || '').split('|')[0].trim().toLowerCase();
        const dept = deptMap.get(email);
        const adm = adminMap.get(email);
        const remainingMinutes = Math.max(1, Math.round(Number(row.remaining_minutes) || 1));

        return {
          id: row.id,
          identifier: row.identifier,
          attemptCount: row.attempt_count,
          lastAttemptAt: row.last_attempt_at ? String(row.last_attempt_at) : null,
          lockedUntil: row.locked_until ? String(row.locked_until) : null,
          remainingMinutes,
          isLocked: true,
          departmentName: dept?.name || (adm ? `${adm.role.toUpperCase()} ACCOUNT` : null),
          name: dept?.hodName || adm?.name || row.identifier
        };
      });

      res.json({
        count: lockedUsers.length,
        users: lockedUsers
      });
    } catch (error) {
      console.error("Error fetching locked users:", error);
      res.status(500).json({ message: "Failed to fetch locked users" });
    }
  });

  // Reset login lock endpoint (Restricted to Super Admin & Salary Officer)
  app.post("/api/admin/reset-login-lock", verifyAdminSession, async (req, res) => {
    try {
      const admin = (req as any).adminUser;

      // Strict check: Only Super Administrator (admin@amu.ac.in) or Salary Officer (salary@amu.ac.in) can reset
      const isAuthorized = 
        admin.email === 'admin@amu.ac.in' || 
        admin.email === 'salary@amu.ac.in' || 
        admin.role === 'superadmin' || 
        (admin.role === 'salary' && admin.userCode === 'ALL');

      if (!isAuthorized) {
        return res.status(403).json({ 
          message: "Unauthorized: Only Super Administrator (admin@amu.ac.in) or Salary Officer (salary@amu.ac.in) can reset login locks." 
        });
      }

      const { email, unlockAll } = req.body;
      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");

      if (unlockAll) {
        await db.execute(sql`DELETE FROM login_attempts WHERE locked_until IS NOT NULL`);
        return res.json({ 
          success: true, 
          message: "All locked accounts have been reset successfully." 
        });
      }

      if (!email || typeof email !== 'string') {
        return res.status(400).json({ message: "Email is required" });
      }

      // Identifier is "email|ip" (older rows: just the email) -> unlock every place
      const normalizedEmail = email.split('|')[0].trim().toLowerCase();
      await db.execute(sql`
        DELETE FROM login_attempts
        WHERE SPLIT_PART(LOWER(TRIM(identifier)), '|', 1) = ${normalizedEmail}
      `);

      return res.json({ 
        success: true, 
        message: `Login attempts reset successfully for ${email}. Account is unlocked.` 
      });
    } catch (error) {
      console.error("Error resetting login lock:", error);
      res.status(500).json({ message: "Failed to reset login lock" });
    }
  });
  // ============ End Locked Users Provision ============

  // User management endpoints

  // Get all users
  // Constants for ID management
  const DEPARTMENT_ID_OFFSET = 10000;

  // Get all users
  app.get("/api/admin/users", async (req, res) => {
    try {
      // Fetch admins and departments from DB
      const [admins, departments] = await Promise.all([
        storage.getAllAdmins(),
        storage.getAllDepartments()
      ]);

      // Map admins to User format
      const adminUsers = admins.map(admin => ({
        id: admin.id,
        name: admin.name || "Admin",
        email: admin.email,
        role: admin.role,
        userCode: admin.userCode,
        sectionRole: sectionRoleOf(admin),
        departmentId: null,
        departmentName: null
      }));

      // Only include departments with valid emails
      const validDepartments = departments.filter(dept =>
        dept.email &&
        dept.email.trim() !== '' &&
        !dept.email.includes('unused_dept_') &&
        !dept.email.includes('@placeholder.com')
      );

      // Map departments to User format with ID offset
      const departmentUsers = validDepartments.map(dept => {
        return {
          id: dept.id + DEPARTMENT_ID_OFFSET,
          name: dept.hodName,
          email: dept.email,
          role: "department",
          departmentId: dept.id,
          departmentName: dept.name
        };
      });

      // Combine all users
      const allUsers = [...adminUsers, ...departmentUsers];

      res.json(allUsers);
    } catch (error) {
      console.error('Error fetching users:', error);
      res.status(500).json({ message: "Failed to fetch users" });
    }
  });

  // Create a new user
  app.post("/api/admin/users", async (req, res) => {
    try {
      const { name, email, password, role, departmentId, userCode } = req.body;


      // Validate required fields
      if (!name || !email || !password || !role) {
        return res.status(400).json({ message: "Missing required fields" });
      }

      // Check if email already exists in departments. An admin login (Salary / Section /
      // Super Admin) may use a department's email: the two logins are separate (own login
      // page, own table, own password). A second department login with it stays blocked.
      const existingDeptByEmail = await storage.getDepartmentByEmail(email);
      if (existingDeptByEmail && role === "department") {
        return res.status(400).json({ message: "Email already in use by a department" });
      }

      // Check if email already exists in admins
      const existingAdminByEmail = await storage.getAdminByEmail(email);
      if (existingAdminByEmail) {
        return res.status(400).json({ message: "Email already in use by an admin" });
      }

      // For department role, associate with an existing department
      if (role === "department") {
        if (!departmentId) {
          return res.status(400).json({ message: "Department ID is required for department users" });
        }

        const selectedDeptNameId = Number(departmentId); // ID from department_names table
        if (isNaN(selectedDeptNameId)) {
          return res.status(400).json({ message: "Invalid department ID format" });
        }

        // Fetch details from department_names table using the ID from the dropdown
        const deptNameDetails = await storage.getDepartmentName(selectedDeptNameId);

        if (!deptNameDetails) {
          return res.status(404).json({ message: `Department details not found for ID ${selectedDeptNameId}. Cannot create user.` });
        }


        // Check if a department with this NAME is already registered in the 'departments' table
        // TODO: Make this lookup case-insensitive and trim whitespace if possible in storage layer
        const existingRegisteredDept = await storage.getDepartmentByName(deptNameDetails.name);

        if (existingRegisteredDept) {
          // If it exists and has a valid email (not placeholder), prevent creating another user for it.
          if (existingRegisteredDept.email && !existingRegisteredDept.email.includes('unused_dept_') && !existingRegisteredDept.email.includes('@placeholder.com')) {
            return res.status(409).json({ // 409 Conflict
              message: `Cannot create user: Department "${deptNameDetails.name}" is already associated with an active user (${existingRegisteredDept.email}).`
            });
          } else {
            // If it exists but has a placeholder email, update it (assign the new user)
            try {
              const updatedDepartment = await storage.updateDepartment(existingRegisteredDept.id, {
                hodName: name,
                email: email,
                password: password // Consider hashing
              });

              return res.status(200).json({ // 200 OK for update
                id: updatedDepartment.id + DEPARTMENT_ID_OFFSET,
                name: name,
                email: email,
                role: "department",
                departmentId: updatedDepartment.id, // The existing/updated department ID
                departmentName: updatedDepartment.name
              });
            } catch (updateError: any) {
              console.error(`Error updating existing department ${existingRegisteredDept.id} ("${deptNameDetails.name}"):`, updateError);
              return res.status(500).json({ message: "Failed to update existing department entry for the new user." });
            }
          }
        } else {
          // Department name not found in 'departments' table by name. Proceed to create new entry.
          try {
            // Create the new department entry
            const newDepartment = await storage.createDepartment({
              name: deptNameDetails.name, // Use name from department_names
              hodTitle: "Chairperson", // Default
              hodName: name,
              email: email,
              password: password // Consider hashing
            });

            return res.status(201).json({
              id: newDepartment.id + DEPARTMENT_ID_OFFSET,
              name: name,
              email: email,
              role: "department",
              departmentId: newDepartment.id, // The new ID from the 'departments' table
              departmentName: newDepartment.name
            });
          } catch (creationError: any) {
            console.error('Error creating new department entry:', creationError);
            // Handle potential duplicate key errors during creation (e.g., race condition or ID generation issue)
            if (creationError.code === '23505') {
              console.warn(`Attempted to create a duplicate department for: ${deptNameDetails.name}. Constraint: ${creationError.constraint}. Detail: ${creationError.detail}`);
              // Try to find the conflicting department again, perhaps it was created between the check and the insert attempt
              const conflictingDept = await storage.getDepartmentByName(deptNameDetails.name); // Or by ID if detail provides it
              if (conflictingDept) {
                return res.status(409).json({
                  message: `Failed to register user: A conflicting department entry for '${deptNameDetails.name}' (ID: ${conflictingDept.id}) was found after initial check. Please try again or contact support.`,
                  detail: `Conflict likely due to race condition or concurrent creation. Found existing ID: ${conflictingDept.id}`
                });
              } else {
                return res.status(409).json({ // 409 Conflict
                  message: `Failed to register user: A database conflict occurred while creating the department entry for '${deptNameDetails.name}'. Please check logs or contact support.`,
                  detail: creationError.detail // Include DB detail for debugging
                });
              }
            }
            // Original fallback error
            return res.status(500).json({ message: "Failed to register new department user due to database error during creation." });
          }
        }
      }

      // Handle other roles (superadmin, salary)
      if (role === "superadmin" || role === "salary") {
        let finalUserCode = null;

        if (role === "salary") {
          if (!userCode || !/^[A-Z]{3}$/.test(userCode)) {
            return res.status(400).json({ message: "Salary Admin requires a 3-letter uppercase User Code." });
          }
          finalUserCode = userCode;
        }

        const newAdmin = await storage.createAdmin({
          name,
          email,
          password,
          role,
          userCode: finalUserCode,
          // a section login (ACC / BIL / STU) is the section admin unless made a dealing assistant
          sectionRole: role === "salary" && isSectionLoginCode(finalUserCode) && req.body?.sectionRole === "assistant" ? "assistant" : null,
        });

        return res.status(201).json({
          id: newAdmin.id,
          name: newAdmin.name,
          email: newAdmin.email,
          role: newAdmin.role,
          userCode: newAdmin.userCode,
          sectionRole: sectionRoleOf(newAdmin),
          departmentId: null,
          departmentName: null
        });
      }

      // Fallback for unhandled roles or errors
      res.status(400).json({ message: "Invalid role or parameters for user creation." });

    } catch (error) {
      console.error('Error creating user:', error);
      res.status(500).json({ message: "Failed to create user" });
    }
  });

  // Update an existing user
  app.put("/api/admin/users/:id", async (req, res) => {
    try {
      const userId = parseInt(req.params.id);
      const { name, email, password, role, departmentId, userCode } = req.body;

      if (userId < DEPARTMENT_ID_OFFSET) {
        // Admin update
        const updates: any = { name, email, role };
        if (password && password.trim() !== '') updates.password = password;
        if (role === 'salary' && userCode) {
          if (!/^[A-Z]{3}$/.test(userCode)) {
            return res.status(400).json({ message: "Salary Admin requires a 3-letter uppercase User Code." });
          }
          updates.userCode = userCode;
        }
        // section admin / dealing assistant (only a section login has one)
        const codeNow = role === 'salary'
          ? (userCode || ((await db.execute(sql`SELECT user_code FROM admins WHERE id = ${userId}`)).rows[0] as any)?.user_code)
          : null;
        updates.sectionRole = role === 'salary' && isSectionLoginCode(codeNow) && req.body?.sectionRole === 'assistant' ? 'assistant' : null;

        const updatedAdmin = await storage.updateAdmin(userId, updates);
        // Own password changed: keep this login (other logins of this admin end)
        if (updates.password && req.session.adminId === userId) {
          req.session.adminPwFp = passwordFingerprint(updatedAdmin.password);
        }
        return res.json({
          id: updatedAdmin.id,
          name: updatedAdmin.name,
          email: updatedAdmin.email,
          role: updatedAdmin.role,
          userCode: updatedAdmin.userCode,
          sectionRole: sectionRoleOf(updatedAdmin),
          departmentId: null,
          departmentName: null
        });
      }

      // Department update
      const deptId = userId - DEPARTMENT_ID_OFFSET;
      const currentDepartment = await storage.getDepartment(deptId);

      if (!currentDepartment) {
        return res.status(404).json({ message: `User with ID ${userId} not found.` });
      }

      // Get the target department name from department_names
      const targetDeptNameId = Number(departmentId);
      if (isNaN(targetDeptNameId)) {
        return res.status(400).json({ message: "Invalid target department ID format." });
      }

      const targetDeptNameDetails = await storage.getDepartmentName(targetDeptNameId);
      if (!targetDeptNameDetails) {
        return res.status(404).json({ message: `Target department details not found for ID ${targetDeptNameId}.` });
      }

      // Check for email conflict with other departments
      if (email !== currentDepartment.email) {
        const existingUserWithEmail = await storage.getDepartmentByEmail(email);
        if (existingUserWithEmail && existingUserWithEmail.id !== currentDepartment.id) {
          return res.status(400).json({ message: `Email ${email} is already in use by department ${existingUserWithEmail.name}.` });
        }
      }

      // Update the current department with new details
      await storage.updateDepartment(currentDepartment.id, {
        name: targetDeptNameDetails.name, // Update the department name
        hodName: name,
        email: email,
        ...(password && password.trim() !== '' ? { password } : {})
      });

      return res.json({
        id: userId,
        name,
        email,
        role: "department",
        departmentId: currentDepartment.id,
        departmentName: targetDeptNameDetails.name
      });

    } catch (error) {
      console.error('Error updating user:', error);
      res.status(500).json({ message: "Failed to update user" });
    }
  });

  // Delete a user
  app.delete("/api/admin/users/:id", async (req, res) => {
    try {
      const userId = parseInt(req.params.id);

      if (userId < DEPARTMENT_ID_OFFSET) {
        // Determine if safe to delete (e.g. don't delete self/superadmin??)
        // For now, allow deletion of admins from DB.
        await storage.deleteAdmin(userId);
        return res.json({ message: "Admin user deleted successfully", userId });
      }

      const deptId = userId - DEPARTMENT_ID_OFFSET;
      const departmentToDelete = await storage.getDepartment(deptId);

      if (!departmentToDelete) {
        return res.status(404).json({ message: "User not found" });
      }

      const deptName = departmentToDelete.name;

      // Check for associated employees before deleting
      const employees = await storage.getEmployeesByDepartment(deptId);
      if (employees.length > 0) {
        // Instead of deleting, clear the user-specific info (email, HOD, password)
        try {
          const placeholderEmail = `unused_dept_${deptId}_${Date.now()}@placeholder.com`;
          await storage.updateDepartment(deptId, {
            email: placeholderEmail,
            hodName: "(User Deleted)",
            password: uuid()
          });
          return res.json({
            message: `User (department ${deptId}) cannot be deleted due to associated employees. User info cleared.`,
            userId: userId,
            departmentId: deptId,
            departmentName: deptName
          });
        } catch (clearError) {
          console.error(`Error clearing user info for department ${deptId} during delete:`, clearError);
          return res.status(500).json({ message: "Failed to clear user info during deletion." });
        }
      } else {
        // No employees, safe to delete the department record
        await storage.deleteDepartment(deptId);
        return res.json({
          message: "User deleted successfully",
          userId: userId,
          departmentId: deptId,
          departmentName: deptName // Return the name before deletion
        });
      }

    } catch (error) {
      console.error('Error deleting user:', error);
      console.error('Error fetching department employees:', error);
      res.status(500).json({ message: "Failed to fetch employees" });
    }
  });

  // === New Endpoint: Create Department Name ===
  app.post("/api/admin/department-names", async (req, res) => {
    try {
      // Destructure the new optional field from the body
      const { dept_name, dept_code, dealingAssistantCode } = req.body;


      if (!dept_name || !dept_code) {
        return res.status(400).json({ message: "Department name and code are required" });
      }

      // Optional: Add validation for code format if needed

      // Check if department name or code already exists
      const existingByName = await storage.getDepartmentNameByName(dept_name);
      if (existingByName) {
        return res.status(409).json({ message: `Department name "${dept_name}" already exists.` });
      }
      const existingByCode = await storage.getDepartmentNameByCode(dept_code);
      if (existingByCode) {
        return res.status(409).json({ message: `Department code "${dept_code}" already exists.` });
      }

      // Re-introduce manual ID generation
      const maxIdResult = await storage.getMaxDepartmentNameId();
      const newId = (maxIdResult?.maxId || 0) + 1;

      // Create object with correct field names for Drizzle schema ('name', 'code')
      // AND include the manually generated ID and the optional dealingAssistantCode
      const newDepartmentData: InsertDepartmentName = {
        id: newId, // Add the calculated ID
        name: dept_name, // Map req.body.dept_name to schema field 'name'
        code: dept_code, // Map req.body.dept_code to schema field 'code'
        dealingAssistantCode: dealingAssistantCode || null // Map optional field, ensure it's null if undefined/empty
      };

      // Pass the correctly structured object
      const newDepartmentName = await storage.createDepartmentName(newDepartmentData);

      res.status(201).json(newDepartmentName);
    } catch (error) {
      console.error("Error creating department name:", error);
      if (error instanceof Error && error.message.includes("duplicate key value violates unique constraint")) {
        // Handle potential race conditions if ID generation isn't atomic
        res.status(409).json({ message: "Conflict creating department name, possibly duplicate ID or constraint violation." });
      } else {
        res.status(500).json({ message: "Failed to create department name" });
      }
    }
  });
  // === End: New Endpoint ===

  app.delete("/api/employees/:id", verifyAdminSession, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ message: "Invalid employee" });
    // An employee with any attendance or payroll record is never deleted (deleting would erase
    // that attendance from the departments' reports for good) — disable instead.
    try {
      const used = (await db.execute(sql`
        SELECT (SELECT COUNT(*)::int FROM attendance_entries WHERE employee_id = ${id}) AS attendance,
               (SELECT COUNT(*)::int FROM wage_roll_lines WHERE employee_id = ${id}) AS payroll`)).rows[0] as any;
      if (Number(used?.attendance) > 0 || Number(used?.payroll) > 0) {
        const what = [Number(used.attendance) > 0 && "attendance", Number(used.payroll) > 0 && "payroll"].filter(Boolean).join(" and ");
        return res.status(409).json({
          message: `This employee has ${what} records, so the employee cannot be deleted. Disable the employee instead (with the reason and date); the old records stay safe.`,
        });
      }
      await storage.deleteEmployee(id);
      res.status(204).send();
    } catch (error) {
      console.error(`[DELETE /api/employees/${id}]`, error);
      res.status(500).json({ message: "Failed to delete employee" });
    }
  });

  // Attendance routes
  app.get("/api/departments/:departmentId/attendance", async (req, res) => {
    const departmentId = Number(req.params.departmentId);
    if (isNaN(departmentId)) {
      return res.status(400).json({ error: "Invalid department ID" });
    }
    const reports = await storage.getAttendanceReportsByDepartment(departmentId);
    res.json(reports);
  });

  // Get list of employee IDs that are already in a report for a specific month/year.
  // IMPORTANT: We check the actual attendance PERIOD DATES (inside the periods JSON),
  // NOT the report's submission month (ar.month/ar.year). This correctly handles the case
  // where a report was submitted IN month X but covered attendance periods from month Y
  // (e.g., submitted in May 2026 but covering March 2026 periods). Those employees
  // should NOT be hidden when creating a supplementary report for May 2026.
  app.get("/api/departments/:departmentId/attendance/reported-employees", async (req, res) => {
    try {
      const departmentId = Number(req.params.departmentId);
      const month = Number(req.query.month);
      const year = Number(req.query.year);
      // Optional: only consider reports of one type (used by the Reporting Employees form).
      // When absent, behaviour is exactly as before.
      const reportTypeFilter = req.query.reportType === 'reporting' ? 'reporting'
        : req.query.reportType === 'fund' ? 'fund'
        : (req.query.reportType === 'regular' ? 'regular' : null);

      if (isNaN(departmentId) || isNaN(month) || isNaN(year)) {
        return res.status(400).json({ error: "Invalid parameters" });
      }

      console.log(`[PeriodOverlap] Fetching reported employees by period overlap: Dept=${departmentId}, ${month}/${year}`);

      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");

      // Fetch all sent/submitted entries for this department (no month/year filter on report â€”
      // we will filter by actual period dates in JS below)
      const result = await db.execute(sql`
        SELECT ae.employee_id, ae.periods
        FROM attendance_entries ae
        JOIN attendance_reports ar ON ae.report_id = ar.id
        WHERE ar.department_id = ${departmentId}
          AND ar.status IN ('submitted', 'sent')
          ${reportTypeFilter ? sql`AND COALESCE(ar.report_type, 'regular') = ${reportTypeFilter}` : sql``}
      `);

      // Target month date range (first and last day of the requested month)
      const targetMonthStart = new Date(year, month - 1, 1);
      const targetMonthEnd   = new Date(year, month, 0); // last day of month

      const reportedEmployeeIds = new Set<number>();

      for (const row of result.rows as any[]) {
        const empId = Number(row.employee_id);
        if (reportedEmployeeIds.has(empId)) continue; // already confirmed, skip

        let periods: any[] = [];
        try {
          periods = typeof row.periods === 'string' ? JSON.parse(row.periods) : (row.periods || []);
        } catch (e) {
          continue;
        }

        if (!Array.isArray(periods)) continue;

        for (const p of periods) {
          if (!p.fromDate || !p.toDate) continue;
          const periodStart = parseDDMMYY(p.fromDate);
          const periodEnd   = parseDDMMYY(p.toDate);
          if (!periodStart || !periodEnd) continue;

          // Check if this period overlaps with the target month
          if (periodStart <= targetMonthEnd && periodEnd >= targetMonthStart) {
            reportedEmployeeIds.add(empId);
            break; // no need to check more periods for this employee
          }
        }
      }

      const ids = [...reportedEmployeeIds];
      console.log(`[PeriodOverlap] Employees with periods overlapping ${month}/${year}: ${ids.length}`);
      res.json(ids);

    } catch (error: any) {
      console.error("[PeriodOverlap] Route Error:", error);
      res.status(500).json({
        message: "Failed to fetch reported employees",
        error: error.message
      });
    }
  });

  // Get list of all reported periods for all employees in a department to prevent overlaps.
  // IMPORTANT: This queries attendance from ALL departments for employees currently in this dept.
  // This ensures that if an employee was transferred, their previous dept's attendance is
  // also included in the overlap check â€” preventing the new dept from double-counting periods
  // that the previous dept already submitted/sent.
  app.get("/api/departments/:departmentId/attendance/reported-periods", async (req, res) => {
    try {
      const departmentId = Number(req.params.departmentId);
      if (isNaN(departmentId)) {
        return res.status(400).json({ error: "Invalid parameters" });
      }

      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");

      // Reporting employees: for a host department (flag on), also include the
      // history of employees attached to it, so overlaps are caught in the form.
      const hostDept = await storage.getDepartment(departmentId);
      const includeReporting = !!(hostDept as any)?.allowReportingEmployees;

      // Fetch attendance entries for all employees currently in this department,
      // regardless of which department submitted the report (cross-department history).
      const result = await db.execute(sql`
        SELECT ae.employee_id, ae.periods, ar.id as report_id,
               ar.month, ar.year, d.name as department_name
        FROM attendance_entries ae
        JOIN attendance_reports ar ON ae.report_id = ar.id
        JOIN departments d ON ar.department_id = d.id
        JOIN employees e ON ae.employee_id = e.id
        WHERE (e.department_id = ${departmentId}
          ${includeReporting ? sql`OR ae.employee_id IN (SELECT employee_id FROM reporting_employees WHERE host_department_id = ${departmentId})` : sql``})
          AND ar.status IN ('submitted', 'sent')
      `);

      // Construct a dictionary: employeeId -> Array<{ fromDate, toDate, reportId, departmentName, month, year }>
      const reportedPeriods: Record<number, Array<{
        fromDate: string,
        toDate: string,
        reportId: number,
        departmentName: string,
        month: number,
        year: number
      }>> = {};

      result.rows.forEach((row: any) => {
        const empId = row.employee_id;
        const reportId = row.report_id;
        const deptName = row.department_name || 'Unknown Department';
        const month = row.month;
        const year = row.year;
        let periods = [];
        try {
          periods = typeof row.periods === 'string' ? JSON.parse(row.periods) : row.periods;
        } catch (e) {
          console.error("Failed to parse periods for entry", row);
        }

        if (!reportedPeriods[empId]) {
          reportedPeriods[empId] = [];
        }

        if (Array.isArray(periods)) {
          periods.forEach((p: any) => {
            if (p.fromDate && p.toDate) {
              reportedPeriods[empId].push({
                fromDate: p.fromDate,
                toDate: p.toDate,
                reportId: reportId,
                departmentName: deptName,
                month: month,
                year: year
              });
            }
          });
        }
      });

      res.json(reportedPeriods);

    } catch (error: any) {
      console.error("[FullDebug] Reported Periods Route Error:", error);
      res.status(500).json({
        message: "Failed to fetch reported periods",
        error: error.message
      });
    }
  });


  app.post("/api/departments/:departmentId/attendance", async (req, res) => {
    try {
      const departmentId = Number(req.params.departmentId);
      // 'reporting' = Reporting Employees report (Admin Non Teaching);
      // 'fund' = Wages / Fund Staff report (letter-EPID staff); anything else = regular
      const askedType = (req.body as any)?.reportType;
      const reportType = askedType === 'reporting' ? 'reporting' : askedType === 'fund' ? 'fund' : 'regular';
      // 'main' | 'supplementary' — chosen by the department in the Create dialog
      const reportKind = normaliseReportKind((req.body as any)?.reportKind);
      const reportData = insertAttendanceReportSchema.parse({
        ...req.body,
        reportType,
        reportKind,
        departmentId
      });
      // A Wages / Fund Staff report is always for the month the section opened it for
      // (e.g. November, opened in early December), never just "today's month".
      if (reportType === 'fund') {
        const fm = await fundReportMonth();
        reportData.month = fm.month;
        reportData.year = fm.year;
      }

      // Existing (non-cancelled) reports of this month/year and of the same report type
      const existingReports = await storage.getAttendanceReportsByDepartment(departmentId);
      const sameMonthReports = existingReports.filter(
        (r) => r.month === reportData.month && r.year === reportData.year && r.status !== 'cancelled'
          && (((r as any).reportType || 'regular') === reportType)
      );
      // Main report of the month (old reports without a stored kind count as Main)
      const existingMainReport = findMainReport(existingReports, reportData.month, reportData.year, reportType);
      const existingDraftReport = sameMonthReports.find((r) => r.status === 'draft');

      const department = await storage.getDepartment(departmentId);

      if (reportType === 'reporting' && !(department as any)?.allowReportingEmployees) {
        return res.status(403).json({ message: "Reporting employees report is not enabled for this department" });
      }

      // Wages / Fund Staff report: only departments with letter-EPID staff; Main only while the
      // Super Admin keeps it open; Supplementary only with the section's one-time permit.
      let fundSupplementaryAllowed = false;
      if (reportType === 'fund') {
        if ((await fundStaffCount(departmentId)) === 0) {
          return res.status(403).json({ message: "This department has no Revolving Funds or Other Similar Funds staff." });
        }
        fundSupplementaryAllowed = await fundSupplementaryAllowedFor(departmentId);
        if (reportKind === 'main' && !(await isFundReportOpen())) {
          return res.status(403).json({ message: "The Revolving Funds or Other Similar Funds attendance report is closed at present." });
        }
      }

      // An unfinished draft must be finalised or deleted first (avoids the same
      // employee being entered in two open reports at once)
      if (existingDraftReport) {
        return res.status(400).json({
          message: "A draft attendance report for this month already exists. Please finalise or delete it before creating another report."
        });
      }

      // Only one Main report per month
      if (reportKind === 'main' && existingMainReport) {
        return res.status(400).json({
          message: "The Main Attendance Report for this month has already been created. You can only create a Supplementary Attendance Report (with Admin permission)."
        });
      }

      // A Supplementary report always needs the one-time Admin permission
      // (Supp. Report switch in the admin dashboard). It is used up only AFTER the
      // report has been created successfully (see below), so a failed creation
      // does not cost the department its permission.
      // Without that permission only the Main report can be created, as before.
      if (reportType === 'fund' && reportKind === 'supplementary' && !fundSupplementaryAllowed) {
        return res.status(400).json({
          message: "A Supplementary Revolving Funds or Other Similar Funds report needs permission from the Accounts / Bill / Students section."
        });
      }
      if (reportType !== 'fund' && reportKind === 'supplementary' && !department?.allowSupplementaryReport) {
        return res.status(400).json({
          message: existingMainReport
            ? "The Main Attendance Report for this month already exists. Please ask Admin for Supplementary report permission (or request cancellation/recall of the Main report)."
            : "Supplementary Attendance Report needs Admin permission. Please ask Admin to enable Supplementary Report for your department."
        });
      }

      const report = await storage.createAttendanceReport(reportData);

      // Report created → now use up the one-time Supplementary permission
      // (admin dashboard switch turns OFF by itself)
      if (reportKind === 'supplementary' && reportType === 'fund') {
        try {
          await useUpFundSupplementary(departmentId);
        } catch (permErr) {
          console.error(`[FundReport] Report ${report.id} created but failed to reset fund supplementary permission for dept ${departmentId}:`, permErr);
        }
      } else if (reportKind === 'supplementary') {
        try {
          const { db } = await import("./db");
          const { sql } = await import("drizzle-orm");
          await db.execute(sql`
             UPDATE departments 
             SET allow_supplementary_report = false
             WHERE id = ${departmentId}
           `);
          // If we are using MemStorage, update it there too
          if (department) {
            department.allowSupplementaryReport = false;
          }
        } catch (permErr) {
          console.error(`[ReportKind] Report ${report.id} created but failed to reset supplementary permission for dept ${departmentId}:`, permErr);
        }
      }

      try {
        if (department?.email) {
          const monthNames = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
          const emailResponse = await sendAttendanceNotification(
            department.email,
            department.name,
            'created',
            {
              reportId: report.id,
              monthName: monthNames[report.month],
              year: report.year,
              totalEmployees: (req.body as any).totalEmployees || 0
            }
          );
          return res.status(201).json({ ...report, emailStatus: emailResponse.success ? 'sent' : 'failed', emailError: emailResponse.error, emailMessage: emailResponse.message });
        }
      } catch (err) {
        console.error('Email error on create:', err);
      }

      res.status(201).json(report);
    } catch (error) {
      console.error("Error creating attendance report:", error);
      res.status(400).json({ message: "Invalid report data" });
    }
  });

  app.patch("/api/attendance/:id", async (req, res) => {
    try {
      // Create a safe copy of the request body
      const updates = { ...req.body };

      // Handle date fields properly for PostgreSQL
      if (updates.despatchDate && typeof updates.despatchDate === 'string') {
        updates.despatchDate = new Date(updates.despatchDate);
      }

      if (updates.receiptDate) {
        if (typeof updates.receiptDate === 'string') {
          updates.receiptDate = new Date(updates.receiptDate);
        } else if (updates.receiptDate instanceof Date) {
          // Keep it as is (already a Date object)
        } else {
          // If it's neither a string nor a Date, remove it to prevent errors
          delete updates.receiptDate;
        }
      }

      // Report type and Main/Supplementary kind are fixed at creation
      // (kind can only be corrected by Admin via /api/admin/attendance/:id/report-kind)
      delete updates.reportType;
      delete updates.reportKind;

      // Reporting employees: re-check all entries before finalising (no-op for
      // reports without reporting employees)
      if (updates.status === 'submitted') {
        const check = await validateReportEntries(Number(req.params.id));
        if (!check.ok) {
          return res.status(409).json({ message: check.message });
        }
      }

      if (updates.status === 'submitted') {
        updates.finalizedAt = new Date();
        // Regenerate transaction ID on each submission to prevent old copy uploads
        updates.transactionId = uuid().slice(0, 8).toUpperCase();
      } else if (updates.status === 'draft') {
        updates.finalizedAt = null;
      }

      const report = await storage.updateAttendanceReport(Number(req.params.id), updates);

      // Wages / Fund Staff report received: tell the Accounts / Bill / Students Section(s) (in the background)
      if (updates.status === 'sent') {
        import("./sectionMail").then(m => m.notifySectionsOfFundReport(report.id, 'sent')).catch(() => { });
      }

      try {
        if (updates.status === 'submitted' || updates.status === 'sent') {
          const department = await storage.getDepartment(report.departmentId);
          if (department?.email) {
            const monthNames = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
            const type = updates.status === 'submitted' ? 'finalized' : 'sent';
            const emailResponse = await sendAttendanceNotification(
              department.email,
              department.name,
              type,
              {
                reportId: report.id,
                monthName: monthNames[report.month],
                year: report.year,
                transactionId: updates.status === 'sent' ? (updates.transactionId || report.transactionId) : null,
                despatchNo: updates.status === 'sent' ? (updates.despatchNo || report.despatchNo) : null
              }
            );
            return res.json({ ...report, emailStatus: emailResponse.success ? 'sent' : 'failed', emailError: emailResponse.error, emailMessage: emailResponse.message });
          }
        }
      } catch (err) {
        console.error('Email error on update:', err);
      }

      res.json(report);
    } catch (error) {
      console.error(error);
      res.status(400).json({ message: "Failed to update attendance report" });
    }
  });

  app.get("/api/attendance/:reportId/entries", async (req, res) => {
    const entries = await storage.getAttendanceEntriesByReport(Number(req.params.reportId));
    res.json(entries);
  });

  app.post("/api/attendance/:reportId/entries", async (req, res) => {
    try {
      const reportId = Number(req.params.reportId);
      const { employeeId, periods } = req.body;

      if (!periods || !Array.isArray(periods)) {
        return res.status(400).json({ message: "Invalid periods data" });
      }

      // Validate each period for invalid date ranges
      for (let i = 0; i < periods.length; i++) {
        const p = periods[i];
        if (!p.fromDate || !p.toDate) {
          return res.status(400).json({ message: `Period ${i + 1} is missing From Date or To Date` });
        }
        const pStart = parseDDMMYY(p.fromDate);
        const pEnd = parseDDMMYY(p.toDate);
        if (!pStart || !pEnd || isNaN(pStart.getTime()) || isNaN(pEnd.getTime())) {
          return res.status(400).json({ message: `Invalid date format in Period ${i + 1}: ${p.fromDate} to ${p.toDate}` });
        }
        if (pStart.getTime() > pEnd.getTime()) {
          return res.status(400).json({
            message: `Invalid date range in Period ${i + 1}: From Date (${p.fromDate}) cannot be after To Date (${p.toDate})`
          });
        }
      }

      // Validate no overlapping periods within the same employee entry
      for (let i = 0; i < periods.length; i++) {
        for (let j = i + 1; j < periods.length; j++) {
          const s1 = parseDDMMYY(periods[i].fromDate);
          const e1 = parseDDMMYY(periods[i].toDate);
          const s2 = parseDDMMYY(periods[j].fromDate);
          const e2 = parseDDMMYY(periods[j].toDate);
          if (s1 && e1 && s2 && e2 && s1 <= e2 && s2 <= e1) {
            return res.status(400).json({
              message: `Overlapping periods detected: Period ${i + 1} (${periods[i].fromDate} to ${periods[i].toDate}) overlaps with Period ${j + 1} (${periods[j].fromDate} to ${periods[j].toDate})`
            });
          }
        }
      }

      // Duplicate guard: ek hi report mein ek hi employee ki entry do baar nahi honi chahiye
      const existingEntryCheck = await db.execute(sql`
        SELECT id FROM attendance_entries
        WHERE report_id = ${reportId} AND employee_id = ${Number(employeeId)}
        LIMIT 1
      `);
      if (existingEntryCheck.rows.length > 0) {
        console.warn(`[Duplicate blocked] Employee ${employeeId} already exists in report ${reportId}`);
        return res.status(409).json({
          message: `Employee ID ${employeeId} already has an entry in this report. Duplicate entry blocked.`
        });
      }

      // Get report to store departmentId on entry
      const report = await storage.getAttendanceReport(reportId);

      // Reporting employees guard (no effect for employees without reporting records)
      let reportingEmployeeId: number | null = null;
      if (report) {
        // Letter-EPID (wage / fund) staff go only in the Wages / Fund Staff report, and only they do
        const empForKind = await storage.getEmployee(Number(employeeId));
        if (empForKind) {
          const fundReport = (report as any).reportType === 'fund';
          const letter = isLetterEpid(empForKind.epid);
          if (fundReport && !letter) {
            return res.status(400).json({ message: `${empForKind.name} (${empForKind.epid}) is not Revolving Funds or Other Similar Funds staff and cannot be added to this report.` });
          }
          if (!fundReport && letter) {
            return res.status(400).json({ message: `${empForKind.name} (${empForKind.epid}) is Revolving Funds or Other Similar Funds staff — add the attendance in the Revolving Funds or Other Similar Funds report.` });
          }
          // Already entered by a section from the paper attendance of the month
          if (fundReport && (report as any).entrySource !== 'paper') {
            const { paperEntryOf } = await import("./paperAttendance");
            const by = await paperEntryOf(empForKind.id, report.month, report.year);
            if (by) {
              return res.status(409).json({ message: `${empForKind.name} (${empForKind.epid}): the attendance of this month was already entered by the ${by} from the paper copy you sent.` });
            }
          }
        }

        const guard = await checkReportingGuard({
          employeeId: Number(employeeId),
          reportDepartmentId: report.departmentId,
          reportType: (report as any).reportType || 'regular',
          periods,
        });
        if (!guard.ok) {
          return res.status(guard.status).json({ message: guard.message });
        }
        reportingEmployeeId = guard.reportingEmployeeId;

        // New report being created by the department: the employee must still be an
        // active employee of this department (Admin may have transferred/disabled him
        // while the popup was open). Only sent by the "create report" flow, so edits
        // of older reports and admin edits are not affected.
        if ((req.body as any)?.strictDepartmentCheck === true
            && ['regular', 'fund'].includes((report as any).reportType || 'regular')
            && !reportingEmployeeId) {
          const emp = await storage.getEmployee(Number(employeeId));
          const isActive = String(emp?.isActive || 'active').toLowerCase() === 'active';
          if (!emp || emp.departmentId !== report.departmentId || !isActive) {
            return res.status(409).json({
              message: `${emp?.name || `Employee ID ${employeeId}`} is no longer an active employee of this department (transferred or disabled). Please refresh the list and save again.`
            });
          }
        }
      }

      // Retirement Check (shared/retirementCheck.ts): a department cannot send days after the retirement of
      // its employee who is not re-employed; the retirement month gets the Dues / No Dues remark
      if (report) {
        const empR = await storage.getEmployee(Number(employeeId));
        if (empR && empR.departmentId === report.departmentId) {
          const { retirementGuard } = await import("./retirementInfo");
          const rg = await retirementGuard(req, empR as any, periods);
          if (!rg.ok) return res.status(400).json({ message: rg.message });
        }
      }

      // Designation / status / pay level at the time of this entry
      let snapshot: EntrySnapshot | null = takeStashedSnapshot(reportId, Number(employeeId));
      if (!snapshot) {
        try {
          const emp = await storage.getEmployee(Number(employeeId));
          if (emp) snapshot = { designation: emp.designation ?? null, employmentStatus: emp.employmentStatus ?? null, payLevel: emp.payLevel ?? null };
        } catch { /* leave empty → current values are shown */ }
      }

      // One row per period (see shared/entryPeriods.ts), so the admin can keep noting /
      // verified / exported-to-Oracle separately for each period. A period running
      // from an earlier month into the report month is saved as two periods
      // (not for Guest Teacher / Faculty, whose days are entered by hand).
      let designationForSplit: string | null = snapshot?.designation ?? null;
      if (designationForSplit == null) {
        try { designationForSplit = (await storage.getEmployee(Number(employeeId)))?.designation ?? null; } catch { /* keep null */ }
      }
      const rowPeriods: any[] = (report && !isHandEnteredDaysDesignation(designationForSplit))
        ? periods.flatMap((p: any) => splitPeriodAtMonthStart(p, report.month, report.year))
        : periods;

      const rowsData = rowPeriods.map((p: any) => insertAttendanceEntrySchema.parse({
        reportId: reportId,
        employeeId: Number(employeeId),
        designationAtReport: snapshot?.designation ?? null,
        employmentStatusAtReport: snapshot?.employmentStatus ?? null,
        payLevelAtReport: snapshot?.payLevel ?? null,
        departmentId: report?.departmentId || null,
        reportingEmployeeId,
        days: Number(p.days) || 0,
        fromDate: p.fromDate || "",
        toDate: p.toDate || "",
        periods: JSON.stringify([p]),
        remarks: p.remarks || ""
      }));

      // All rows of the employee are saved together, or none.
      const created = rowsData.length > 0
        ? await db.transaction(async (tx) => tx.insert(attendanceEntries).values(rowsData).returning())
        : [];
      if (created.length === 0) {
        return res.status(400).json({ message: "Invalid periods data" });
      }
      // First row is returned as before; `entries` has every row of the employee.
      res.status(201).json({ ...created[0], entries: created });
    } catch (error) {
      console.error('Error creating attendance entry:', error);
      res.status(400).json({ message: "Invalid entry data", error: String(error) });
    }
  });

  app.delete("/api/attendance/:reportId/entries", async (req, res) => {
    try {
      const reportId = Number(req.params.reportId);
      if (isNaN(reportId)) {
        return res.status(400).json({ message: "Invalid report ID" });
      }

      // Remember each employee's designation-at-report for the re-save (see entrySnapshotStash)
      try {
        const now = Date.now();
        for (const [k, v] of entrySnapshotStash) if (now - v.at > STASH_TTL_MS) entrySnapshotStash.delete(k);
        const old = await db.select().from(attendanceEntries).where(eq(attendanceEntries.reportId, reportId));
        for (const e of old as any[]) {
          if (e.designationAtReport == null && e.employmentStatusAtReport == null && e.payLevelAtReport == null) continue;
          entrySnapshotStash.set(stashKey(reportId, Number(e.employeeId)), {
            designation: e.designationAtReport ?? null,
            employmentStatus: e.employmentStatusAtReport ?? null,
            payLevel: e.payLevelAtReport ?? null,
            at: now,
          });
        }
      } catch (stashErr) {
        console.error("[EntrySnapshot] could not keep designations before re-save:", stashErr);
      }

      await db.delete(attendanceEntries).where(eq(attendanceEntries.reportId, reportId));

      // Also clear from MemStorage if used (for consistency)
      // Note: We can't easily clear specific entries from MemStorage without an index or iteration
      // leaving it to DB for now as that's the source of truth for persistent data

      res.status(200).json({ message: "Entries cleared successfully" });
    } catch (error) {
      console.error("Error clearing attendance entries:", error);
      res.status(500).json({ message: "Failed to clear entries" });
    }
  });

  app.patch("/api/attendance/:reportId/entries/:entryId", async (req, res) => {
    try {
      let remarks = req.body.remarks;
      // A department keeps the Dues / No Dues remark of the retirement month (shared/retirementCheck.ts)
      if (typeof remarks === "string") {
        const row = (await db.execute(sql`SELECT employee_id, from_date, to_date FROM attendance_entries WHERE id = ${Number(req.params.entryId)}`)).rows[0] as any;
        if (row) {
          const { keepDuesRemark } = await import("./retirementInfo");
          remarks = await keepDuesRemark(req, await storage.getEmployee(Number(row.employee_id)) as any, { fromDate: row.from_date, toDate: row.to_date }, remarks);
        }
      }
      const entry = await storage.updateAttendanceEntry(
        Number(req.params.entryId),
        { days: req.body.days, remarks }
      );
      res.json(entry);
    } catch (error) {
      res.status(400).json({ message: "Invalid entry update" });
    }
  });



  // Toggle verification status for attendance entry
  app.patch("/api/attendance/entries/:entryId/toggle-verify", verifyAdminSession, async (req, res) => {
    try {
      const entryId = Number(req.params.entryId);
      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");

      // Toggle verified status
      const result = await db.execute(sql`
        UPDATE attendance_entries 
        SET verified = NOT verified 
        WHERE id = ${entryId}
        RETURNING *
      `);

      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Entry not found" });
      }

      res.json(result.rows[0]);
    } catch (error) {
      console.error("Error toggling verification:", error);
      res.status(500).json({ message: "Failed to toggle verification" });
    }
  });

  // Bulk verify/unverify attendance entries
  app.post("/api/attendance/entries/bulk-verify", verifyAdminSession, async (req, res) => {
    try {
      const { entryIds, verified = true } = req.body;
      if (!Array.isArray(entryIds) || entryIds.length === 0) {
        return res.status(400).json({ message: "No entryIds provided" });
      }

      const validIds = entryIds.map(Number).filter(id => !isNaN(id) && id > 0);
      if (validIds.length === 0) {
        return res.status(400).json({ message: "No valid entryIds provided" });
      }

      const { db } = await import("./db");
      const { inArray } = await import("drizzle-orm");
      const { attendanceEntries } = await import("@shared/schema");

      await db.update(attendanceEntries)
        .set({ verified: Boolean(verified) })
        .where(inArray(attendanceEntries.id, validIds));

      res.json({ success: true, count: validIds.length });
    } catch (error) {
      console.error("Error bulk verifying attendance entries:", error);
      res.status(500).json({ message: "Failed to bulk verify entries" });
    }
  });

  // Save admin noting for attendance entry (auto-save on blur)
  app.patch("/api/attendance/entries/:entryId/noting", verifyAdminSession, async (req, res) => {
    try {
      const entryId = Number(req.params.entryId);
      const { noting } = req.body;
      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");

      const result = await db.execute(sql`
        UPDATE attendance_entries 
        SET admin_noting = ${noting || null}
        WHERE id = ${entryId}
        RETURNING *
      `);

      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Entry not found" });
      }

      res.json(result.rows[0]);
    } catch (error) {
      console.error("Error saving admin noting:", error);
      res.status(500).json({ message: "Failed to save admin noting" });
    }
  });

  // Mark attendance entries as exported to Oracle
  app.post("/api/admin/attendance/mark-exported", verifyAdminSession, async (req, res) => {
    try {
      const { entryIds } = req.body;
      if (!entryIds || !Array.isArray(entryIds) || entryIds.length === 0) {
        return res.status(400).json({ message: "entryIds array is required" });
      }

      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");

      const now = new Date();
      const result = await db.execute(sql`
        UPDATE attendance_entries 
        SET exported_to_oracle_at = ${now}
        WHERE id IN (${sql.join(entryIds.map((id: number) => sql`${id}`), sql`, `)})
        RETURNING id
      `);

      res.json({ exportedAt: now.toISOString(), count: result.rows.length });
    } catch (error) {
      console.error("Error marking entries as exported:", error);
      res.status(500).json({ message: "Failed to mark entries as exported" });
    }
  });

  // Mark / unmark ONE row as exported to Oracle (checkbox in the Detailed View),
  // e.g. a period already paid in a mid-month supplementary payment, so that
  // "Skip Already Exported" leaves it out of the month-end export.
  // Mark = today's date. Who may use it:
  //  - Super Admin: any row
  //  - Nasir: any row, may unmark only a row marked today
  //  - Salary Admin with own code (e.g. AZK): only rows of employees whose salary
  //    assistant is that code, may unmark only a row marked today
  //    (view-only codes ALL / VEW may not)
  app.post("/api/admin/attendance/entry/:entryId/exported", verifyAdminSession, async (req, res) => {
    try {
      const entryId = Number(req.params.entryId);
      if (!Number.isInteger(entryId) || entryId <= 0) {
        return res.status(400).json({ message: "Invalid entry" });
      }
      const exported = req.body?.exported === true;
      const adminUser = (req as any).adminUser;
      const isSuper = ["super", "super_admin"].includes(adminUser?.role) || adminUser?.email === "admin@amu.ac.in";
      const isNasir = adminUser?.email === "nasir@amu.ac.in";
      const salaryCode = String(adminUser?.userCode || "").trim().toUpperCase();
      const isSalaryAdmin = ["salary", "salary_admin"].includes(adminUser?.role)
        && !!salaryCode && salaryCode !== "ALL" && salaryCode !== "VEW";
      if (!isSuper && !isNasir && !isSalaryAdmin) {
        return res.status(403).json({ message: "You are not allowed to change the export status." });
      }

      const cur = await db.execute(sql`
        SELECT ae.id, ae.exported_to_oracle_at,
               (DATE(ae.exported_to_oracle_at) = CURRENT_DATE) AS exported_today,
               ar.status,
               UPPER(TRIM(COALESCE(e.salary_asstt, ''))) AS salary_asstt
        FROM attendance_entries ae
        JOIN attendance_reports ar ON ar.id = ae.report_id
        LEFT JOIN employees e ON e.id = ae.employee_id
        WHERE ae.id = ${entryId}
      `);
      const row = cur.rows[0] as any;
      if (!row) return res.status(404).json({ message: "Entry not found" });
      if (!['sent', 'cancel_requested'].includes(row.status)) {
        return res.status(400).json({ message: "Only rows of sent reports can be marked as exported." });
      }
      const limited = !isSuper && !isNasir; // salary admin
      // Section logins act on all their section's codes (Accounts: ACC + OTH)
      if (limited && !codesForUserCode(salaryCode).includes(row.salary_asstt)) {
        return res.status(403).json({ message: "You can change the export status only of your own employees." });
      }
      if (!exported && !isSuper && row.exported_to_oracle_at && !row.exported_today) {
        return res.status(403).json({ message: "You can only remove an export date of today." });
      }

      const result = await db.execute(sql`
        UPDATE attendance_entries
        SET exported_to_oracle_at = ${exported ? new Date() : null}
        WHERE id = ${entryId}
        RETURNING id, exported_to_oracle_at
      `);
      res.json(result.rows[0]);
    } catch (error) {
      console.error("Error setting export status:", error);
      res.status(500).json({ message: "Failed to update export status" });
    }
  });

  // Get export status for a specific month (for button color + admin popup)
  app.get("/api/admin/attendance/export-status", async (req, res) => {
    try {
      const month = parseInt(req.query.month as string);
      const year = parseInt(req.query.year as string);

      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");

      // Optional section filter (same as department-employee-stats):
      // kind=regular → Salary Section reports; kind=fund (+codes) → a section's wage / fund staff.
      // Without `kind` the result is exactly as before.
      const kind = req.query.kind === 'fund' ? 'fund' : req.query.kind === 'regular' ? 'regular' : null;
      const codes = String(req.query.codes || '').split(',').map(c => c.trim().toUpperCase()).filter(c => /^[A-Z]{3}$/.test(c));
      const kindFilter = kind === 'fund'
        ? sql`AND COALESCE(ar.report_type, 'regular') = 'fund' ${codes.length ? sql`AND UPPER(TRIM(COALESCE(e.salary_asstt, ''))) IN (${sql.join(codes.map(c => sql`${c}`), sql`, `)})` : sql``}`
        : kind === 'regular' ? sql`AND COALESCE(ar.report_type, 'regular') <> 'fund'` : sql``;

      let result;
      if (!isNaN(month) && !isNaN(year)) {
        result = await db.execute(sql`
          SELECT MAX(ae.exported_to_oracle_at) as latest_export_date,
                 COUNT(CASE WHEN ae.exported_to_oracle_at IS NOT NULL THEN 1 END)::int as exported_count
          FROM attendance_entries ae
          JOIN attendance_reports ar ON ae.report_id = ar.id
          LEFT JOIN employees e ON e.id = ae.employee_id
          WHERE ar.month = ${month} AND ar.year = ${year}
            AND ar.status IN ('sent', 'cancel_requested')
            ${kindFilter}
        `);
      } else {
        result = await db.execute(sql`
          SELECT MAX(ae.exported_to_oracle_at) as latest_export_date,
                 COUNT(CASE WHEN ae.exported_to_oracle_at IS NOT NULL THEN 1 END)::int as exported_count
          FROM attendance_entries ae
          JOIN attendance_reports ar ON ae.report_id = ar.id
          LEFT JOIN employees e ON e.id = ae.employee_id
          WHERE ar.status IN ('sent', 'cancel_requested')
            ${kindFilter}
        `);
      }

      const row = result.rows[0] as any;
      res.json({
        latestExportDate: row?.latest_export_date || null,
        exportedCount: row?.exported_count || 0
      });
    } catch (error) {
      console.error("Error fetching export status:", error);
      res.status(500).json({ message: "Failed to fetch export status" });
    }
  });

  // Super admin: update export date for a single entry
  app.patch("/api/admin/attendance/entry/:entryId/export-date", verifyAdminSession, async (req, res) => {
    try {
      const entryId = Number(req.params.entryId);
      const { exportDate } = req.body; // ISO string or null

      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");

      const dateValue = exportDate ? new Date(exportDate) : null;

      const result = await db.execute(sql`
        UPDATE attendance_entries 
        SET exported_to_oracle_at = ${dateValue}
        WHERE id = ${entryId}
        RETURNING id, exported_to_oracle_at
      `);

      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Entry not found" });
      }

      res.json(result.rows[0]);
    } catch (error) {
      console.error("Error updating export date:", error);
      res.status(500).json({ message: "Failed to update export date" });
    }
  });

  // Get distinct export dates (with counts) for a given month â€” used by Bulk Update dialog
  app.get("/api/admin/attendance/export-dates", verifyAdminSession, async (req, res) => {
    try {
      const month = parseInt(req.query.month as string);
      const year = parseInt(req.query.year as string);

      if (isNaN(month) || isNaN(year)) {
        return res.status(400).json({ message: "month and year are required" });
      }

      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");

      const result = await db.execute(sql`
        SELECT
          DATE(ae.exported_to_oracle_at)::text AS export_date,
          COUNT(*)::int AS count
        FROM attendance_entries ae
        JOIN attendance_reports ar ON ae.report_id = ar.id
        WHERE ar.month = ${month} AND ar.year = ${year}
          AND ar.status IN ('sent', 'cancel_requested')
        GROUP BY DATE(ae.exported_to_oracle_at)
        ORDER BY export_date NULLS LAST
      `);

      // Map rows: null export_date means blank entries
      const rows = (result.rows as any[]).map(row => ({
        exportDate: row.export_date ?? null,   // "2026-05-13" or null
        count: row.count,
      }));

      res.json(rows);
    } catch (error) {
      console.error("Error fetching export dates:", error);
      res.status(500).json({ message: "Failed to fetch export dates" });
    }
  });

  // Bulk update exported_to_oracle_at for entries of a month, filtered by selected dates
  app.patch("/api/admin/attendance/bulk-export-date", verifyAdminSession, async (req, res) => {
    try {
      const { month, year, targetDates, newExportDate } = req.body;
      // targetDates: Array<string | null>  e.g. ["2026-05-13", null]
      // newExportDate: ISO string or null

      if (!month || !year || !Array.isArray(targetDates) || targetDates.length === 0) {
        return res.status(400).json({ message: "month, year, and targetDates array are required" });
      }

      // --- Nasir restriction: only today's date allowed ---
      const adminUser = (req as any).adminUser;
      const isNasirRequest = adminUser?.email === "nasir@amu.ac.in";
      if (isNasirRequest) {
        const d = new Date();
        const todayStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        const invalidDates = targetDates.filter((d: string | null) => d !== null && d !== todayStr);
        const hasNull = targetDates.includes(null);
        if (invalidDates.length > 0 || hasNull) {
          return res.status(403).json({
            message: "You can only update entries exported on today's date."
          });
        }
      }

      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");

      const newDateValue = newExportDate ? new Date(newExportDate) : null;

      // Split targetDates into non-null dates and whether null (blank) entries are included
      const specificDates = targetDates.filter((d: string | null) => d !== null) as string[];
      const includeNull = targetDates.includes(null);

      let result;

      if (specificDates.length > 0 && includeNull) {
        // Both specific dates AND null entries
        result = await db.execute(sql`
          UPDATE attendance_entries ae
          SET exported_to_oracle_at = ${newDateValue}
          FROM attendance_reports ar
          WHERE ae.report_id = ar.id
            AND ar.month = ${month} AND ar.year = ${year}
            AND ar.status IN ('sent', 'cancel_requested')
            AND (
              DATE(ae.exported_to_oracle_at)::text IN (${sql.join(specificDates.map((d: string) => sql`${d}`), sql`, `)})
              OR ae.exported_to_oracle_at IS NULL
            )
          RETURNING ae.id
        `);
      } else if (specificDates.length > 0) {
        // Only specific dates
        result = await db.execute(sql`
          UPDATE attendance_entries ae
          SET exported_to_oracle_at = ${newDateValue}
          FROM attendance_reports ar
          WHERE ae.report_id = ar.id
            AND ar.month = ${month} AND ar.year = ${year}
            AND ar.status IN ('sent', 'cancel_requested')
            AND DATE(ae.exported_to_oracle_at)::text IN (${sql.join(specificDates.map((d: string) => sql`${d}`), sql`, `)})
          RETURNING ae.id
        `);
      } else if (includeNull) {
        // Only blank entries
        result = await db.execute(sql`
          UPDATE attendance_entries ae
          SET exported_to_oracle_at = ${newDateValue}
          FROM attendance_reports ar
          WHERE ae.report_id = ar.id
            AND ar.month = ${month} AND ar.year = ${year}
            AND ar.status IN ('sent', 'cancel_requested')
            AND ae.exported_to_oracle_at IS NULL
          RETURNING ae.id
        `);
      } else {
        return res.status(400).json({ message: "No valid targetDates provided" });
      }

      res.json({
        updatedCount: result.rows.length,
        newExportDate: newDateValue ? newDateValue.toISOString() : null,
      });
    } catch (error) {
      console.error("Error in bulk export date update:", error);
      res.status(500).json({ message: "Failed to bulk update export dates" });
    }
  });

  // Update permanent remarks for an employee (from attendance reports page pin button)
  app.patch("/api/employees/:employeeId/remarks", verifyAdminSession, async (req, res) => {
    try {
      const employeeId = Number(req.params.employeeId);
      const { remarks } = req.body;
      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");

      const result = await db.execute(sql`
        UPDATE employees 
        SET remarks = ${remarks || null}
        WHERE id = ${employeeId}
        RETURNING id, remarks
      `);

      if (result.rows.length === 0) {
        return res.status(404).json({ message: "Employee not found" });
      }

      res.json(result.rows[0]);
    } catch (error) {
      console.error("Error updating employee remarks:", error);
      res.status(500).json({ message: "Failed to update employee remarks" });
    }
  });

  // App Settings - GET (available to all, needed by both admin and department forms)
  app.get("/api/admin/settings", async (_req, res) => {
    try {
      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");
      // Only the on/off switches; other keys (e.g. oracle_sync_config) have their own APIs
      const result = await db.execute(sql`SELECT key, value FROM app_settings WHERE key LIKE 'show%' OR key IN ('attendance_term_check', 'attendance_retirement_check')`);
      const settings: Record<string, string> = {};
      for (const row of result.rows) {
        settings[row.key as string] = row.value as string;
      }
      res.json(settings);
    } catch (error) {
      console.error("Error fetching settings:", error);
      res.status(500).json({ message: "Failed to fetch settings" });
    }
  });

  // App Settings - PATCH (update individual setting)
  // Super admin only, and only while Settings are unlocked with the PIN
  app.patch("/api/admin/settings", verifyAdminSession, requireSettingsUnlock, async (req, res) => {
    try {
      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");
      const { key, value } = req.body;

      if (!key || value === undefined) {
        return res.status(400).json({ message: "key and value are required" });
      }
      // Only the on/off switches shown on the Settings page may be changed here
      // (plus the attendance Term Check switch)
      const knownKey = typeof key === "string" && (/^show_[a-z_]+_field$/.test(key) || key === "attendance_term_check" || key === "attendance_retirement_check");
      if (!knownKey || !["true", "false"].includes(String(value))) {
        return res.status(400).json({ message: "Unknown setting" });
      }

      await db.execute(sql`
        INSERT INTO app_settings (key, value) VALUES (${key}, ${String(value)})
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
      `);

      // Return all settings
      const result = await db.execute(sql`SELECT key, value FROM app_settings`);
      const settings: Record<string, string> = {};
      for (const row of result.rows) {
        settings[row.key as string] = row.value as string;
      }
      res.json(settings);
    } catch (error) {
      console.error("Error updating setting:", error);
      res.status(500).json({ message: "Failed to update setting" });
    }
  });

  // Get available attendance months for filter
  app.get("/api/admin/attendance/months", async (req, res) => {
    try {
      const months = await storage.getAvailableAttendanceMonths();
      res.json(months);
    } catch (error) {
      console.error("Error fetching available attendance months:", error);
      res.status(500).json({ message: "Failed to fetch available months" });
    }
  });

  // Admin reports route â€” OPTIMIZED: batch-load departments & employees
  app.get("/api/admin/attendance", async (req, res) => {
    try {
      const { month, year, months, periods } = req.query;

      const reports = await storage.getAllAttendanceReports();

      // Filter reports by month/year BEFORE doing any heavy work
      let filteredReports = reports;

      // Several months at once: periods=2026-11,2026-10 (year-month, month 1-12)
      const periodList = typeof periods === "string"
        ? periods.split(",").map((p) => p.trim().match(/^(\d{4})-(\d{1,2})$/)).filter(Boolean).map((m) => `${Number(m![1])}-${Number(m![2])}`)
        : [];
      if (periodList.length) {
        const wanted = new Set(periodList);
        filteredReports = reports.filter(r => wanted.has(`${r.year}-${r.month}`));
      } else if (months) {
        const monthsList = (months as string).split(',').map(m => m.trim());
        filteredReports = reports.filter(r => {
          const date = new Date(r.year, r.month - 1);
          const monthYear = date.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
          return monthsList.includes(monthYear);
        });
      } else if (month && year) {
        const monthNum = parseInt(month as string);
        const yearNum = parseInt(year as string);

        if (!isNaN(monthNum) && !isNaN(yearNum)) {
          filteredReports = reports.filter(r => r.month === monthNum && r.year === yearNum);
        }
      }

      // Sort by receipt date desc (newest first)
      filteredReports.sort((a, b) => {
        const dateA = new Date(a.receiptDate || 0).getTime();
        const dateB = new Date(b.receiptDate || 0).getTime();
        return dateB - dateA;
      });

      // BATCH LOAD: Fetch all departments and employees in bulk (2 queries instead of thousands)
      const [allDepartments, allEmployees, allDepartmentNames] = await Promise.all([
        storage.getAllDepartments(),
        storage.getAllEmployees(),
        storage.getAllDepartmentNames()
      ]);

      // Build lookup maps for O(1) access
      const departmentNameMap = new Map(allDepartmentNames.map(dn => [dn.name, dn]));

      const departmentMap = new Map(allDepartments.map(d => {
        // Find corresponding department name entry to get dealingAssistantCode
        const dn = departmentNameMap.get(d.name);
        return [d.id, { ...d, dealingAssistantCode: dn?.dealingAssistantCode }];
      }));

      const employeeMap = new Map(allEmployees.map(e => [e.id, e]));

      // Fetch entries for all "sent" reports in a SINGLE batch SQL query (prevents connection pool exhaustion)
      const sentReports = filteredReports.filter(r => r.status === "sent");
      const entriesByReport = new Map<number, AttendanceEntry[]>();

      if (sentReports.length > 0) {
        const { db } = await import("./db");
        const { attendanceEntries } = await import("@shared/schema");
        const { inArray } = await import("drizzle-orm");

        const sentReportIds = sentReports.map(r => r.id);
        const allEntries = await db
          .select()
          .from(attendanceEntries)
          .where(inArray(attendanceEntries.reportId, sentReportIds));

        for (const entry of allEntries) {
          let list = entriesByReport.get(entry.reportId);
          if (!list) {
            list = [];
            entriesByReport.set(entry.reportId, list);
          }
          list.push(entry);
        }
      }

      // Count distinct employees per report for all filtered reports
      const reportIds = filteredReports.map(r => r.id);
      const countsByReport = new Map<number, number>();
      // Employees per dealing-assistant code (ACC / BIL / STU …): a fund section sees only the reports of its own staff
      const staffByCodeByReport = new Map<number, Record<string, number>>();

      if (reportIds.length > 0) {
        const { db } = await import("./db");
        const { sql } = await import("drizzle-orm");
        try {
          const countResult = await db.execute(sql`
            SELECT ae.report_id, UPPER(TRIM(COALESCE(e.salary_asstt, ''))) AS code, COUNT(DISTINCT ae.employee_id) AS emp_count
            FROM attendance_entries ae
            LEFT JOIN employees e ON e.id = ae.employee_id
            WHERE ae.report_id IN (${sql.join(reportIds, sql`, `)})
            GROUP BY ae.report_id, UPPER(TRIM(COALESCE(e.salary_asstt, '')))
          `);
          for (const row of countResult.rows as any[]) {
            const id = Number(row.report_id), n = Number(row.emp_count);
            countsByReport.set(id, (countsByReport.get(id) || 0) + n);
            const byCode = staffByCodeByReport.get(id) || {};
            byCode[row.code || ""] = n;
            staffByCodeByReport.set(id, byCode);
          }
        } catch (e) {
          console.error("Error fetching employee counts for reports:", e);
        }
        // A fund report without entries (cancelled → entries deleted, or not filled yet) belongs to the
        // sections of its department's letter-EPID staff — not to every fund section
        try {
          const empty = filteredReports.filter((r: any) => r.reportType === "fund" && !staffByCodeByReport.has(r.id));
          const deptIds = Array.from(new Set(empty.map((r: any) => Number(r.departmentId)).filter(Boolean)));
          if (deptIds.length) {
            const deptCodes = await db.execute(sql`
              SELECT department_id, UPPER(TRIM(COALESCE(salary_asstt, ''))) AS code, COUNT(*) AS n
              FROM employees WHERE epid ~ '^[A-Za-z]' AND department_id IN (${sql.join(deptIds, sql`, `)})
              GROUP BY department_id, UPPER(TRIM(COALESCE(salary_asstt, '')))`);
            const byDept = new Map<number, Record<string, number>>();
            for (const row of deptCodes.rows as any[]) {
              const m = byDept.get(Number(row.department_id)) || {};
              m[row.code || ""] = Number(row.n);
              byDept.set(Number(row.department_id), m);
            }
            for (const r of empty as any[]) {
              const m = byDept.get(Number(r.departmentId));
              if (m) staffByCodeByReport.set(r.id, m);
            }
          }
        } catch (e) {
          console.error("Error fetching department staff codes for empty reports:", e);
        }
      }

      // Reporting employees: parent department info for their entries
      const reportingInfoById = new Map<number, any>();
      try {
        const repIds = new Set<number>();
        for (const list of entriesByReport.values()) for (const en of list) if ((en as any).reportingEmployeeId) repIds.add((en as any).reportingEmployeeId);
        if (repIds.size > 0) {
          const rr = await db.execute(sql`
            SELECT id, parent_department_id, remarks, to_char(from_date, 'YYYY-MM-DD') AS from_date, to_char(to_date, 'YYYY-MM-DD') AS to_date
            FROM reporting_employees WHERE id IN (${sql.join([...repIds].map(i => sql`${i}`), sql`, `)})`);
          for (const r of rr.rows as any[]) {
            reportingInfoById.set(Number(r.id), {
              parentDepartmentName: departmentMap.get(Number(r.parent_department_id))?.name || 'Unknown',
              fromDate: r.from_date, toDate: r.to_date, remarks: r.remarks || null,
            });
          }
        }
      } catch (e) {
        console.error('[Reporting] reporting info skipped:', e);
      }

      // ?slim=1 (Detailed View): only the employee fields that page shows. The full
      // employee row on every entry made multi-month responses too big to load.
      const slim = req.query.slim === "1";
      const slimEmployee = (e: any) => e && ({
        id: e.id, epid: e.epid, employeeId: e.employeeId, name: e.name, designation: e.designation,
        salary_asstt: e.salary_asstt, salaryRegisterNo: e.salaryRegisterNo, remarks: e.remarks,
      });

      // Assemble response using maps (no extra DB queries)
      const reportsWithDetails = filteredReports.map(report => {
        const department = departmentMap.get(report.departmentId);

        let entriesWithDetails: (AttendanceEntry & { employee?: Employee | undefined })[] = [];
        if (report.status === "sent") {
          const entries = entriesByReport.get(report.id) || [];
          entriesWithDetails = entries.map(entry => ({
            ...entry,
            employee: slim
              ? slimEmployee(withEntrySnapshot(entry, employeeMap.get(entry.employeeId)))
              : withEntrySnapshot(entry, employeeMap.get(entry.employeeId)),
            ...((entry as any).reportingEmployeeId && reportingInfoById.has((entry as any).reportingEmployeeId)
              ? { reportingInfo: reportingInfoById.get((entry as any).reportingEmployeeId) } : {}),
          }));
        }

        return {
          ...report,
          department,
          entries: entriesWithDetails,
          employeeCount: countsByReport.get(report.id) || 0,
          staffByCode: staffByCodeByReport.get(report.id) || {},
          receiptNo: report.receiptNo,
          receiptDate: report.receiptDate,
        };
      });

      res.json(reportsWithDetails);
    } catch (error) {
      console.error('Error fetching attendance reports with details:', error);
      res.status(500).json({ message: "Failed to fetch attendance reports with details" });
    }
  });

  // Department employee stats for admin dashboard â€” per department breakdown
  app.get("/api/admin/department-employee-stats", async (req, res) => {
    try {
      const month = parseInt(req.query.month as string);
      const year = parseInt(req.query.year as string);

      if (isNaN(month) || isNaN(year)) {
        return res.status(400).json({ message: "month and year are required" });
      }

      const allDepartments = await storage.getAllDepartments();

      // Optional section filter (admin dashboard section view):
      //  kind=regular → numeric-EPID staff and non-fund reports (Salary Section)
      //  kind=fund    → letter-EPID staff and Wages / Fund Staff reports, optionally only
      //                 the dealing assistant codes in `codes` (e.g. ACC,OTH)
      // Without `kind` the counts are exactly as before (all employees, all reports).
      const kind = req.query.kind === 'fund' ? 'fund' : req.query.kind === 'regular' ? 'regular' : null;
      const codes = String(req.query.codes || '').split(',').map(c => c.trim().toUpperCase()).filter(c => /^[A-Z]{3}$/.test(c));
      const empFilter = kind === 'fund'
        ? sql`AND e.epid ~ '^[A-Za-z]' ${codes.length ? sql`AND UPPER(TRIM(COALESCE(e.salary_asstt, ''))) IN (${sql.join(codes.map(c => sql`${c}`), sql`, `)})` : sql``}`
        : kind === 'regular' ? sql`AND e.epid !~ '^[A-Za-z]'` : sql``;
      const reportFilter = kind === 'fund'
        ? sql`AND COALESCE(ar.report_type, 'regular') = 'fund'`
        : kind === 'regular' ? sql`AND COALESCE(ar.report_type, 'regular') <> 'fund'` : sql``;

      // Count active vs disabled employees per department
      const employeeResult = await db.execute(sql`
        SELECT e.department_id, e.is_active, COUNT(*)::int as count
        FROM employees e
        WHERE true ${empFilter}
        GROUP BY e.department_id, e.is_active
      `);

      // Find employees with attendance in submitted/sent reports for this month
      const reportedResult = await db.execute(sql`
        SELECT DISTINCT ae.employee_id, ar.department_id
        FROM attendance_entries ae
        JOIN attendance_reports ar ON ae.report_id = ar.id
        LEFT JOIN employees e ON e.id = ae.employee_id
        WHERE ar.month = ${month} AND ar.year = ${year}
          AND ar.status IN ('submitted', 'sent')
          ${reportFilter} ${empFilter}
      `);

      // Build lookup maps
      const activeCountMap = new Map<number, number>();
      const disabledCountMap = new Map<number, number>();
      for (const row of employeeResult.rows as any[]) {
        if (row.is_active === 'active') {
          activeCountMap.set(row.department_id, row.count);
        } else {
          disabledCountMap.set(row.department_id, (disabledCountMap.get(row.department_id) || 0) + row.count);
        }
      }

      const reportedByDept = new Map<number, Set<number>>();
      for (const row of reportedResult.rows as any[]) {
        if (!reportedByDept.has(row.department_id)) {
          reportedByDept.set(row.department_id, new Set());
        }
        reportedByDept.get(row.department_id)!.add(row.employee_id);
      }

      // Reporting employees: count them as "reported" for their own (parent)
      // department, not for the host department that sent their attendance.
      try {
        const repResult = await db.execute(sql`
          SELECT DISTINCT ae.employee_id, ar.department_id AS host_id, e.department_id AS emp_dept
          FROM attendance_entries ae
          JOIN attendance_reports ar ON ae.report_id = ar.id
          JOIN employees e ON e.id = ae.employee_id
          WHERE ae.reporting_employee_id IS NOT NULL
            AND ar.month = ${month} AND ar.year = ${year}
            AND ar.status IN ('submitted', 'sent')
        `);
        for (const row of repResult.rows as any[]) {
          if (row.host_id !== row.emp_dept) reportedByDept.get(row.host_id)?.delete(row.employee_id);
          if (!reportedByDept.has(row.emp_dept)) reportedByDept.set(row.emp_dept, new Set());
          reportedByDept.get(row.emp_dept)!.add(row.employee_id);
        }
      } catch (e) {
        console.error('[Reporting] stats adjustment skipped:', e);
      }

      const stats = allDepartments.map(dept => {
        const totalActive = activeCountMap.get(dept.id) || 0;
        const reported = reportedByDept.get(dept.id)?.size || 0;
        const missing = Math.max(0, totalActive - reported);
        const disabled = disabledCountMap.get(dept.id) || 0;
        return { departmentId: dept.id, totalActive, reported, missing, disabled };
      });

      res.json(stats);
    } catch (error) {
      console.error("Error fetching department employee stats:", error);
      res.status(500).json({ message: "Failed to fetch department employee stats" });
    }
  });

  // All missing employees across all departments for download
  app.get("/api/admin/all-missing-employees", async (req, res) => {
    try {
      const month = parseInt(req.query.month as string);
      const year = parseInt(req.query.year as string);

      if (isNaN(month) || isNaN(year)) {
        return res.status(400).json({ message: "month and year are required" });
      }

      const result = await db.execute(sql`
        SELECT e.id, e.epid, e.name, e.designation, e.employment_status, 
               e.term_expiry, e.salary_asstt, e.salary_register_no, e.is_active,
               d.name as department_name
        FROM employees e
        JOIN departments d ON d.id = e.department_id
        WHERE e.is_active = 'active'
          AND e.id NOT IN (
            SELECT DISTINCT ae.employee_id FROM attendance_entries ae
            JOIN attendance_reports ar ON ae.report_id = ar.id
            WHERE ar.month = ${month} AND ar.year = ${year}
              AND ar.status IN ('submitted', 'sent')
          )
        ORDER BY d.name, e.epid
      `);

      res.json(result.rows);
    } catch (error) {
      console.error("Error fetching all missing employees:", error);
      res.status(500).json({ message: "Failed to fetch all missing employees" });
    }
  });

  // Get ALL reported employee IDs for a specific month/year (Admin check)
  app.get("/api/admin/attendance/reported-employees", async (req, res) => {
    try {
      const month = parseInt(req.query.month as string);
      const year = parseInt(req.query.year as string);

      if (isNaN(month) || isNaN(year)) {
        console.log("[FullDebug] Missing parameters:", req.query);
        return res.status(400).json({ message: "month and year are required" });
      }

      console.log(`[FullDebug] fetching reported employees for ${month}/${year}`);

      // Dynamic import to avoid top-level dependency issues if any
      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");

      if (!db) {
        throw new Error("Database instance not found");
      }

      console.log("[FullDebug] Executing Query...");
      const result = await db.execute(sql`
        SELECT DISTINCT ae.employee_id
        FROM attendance_entries ae
        JOIN attendance_reports ar ON ae.report_id = ar.id
        WHERE ar.month = ${month} AND ar.year = ${year}
          AND ar.status IN ('submitted', 'sent')
      `);

      console.log(`[FullDebug] Query Success. Rows: ${result.rows.length}`);

      const ids = result.rows.map((row: any) => row.employee_id);
      res.json(ids);
    } catch (error: any) {
      console.error("[FullDebug] Route Error:", error);
      res.status(500).json({
        message: "Failed to fetch reported employees",
        error: error.message,
        stack: error.stack
      });
    }
  });

  // Department employees list for popup â€” filtered by category
  app.get("/api/admin/department-employees", async (req, res) => {
    try {
      const departmentId = parseInt(req.query.departmentId as string);
      const category = req.query.category as string;
      const month = parseInt(req.query.month as string);
      const year = parseInt(req.query.year as string);

      if (isNaN(departmentId) || !category) {
        return res.status(400).json({ message: "departmentId and category are required" });
      }

      let employees: any[] = [];

      if (category === 'active') {
        const result = await db.execute(sql`
          SELECT id, epid, name, designation, employment_status, term_expiry, 
                 salary_asstt, salary_register_no, is_active
          FROM employees WHERE department_id = ${departmentId} AND is_active = 'active'
          ORDER BY epid
        `);
        employees = result.rows;
      } else if (category === 'report_entries') {
        const reportId = parseInt(req.query.reportId as string);
        if (!isNaN(reportId)) {
          const result = await db.execute(sql`
            SELECT e.id, e.epid, e.name, e.designation, e.employment_status, 
                   e.term_expiry, e.salary_asstt, e.salary_register_no, e.is_active,
                   COALESCE(SUM(ae.days), 0)::int as days_count,
                   (ARRAY_AGG(ae.from_date ORDER BY ae.id))[1] as from_date,
                   (ARRAY_AGG(ae.to_date ORDER BY ae.id DESC))[1] as to_date
            FROM employees e
            JOIN attendance_entries ae ON ae.employee_id = e.id
            WHERE ae.report_id = ${reportId}
            -- an employee may have one row per period → one line per employee
            GROUP BY e.id, e.epid, e.name, e.designation, e.employment_status,
                     e.term_expiry, e.salary_asstt, e.salary_register_no, e.is_active
            ORDER BY e.epid
          `);
          employees = result.rows;
        }
      } else if (category === 'reported' && !isNaN(month) && !isNaN(year)) {
        const result = await db.execute(sql`
          SELECT e.id, e.epid, e.name, e.designation, e.employment_status, 
                 e.term_expiry, e.salary_asstt, e.salary_register_no, e.is_active,
                 COALESCE(SUM(ae.days), 0)::int as days_count,
                 MIN(ae.from_date) as from_date,
                 MAX(ae.to_date) as to_date
          FROM employees e
          JOIN attendance_entries ae ON ae.employee_id = e.id
          JOIN attendance_reports ar ON ae.report_id = ar.id
          WHERE ar.department_id = ${departmentId}
            AND ar.month = ${month} AND ar.year = ${year}
            AND ar.status IN ('submitted', 'sent')
          GROUP BY e.id, e.epid, e.name, e.designation, e.employment_status, 
                   e.term_expiry, e.salary_asstt, e.salary_register_no, e.is_active
          ORDER BY e.epid
        `);
        employees = result.rows;
      } else if (category === 'missing' && !isNaN(month) && !isNaN(year)) {
        const result = await db.execute(sql`
          SELECT e.id, e.epid, e.name, e.designation, e.employment_status, 
                 e.term_expiry, e.salary_asstt, e.salary_register_no, e.is_active
          FROM employees e
          WHERE e.department_id = ${departmentId} AND e.is_active = 'active'
            AND e.id NOT IN (
              SELECT DISTINCT ae.employee_id FROM attendance_entries ae
              JOIN attendance_reports ar ON ae.report_id = ar.id
              WHERE ar.department_id = ${departmentId}
                AND ar.month = ${month} AND ar.year = ${year}
                AND ar.status IN ('submitted', 'sent')
            )
          ORDER BY e.epid
        `);
        employees = result.rows;
        // Reporting employees whose attendance was sent by the host department are not missing
        try {
          const rep = await db.execute(sql`
            SELECT DISTINCT ae.employee_id FROM attendance_entries ae
            JOIN attendance_reports ar ON ae.report_id = ar.id
            WHERE ae.reporting_employee_id IS NOT NULL
              AND ar.month = ${month} AND ar.year = ${year}
              AND ar.status IN ('submitted', 'sent')
          `);
          const repIds = new Set((rep.rows as any[]).map(r => Number(r.employee_id)));
          if (repIds.size > 0) employees = employees.filter((e: any) => !repIds.has(Number(e.id)));
        } catch (e) {
          console.error('[Reporting] missing-list adjustment skipped:', e);
        }
      } else if (category === 'disabled') {
        const result = await db.execute(sql`
          SELECT id, epid, name, designation, employment_status, term_expiry, 
                 salary_asstt, salary_register_no, is_active
          FROM employees WHERE department_id = ${departmentId} AND is_active != 'active'
          ORDER BY epid
        `);
        employees = result.rows;
      }

      res.json(employees);
    } catch (error) {
      console.error("Error fetching department employees:", error);
      res.status(500).json({ message: "Failed to fetch department employees" });
    }
  });

  // Add receipt details to single report endpoint
  app.get("/api/admin/attendance/:id", async (req, res) => {
    try {
      const report = await storage.getAttendanceReport(Number(req.params.id));
      if (!report) {
        return res.status(404).json({ message: "Report not found" });
      }

      const department = await storage.getDepartment(report.departmentId);
      const entries = await storage.getAttendanceEntriesByReport(report.id);

      // Fetch all employees referenced in this report's entries
      // This ensures we get employee details even if they transferred to another department later
      const employeeIds = [...new Set(entries.map(e => e.employeeId))];
      const employeesMap = new Map();

      await Promise.all(employeeIds.map(async (id) => {
        const emp = await storage.getEmployee(id);
        if (emp) {
          employeesMap.set(id, emp);
        }
      }));

      // Reporting employees: parent department info
      const reportingInfoById = new Map<number, any>();
      try {
        const repIds = [...new Set(entries.map(e => (e as any).reportingEmployeeId).filter(Boolean))] as number[];
        if (repIds.length > 0) {
          const rr = await db.execute(sql`
            SELECT re.id, d.name AS parent_name, re.remarks, to_char(re.from_date, 'YYYY-MM-DD') AS from_date, to_char(re.to_date, 'YYYY-MM-DD') AS to_date
            FROM reporting_employees re LEFT JOIN departments d ON d.id = re.parent_department_id
            WHERE re.id IN (${sql.join(repIds.map(i => sql`${i}`), sql`, `)})`);
          for (const r of rr.rows as any[]) {
            reportingInfoById.set(Number(r.id), { parentDepartmentName: r.parent_name || 'Unknown', fromDate: r.from_date, toDate: r.to_date, remarks: r.remarks || null });
          }
        }
      } catch (e) {
        console.error('[Reporting] reporting info skipped:', e);
      }

      // Add employee details to entries
      const entriesWithEmployeeDetails = entries.map(entry => ({
        ...entry,
        employee: withEntrySnapshot(entry, employeesMap.get(entry.employeeId)),
        ...((entry as any).reportingEmployeeId && reportingInfoById.has((entry as any).reportingEmployeeId)
          ? { reportingInfo: reportingInfoById.get((entry as any).reportingEmployeeId) } : {}),
      }));

      res.json({
        ...report,
        department,
        entries: entriesWithEmployeeDetails,
        // Ensure these fields are included
        receiptNo: report.receiptNo,
        receiptDate: report.receiptDate,
      });
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch report details" });
    }
  });

  // Delete attendance report (Admin only)
  app.delete("/api/attendance/:id", async (req, res) => {
    try {
      const id = Number(req.params.id);

      const report = await storage.getAttendanceReport(id);
      if (!report) {
        return res.status(404).json({ message: "Report not found" });
      }

      await storage.deleteAttendanceReport(id);

      if (report.fileUrl) {
        await storage.deleteFile(report.fileUrl);
      } else {
      }

      res.json({ message: "Report deleted successfully" });
    } catch (error) {
      console.error(`[DELETE /api/attendance/${req.params.id}] Error:`, error);
      res.status(500).json({ message: "Failed to delete report" });
    }
  });

  // Request cancellation (Department side)
  app.post("/api/attendance/:id/request-cancel", async (req, res) => {
    try {
      const reportId = Number(req.params.id);
      const report = await storage.getAttendanceReport(reportId);

      if (!report) {
        return res.status(404).json({ message: "Report not found" });
      }

      if (report.status !== 'sent') {
        return res.status(400).json({
          message: "Only sent reports can be cancelled. Current status: " + report.status
        });
      }

      const supplementaryBlock = await supplementaryBlocksCancel(report);
      if (supplementaryBlock) {
        return res.status(403).json({ message: supplementaryBlock });
      }

      const updatedReport = await storage.updateAttendanceReport(reportId, {
        status: 'cancel_requested',
        cancelRequestedAt: new Date()
      });
      import("./sectionMail").then(m => m.notifySectionsOfFundReport(reportId, 'cancel_requested', req.body.reason || null)).catch(() => { });

      try {
        const department = await storage.getDepartment(report.departmentId);
        if (department?.email) {
          const monthNames = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
          const emailResponse = await sendAttendanceNotification(
            department.email,
            department.name,
            'cancel_requested',
            {
              reportId: report.id,
              monthName: monthNames[report.month],
              year: report.year,
              reason: req.body.reason || 'No reason provided'
            }
          );
          return res.json({ ...updatedReport, emailStatus: emailResponse.success ? 'sent' : 'failed', emailError: emailResponse.error, emailMessage: emailResponse.message });
        }
      } catch (err) {
        console.error('Email error on cancel request:', err);
      }

      res.json(updatedReport);
    } catch (error) {
      console.error('Error requesting cancellation:', error);
      res.status(500).json({ message: "Failed to request cancellation" });
    }
  });

  // Direct Cancellation (Department side) â€” No admin approval needed
  // Department user initiates this after 60-second countdown confirmation.
  // Immediately cancels a 'sent' report: deletes entries, sets status = cancelled.
  app.post("/api/attendance/:id/direct-cancel", async (req, res) => {
    try {
      const reportId = Number(req.params.id);
      const report = await storage.getAttendanceReport(reportId);

      if (!report) {
        return res.status(404).json({ message: "Report not found" });
      }

      if (report.status !== 'sent') {
        return res.status(400).json({
          message: "Only sent reports can be directly cancelled. Current status: " + report.status
        });
      }

      const supplementaryBlock = await supplementaryBlocksCancel(report);
      if (supplementaryBlock) {
        return res.status(403).json({ message: supplementaryBlock });
      }

      // Wages / Fund Staff report: who was in it, for the sections' e-mail (before the entries go)
      const sectionMail = await import("./sectionMail");
      const fundStaffBefore = await sectionMail.fundReportStaff(reportId);

      // Delete all attendance entries (keep PDF and receipt info intact)
      await storage.deleteEntriesForReport(reportId);

      // Update status to cancelled
      const updatedReport = await storage.updateAttendanceReport(reportId, {
        status: 'cancelled',
        cancelledAt: new Date()
      });
      if (fundStaffBefore) sectionMail.notifySectionsOfFundReport(reportId, 'cancelled', req.body.remarks || null, fundStaffBefore).catch(() => { });

      try {
        const department = await storage.getDepartment(report.departmentId);
        if (department?.email) {
          const monthNames = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
          const emailResponse = await sendAttendanceNotification(
            department.email,
            department.name,
            'cancel_approved',
            {
              reportId: report.id,
              monthName: monthNames[report.month],
              year: report.year
            },
            req.body.remarks
          );
          return res.json({ ...updatedReport, emailStatus: emailResponse.success ? 'sent' : 'failed', emailError: emailResponse.error, emailMessage: emailResponse.message });
        }
      } catch (err) {
        console.error('Email error on direct cancel:', err);
      }

      res.json(updatedReport);
    } catch (error) {
      console.error('Error on direct cancel:', error);
      res.status(500).json({ message: "Failed to cancel report" });
    }
  });

  // Request Recall (Department side) - NEW
  app.post("/api/attendance/:id/request-recall", async (req, res) => {
    try {
      const reportId = Number(req.params.id);
      const report = await storage.getAttendanceReport(reportId);

      if (!report) {
        return res.status(404).json({ message: "Report not found" });
      }

      if (report.status !== 'submitted') {
        return res.status(400).json({
          message: "Only submitted reports can be recalled. Current status: " + report.status
        });
      }

      const updatedReport = await storage.updateAttendanceReport(reportId, {
        status: 'recall_requested',
        cancelRequestedAt: new Date() // Reusing field for timestamp
      });

      try {
        const department = await storage.getDepartment(report.departmentId);
        if (department?.email) {
          const monthNames = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
          const emailResponse = await sendAttendanceNotification(
            department.email,
            department.name,
            'recall_requested',
            {
              reportId: report.id,
              monthName: monthNames[report.month],
              year: report.year,
              reason: req.body.reason || 'No reason provided'
            }
          );
          return res.json({ ...updatedReport, emailStatus: emailResponse.success ? 'sent' : 'failed', emailError: emailResponse.error, emailMessage: emailResponse.message });
        }
      } catch (err) {
        console.error('Email error on recall request:', err);
      }

      res.json(updatedReport);
    } catch (error) {
      console.error('Error requesting recall:', error);
      res.status(500).json({ message: "Failed to request recall" });
    }
  });

  // Revert to Draft (Admin side) - NEW
  app.post("/api/attendance/:id/revert-to-draft", async (req, res) => {
    try {
      const reportId = Number(req.params.id);
      const report = await storage.getAttendanceReport(reportId);

      if (!report) {
        return res.status(404).json({ message: "Report not found" });
      }

      // Allow reverting if recall_requested OR submitted (admin override)
      // User asked: "Admin us attendance report ko jo submitted status me hogi usko draft me change kar sake"
      if (report.status !== 'recall_requested' && report.status !== 'submitted') {
        return res.status(400).json({
          message: "Only submitted or recall-requested reports can be reverted to draft."
        });
      }

      const updatedReport = await storage.updateAttendanceReport(reportId, {
        status: 'draft',
        cancelRequestedAt: null // Clear the request timestamp
      });

      try {
        const department = await storage.getDepartment(report.departmentId);
        if (department?.email) {
          const monthNames = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
          const emailResponse = await sendAttendanceNotification(
            department.email,
            department.name,
            'recall_approved',
            {
              reportId: report.id,
              monthName: monthNames[report.month],
              year: report.year
            },
            req.body.remarks
          );
          return res.json({ ...updatedReport, emailStatus: emailResponse.success ? 'sent' : 'failed', emailError: emailResponse.error, emailMessage: emailResponse.message });
        }
      } catch (err) {
        console.error('Email error on revert to draft:', err);
      }

      res.json(updatedReport);
    } catch (error) {
      console.error('Error reverting to draft:', error);
      res.status(500).json({ message: "Failed to revert to draft" });
    }
  });

  // Accept cancellation (Admin side)
  app.post("/api/attendance/:id/accept-cancel", verifyAdminSession, async (req, res) => {
    try {
      const reportId = Number(req.params.id);
      const report = await storage.getAttendanceReport(reportId);

      if (!report) {
        return res.status(404).json({ message: "Report not found" });
      }

      if (report.status !== 'cancel_requested') {
        return res.status(400).json({
          message: "Only cancel_requested reports can be accepted. Current status: " + report.status
        });
      }

      // Wages / Fund Staff report: who was in it, for the sections' e-mail (before the entries go)
      const sectionMail = await import("./sectionMail");
      const fundStaffBefore = await sectionMail.fundReportStaff(reportId);

      // Delete all entries for this report (keep PDF and receipt info)
      await storage.deleteEntriesForReport(reportId);

      // Update status to cancelled
      const updatedReport = await storage.updateAttendanceReport(reportId, {
        status: 'cancelled',
        cancelledAt: new Date()
      });
      if (fundStaffBefore) sectionMail.notifySectionsOfFundReport(reportId, 'cancelled', req.body.remarks || null, fundStaffBefore).catch(() => { });

      try {
        const department = await storage.getDepartment(report.departmentId);
        if (department?.email) {
          const monthNames = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
          const emailResponse = await sendAttendanceNotification(
            department.email,
            department.name,
            'cancel_approved',
            {
              reportId: report.id,
              monthName: monthNames[report.month],
              year: report.year
            },
            req.body.remarks
          );
          return res.json({ ...updatedReport, emailStatus: emailResponse.success ? 'sent' : 'failed', emailError: emailResponse.error, emailMessage: emailResponse.message });
        }
      } catch (err) {
        console.error('Email error on accept cancel:', err);
      }

      res.json(updatedReport);
    } catch (error) {
      console.error('Error accepting cancellation:', error);
      res.status(500).json({ message: "Failed to accept cancellation" });
    }
  });


  // Get all employees (admin)
  app.get("/api/admin/employees", async (req, res) => {
    try {
      const employees = await storage.getAllEmployees();
      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");

      // Get all departments to add department names
      const departments = await storage.getAllDepartments();
      const departmentMap = new Map(departments.map(d => [d.id, d]));

      // Fetch app settings to check field visibility
      const fieldVis = await getFieldVisibility();

      // Add department names to employees and filter sensitive fields
      const employeesWithDepartments = employees.map(emp => maskEmployee({
        ...emp,
        departmentName: departmentMap.get(emp.departmentId)?.name || 'Unknown Department',
      }, fieldVis)); // hide fields switched off in Settings

      res.json(employeesWithDepartments);
    } catch (error) {
      console.error('[GET /api/admin/employees] Error:', error);
      res.status(500).json({ message: "Failed to fetch employees" });
    }
  });

  app.get("/api/departments/registered", async (req, res) => {
    try {
      const registeredDepartments = await storage.getAllDepartments();
      res.json(registeredDepartments);
    } catch (error) {
      console.error("Error fetching registered departments:", error);
      res.status(500).json({ error: "Failed to fetch registered departments" });
    }
  });

  // Create employee (admin)
  // Reorder employees
  app.patch("/api/admin/employees/reorder", async (req, res) => {
    try {
      const { updates } = req.body;
      if (!Array.isArray(updates)) {
        return res.status(400).json({ message: "Invalid updates format" });
      }

      await storage.reorderEmployees(updates);
      res.json({ message: "Employees reordered successfully" });
    } catch (error) {
      console.error("Error reordering employees:", error);
      res.status(500).json({ message: "Failed to reorder employees" });
    }
  });

  app.post("/api/admin/employees", verifyAdminSession, upload.fields(documentFields), async (req, res) => {
    try {

      // Parse departmentId from the request
      const departmentId = Number(req.body.departmentId);

      // Check if department ID exists in departments table
      let departmentExists = false;
      let actualDepartmentId = departmentId; // The ID to use for employee creation

      try {
        const department = await storage.getDepartment(departmentId);
        if (department) {
          departmentExists = true;
        } else {

          // Try to find the department in department_names table
          const departmentNameRecord = await storage.getDepartmentName(departmentId);

          if (departmentNameRecord) {

            // Create a placeholder entry in departments table
            try {
              const placeholderDepartment = await storage.createDepartment({
                name: departmentNameRecord.name,
                hodTitle: "Placeholder",
                hodName: "Placeholder",
                email: `placeholder_${departmentId}@placeholder.com`,
                password: "placeholder_password"
              });


              // Use the newly created department ID instead of the original one
              actualDepartmentId = placeholderDepartment.id;
              departmentExists = true;
            } catch (createDeptError) {
              console.error("Error creating placeholder department:", createDeptError);
              return res.status(500).json({
                message: "Failed to create required department",
                details: createDeptError instanceof Error ? createDeptError.message : String(createDeptError)
              });
            }
          } else {
            return res.status(400).json({
              message: "Invalid department ID",
              details: `Department ID ${departmentId} not found in department_names table`
            });
          }
        }
      } catch (error) {
        console.error("Error checking department:", error);
        return res.status(500).json({
          message: "Error checking department existence",
          details: error instanceof Error ? error.message : String(error)
        });
      }

      if (!departmentExists) {
        return res.status(400).json({
          message: "Invalid department ID",
          details: `Department ID ${departmentId} does not exist`
        });
      }

      // Handle uploaded files
      const files = req.files as { [fieldname: string]: Express.Multer.File[] };
      const employeeData = {
        ...req.body,
        departmentId: actualDepartmentId, // Use the department ID we determined above
        joiningDate: req.body.joiningDate || new Date().toISOString().split('T')[0],
        employmentStatus: req.body.employmentStatus || "Permanent",
        joiningShift: req.body.joiningShift || "FN",
        officeMemoNo: req.body.officeMemoNo || "",
        salaryRegisterNo: req.body.salaryRegisterNo || "",
        bankAccount: req.body.bankAccount || "",
        panNumber: req.body.panNumber || "",
        aadharCard: req.body.aadharCard || "",
        // Map file URLs from the uploaded files
        panCardUrl: files?.panCardDoc ? `/uploads/${files.panCardDoc[0].filename}` : req.body.panCardUrl || null,
        bankProofUrl: files?.bankAccountDoc ? `/uploads/${files.bankAccountDoc[0].filename}` : req.body.bankProofUrl || null,
        aadharCardUrl: files?.aadharCardDoc ? `/uploads/${files.aadharCardDoc[0].filename}` : req.body.aadharCardUrl || null,
        officeMemoUrl: files?.officeMemoDoc ? `/uploads/${files.officeMemoDoc[0].filename}` : req.body.officeMemoUrl || null,
        joiningReportUrl: files?.joiningReportDoc ? `/uploads/${files.joiningReportDoc[0].filename}` : req.body.joiningReportUrl || null,
        termExtensionUrl: files?.termExtensionDoc ? `/uploads/${files.termExtensionDoc[0].filename}` : req.body.termExtensionUrl || null,
      };

      if (typeof employeeData.epid === "string") employeeData.epid = employeeData.epid.trim().toUpperCase();
      // A section login may leave the EPID blank: it gets the next free number of its own series at save
      // (Accounts R…, Bill B…, Students S…); "<letter>0000" stands in while the rest is checked
      const loginAdmin: any = await sessionAdmin(req).catch(() => null);
      const epidLetter = !employeeData.epid && sectionRoleOf(loginAdmin) ? epidLetterOf(sectionOfAdmin(loginAdmin.userCode)) : "";
      const autoEpid = !!epidLetter;
      if (autoEpid) employeeData.epid = `${epidLetter}0000`;
      else if (employeeData.epid) {
        const existingEmployee = await storage.getEmployeeByEpid(employeeData.epid);
        if (existingEmployee) {
          const dept = await storage.getDepartment(existingEmployee.departmentId);
          return res.status(400).json({
            message: `Duplicate EPID: This employee ID is already assigned to ${existingEmployee.name}, ${existingEmployee.designation || 'No Designation'}, ${dept?.name || 'Unknown Department'}`,
            details: 'Duplicate EPID'
          });
        }
      }

      const parsedData = insertEmployeeSchema.parse(employeeData);
      const kindError = (await sectionCodeRefusal(req, (parsedData as any).salary_asstt))
        ?? employeeKindError(parsedData, () => true)
        ?? normalizePayrollFields(parsedData as any, isLetterEpid(parsedData.epid))
        ?? (isLetterEpid(parsedData.epid) ? await applyBankList(parsedData as any) : null);
      if (kindError) return res.status(400).json({ message: kindError, details: kindError });

      try {
        const employee = autoEpid
          ? await withEpidLock(async () => storage.createEmployee({ ...parsedData, epid: await nextFundEpid(epidLetter) }))
          : await storage.createEmployee(parsedData);
        res.status(201).json(employee);
      } catch (createEmployeeError) {
        console.error("Error creating employee:", createEmployeeError);
        return res.status(400).json({
          message: "Failed to create employee in database",
          details: createEmployeeError instanceof Error ? createEmployeeError.message : String(createEmployeeError)
        });
      }
    } catch (error) {
      console.error('Error creating employee:', error);
      if (error instanceof Error) {
        res.status(400).json({
          message: "Invalid employee data",
          details: error.message,
          stack: error.stack
        });
      } else {
        res.status(400).json({
          message: "Invalid employee data",
          details: String(error)
        });
      }
    }
  });

  // Department profile update
  app.put("/api/departments/:id/profile", async (req, res) => {
    const departmentId = parseInt(req.params.id);
    const { name, email, hodName, hodTitle, password, currentPassword } = req.body;

    try {
      // Get current department data
      const department = await storage.getDepartment(departmentId);
      if (!department) {
        return res.status(404).json({ message: "Department not found" });
      }

      // If updating password, verify current password
      if (password) {
        if (!currentPassword) {
          return res.status(400).json({ message: "Current password is required to update password" });
        }

        // Verify current password
        if (department.password !== currentPassword) {
          return res.status(401).json({ message: "Current password is incorrect" });
        }
      }

      // Build update object
      const updates: Partial<Department> = {};
      if (name) updates.name = name;
      if (email) updates.email = email;
      if (hodName) updates.hodName = hodName;
      if (hodTitle) updates.hodTitle = hodTitle;
      if (password) updates.password = password;

      // Update department
      const updatedDepartment = await storage.updateDepartment(departmentId, updates);
      // Own password changed: keep this login (other logins of this department end)
      if (password && req.session.departmentId === departmentId) {
        req.session.deptPwFp = passwordFingerprint(updatedDepartment.password);
      }

      // Return updated department data (excluding sensitive info)
      const { password: _, ...safeData } = updatedDepartment;

      return res.json(safeData);
    } catch (error) {
      console.error("Department profile update error:", error);
      return res.status(500).json({ message: "Failed to update department profile" });
    }
  });

  // Document API Routes
  const uploadDestination = path.join(__dirname, "../uploads");

  // Ensure upload directory exists
  if (!fs.existsSync(uploadDestination)) {
    fs.mkdirSync(uploadDestination, { recursive: true });
  }

  // Configure multer for document uploads - use memory storage instead of disk storage
  // to avoid saving the original file to disk
  const documentUpload = multer({
    storage: multer.memoryStorage(), // Store file in memory instead of disk
    fileFilter: (req, file, cb) => {
      // Accept only specific image types
      const allowedTypes = ['image/jpeg', 'image/png', 'image/jpg'];


      if (allowedTypes.includes(file.mimetype)) {
        cb(null, true);
      } else {
        console.error(`Document file rejected: ${file.originalname} (${file.mimetype}) - Invalid mimetype`);
        cb(null, false);
      }
    },
    limits: {
      fileSize: 5 * 1024 * 1024 // 5MB limit
    }
  });

  // Get all documents
  app.get("/api/documents", async (req, res) => {
    try {
      const documents = await storage.getAllDocuments();
      res.json(documents);
    } catch (error) {
      console.error("Error fetching all documents:", error);
      res.status(500).json({ message: "Failed to fetch documents" });
    }
  });  // Get department-specific documents
  app.get("/api/departments/:departmentId/documents", async (req, res) => {
    try {
      const departmentId = parseInt(req.params.departmentId);
      const documents = await storage.getDocumentsByDepartment(departmentId);
      res.json(documents);
    } catch (error) {
      console.error("Error fetching department documents:", error);
      res.status(500).json({ message: "Failed to fetch department documents" });
    }
  });

  // Search documents
  app.get("/api/documents/search", async (req, res) => {
    try {
      const searchTerm = req.query.term as string;
      if (!searchTerm) {
        return res.status(400).json({ message: "Search term is required" });
      }

      const documents = await storage.searchDocuments(searchTerm);
      res.json(documents);
    } catch (error) {
      console.error("Error searching documents:", error);
      res.status(500).json({ message: "Failed to search documents" });
    }
  });

  // Upload new document
  app.post("/api/documents", documentUpload.single('documentImage'), requireBodyDepartment('departmentId'), async (req: any, res) => {
    try {
      const { documentType, issuingAuthority, subject, refNo, date, departmentId, departmentName } = req.body;

      if (!req.file || !documentType || !issuingAuthority || !subject || !refNo || !date) {
        return res.status(400).json({ message: "Missing required fields" });
      }

      // Check for duplicates
      const existingDoc = await storage.getDocumentByRefNoAndDate(refNo, date);
      if (existingDoc) {
        return res.status(409).json({
          message: "A document with the same Ref. No. and Date already exists"
        });
      }

      // Get department info from the request body first, then fall back to session if available
      let deptId = departmentId !== undefined ? parseInt(departmentId) : undefined;
      let deptName = departmentName || undefined;

      // If not in request body, try to get from session
      if ((deptId === undefined || deptId === null) && req.session?.department) {
        deptId = req.session.department.id;
        deptName = deptName || req.session.department.name;
      }

      // Allow admin uploads (departmentId = 0) with proper department name
      // For admin uploads, departmentId will be 0 and departmentName will be set
      if ((deptId === undefined || deptId === null) || !deptName) {
        return res.status(401).json({ message: "Unauthorized: Department information missing" });
      }

      // Generate a unique filename
      const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
      const fileExt = req.file.originalname.split('.').pop();
      const filename = `document-${uniqueSuffix}.${fileExt}`;

      // Set paths for the compressed file
      const compressedFilename = `${filename.replace(`.${fileExt}`, '')}-compressed.${fileExt === 'png' ? 'jpeg' : fileExt}`;
      const compressedFilePath = path.join(uploadDestination, compressedFilename);

      try {
        // Import sharp for image processing
        const sharp = await import('sharp');

        // Process the in-memory buffer directly and save compressed version to disk
        await sharp.default(req.file.buffer)
          .resize({
            width: 800,
            height: 800,
            fit: 'inside',
            withoutEnlargement: true
          })
          .jpeg({ quality: 70 })
          .toFile(compressedFilePath);


        // Create file URL using the compressed file
        const baseUrl = process.env.NODE_ENV === 'production'
          ? 'https://salarysection.com'
          : `http://localhost:${process.env.PORT || 5001}`;

        const imageUrl = `${baseUrl}/uploads/${compressedFilename}`;

        // Save document to database
        const newDocument = await storage.createDocument({
          documentType,
          issuingAuthority,
          subject,
          refNo,
          date,
          imageUrl,
          departmentId: deptId,
          departmentName: deptName
        });

        res.status(201).json(newDocument);
      } catch (compressError) {
        console.error("Error processing image:", compressError);
        res.status(500).json({ message: "Failed to process document image" });
      }
    } catch (error) {
      console.error("Error uploading document:", error);
      res.status(500).json({ message: "Failed to upload document" });
    }
  });

  // Delete document
  app.delete("/api/documents/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);

      // Get document first to get the imageUrl
      const document = await storage.getDocument(id);
      if (!document) {
        return res.status(404).json({ message: "Document not found" });
      }

      // Delete the physical file from uploads folder
      if (document.imageUrl) {
        await storage.deleteFile(document.imageUrl);
      }

      // Delete from database
      await storage.deleteDocument(id);

      res.json({ message: "Document deleted successfully" });
    } catch (error) {
      console.error("Error deleting document:", error);
      res.status(500).json({ message: "Failed to delete document" });
    }
  });

  // Update document metadata
  app.patch("/api/documents/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { documentType, issuingAuthority, subject, refNo, date } = req.body;

      const updatedDocument = await storage.updateDocument(id, {
        documentType,
        issuingAuthority,
        subject,
        refNo,
        date,
      });

      res.json(updatedDocument);
    } catch (error) {
      console.error("Error updating document:", error);
      res.status(500).json({ message: "Failed to update document" });
    }
  });



  // ========== ATTENDANCE PERMISSION ROUTES (Super Admin Only) ==========

  // Toggle attendance permission for all departments (global toggle)
  app.patch("/api/admin/attendance-toggle-all", async (req, res) => {
    try {
      const { enabled } = req.body;
      if (typeof enabled !== 'boolean') {
        return res.status(400).json({ message: "enabled must be a boolean" });
      }

      // Update all departments
      await storage.updateAllDepartmentsAttendancePermission(enabled);
      res.json({ success: true, enabled });
    } catch (error) {
      console.error("Error toggling global attendance:", error);
      res.status(500).json({ message: "Failed to toggle attendance permission" });
    }
  });

  // Toggle attendance permission for a specific department
  app.patch("/api/departments/:id/attendance-permit", async (req, res) => {
    try {
      const deptId = Number(req.params.id);
      const { permitted } = req.body;

      if (typeof permitted !== 'boolean') {
        return res.status(400).json({ message: "permitted must be a boolean" });
      }

      const updated = await storage.updateDepartmentAttendancePermission(deptId, permitted);
      res.json(updated);
    } catch (error) {
      console.error("Error updating department permission:", error);
      res.status(500).json({ message: "Failed to update permission" });
    }
  });

  // Admin: correct a report's kind (Main ↔ Supplementary), e.g. when a department's
  // first report of the month covered only 1-2 employees and was taken as Main.
  app.patch("/api/admin/attendance/:id/report-kind", verifyAdminSession, async (req, res) => {
    try {
      const reportId = Number(req.params.id);
      const raw = (req.body as any)?.reportKind;
      if (isNaN(reportId) || (raw !== 'main' && raw !== 'supplementary')) {
        return res.status(400).json({ message: "reportKind must be 'main' or 'supplementary'" });
      }
      const reportKind = normaliseReportKind(raw);

      const report = await storage.getAttendanceReport(reportId);
      if (!report) return res.status(404).json({ message: "Report not found" });

      if (reportKind === 'main' && report.status !== 'cancelled') {
        const deptReports = await storage.getAttendanceReportsByDepartment(report.departmentId);
        const otherMain = findMainReport(
          deptReports.filter((r) => r.id !== report.id),
          report.month, report.year, (report as any).reportType || 'regular',
        );
        if (otherMain) {
          return res.status(409).json({
            message: `Another Main report (Receipt #${otherMain.receiptNo ?? otherMain.id}) already exists for this month. Change that one to Supplementary first.`
          });
        }
      }

      const { db } = await import("./db");
      const { sql } = await import("drizzle-orm");
      await db.execute(sql`UPDATE attendance_reports SET report_kind = ${reportKind} WHERE id = ${reportId}`);

      const admin = (req as any).adminUser;
      console.log(`[ReportKind] Report ${reportId} (dept ${report.departmentId}, ${report.month}/${report.year}) set to '${reportKind}' by ${admin?.email || 'admin'}`);

      res.json({ success: true, id: reportId, reportKind });
    } catch (error) {
      console.error("Error updating report kind:", error);
      res.status(500).json({ message: "Failed to update report kind" });
    }
  });

  // Toggle supplementary report permission
  app.patch("/api/departments/:id/supplementary-permit", async (req, res) => {
    try {
      const deptId = Number(req.params.id);
      const { allowed } = req.body;

      if (typeof allowed !== 'boolean') {
        return res.status(400).json({ message: "allowed must be a boolean" });
      }

      // Update the supplementary permission
      // We use the storage method which handles both DB update and cache/state sync
      await storage.updateDepartmentSupplementaryPermission(deptId, allowed);

      res.json({ success: true, allowed });
    } catch (error) {
      console.error("Error updating supplementary permission:", error);
      res.status(500).json({ message: "Failed to update supplementary permission" });
    }
  });

  // Get attendance permission status for current department
  app.get("/api/departments/:id/attendance-status", async (req, res) => {
    try {
      const deptId = Number(req.params.id);
      const department = await storage.getDepartment(deptId);

      if (!department) {
        return res.status(404).json({ message: "Department not found" });
      }

      // Calculate deadline info
      const now = new Date();
      const deadlineDay = 15;
      const currentDay = now.getDate();
      const daysRemaining = deadlineDay - currentDay;
      const isPastDeadline = currentDay > deadlineDay;

      res.json({
        permitted: department.attendancePermitted,
        allowSupplementaryReport: department.allowSupplementaryReport,
        allowReportingEmployees: !!(department as any).allowReportingEmployees,
        // Wages / Fund Staff report (letter-EPID staff)
        hasFundStaff: (await fundStaffCount(deptId)) > 0,
        // Regular (numeric EPID) staff — a department with only wage / fund staff has no 15th-day deadline
        hasRegularStaff: Number(((await db.execute(sql`
          SELECT COUNT(*)::int AS n FROM employees
          WHERE department_id = ${deptId} AND is_active = 'active' AND epid !~ '^[A-Za-z]'`)).rows[0] as any)?.n ?? 0) > 0,
        fundReportOpen: await isFundReportOpen(),
        ...(await fundReportMonth().then((fm) => ({ fundMonth: fm.month, fundYear: fm.year }))),
        allowFundSupplementary: await fundSupplementaryAllowedFor(deptId),
        deadlineDay,
        daysRemaining: isPastDeadline ? 0 : daysRemaining,
        isPastDeadline
      });
    } catch (error) {
      console.error("Error getting attendance status:", error);
      res.status(500).json({ message: "Failed to get attendance status" });
    }
  });

  // ========== TICKET ROUTES ==========

  // Configure multer for ticket screenshots
  const ticketUpload = multer({
    storage: multer.memoryStorage(),
    fileFilter: (req, file, cb) => {
      const allowedTypes = ['image/jpeg', 'image/png', 'image/jpg'];
      if (allowedTypes.includes(file.mimetype)) {
        cb(null, true);
      } else {
        cb(null, false);
      }
    },
    limits: { fileSize: 5 * 1024 * 1024 }
  });

  // Get ticket stats (for admin dashboard)
  app.get("/api/tickets/stats", async (req, res) => {
    try {
      const stats = await storage.getTicketStats();
      res.json(stats);
    } catch (error) {
      console.error("Error getting ticket stats:", error);
      res.status(500).json({ message: "Failed to get ticket stats" });
    }
  });

  // Get all tickets (admin)
  app.get("/api/admin/tickets", async (req, res) => {
    try {
      const tickets = await storage.getAllTickets();
      res.json(tickets);
    } catch (error) {
      console.error("Error fetching all tickets:", error);
      res.status(500).json({ message: "Failed to fetch tickets" });
    }
  });

  // Get tickets by department
  app.get("/api/departments/:departmentId/tickets", async (req, res) => {
    try {
      const departmentId = parseInt(req.params.departmentId);
      const tickets = await storage.getTicketsByDepartment(departmentId);
      res.json(tickets);
    } catch (error) {
      console.error("Error fetching department tickets:", error);
      res.status(500).json({ message: "Failed to fetch tickets" });
    }
  });

  // Get single ticket with replies
  app.get("/api/tickets/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const ticket = await storage.getTicket(id);
      if (!ticket) {
        return res.status(404).json({ message: "Ticket not found" });
      }
      // We now use adminResponse column instead of separate replies table
      res.json({ ...ticket, replies: [] });
    } catch (error) {
      console.error("Error fetching ticket:", error);
      res.status(500).json({ message: "Failed to fetch ticket" });
    }
  });

  // Create ticket (department side)
  app.post("/api/tickets", ticketUpload.single('screenshot'), requireBodyDepartment('departmentId'), async (req: any, res) => {
    try {
      const { departmentId, subject, description, priority } = req.body;

      if (!departmentId || !subject || !description) {
        return res.status(400).json({ message: "Missing required fields" });
      }

      let imageUrl = null;

      // Process screenshot if provided
      if (req.file) {
        try {
          const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
          const compressedFilename = `ticket-${uniqueSuffix}-compressed.jpeg`;
          const compressedFilePath = path.join(uploadDestination, compressedFilename);

          const sharp = await import('sharp');
          await sharp.default(req.file.buffer)
            .resize({ width: 800, height: 800, fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality: 70 })
            .toFile(compressedFilePath);

          const baseUrl = process.env.NODE_ENV === 'production'
            ? 'https://salarysection.com'
            : `http://localhost:${process.env.PORT || 5001}`;

          imageUrl = `${baseUrl}/uploads/${compressedFilename}`;
        } catch (imgError) {
          console.error("Error processing screenshot:", imgError);
        }
      }

      const ticket = await storage.createTicket({
        departmentId: parseInt(departmentId),
        subject,
        description,
        priority: priority || 'medium',
        status: 'Open',
        imageUrl,
      });

      res.status(201).json(ticket);
    } catch (error) {
      console.error("Error creating ticket:", error);
      res.status(500).json({ message: "Failed to create ticket" });
    }
  });

  // Update ticket status (admin)
  app.patch("/api/tickets/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const { status, priority } = req.body;

      const updates: any = {};
      if (status) {
        updates.status = status;
        if (status === 'Resolved' || status === 'Closed') updates.resolvedAt = new Date();
      }
      if (priority) updates.priority = priority;

      const ticket = await storage.updateTicket(id, updates);
      
      // If marked as Resolved or Closed and there is a comment, send the notification email
      if (status && (status === 'Resolved' || status === 'Closed')) {
        if (ticket.adminResponse) {
          const department = await storage.getDepartment(ticket.departmentId);
          if (department && department.email) {
            await sendTicketResolutionEmail(department.email, department.name, ticket as any);
          }
        }
      }

      res.json(ticket);
    } catch (error) {
      console.error("Error updating ticket:", error);
      res.status(500).json({ message: "Failed to update ticket" });
    }
  });

  // Add admin response to ticket (uses admin_response column)
  app.post("/api/tickets/:id/replies", async (req: any, res) => {
    try {
      const ticketId = parseInt(req.params.id);
      const { message } = req.body;

      if (!message) {
        return res.status(400).json({ message: "Message is required" });
      }

      // Fetch the current ticket to check its status
      const currentTicket = await storage.getTicket(ticketId);
      if (!currentTicket) {
        return res.status(404).json({ message: "Ticket not found" });
      }

      const isResolvedOrClosed = currentTicket.status === 'Resolved' || currentTicket.status === 'Closed';

      // Update ticket with admin response. Do not force 'In Progress' if already resolved/closed.
      const updatedTicket = await storage.updateTicket(ticketId, {
        adminResponse: message,
        status: isResolvedOrClosed ? currentTicket.status : 'In Progress',
      });

      // If the ticket is currently resolved or closed, notify the department of the updated response
      if (isResolvedOrClosed) {
        const department = await storage.getDepartment(updatedTicket.departmentId);
        if (department && department.email) {
          await sendTicketResolutionEmail(department.email, department.name, updatedTicket as any);
        }
      }

      res.status(201).json(updatedTicket);
    } catch (error) {
      console.error("Error adding response:", error);
      res.status(500).json({ message: "Failed to add response" });
    }
  });

  // Delete ticket (admin only)
  app.delete("/api/tickets/:id", verifyAdminSession, async (req, res) => {
    try {
      const id = parseInt(req.params.id);

      // Get ticket to delete screenshot if exists
      const ticket = await storage.getTicket(id);
      if (ticket?.imageUrl) {
        await storage.deleteFile(ticket.imageUrl);
      }

      await storage.deleteTicket(id);
      res.json({ message: "Ticket deleted successfully" });
    } catch (error) {
      console.error("Error deleting ticket:", error);
      res.status(500).json({ message: "Failed to delete ticket" });
    }
  });

  // ========== NOTICE SYSTEM ROUTES ==========

  // Create notice (admin only) - with image compression
  app.post("/api/notices", upload.single("image"), async (req: any, res) => {
    try {
      const { subject, message, isGlobal, createdBy, departmentIds } = req.body;

      if (!subject || !message || !createdBy) {
        return res.status(400).json({ message: "Missing required fields" });
      }

      let imageUrl = null;
      if (req.file) {
        const baseUrl = process.env.NODE_ENV === 'production'
          ? 'https://salarysection.com'
          : `http://localhost:${process.env.PORT || 5001}`;

        // Compress image if it's an image file
        if (req.file.mimetype.startsWith('image/')) {
          try {
            const sharp = await import('sharp');
            const originalPath = path.join(uploadDir, req.file.filename);
            const compressedFilename = `notice-${Date.now()}-compressed.jpeg`;
            const compressedPath = path.join(uploadDir, compressedFilename);

            await sharp.default(originalPath)
              .resize(1200, 1200, {
                fit: 'inside',
                withoutEnlargement: true,
              })
              .jpeg({ quality: 70 })
              .toFile(compressedPath);

            // Delete original and use compressed
            fs.unlinkSync(originalPath);
            imageUrl = `${baseUrl}/uploads/${compressedFilename}`;
          } catch (compressError) {
            console.error("Image compression failed, using original:", compressError);
            imageUrl = `${baseUrl}/uploads/${req.file.filename}`;
          }
        } else {
          imageUrl = `${baseUrl}/uploads/${req.file.filename}`;
        }
      }

      const notice = await storage.createNotice({
        subject,
        message,
        imageUrl,
        isGlobal: isGlobal === 'true' || isGlobal === true,
        createdBy,
        departmentIds: departmentIds ? JSON.parse(departmentIds) : [],
      });

      // Send emails if the checkbox was checked
      if (req.body.sendEmail === 'true') {
        const sendEmailsAsync = async () => {
          try {
            const delay = (ms: number) => new Promise(res => setTimeout(res, ms));
            let targetDepartments: any[] = [];

            if (isGlobal === 'true' || isGlobal === true) {
              // Get all permitted departments that have valid emails
              targetDepartments = await db.query.departments.findMany({
                where: and(isNotNull(departments.email), sql`TRIM(${departments.email}) != ''`)
              });
            } else if (departmentIds) {
              const ids = JSON.parse(departmentIds);
              if (ids.length > 0) {
                targetDepartments = await db.query.departments.findMany({
                  where: and(sql`id = ANY(${ids})`, isNotNull(departments.email), sql`TRIM(${departments.email}) != ''`)
                });
              }
            }

            for (const dept of targetDepartments) {
              if (dept.email && dept.email.includes('@')) {
                await sendNoticeEmail(dept.email, dept.name, {
                  subject: notice.subject,
                  message: notice.message,
                  imageUrl: notice.imageUrl || null,
                  createdBy: notice.createdBy
                });
                await delay(2000); // 2-sec wait for rate limiting
              }
            }
          } catch (e) {
            console.error("Failed to asynchronously send notice bulk emails", e);
          }
        };

        // Fire and forget (don't await) to instantly return HTTP 201
        sendEmailsAsync();
      }

      res.status(201).json(notice);
    } catch (error) {
      console.error("Error creating notice:", error);
      res.status(500).json({ message: "Failed to create notice" });
    }
  });

  // Get all notices (admin)
  app.get("/api/notices", async (req, res) => {
    try {
      const notices = await storage.getAllNotices();
      res.json(notices);
    } catch (error) {
      console.error("Error fetching notices:", error);
      res.status(500).json({ message: "Failed to fetch notices" });
    }
  });

  // Get notices for a department
  app.get("/api/departments/:departmentId/notices", async (req, res) => {
    try {
      const departmentId = parseInt(req.params.departmentId);
      const notices = await storage.getNoticesForDepartment(departmentId);
      res.json(notices);
    } catch (error) {
      console.error("Error fetching department notices:", error);
      res.status(500).json({ message: "Failed to fetch notices" });
    }
  });

  // Get single notice
  app.get("/api/notices/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      const notice = await storage.getNotice(id);
      if (!notice) {
        return res.status(404).json({ message: "Notice not found" });
      }
      res.json(notice);
    } catch (error) {
      console.error("Error fetching notice:", error);
      res.status(500).json({ message: "Failed to fetch notice" });
    }
  });

  // Delete notice (admin only) - also deletes image file
  app.delete("/api/notices/:id", async (req, res) => {
    try {
      const id = parseInt(req.params.id);

      // Get notice first to get image URL
      const notice = await storage.getNotice(id);

      // Delete image file if exists
      if (notice?.image_url) {
        try {
          const urlParts = notice.image_url.split('/');
          const filename = urlParts[urlParts.length - 1];
          const filePath = path.join(uploadDir, filename);

          if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
          }
        } catch (fileError) {
          console.error("Error deleting notice image file:", fileError);
        }
      }

      await storage.deleteNotice(id);
      res.json({ message: "Notice deleted successfully" });
    } catch (error) {
      console.error("Error deleting notice:", error);
      res.status(500).json({ message: "Failed to delete notice" });
    }
  });

  // ========== TRANSFER REQUEST ENDPOINTS ==========

  // Create transfer request
  app.post("/api/departments/:departmentId/employees/:employeeId/transfer", async (req, res) => {
    try {
      const departmentId = Number(req.params.departmentId);
      const employeeId = Number(req.params.employeeId);
      const { toDepartmentId, orderNumber, orderDate, relievingDate, remarks } = req.body;

      // Validate required fields
      if (!toDepartmentId || !orderNumber || !orderDate || !relievingDate) {
        return res.status(400).json({ message: "Missing required fields" });
      }

      // Verify employee belongs to department
      const employee = await storage.getEmployee(employeeId);
      if (!employee || employee.departmentId !== departmentId) {
        return res.status(404).json({ message: "Employee not found in department" });
      }

      // Check if employee already has pending transfer
      const existingRequest = await storage.getTransferRequestByEmployee(employeeId);
      if (existingRequest) {
        return res.status(400).json({ message: "Employee already has a pending transfer request" });
      }

      // Guard: Block transfer if employee has FULL month attendance in current month
      const attendanceCheck = await checkEmployeeAttendanceBlocksTransfer(storage, employeeId);
      if (attendanceCheck.blocked) {
        return res.status(400).json({ message: attendanceCheck.message });
      }

      // Get department info for HOD signature
      const fromDepartment = await storage.getDepartment(departmentId);
      const hodSignature = `HOD, ${fromDepartment?.name || 'Unknown Department'}`;

      // Create default remarks if not provided
      const defaultRemarks = `He/She was present till his/her relieving i.e. ${relievingDate}`;
      const fullRemarks = remarks ? `${remarks}\n\n${defaultRemarks}` : defaultRemarks;

      // Create transfer request
      const transferRequest = await storage.createTransferRequest({
        employeeId,
        fromDepartmentId: departmentId,
        toDepartmentId: Number(toDepartmentId),
        orderNumber,
        orderDate,
        relievingDate,
        remarks: fullRemarks,
        hodSignature,
        status: 'pending'
      });

      // Update employee transfer status
      await storage.updateEmployee(employeeId, { transferStatus: 'pending' });

      // Get target department name for logging
      const toDepartment = await storage.getDepartment(Number(toDepartmentId));

      // Log the transfer request in history
      await storage.logEmployeeChange(
        employeeId,
        'transfer',
        'transferStatus',
        `Transfer initiated: ${fromDepartment?.name || 'Unknown'} â†’ ${toDepartment?.name || 'Unknown'}`,
        fromDepartment?.email || 'unknown',
        'department',
        departmentId
      );

      res.status(201).json(transferRequest);
    } catch (error) {
      console.error("Error creating transfer request:", error);
      res.status(500).json({ message: "Failed to create transfer request" });
    }
  });

  // Get pending transfer request count for a department (for dashboard card)
  app.get("/api/departments/:departmentId/transfer-requests/count", async (req, res) => {
    try {
      const departmentId = Number(req.params.departmentId);
      const count = await storage.getPendingTransferCount(departmentId);
      res.json({ count });
    } catch (error) {
      console.error("Error getting transfer count:", error);
      res.status(500).json({ message: "Failed to get transfer count" });
    }
  });

  // Get incoming transfer requests for a department
  app.get("/api/departments/:departmentId/transfer-requests/incoming", async (req, res) => {
    try {
      const departmentId = Number(req.params.departmentId);
      const requests = await storage.getTransferRequestsForDepartment(departmentId, 'incoming');

      // Filter for only pending requests
      const pendingRequests = requests.filter(req => req.status === 'pending');

      // Enrich with employee and department names
      const enrichedRequests = await Promise.all(pendingRequests.map(async (req) => {
        const employee = await storage.getEmployee(req.employeeId);
        const fromDept = await storage.getDepartment(req.fromDepartmentId);
        const toDept = await storage.getDepartment(req.toDepartmentId);
        return {
          ...req,
          employeeName: employee?.name || 'Unknown',
          employeeEpid: employee?.epid || 'Unknown',
          fromDepartmentName: fromDept?.name || 'Unknown',
          toDepartmentName: toDept?.name || 'Unknown'
        };
      }));

      res.json(enrichedRequests);
    } catch (error) {
      console.error("Error fetching incoming transfer requests:", error);
      res.status(500).json({ message: "Failed to fetch transfer requests" });
    }
  });

  // Get outgoing transfer requests for a department
  app.get("/api/departments/:departmentId/transfer-requests/outgoing", async (req, res) => {
    try {
      const departmentId = Number(req.params.departmentId);
      const requests = await storage.getTransferRequestsForDepartment(departmentId, 'outgoing');

      // Enrich with employee and department names
      const enrichedRequests = await Promise.all(requests.map(async (req) => {
        const employee = await storage.getEmployee(req.employeeId);
        const fromDept = await storage.getDepartment(req.fromDepartmentId);
        const toDept = await storage.getDepartment(req.toDepartmentId);
        return {
          ...req,
          employeeName: employee?.name || 'Unknown',
          employeeEpid: employee?.epid || 'Unknown',
          fromDepartmentName: fromDept?.name || 'Unknown',
          toDepartmentName: toDept?.name || 'Unknown'
        };
      }));

      res.json(enrichedRequests);
    } catch (error) {
      console.error("Error fetching outgoing transfer requests:", error);
      res.status(500).json({ message: "Failed to fetch transfer requests" });
    }
  });

  // Accept transfer request
  app.post("/api/departments/:departmentId/transfer-requests/:requestId/accept", async (req, res) => {
    try {
      const departmentId = Number(req.params.departmentId);
      const requestId = Number(req.params.requestId);

      // Get transfer request
      const request = await storage.getTransferRequest(requestId);
      if (!request || request.toDepartmentId !== departmentId) {
        return res.status(404).json({ message: "Transfer request not found" });
      }

      if (request.status !== 'pending') {
        return res.status(400).json({ message: "Transfer request is no longer pending" });
      }

      // Guard: Block transfer acceptance if employee has FULL month attendance in current month
      const attendanceCheck = await checkEmployeeAttendanceBlocksTransfer(storage, request.employeeId);
      if (attendanceCheck.blocked) {
        return res.status(400).json({ message: attendanceCheck.message });
      }

      // Get department info
      const toDepartment = await storage.getDepartment(departmentId);

      // Update employee's department
      await storage.updateEmployee(request.employeeId, {
        departmentId: departmentId,
        transferStatus: null
      });

      // Update transfer request status
      await storage.updateTransferRequest(requestId, {
        status: 'accepted',
        processedAt: new Date()
      });

      // Get from department info for logging
      const fromDepartment = await storage.getDepartment(request.fromDepartmentId);

      // Log in history
      await storage.logEmployeeChange(
        request.employeeId,
        'transfer',
        'departmentId',
        `Transfer completed: ${fromDepartment?.name || 'Unknown'} â†’ ${toDepartment?.name || 'Unknown'}`,
        toDepartment?.email || 'unknown',
        'department',
        departmentId
      );

      res.json({ message: "Transfer accepted successfully" });
    } catch (error) {
      console.error("Error accepting transfer:", error);
      res.status(500).json({ message: "Failed to accept transfer" });
    }
  });

  // Get outbound transfer requests (initiated by this department OR request releases from others)
  // Reject transfer request
  app.post("/api/departments/:departmentId/transfer-requests/:requestId/reject", async (req, res) => {
    try {
      const departmentId = Number(req.params.departmentId);
      const requestId = Number(req.params.requestId);
      const { rejectionRemarks } = req.body;

      if (!rejectionRemarks) {
        return res.status(400).json({ message: "Rejection remarks are required" });
      }

      // Get transfer request
      const request = await storage.getTransferRequest(requestId);

      // Authorize: either receiver (standard) or sender (release request) can reject
      if (!request || (request.toDepartmentId !== departmentId && request.fromDepartmentId !== departmentId)) {
        return res.status(404).json({ message: "Transfer request not found or unauthorized" });
      }

      if (request.status !== 'pending' && request.status !== 'release_requested') {
        return res.status(400).json({ message: "Transfer request is no longer pending" });
      }

      // Get department info for rejection signature
      const toDepartment = await storage.getDepartment(departmentId);
      const rejectedBy = `HOD, ${toDepartment?.name || 'Unknown Department'}`;

      // Update employee transfer status (allow retry)
      await storage.updateEmployee(request.employeeId, {
        transferStatus: null
      });

      // Update transfer request status
      await storage.updateTransferRequest(requestId, {
        status: 'rejected',
        rejectionRemarks: `${rejectionRemarks}\n\n${rejectedBy}`,
        rejectedBy,
        processedAt: new Date()
      });

      // Log the rejection in history
      await storage.logEmployeeChange(
        request.employeeId,
        'transfer',
        'transferStatus',
        `Transfer rejected: ${toDepartment?.name || 'Unknown'} (Reason: ${rejectionRemarks})`,
        toDepartment?.email || 'unknown',
        'department',
        departmentId
      );

      res.json({ message: "Transfer rejected successfully" });
    } catch (error) {
      console.error("Error rejecting transfer:", error);
      res.status(500).json({ message: "Failed to reject transfer" });
    }
  });

  // Get employee's pending transfer request (for edit form status display)
  app.get("/api/employees/:employeeId/transfer-request", async (req, res) => {
    try {
      const employeeId = Number(req.params.employeeId);
      const request = await storage.getTransferRequestByEmployee(employeeId);

      if (request) {
        const toDept = await storage.getDepartment(request.toDepartmentId);
        res.json({
          ...request,
          toDepartmentName: toDept?.name || 'Unknown'
        });
      } else {
        res.json(null);
      }
    } catch (error) {
      console.error("Error fetching employee transfer request:", error);
      res.status(500).json({ message: "Failed to fetch transfer request" });
    }
  });

  // Get employee's latest REJECTED transfer request (for displaying logic)
  app.get("/api/employees/:employeeId/latest-rejected-transfer", async (req, res) => {
    try {
      const employeeId = Number(req.params.employeeId);
      // Fetch the absolute LAST request (regardless of status)
      const request = await storage.getLastTransferRequest(employeeId);

      // Only return it if it is REJECTED. 
      // If the latest one is Pending or Accepted, we should NOT show the previous rejection.
      if (request && request.status === 'rejected') {
        const toDept = await storage.getDepartment(request.toDepartmentId);
        res.json({
          ...request,
          toDepartmentName: toDept?.name || 'Unknown'
        });
      } else {
        res.json(null);
      }
    } catch (error) {
      console.error("Error fetching rejected transfer request:", error);
      res.status(500).json({ message: "Failed to fetch rejected request" });
    }
  });

  // ========== ADMIN TRANSFER ROUTES ==========

  // Get global transfer stats (for dashboard card)
  app.get("/api/admin/transfer-stats", async (req, res) => {
    try {
      const stats = await storage.getGlobalTransferStats();
      res.json(stats);
    } catch (error) {
      console.error("Error fetching transfer stats:", error);
      res.status(500).json({ message: "Failed to fetch transfer stats" });
    }
  });

  // Get all transfer requests (for admin detail view)
  app.get("/api/admin/transfer-requests", async (req, res) => {
    try {
      const requests = await storage.getAllTransferRequests();
      res.json(requests);
    } catch (error) {
      console.error("Error fetching all transfer requests:", error);
      res.status(500).json({ message: "Failed to fetch transfer requests" });
    }
  });

  // ========== GLOBAL SEARCH & RELEASE REQUEST ==========

  // Global Search
  app.get("/api/employees/global-search", async (req: any, res) => {
    try {
      const query = req.query.query as string;
      const deptId = req.session?.department?.id; // Assuming session is populated

      if (!query || query.length < 2) {
        return res.json([]);
      }

      // If no session department (e.g. testing), exclude 0 or handle error
      const excludeDeptId = deptId || 0;

      const results = await storage.searchEmployeesGlobal(query, excludeDeptId);

      // Reporting employees: show if the employee is already reporting somewhere
      try {
        const activeMap = await getActiveAttachmentMap(results.map((r: any) => r.id));
        if (activeMap.size > 0) {
          const hostIds = [...new Set([...activeMap.values()].map(a => a.hostDepartmentId))];
          const hostRows = await db.execute(sql`SELECT id, name FROM departments WHERE id IN (${sql.join(hostIds.map(i => sql`${i}`), sql`, `)})`);
          const hostNames = new Map((hostRows.rows as any[]).map(r => [Number(r.id), r.name]));
          for (const r of results as any[]) {
            const a = activeMap.get(r.id);
            if (a) r.activeAttachment = { id: a.id, hostDepartmentId: a.hostDepartmentId, hostDepartmentName: hostNames.get(a.hostDepartmentId) || 'Unknown', fromDate: a.fromDate };
          }
        }
      } catch (e) {
        console.error('[Reporting] global search reporting info skipped:', e);
      }

      // Fetch app settings to check field visibility
      try {
        const { db } = await import("./db");
        const { sql } = await import("drizzle-orm");
        const fieldVis = await getFieldVisibility();

        // Filter sensitive fields
        const filteredResults = results.map((emp: any) => maskEmployee(emp, fieldVis));

        res.json(filteredResults);
      } catch (err) {
        console.error("Error filtering search results:", err);
        // Fallback to sending results if settings fail, or send empty? 
        // Safer to return results as is if DB fails, or empty. 
        // Let's return results with fields masked to be safe on error
        const safeResults = results.map((emp: any) => maskEmployee(emp, ALL_HIDDEN));
        res.json(safeResults);
      }
    } catch (error) {
      console.error("Error in global search:", error);
      res.status(500).json({ message: "Search failed" });
    }
  });

  // Request Release (Pull Request)
  app.post("/api/departments/:departmentId/transfer-requests/request-release", async (req, res) => {
    try {
      const departmentId = Number(req.params.departmentId); // Requester (To Dept)
      const { targetEmployeeId, remarks } = req.body;

      if (!targetEmployeeId) {
        return res.status(400).json({ message: "Target employee ID required" });
      }

      const employee = await storage.getEmployee(targetEmployeeId);
      if (!employee) {
        return res.status(404).json({ message: "Employee not found" });
      }

      if (employee.departmentId === departmentId) {
        return res.status(400).json({ message: "Employee is already in your department" });
      }

      const fromDepartment = await storage.getDepartment(employee.departmentId);
      const toDepartment = await storage.getDepartment(departmentId);

      // Check if Inactive (Disabled) -> Auto Transfer
      if (employee.isActive === 'disabled') {
        // Auto Transfer Logic

        // Update Employee
        await storage.updateEmployee(employee.id, {
          departmentId: departmentId,
          transferStatus: null // Clear any status
        });

        // Create Accepted Request Record
        const transferRequest = await storage.createTransferRequest({
          employeeId: employee.id,
          fromDepartmentId: employee.departmentId,
          toDepartmentId: departmentId,
          orderNumber: "AUTO-RELEASE",
          orderDate: new Date().toISOString(),
          relievingDate: new Date().toISOString(),
          remarks: `Auto-release (Inactive Employee) requested by ${toDepartment?.name}. \nRemarks: ${remarks || 'None'}`,
          hodSignature: "System Auto-Process",
          status: 'accepted',
          processedAt: new Date()
        });

        // Log History
        await storage.logEmployeeChange(
          employee.id,
          'transfer',
          'departmentId',
          `Auto-Transfer (Inactive Pull): ${fromDepartment?.name} â†’ ${toDepartment?.name}`,
          toDepartment?.email || 'unknown',
          'department',
          departmentId
        );

        return res.json({ message: "Employee auto-transferred successfully (Inactive)", transferred: true });

      } else {
        // Active Employee -> Create Release Request (pending approval from sender)

        // Check for existing pending requests
        const existingRequest = await storage.getTransferRequestByEmployee(employee.id);
        if (existingRequest) {
          return res.status(400).json({ message: "Employee already has a pending transfer/release request" });
        }

        const transferRequest = await storage.createTransferRequest({
          employeeId: employee.id,
          fromDepartmentId: employee.departmentId, // Current Owner
          toDepartmentId: departmentId,            // Requester
          orderNumber: null, // Unknown yet
          orderDate: null,
          relievingDate: null,
          remarks: `Release Requested by ${toDepartment?.name}. \nRemarks: ${remarks || 'None'}`,
          hodSignature: `Pending Approval from ${fromDepartment?.name}`,
          status: 'release_requested', // NEW STATUS
        });

        await storage.updateEmployee(employee.id, {
          transferStatus: 'pending' // UI shows pending icon
        });

        // Log Request
        await storage.logEmployeeChange(
          employee.id,
          'transfer_request',
          'transferStatus',
          `Release Requested by ${toDepartment?.name}`,
          toDepartment?.email || 'unknown',
          'department',
          departmentId
        );

        return res.json({ message: "Release request sent to current department", transferred: false });
      }

    } catch (error) {
      console.error("Error requesting release:", error);
      res.status(500).json({ message: "Failed to request release" });
    }
  });

  // Approve Release (Sender approves the release request)
  app.post("/api/departments/:departmentId/transfer-requests/:requestId/approve-release", async (req, res) => {
    try {
      const departmentId = Number(req.params.departmentId); // Existing Owner (From Dept)
      const requestId = Number(req.params.requestId);
      const { orderNumber, orderDate, relievingDate, remarks } = req.body;

      // REMOVED required check for order details as per user request
      // if (!orderNumber || !orderDate || !relievingDate) { ... }

      const request = await storage.getTransferRequest(requestId);
      if (!request || request.fromDepartmentId !== departmentId) {
        return res.status(404).json({ message: "Release request not found or unauthorized" });
      }

      if (request.status !== 'release_requested') {
        return res.status(400).json({ message: "Request is not in 'release_requested' state" });
      }

      // Guard: Block release approval if employee has FULL month attendance in current month
      const attendanceCheck = await checkEmployeeAttendanceBlocksTransfer(storage, request.employeeId);
      if (attendanceCheck.blocked) {
        return res.status(400).json({ message: attendanceCheck.message });
      }

      // Execute Transfer
      const toDepartment = await storage.getDepartment(request.toDepartmentId);

      // Update Employee
      await storage.updateEmployee(request.employeeId, {
        departmentId: request.toDepartmentId,
        transferStatus: null
      });

      // Update Request
      await storage.updateTransferRequest(requestId, {
        status: 'accepted',
        orderNumber,
        orderDate, // Assuming string ISO
        relievingDate,
        remarks: `${request.remarks}\n\nApproved Remarks: ${remarks || ''}`,
        processedAt: new Date()
      });

      // Log
      const fromDepartment = await storage.getDepartment(departmentId);

      await storage.logEmployeeChange(
        request.employeeId,
        'transfer',
        'departmentId',
        `Release Approved: ${fromDepartment?.name} â†’ ${toDepartment?.name}`,
        fromDepartment?.email || 'unknown',
        'department',
        departmentId
      );

      res.json({ message: "Release request approved and transfer completed" });

    } catch (error) {
      console.error("Error approving release:", error);
      res.status(500).json({ message: "Failed to approve release" });
    }
  });

  // Get employee history (for admin or department)
  app.get("/api/employees/:employeeId/history", async (req, res) => {
    try {
      const employeeId = Number(req.params.employeeId);
      const [history, employee] = await Promise.all([
        storage.getEmployeeHistory(employeeId),
        storage.getEmployee(employeeId),
      ]);
      const dept = employee ? await storage.getDepartment(employee.departmentId) : undefined;
      // previous → new value, real changes only (see employeeHistoryView.ts)
      res.json(buildHistoryView(history as any, employee as any, dept?.name));
    } catch (error) {
      console.error("Error fetching employee history:", error);
      res.status(500).json({ message: "Failed to fetch employee history" });
    }
  });

  // ============ Useful Downloads ============

  // Admin: Get all useful downloads
  app.get("/api/admin/downloads", verifyAdminSession, async (req, res) => {
    try {
      const { db } = await import("./db");
      const { usefulDownloads } = await import("../shared/schema");
      const { desc } = await import("drizzle-orm");

      const downloads = await db.select().from(usefulDownloads).orderBy(desc(usefulDownloads.createdAt));
      res.json(downloads);
    } catch (error) {
      console.error("Error fetching downloads:", error);
      res.status(500).json({ message: "Failed to fetch downloads" });
    }
  });

  // Admin: Add new useful download
  app.post("/api/admin/downloads", verifyAdminSession, requireSettingsUnlock, upload.fields([{ name: 'file', maxCount: 1 }, { name: 'thumbnail', maxCount: 1 }]), async (req, res) => {
    try {
      const { title, description, externalLink } = req.body;
      const files = req.files as { [fieldname: string]: Express.Multer.File[] } | undefined;

      if (!title) {
        return res.status(400).json({ message: "Title is required" });
      }

      let fileUrl = null;
      let thumbnailUrl = null;

      if (files?.file?.[0]) {
        fileUrl = `/uploads/${files.file[0].filename}`;
      }

      if (files?.thumbnail?.[0]) {
        thumbnailUrl = `/uploads/${files.thumbnail[0].filename}`;
      }

      if (!fileUrl && !externalLink) {
        return res.status(400).json({ message: "Either a file upload or an external link is required" });
      }

      const { db } = await import("./db");
      const { usefulDownloads } = await import("../shared/schema");

      const [newDownload] = await db.insert(usefulDownloads).values({
        title,
        description: description || null,
        fileUrl,
        externalLink: externalLink || null,
        thumbnailUrl
      }).returning();

      res.json(newDownload);
    } catch (error) {
      console.error("Error creating download:", error);
      res.status(500).json({ message: "Failed to create download", error: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined });
    }
  });

  // Admin: Update useful download
  app.patch("/api/admin/downloads/:id", verifyAdminSession, requireSettingsUnlock, upload.fields([{ name: 'file', maxCount: 1 }, { name: 'thumbnail', maxCount: 1 }]), async (req, res) => {
    try {
      const { id } = req.params;
      const { title, description, externalLink, removeFile, removeThumbnail } = req.body;
      const files = req.files as { [fieldname: string]: Express.Multer.File[] } | undefined;

      const { db } = await import("./db");
      const { usefulDownloads } = await import("../shared/schema");
      const { eq } = await import("drizzle-orm");

      const [existing] = await db.select().from(usefulDownloads).where(eq(usefulDownloads.id, parseInt(id)));
      if (!existing) {
        return res.status(404).json({ message: "Download not found" });
      }

      const updates: any = {};
      if (title !== undefined) updates.title = title;
      if (description !== undefined) updates.description = description || null;
      if (externalLink !== undefined) updates.externalLink = externalLink || null;

      if (removeFile === 'true') {
        updates.fileUrl = null;
      } else if (files?.file?.[0]) {
        updates.fileUrl = `/uploads/${files.file[0].filename}`;
        if (updates.externalLink !== undefined && updates.externalLink !== null) {
          // If they update both file and link, that's fine, we allow both or override.
          // By default, let's just save what they send.
        }
      }

      if (removeThumbnail === 'true') {
        updates.thumbnailUrl = null;
      } else if (files?.thumbnail?.[0]) {
        updates.thumbnailUrl = `/uploads/${files.thumbnail[0].filename}`;
      }

      const [updatedDownload] = await db.update(usefulDownloads)
        .set(updates)
        .where(eq(usefulDownloads.id, parseInt(id)))
        .returning();

      res.json(updatedDownload);
    } catch (error) {
      console.error("Error updating download:", error);
      res.status(500).json({ message: "Failed to update download" });
    }
  });

  // Admin: Delete useful download
  app.delete("/api/admin/downloads/:id", verifyAdminSession, requireSettingsUnlock, async (req, res) => {
    try {
      const { id } = req.params;
      const { db } = await import("./db");
      const { usefulDownloads } = await import("../shared/schema");
      const { eq } = await import("drizzle-orm");

      const [download] = await db.select().from(usefulDownloads).where(eq(usefulDownloads.id, parseInt(id)));
      if (!download) {
        return res.status(404).json({ message: "Download not found" });
      }

      // Cleanup files from storage before deleting the record
      const fs = await import("fs");
      const path = await import("path");

      const deleteFile = (url: string | null) => {
        if (!url) return;
        try {
          const filename = url.split('/').pop();
          if (filename) {
            const filePath = path.join(process.cwd(), 'uploads', filename);
            if (fs.existsSync(filePath)) {
              fs.unlinkSync(filePath);
              console.log(`Deleted file: ${filePath}`);
            }
          }
        } catch (e) {
          console.error(`Failed to delete file from ${url}:`, e);
        }
      };

      deleteFile(download.fileUrl);
      deleteFile(download.thumbnailUrl);

      await db.delete(usefulDownloads).where(eq(usefulDownloads.id, parseInt(id)));
      res.json({ message: "Download deleted successfully" });
    } catch (error) {
      console.error("Error deleting download:", error);
      res.status(500).json({ message: "Failed to delete download" });
    }
  });

  // Department: Get all useful downloads
  app.get("/api/downloads", async (req, res) => {
    try {
      const { db } = await import("./db");
      const { usefulDownloads } = await import("../shared/schema");
      const { desc } = await import("drizzle-orm");

      const downloads = await db.select().from(usefulDownloads).orderBy(desc(usefulDownloads.createdAt));
      res.json(downloads);
    } catch (error) {
      console.error("Error fetching downloads:", error);
      res.status(500).json({ message: "Failed to fetch downloads" });
    }
  });

  // Department/Public: Proxy external link or local file securely
  app.get("/api/downloads/:id/access", async (req, res) => {
    try {
      const { id } = req.params;
      const { db } = await import("./db");
      const { usefulDownloads } = await import("../shared/schema");
      const { eq } = await import("drizzle-orm");

      const [download] = await db.select().from(usefulDownloads).where(eq(usefulDownloads.id, parseInt(id)));

      if (!download) {
        return res.status(404).json({ message: "Resource not found" });
      }

      if (download.fileUrl) {
        // Option 1: It's a local file.
        return res.redirect(download.fileUrl);
      } else if (download.externalLink) {
        // Option 2: It's an external link.
        let externalUrl = download.externalLink;
        if (!externalUrl.startsWith('http://') && !externalUrl.startsWith('https://')) {
          externalUrl = 'https://' + externalUrl;
        }

        // An https link opens straight in the user's browser. Fetching it through this server
        // was slow (the server reaches the AMU file server only after ~11 s, or not at all),
        // while the user's browser gets the same file in well under a second.
        if (externalUrl.startsWith('https://')) {
          res.setHeader('Cache-Control', 'public, max-age=300');
          return res.redirect(externalUrl);
        }

        // A plain http link cannot be opened from this https site (the browser blocks it),
        // so it is passed through this server.
        try {
          // 15 seconds at most: a server that cannot reach the other site must not keep the user waiting
          const response = await fetch(externalUrl, { signal: AbortSignal.timeout(15_000) });

          if (!response.ok) throw new Error(`HTTP ${response.status} from external resource`);

          // Pass necessary headers
          const contentType = response.headers.get('content-type');
          if (contentType) res.setHeader('Content-Type', contentType);

          const contentDisposition = response.headers.get('content-disposition');
          if (contentDisposition) {
            res.setHeader('Content-Disposition', contentDisposition);
          } else {
            res.setHeader('Content-Disposition', `inline; filename="download-${id}"`);
          }

          if (response.body) {
            const { pipeline } = await import('stream/promises');
            const { Readable } = await import('stream');
            await pipeline(Readable.fromWeb(response.body as any), res);
            return;
          }
        } catch (fetchErr) {
          console.error("Proxy fetch error:", fetchErr);
          // This server could not fetch the file (for example the other site is not reachable
          // from here). The user's own browser usually can: send it straight to the link, so a
          // download never fails just because of this server's network.
          if (!res.headersSent) return res.redirect(externalUrl);
          return;
        }
      } else {
        return res.status(404).json({ message: "No content available for this resource" });
      }
    } catch (error) {
      console.error("Error accessing download:", error);
      res.status(500).json({ message: "Failed to access resource" });
    }
  });

  // ========== DEPARTMENT CONTACTS (Attendance Contact Person) ==========

  // Get all department contacts with employee and department info
  app.get("/api/admin/department-contacts", verifyAdminSession, async (req, res) => {
    try {
      const { departmentContacts, departments, employees } = await import("../shared/schema");
      const { eq, like, or, ilike } = await import("drizzle-orm");

      const search = (req.query.search as string) || "";
      const departmentId = req.query.departmentId ? Number(req.query.departmentId) : null;

      // Join department_contacts with employees and departments
      let query = db
        .select({
          id: departmentContacts.id,
          departmentId: departmentContacts.departmentId,
          employeeId: departmentContacts.employeeId,
          contactPhone: departmentContacts.contactPhone,
          internalPhone: departmentContacts.internalPhone,
          contactEmail: departmentContacts.contactEmail,
          notes: departmentContacts.notes,
          createdAt: departmentContacts.createdAt,
          updatedAt: departmentContacts.updatedAt,
          departmentName: departments.name,
          employeeName: employees.name,
          employeeEpid: employees.epid,
          employeeDesignation: employees.designation,
        })
        .from(departmentContacts)
        .leftJoin(departments, eq(departmentContacts.departmentId, departments.id))
        .leftJoin(employees, eq(departmentContacts.employeeId, employees.id));

      const results = await query;

      // Apply filters in JS (simpler than building dynamic SQL)
      let filtered = results;
      if (departmentId) {
        filtered = filtered.filter(c => c.departmentId === departmentId);
      }
      if (search) {
        const s = search.toLowerCase();
        filtered = filtered.filter(c =>
          (c.departmentName || "").toLowerCase().includes(s) ||
          (c.employeeName || "").toLowerCase().includes(s) ||
          (c.employeeEpid || "").toLowerCase().includes(s) ||
          (c.contactPhone || "").toLowerCase().includes(s) ||
          (c.employeeDesignation || "").toLowerCase().includes(s)
        );
      }

      // Sort by department name
      filtered.sort((a, b) => (a.departmentName || "").localeCompare(b.departmentName || ""));

      res.json(filtered);
    } catch (error) {
      console.error("Error fetching department contacts:", error);
      res.status(500).json({ message: "Failed to fetch department contacts" });
    }
  });

  // Add a new department contact
  app.post("/api/admin/department-contacts", verifyAdminSession, async (req, res) => {
    try {
      const { departmentContacts } = await import("../shared/schema");
      const { departmentId, employeeId, contactPhone, internalPhone, contactEmail, notes } = req.body;

      if (!departmentId || !employeeId || !contactPhone) {
        return res.status(400).json({ message: "Department, employee, and phone number are required" });
      }

      // Check if contact already exists for this department+employee
      const { eq, and } = await import("drizzle-orm");
      const existing = await db.select().from(departmentContacts)
        .where(and(
          eq(departmentContacts.departmentId, Number(departmentId)),
          eq(departmentContacts.employeeId, Number(employeeId))
        ));

      if (existing.length > 0) {
        return res.status(400).json({ message: "This employee is already a contact for this department" });
      }

      const [newContact] = await db.insert(departmentContacts).values({
        departmentId: Number(departmentId),
        employeeId: Number(employeeId),
        contactPhone: contactPhone.trim(),
        internalPhone: internalPhone?.trim() || null,
        contactEmail: contactEmail?.trim() || null,
        notes: notes?.trim() || null,
      }).returning();

      res.status(201).json(newContact);
    } catch (error) {
      console.error("Error creating department contact:", error);
      res.status(500).json({ message: "Failed to create department contact" });
    }
  });

  // Update a department contact
  app.put("/api/admin/department-contacts/:id", verifyAdminSession, async (req, res) => {
    try {
      const contactId = Number(req.params.id);
      const { departmentContacts } = await import("../shared/schema");
      const { eq } = await import("drizzle-orm");
      const { employeeId, contactPhone, internalPhone, contactEmail, notes } = req.body;

      const updates: any = { updatedAt: new Date() };
      if (employeeId !== undefined) updates.employeeId = Number(employeeId);
      if (contactPhone !== undefined) updates.contactPhone = contactPhone.trim();
      if (internalPhone !== undefined) updates.internalPhone = internalPhone?.trim() || null;
      if (contactEmail !== undefined) updates.contactEmail = contactEmail?.trim() || null;
      if (notes !== undefined) updates.notes = notes?.trim() || null;

      const [updated] = await db.update(departmentContacts)
        .set(updates)
        .where(eq(departmentContacts.id, contactId))
        .returning();

      if (!updated) {
        return res.status(404).json({ message: "Contact not found" });
      }

      res.json(updated);
    } catch (error) {
      console.error("Error updating department contact:", error);
      res.status(500).json({ message: "Failed to update department contact" });
    }
  });

  // Delete a department contact
  app.delete("/api/admin/department-contacts/:id", verifyAdminSession, async (req, res) => {
    try {
      const contactId = Number(req.params.id);
      const { departmentContacts } = await import("../shared/schema");
      const { eq } = await import("drizzle-orm");

      const [deleted] = await db.delete(departmentContacts)
        .where(eq(departmentContacts.id, contactId))
        .returning();

      if (!deleted) {
        return res.status(404).json({ message: "Contact not found" });
      }

      res.json({ message: "Contact deleted successfully" });
    } catch (error) {
      console.error("Error deleting department contact:", error);
      res.status(500).json({ message: "Failed to delete department contact" });
    }
  });


  // LPC ROUTES - Static before parameterized
  const lpcUploadDir = path.join(process.cwd(), 'uploads', 'lpc');
  if (!fs.existsSync(lpcUploadDir)) fs.mkdirSync(lpcUploadDir, { recursive: true });
  const lpcScannedStorage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, lpcUploadDir),
    filename: (_req, file, cb) => cb(null, safeUploadName('scan', file)),
  });
  const lpcUpload = multer({
    storage: lpcScannedStorage,
    limits: { fileSize: 20 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      const allowed = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
      cb(null, allowed.includes(file.mimetype));
    },
  });

  app.get("/api/admin/lpc", verifyAdminSession, async (req, res) => {
    try {
      const { lpcRecords } = await import("../shared/schema");
      const { desc } = await import("drizzle-orm");
      const records = await db.select().from(lpcRecords).orderBy(desc(lpcRecords.id));
      res.json(records);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch LPC records" });
    }
  });

  app.post("/api/admin/lpc", verifyAdminSession, async (req, res) => {
    try {
      const { lpcRecords } = await import("../shared/schema");
      const adminEmail = (req as any).adminUser?.email || 'admin';
      const [created] = await db.insert(lpcRecords).values({ ...req.body, createdBy: adminEmail }).returning();
      res.status(201).json(created);
    } catch (error) {
      console.error("Failed to create LPC record:", error);
      res.status(500).json({ message: "Failed to create LPC record" });
    }
  });

  app.get("/api/admin/lpc/ca-certificate", verifyAdminSession, async (_req, res) => {
    try {
      const { getCACertPath } = await import('./pki.js');
      const certPath = getCACertPath();
      if (!fs.existsSync(certPath)) return res.status(404).json({ message: "CA cert not found" });
      res.setHeader('Content-Type', 'application/x-x509-ca-cert');
      res.setHeader('Content-Disposition', 'attachment; filename="AMU_LPC_CA.crt"');
      res.sendFile(certPath);
    } catch (error) {
      res.status(500).json({ message: "Failed to download CA cert" });
    }
  });

  app.post("/api/admin/lpc/ocr", verifyAdminSession, lpcUpload.single('file'), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ message: "No file uploaded" });
      const filePath = req.file.path;
      const mimeType = req.file.mimetype;
      let imageBuffer: Buffer;
      if (mimeType === 'application/pdf') {
        try {
          const pdf2picModule = await import('pdf2pic');
          const fromPath = (pdf2picModule as any).fromPath ?? (pdf2picModule as any).default?.fromPath;
          if (fromPath) {
            const convert = fromPath(filePath, { density: 200, saveFilename: 'ocr-tmp', savePath: lpcUploadDir, format: 'png', width: 1700, height: 2200 });
            const result = await convert(1);
            const rp = (result as any).path ?? (result as any).name;
            imageBuffer = rp ? fs.readFileSync(rp) : fs.readFileSync(filePath);
          } else { imageBuffer = fs.readFileSync(filePath); }
        } catch { imageBuffer = fs.readFileSync(filePath); }
      } else { imageBuffer = fs.readFileSync(filePath); }
      let text = "";
      const ocrApiUrl = process.env.LPC_OCR_API_URL || process.env.OCR_API_URL;
      const ocrApiToken = process.env.LPC_OCR_API_TOKEN || process.env.OCR_API_TOKEN;
      if (ocrApiUrl && ocrApiToken) {
         try {
            const formData = new FormData();
            const blob = new Blob([imageBuffer], { type: 'image/png' });
            formData.append('file', blob, 'image.png');
            const response = await fetch(ocrApiUrl, {
               method: 'POST',
               headers: { 'Authorization': `Bearer ${ocrApiToken}` },
               body: formData
            });
            const data = await response.json();
            if (data.success && data.text) {
               text = data.text;
            } else {
               console.error("PaddleOCR API error:", data.error);
            }
         } catch(e) {
            console.error("PaddleOCR API request failed:", e);
         }
      }
      
      if (!text) {
         const Tesseract = await import('tesseract.js');
         const recognize = Tesseract.recognize ?? (Tesseract as any).default?.recognize;
         const { data: { text: tesseractText } } = await recognize(imageBuffer, 'eng', { logger: () => {} });
         text = tesseractText;
      }
      const extracted: Record<string, string> = {};
      const fullText = text.split('\n').map((l: string) => l.trim()).filter(Boolean).join(' ');
      
      const parseDate = (d: string) => {
        const str = d.replace(/\s+/g, '');
        const parts = str.replace(/[\/\.]/g, '-').split('-');
        if (parts.length === 3) {
          let y = '', m = '', day = '';
          if (parts[2].length === 4) { y = parts[2]; m = parts[1].padStart(2, '0'); day = parts[0].padStart(2, '0'); }
          else if (parts[0].length === 4) { y = parts[0]; m = parts[1].padStart(2, '0'); day = parts[2].padStart(2, '0'); }
          
          if (y && m && day) {
            // Validate month and day bounds to ensure input type="date" accepts it
            const mi = parseInt(m, 10);
            const di = parseInt(day, 10);
            if (mi >= 1 && mi <= 12 && di >= 1 && di <= 31) {
              return `${y}-${m}-${day}`;
            }
          }
        }
        return d;
      };

      const em = fullText.match(/[I|1\|L]\.?\s*D\.?\s*No\.?\s*(\d{4,6})/i); if (em) extracted.epid = em[1];
      const nm = fullText.match(/certificate\s+of\s+(?:Dr\.\/?Mr\.\/?Mrs\.\s*|Dr\.|Mr\.|Mrs\.|Ms\.|Prof\.)?\s*([A-Z][A-Z\s]{3,50}?)(?:\s+[I|1\|L]\.\s*D|\s+EPID|,|\n)/i);
      if (nm) { extracted.name = nm[1].trim(); }
      const tm = fullText.match(/\b(Dr\.|Mr\.|Mrs\.|Ms\.|Prof\.)\b/); if (tm) extracted.employeeTitle = tm[1];
      
      const desPats = [/Designation\s*[:\-]?\s*([A-Z][A-Z\s\-\/]{2,40}?)(?:\s*\n|\s+Department|$)/i, /working\s+as\s+([A-Z][A-Z\s\-\/]{2,40}?)(?:\s+in|\s+at|,|\n)/i];
      for (const p of desPats) { const m = fullText.match(p); if (m) { extracted.designation = m[1].trim(); break; } }
      
      const deptPats = [/Department\s+of\s+([A-Z&\s]{3,50}?)(?:\s*&\s*posted|ceased|\n|\.)/i, /(?:working in|posted in)\s+([A-Z][A-Z\s&\-\/]{2,40}?)(?:\s*\n|,|\.)/i];
      for (const p of deptPats) { const m = fullText.match(p); if (m) { extracted.department = m[1].trim(); break; } }
      
      const ptm = fullText.match(/posted\s+in\s+([A-Z][A-Z\s&\-\/\(\)]+?)(?:\s+ceased|\n|,)/i);
      if (ptm) extracted.postedDeptName = ptm[1].trim();

      const rm = fullText.match(/(?:Retired|resigned|died|ceased).+?(?:on|w\.?e\.?f\.?)\s+(\d{1,2}\s*[-\/\.]\s*\d{1,2}\s*[-\/\.]\s*\d{2,4})/i);
      if (rm) extracted.retiredOn = parseDate(rm[1]);
      
      // Dispatch No and Date are handwritten at the bottom
      // We take the last 500 chars to avoid picking up earlier dates like 'Retired on' or 'No Dues Report dated'
      // This is much safer than searching for 'D.No' since OCR completely mangles it sometimes (e.g. 'D-No' or 'No. ')
      const footerText = fullText.slice(-500);
      
      const dm = footerText.match(/(?:D[\.\-]?\s*No\.?|Dispatch\s*No\.?|No\.)\s*([A-Z0-9'"‘|l\\]+)/i); 
      if (dm) {
        let num = dm[1].replace(/['"‘|lI\\]/g, '1').replace(/[^a-zA-Z0-9]/g, '');
        if (num.length > 0) {
           extracted.dispatchNumber = num + "/SS";
        }
      }
      
      const dtm = footerText.match(/(?:Dated?|Date|dt|Oated|Dote|Datad)\s*[:\-\.,]?\s*(\d{1,2})\s*[-\/\.\s]\s*(\d{1,2})\s*[-\/\.\s]\s*(\d{2,4})/i); 
      if (dtm) {
        let y = dtm[3];
        if (y.length === 2) y = '20' + y;
        extracted.dispatchDate = `${y}-${dtm[2].padStart(2, '0')}-${dtm[1].padStart(2, '0')}`;
      }
      res.json({ success: true, extracted, rawText: text, scannedRawUrl: `/uploads/lpc/${req.file.filename}` });
    } catch (error) {
      console.error("OCR error:", error);
      res.status(500).json({ message: "OCR processing failed", error: String(error) });
    }
  });

  app.get("/api/admin/scanners", verifyAdminSession, (_req, res) => {
    res.json({ note: "Connect to ws://localhost:8765 for scanner list" });
  });


  // STATIC: Download scanner helper (must be before /:id)
  app.get("/api/admin/lpc/download-scanner-helper", verifyAdminSession, async (_req, res) => {
    try {
      const scannerHelperDir = path.join(process.cwd(), 'server', 'scanner-helper');
      const exePath = path.join(scannerHelperDir, 'AMU_Scanner_Helper.exe');

      if (!fs.existsSync(exePath)) {
        return res.status(404).json({ message: "Scanner helper executable not found on server." });
      }

      res.download(exePath, 'AMU_Scanner_Helper.exe', (err) => {
        if (err) {
          console.error("Error sending scanner helper exe:", err);
          if (!res.headersSent) res.status(500).json({ message: "Failed to download executable" });
        }
      });
    } catch (error) {
      console.error("Scanner helper download error:", error);
      if (!res.headersSent) res.status(500).json({ message: "Download failed" });
    }
  });

  // Public endpoint for downloading scanner helper (for department users)
  app.get("/api/public/download-scanner-helper", async (_req, res) => {
    try {
      const scannerHelperDir = path.join(process.cwd(), 'server', 'scanner-helper');
      const exePath = path.join(scannerHelperDir, 'AMU_Scanner_Helper.exe');

      if (!fs.existsSync(exePath)) {
        return res.status(404).json({ message: "Scanner helper executable not found on server." });
      }

      res.download(exePath, 'AMU_Scanner_Helper.exe', (err) => {
        if (err) {
          console.error("Error sending scanner helper exe:", err);
          if (!res.headersSent) res.status(500).json({ message: "Failed to download executable" });
        }
      });
    } catch (error) {
      console.error("Scanner helper download error:", error);
      if (!res.headersSent) res.status(500).json({ message: "Download failed" });
    }
  });
  app.get("/api/admin/lpc/:id", verifyAdminSession, async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });
      const { lpcRecords } = await import("../shared/schema");
      const { eq } = await import("drizzle-orm");
      const [record] = await db.select().from(lpcRecords).where(eq(lpcRecords.id, id));
      if (!record) return res.status(404).json({ message: "LPC record not found" });
      res.json(record);
    } catch (error) { res.status(500).json({ message: "Failed to fetch LPC record" }); }
  });

  app.put("/api/admin/lpc/:id", verifyAdminSession, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const { lpcRecords } = await import("../shared/schema");
      const { eq } = await import("drizzle-orm");
      const updateData = { ...req.body, updatedAt: new Date() };
      delete updateData.id; delete updateData.createdAt;
      const [updated] = await db.update(lpcRecords).set(updateData).where(eq(lpcRecords.id, id)).returning();
      if (!updated) return res.status(404).json({ message: "LPC record not found" });
      res.json(updated);
    } catch (error) { res.status(500).json({ message: "Failed to update LPC record" }); }
  });

  app.delete("/api/admin/lpc/:id", verifyAdminSession, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const { lpcRecords } = await import("../shared/schema");
      const { eq } = await import("drizzle-orm");
      const [record] = await db.select().from(lpcRecords).where(eq(lpcRecords.id, id));
      if (!record) return res.status(404).json({ message: "LPC record not found" });
      if (record.pdfUrl) { const fp = path.join(process.cwd(), record.pdfUrl); if (fs.existsSync(fp)) { try { fs.unlinkSync(fp); } catch (e) { console.error("Error deleting PDF:", e); } } }
      if (record.scannedRawUrl) { const fp = path.join(process.cwd(), record.scannedRawUrl); if (fs.existsSync(fp)) { try { fs.unlinkSync(fp); } catch (e) { console.error("Error deleting scan:", e); } } }
      await db.delete(lpcRecords).where(eq(lpcRecords.id, id));
      res.json({ message: "Deleted" });
    } catch (error) { res.status(500).json({ message: "Failed to delete LPC record" }); }
  });

  app.post("/api/admin/lpc/:id/generate-pdf", verifyAdminSession, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const { lpcRecords } = await import("../shared/schema");
      const { eq } = await import("drizzle-orm");
      const [record] = await db.select().from(lpcRecords).where(eq(lpcRecords.id, id));
      if (!record) return res.status(404).json({ message: "LPC record not found" });
      const { generateAndSignLPC } = await import('./lpcPdf.js');
      const fmt = (d: string | null) => { if (!d) return ''; const dt = new Date(d); return `${dt.getDate().toString().padStart(2,'0')}-${(dt.getMonth()+1).toString().padStart(2,'0')}-${dt.getFullYear()}`; };
      const lpcData = { dispatchNumber: record.dispatchNumber, dispatchDate: fmt(record.dispatchDate), employeeTitle: record.employeeTitle ?? 'Mr.', name: record.name, epid: record.epid, designation: record.designation, department: record.department, retirementReason: record.retirementReason ?? 'Retired', lastPaidUpTo: record.lastPaidUpTo ? fmt(record.lastPaidUpTo) : undefined, payLevel: record.payLevel ?? undefined, basicPay: record.basicPay ?? undefined, nonPracticeAllowance: record.nonPracticeAllowance ?? undefined, dearnessAllowance: record.dearnessAllowance ?? undefined, houseRentAllowance: record.houseRentAllowance ?? undefined, transportAllowance: record.transportAllowance ?? undefined, otherAmount: record.otherAmount ?? undefined, otherAmountLabel: record.otherAmountLabel ?? undefined, noDuesReportNo: record.noDuesReportNo ?? undefined, noDuesReportDate: record.noDuesReportDate ? fmt(record.noDuesReportDate) : undefined, recoveries: record.recoveries ? JSON.parse(record.recoveries) : [], scannedRawUrl: record.scannedRawUrl ?? undefined };
      const { pdfPath, hash, certSerial } = await generateAndSignLPC(lpcData, id);
      const [updated] = await db.update(lpcRecords).set({ pdfUrl: pdfPath, pdfHash: hash, certSerial, updatedAt: new Date() }).where(eq(lpcRecords.id, id)).returning();
      res.json({ success: true, pdfUrl: pdfPath, hash, certSerial, record: updated });
    } catch (error) {
      console.error("PDF gen error:", error);
      res.status(500).json({ message: "Failed to generate LPC PDF", error: String(error) });
    }
  });

  app.get("/api/admin/lpc/:id/verify", verifyAdminSession, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const { lpcRecords } = await import("../shared/schema");
      const { eq } = await import("drizzle-orm");
      const [record] = await db.select().from(lpcRecords).where(eq(lpcRecords.id, id));
      if (!record) return res.status(404).json({ message: "LPC record not found" });
      if (!record.pdfUrl || !record.pdfHash) return res.json({ status: 'no_pdf', message: 'No PDF generated yet' });
      const { verifyLPCPdf } = await import('./lpcPdf.js');
      const result = verifyLPCPdf(path.join(process.cwd(), record.pdfUrl), record.pdfHash);
      res.json({ status: result, message: result === 'verified' ? '✔ VERIFIED — Document is original' : result === 'modified' ? '⚠ MODIFIED — Document has been tampered with' : '❌ MISSING — PDF not found on server' });
    } catch (error) { res.status(500).json({ message: "Failed to verify LPC PDF" }); }
  });

  app.get("/api/public/lpc/:idParam/verify", async (req, res) => {
    try {
      const idParam = req.params.idParam;
      const [idStr, token] = idParam.split('-');
      const id = Number(idStr);
      
      if (!token) return res.status(403).json({ message: "Secure verification token is required. Please re-generate the PDF to get a valid QR code." });
      
      const crypto = await import('crypto');
      const expectedToken = crypto.createHmac('sha256', process.env.EXTERNAL_API_KEY || 'amu-secret-dept-key-2026').update(String(id)).digest('hex').substring(0, 16);
      if (token !== expectedToken) return res.status(403).json({ message: "Invalid verification token. This QR code may be forged or tampered with." });

      const { lpcRecords } = await import("../shared/schema");
      const { eq } = await import("drizzle-orm");
      const [record] = await db.select().from(lpcRecords).where(eq(lpcRecords.id, id));
      if (!record) return res.status(404).json({ message: "LPC record not found" });
      if (!record.pdfUrl || !record.pdfHash) return res.json({ status: 'no_pdf', message: 'No PDF generated yet' });
      const { verifyLPCPdf } = await import('./lpcPdf.js');
      const result = verifyLPCPdf(path.join(process.cwd(), record.pdfUrl), record.pdfHash);
      
      // Return safe metadata to the public verifier
      res.json({ 
        status: result, 
        message: result === 'verified' ? '✔ VERIFIED — Document is original' : result === 'modified' ? '⚠ MODIFIED — Document has been tampered with' : '❌ MISSING — PDF not found on server',
        data: {
          name: record.name,
          employeeTitle: record.employeeTitle,
          epid: record.epid,
          designation: record.designation,
          department: record.department,
          dispatchNumber: record.dispatchNumber,
          dispatchDate: record.dispatchDate
        }
      });
    } catch (error) { res.status(500).json({ message: "Failed to verify LPC PDF" }); }
  });

  app.post("/api/admin/lpc/:id/send-email", verifyAdminSession, async (req, res) => {
    try {
      const id = Number(req.params.id);
      const { lpcRecords } = await import("../shared/schema");
      const { eq } = await import("drizzle-orm");
      const [record] = await db.select().from(lpcRecords).where(eq(lpcRecords.id, id));
      if (!record) return res.status(404).json({ message: "LPC record not found" });
      
      // Read recipient emails from .env, fallback to test email if missing
      const recipientEmail = process.env.LPC_DISPATCH_EMAILS || "kunwarzafar@gmail.com";
      
      if (!record.pdfUrl) return res.status(400).json({ message: "Generate PDF first." });
      const pdfPath = path.join(process.cwd(), record.pdfUrl);
      if (!fs.existsSync(pdfPath)) return res.status(400).json({ message: "PDF missing. Regenerate." });
      const fmt = (d: string | null) => { if (!d) return ''; const dt = new Date(d); return `${dt.getDate().toString().padStart(2,'0')}-${(dt.getMonth()+1).toString().padStart(2,'0')}-${dt.getFullYear()}`; };
      const { sendLpcEmail } = await import('./emailService.js');
      const emailResult = await sendLpcEmail(recipientEmail, { employeeName: record.name, employeeTitle: record.employeeTitle ?? 'Mr.', epid: record.epid, designation: record.designation, department: record.department, dispatchNumber: record.dispatchNumber, dispatchDate: fmt(record.dispatchDate), retirementReason: record.retirementReason ?? 'Retired' }, pdfPath);
      const [updated] = await db.update(lpcRecords).set({ emailStatus: emailResult.success ? 'sent' : 'failed', emailSentAt: emailResult.success ? new Date() : undefined, emailMessageId: emailResult.messageId ?? null, recipientEmail, updatedAt: new Date() }).where(eq(lpcRecords.id, id)).returning();
      if (emailResult.success) res.json({ success: true, message: `LPC emailed to FO sections`, record: updated });
      else res.status(422).json({ success: false, message: emailResult.error === 'wrong_email' ? 'Invalid email address' : `Email failed: ${emailResult.message}`, record: updated });
    } catch (error) {
      console.error("Email error:", error);
      res.status(500).json({ message: "Failed to send LPC email", error: String(error) });
    }
  });

  app.get("/uploads/lpc/:filename", verifyAdminSession, (req, res) => {
    const filePath = path.join(lpcUploadDir, path.basename(req.params.filename));
    if (!fs.existsSync(filePath)) return res.status(404).json({ message: "File not found" });
    res.setHeader('Content-Type', 'application/pdf');
    res.sendFile(path.resolve(filePath));
  });

  // --- User Email Management ---
  app.get("/api/user-email", async (req, res) => {
    try {
      const userId = req.query.userId as string;
      const userType = req.query.userType as string;
      if (!userId || !userType) {
        return res.status(400).json({ message: "Missing userId or userType" });
      }
      const { userEmails } = await import("../shared/schema");
      const { eq, and } = await import("drizzle-orm");
      const [record] = await db.select().from(userEmails)
        .where(and(eq(userEmails.userId, userId), eq(userEmails.userType, userType)));
      
      if (record) {
        res.json({ email: record.email, appPassword: record.appPassword });
      } else {
        res.json(null);
      }
    } catch (error) {
      console.error("Error fetching user email:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  app.post("/api/user-email", async (req, res) => {
    try {
      const { userId, userType, email, appPassword } = req.body;
      if (!userId || !userType || !email || !appPassword) {
        return res.status(400).json({ message: "Missing required fields" });
      }
      const { userEmails } = await import("../shared/schema");
      const { eq, and } = await import("drizzle-orm");
      
      const [existing] = await db.select().from(userEmails)
        .where(and(eq(userEmails.userId, userId), eq(userEmails.userType, userType)));
        
      if (existing) {
        await db.update(userEmails)
          .set({ email, appPassword, updatedAt: new Date() })
          .where(eq(userEmails.id, existing.id));
      } else {
        await db.insert(userEmails)
          .values({ userId, userType, email, appPassword });
      }
      res.json({ success: true, message: "Email configuration saved" });
    } catch (error) {
      console.error("Error saving user email:", error);
      res.status(500).json({ message: "Server error" });
    }
  });

  // Background email prefetch — called immediately after login.
  // Responds instantly, fetches in the background to populate server cache.
  app.post("/api/email/prefetch", async (req, res) => {
    const { userId, userType } = req.body;
    if (!userId || !userType) return res.status(400).json({ message: "Missing userId/userType" });

    // Respond immediately — don't make the client wait
    res.json({ success: true, message: "Prefetch started" });

    // Fire-and-forget background prefetch
    try {
      const { prefetchEmails } = await import("./email-client.js");
      await prefetchEmails(userId, userType);
    } catch (error) {
      console.error("[Prefetch API] Error:", error);
    }
  });

  // Parse raw EML content from frontend
  app.post("/api/email/parse-eml", async (req, res) => {
    try {
      const { content } = req.body;
      if (!content) return res.status(400).json({ message: "No content provided" });
      
      const { simpleParser } = await import("mailparser");
      const buffer = Buffer.from(content, 'base64');
      const parsed = await simpleParser(buffer);
      
      res.json({
        success: true,
        subject: parsed.subject,
        from: parsed.from?.text,
        date: parsed.date,
        html: parsed.html || "",
        text: parsed.text || "",
      });
    } catch (error: any) {
      console.error("EML Parse error:", error);
      res.status(500).json({ success: false, message: "Failed to parse EML" });
    }
  });

  app.get("/api/email/inbox", async (req, res) => {
    try {
      const { userId, userType } = req.query as { userId: string, userType: string };
      if (!userId || !userType) return res.status(400).json({ message: "Missing credentials identifier" });
      
      const { getInbox } = await import("./email-client.js");
      const messages = await getInbox(userId, userType);
      res.json({ success: true, messages });
    } catch (error: any) {
      console.error("Inbox fetch error:", error);
      res.status(500).json({ success: false, message: error.message || "Failed to fetch inbox" });
    }
  });

  app.get("/api/email/unread-count", async (req, res) => {
    try {
      const { userId, userType } = req.query as { userId: string, userType: string };
      if (!userId || !userType) return res.status(400).json({ message: "Missing credentials identifier" });
      
      const { getUnreadCount } = await import("./email-client.js");
      const count = await getUnreadCount(userId, userType);
      res.json({ success: true, count });
    } catch (error: any) {
      // ✅ "Email not configured" is not a server error — return 200 with count 0
      // This prevents constant 500 log spam and aggressive frontend retries
      if (error.message === "Email configuration not found.") {
        return res.json({ success: true, count: 0, configured: false });
      }
      console.error("Unread count fetch error:", error);
      res.status(500).json({ success: false, message: error.message || "Failed to fetch unread count" });
    }
  });

  app.get("/api/email/sent", async (req, res) => {
    try {
      const { userId, userType } = req.query as { userId: string, userType: string };
      if (!userId || !userType) return res.status(400).json({ message: "Missing credentials identifier" });
      
      const { getSentMail } = await import("./email-client.js");
      const messages = await getSentMail(userId, userType);
      res.json({ success: true, messages });
    } catch (error: any) {
      console.error("Sent mail fetch error:", error);
      res.status(500).json({ success: false, message: error.message || "Failed to fetch sent mail" });
    }
  });

  app.get("/api/email/message/:uid", async (req, res) => {
    try {
      const { userId, userType, folder } = req.query as { userId: string, userType: string, folder?: string };
      const uid = parseInt(req.params.uid);
      if (!userId || !userType || isNaN(uid)) return res.status(400).json({ message: "Invalid parameters" });

      const { getMessage } = await import("./email-client.js");
      const messageData = await getMessage(userId, userType, uid, folder || 'INBOX');
      if (!messageData) return res.status(404).json({ message: "Message not found" });

      res.json({ success: true, message: messageData });
    } catch (error: any) {
      console.error("Message fetch error:", error);
      res.status(500).json({ success: false, message: error.message || "Failed to fetch message" });
    }
  });

  app.patch("/api/email/message/:uid/flag", async (req, res) => {
    try {
      const { userId, userType, folder, flag, value } = req.body;
      const uid = parseInt(req.params.uid);
      if (!userId || !userType || !folder || !flag || value === undefined || isNaN(uid)) {
        return res.status(400).json({ message: "Invalid parameters" });
      }
      
      let imapFlag = flag === 'read' ? '\\Seen' : flag === 'starred' ? '\\Flagged' : null;
      if (!imapFlag) return res.status(400).json({ message: "Invalid flag" });

      const { toggleEmailFlag } = await import("./email-client.js");
      await toggleEmailFlag(userId, userType, uid, folder, imapFlag, value);
      res.json({ success: true });
    } catch (error: any) {
      console.error("Flag toggle error:", error);
      res.status(500).json({ success: false, message: error.message || "Failed to toggle flag" });
    }
  });

  app.delete("/api/email/message/:uid", async (req, res) => {
    try {
      const { userId, userType, folder } = req.query as { userId: string, userType: string, folder?: string };
      const uid = parseInt(req.params.uid);
      if (!userId || !userType || isNaN(uid)) return res.status(400).json({ message: "Invalid parameters" });

      const { deleteMessage } = await import("./email-client.js");
      await deleteMessage(userId, userType, uid, folder || 'INBOX');

      res.json({ success: true, message: "Deleted successfully" });
    } catch (error: any) {
      console.error("Message delete error:", error);
      res.status(500).json({ success: false, message: error.message || "Failed to delete message" });
    }
  });

  app.post("/api/email/send", async (req, res) => {
    try {
      const { userId, userType, to, subject, text, attachments } = req.body;
      if (!userId || !userType || !to || !subject || !text) return res.status(400).json({ message: "Missing fields" });

      const { getSmtpTransporter } = await import("./email-client.js");
      const { transporter, record } = await getSmtpTransporter(userId, userType);
      
      const mailOptions: any = {
        from: record.email,
        to,
        subject,
        text
      };

      if (attachments && Array.isArray(attachments)) {
        mailOptions.attachments = attachments.map((att: any) => ({
          filename: att.filename,
          content: att.content.split('base64,')[1] || att.content,
          encoding: 'base64'
        }));
      }

      const info = await transporter.sendMail(mailOptions);
      
      res.json({ success: true, messageId: info.messageId });
    } catch (error: any) {
      console.error("Email send error:", error);
      res.status(500).json({ success: false, message: error.message || "Failed to send email" });
    }
  });

  app.get("/api/departments/:departmentId/groups", async (req, res) => {
    try {
      const departmentId = parseInt(req.params.departmentId);
      if (isNaN(departmentId)) return res.status(400).json({ message: "Invalid department ID" });

      const groups = await db.select().from(employeeGroups).where(eq(employeeGroups.departmentId, departmentId));
      const groupIds = groups.map(g => g.id);
      let groupMembers: any[] = [];
      if (groupIds.length > 0) {
        groupMembers = await db.select().from(employeeGroupMembers).where(inArray(employeeGroupMembers.groupId, groupIds));
      }
      const result = groups.map(g => {
        const members = groupMembers.filter(gm => gm.groupId === g.id).map(gm => gm.employeeId);
        return { ...g, memberIds: members };
      });
      res.json(result);
    } catch (error: any) {
      console.error("Fetch groups error:", error);
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/departments/:departmentId/groups", async (req, res) => {
    try {
      const departmentId = parseInt(req.params.departmentId);
      const { name, memberIds } = req.body;
      if (isNaN(departmentId) || !name) return res.status(400).json({ message: "Invalid payload" });

      const [newGroup] = await db.insert(employeeGroups).values({ departmentId, name }).returning();
      if (memberIds && Array.isArray(memberIds) && memberIds.length > 0) {
        await db.insert(employeeGroupMembers).values(
          memberIds.map((employeeId: number) => ({ groupId: newGroup.id, employeeId }))
        );
      }
      res.json({ success: true, group: newGroup });
    } catch (error: any) {
      console.error("Create group error:", error);
      res.status(500).json({ message: error.message });
    }
  });

  app.delete("/api/departments/:departmentId/groups/:groupId", async (req, res) => {
    try {
      const groupId = parseInt(req.params.groupId);
      if (isNaN(groupId)) return res.status(400).json({ message: "Invalid group ID" });

      await db.delete(employeeGroupMembers).where(eq(employeeGroupMembers.groupId, groupId));
      await db.delete(employeeGroups).where(eq(employeeGroups.id, groupId));
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete group error:", error);
      res.status(500).json({ message: error.message });
    }
  });

  app.put("/api/departments/:departmentId/groups/:groupId", async (req, res) => {
    try {
      const groupId = parseInt(req.params.groupId);
      const { name, memberIds } = req.body;
      if (isNaN(groupId)) return res.status(400).json({ message: "Invalid group ID" });

      if (name) {
        await db.update(employeeGroups).set({ name }).where(eq(employeeGroups.id, groupId));
      }
      
      if (memberIds && Array.isArray(memberIds)) {
        await db.delete(employeeGroupMembers).where(eq(employeeGroupMembers.groupId, groupId));
        if (memberIds.length > 0) {
          await db.insert(employeeGroupMembers).values(
            memberIds.map((employeeId: number) => ({ groupId, employeeId }))
          );
        }
      }
      res.json({ success: true });
    } catch (error: any) {
      console.error("Update group error:", error);
      res.status(500).json({ message: error.message });
    }
  });

  app.get("/api/admin/groups", async (req, res) => {
    try {
      const groups = await db.select().from(employeeGroups).where(eq(employeeGroups.isAdmin, true));
      const groupIds = groups.map(g => g.id);
      let groupMembers: any[] = [];
      if (groupIds.length > 0) {
        groupMembers = await db.select().from(employeeGroupMembers).where(inArray(employeeGroupMembers.groupId, groupIds));
      }
      const result = await Promise.all(groups.map(async (g) => {
        const members = await Promise.all(groupMembers.filter(gm => gm.groupId === g.id).map(async (gm) => {
          if (gm.departmentId) {
            const dept = await db.select().from(departments).where(eq(departments.id, gm.departmentId)).limit(1);
            return { 
              type: 'department', 
              id: gm.departmentId, 
              name: dept[0]?.name || 'Unknown Department', 
              email: dept[0]?.email 
            };
          } else {
            const emp = await db.select().from(employees).where(eq(employees.id, gm.employeeId)).limit(1);
            return { 
              type: 'employee', 
              id: gm.employeeId, 
              name: emp[0]?.name || 'Unknown Employee', 
              epid: emp[0]?.epid 
            };
          }
        }));
        return { ...g, members };
      }));
      res.json(result);
    } catch (error: any) {
      console.error("Fetch admin groups error:", error);
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/admin/groups", async (req, res) => {
    try {
      const { name, members } = req.body;
      if (!name) return res.status(400).json({ message: "Invalid payload" });

      const [newGroup] = await db.insert(employeeGroups).values({ isAdmin: true, name }).returning();
      if (members && Array.isArray(members) && members.length > 0) {
        await db.insert(employeeGroupMembers).values(
          members.map((m: any) => ({
            groupId: newGroup.id,
            employeeId: m.type === 'employee' ? m.id : null,
            departmentId: m.type === 'department' ? m.id : null
          }))
        );
      }
      res.json({ success: true, group: newGroup });
    } catch (error: any) {
      console.error("Create admin group error:", error);
      res.status(500).json({ message: error.message });
    }
  });

  app.delete("/api/admin/groups/:groupId", async (req, res) => {
    try {
      const groupId = parseInt(req.params.groupId);
      if (isNaN(groupId)) return res.status(400).json({ message: "Invalid group ID" });

      await db.delete(employeeGroupMembers).where(eq(employeeGroupMembers.groupId, groupId));
      await db.delete(employeeGroups).where(and(eq(employeeGroups.id, groupId), eq(employeeGroups.isAdmin, true)));
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete admin group error:", error);
      res.status(500).json({ message: error.message });
    }
  });

  app.put("/api/admin/groups/:groupId", async (req, res) => {
    try {
      const groupId = parseInt(req.params.groupId);
      const { name, members } = req.body;
      if (isNaN(groupId)) return res.status(400).json({ message: "Invalid group ID" });

      if (name) {
        await db.update(employeeGroups).set({ name }).where(and(eq(employeeGroups.id, groupId), eq(employeeGroups.isAdmin, true)));
      }
      
      if (members && Array.isArray(members)) {
        await db.delete(employeeGroupMembers).where(eq(employeeGroupMembers.groupId, groupId));
        if (members.length > 0) {
          await db.insert(employeeGroupMembers).values(
            members.map((m: any) => ({
              groupId,
              employeeId: m.type === 'employee' ? m.id : null,
              departmentId: m.type === 'department' ? m.id : null
            }))
          );
        }
      }
      res.json({ success: true });
    } catch (error: any) {
      console.error("Update admin group error:", error);
      res.status(500).json({ message: error.message });
    }
  });

  // ================= SALARY REGISTERS ENDPOINTS =================
  app.get("/api/salary-registers", async (req, res) => {
    try {
      const departmentId = req.query.departmentId ? parseInt(req.query.departmentId as string) : undefined;
      
      let registers;
      if (departmentId && !isNaN(departmentId)) {
        registers = await db.select().from(salaryRegisters).where(eq(salaryRegisters.departmentId, departmentId));
      } else {
        registers = await db.select().from(salaryRegisters);
      }
      
      res.json(registers);
    } catch (error: any) {
      console.error("Fetch salary registers error:", error);
      res.status(500).json({ message: error.message });
    }
  });

  app.post("/api/admin/salary-registers", verifyAdminSession, requireSettingsUnlock, async (req, res) => {
    try {
      const parsed = insertSalaryRegisterSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid payload", errors: parsed.error.errors });
      }

      const [newRegister] = await db.insert(salaryRegisters).values(parsed.data).returning();
      res.json(newRegister);
    } catch (error: any) {
      console.error("Create salary register error:", error);
      res.status(500).json({ message: error.message });
    }
  });

  app.patch("/api/admin/salary-registers/:id", verifyAdminSession, requireSettingsUnlock, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });

      const parsed = insertSalaryRegisterSchema.partial().safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid payload", errors: parsed.error.errors });
      }

      const [updated] = await db.update(salaryRegisters)
        .set(parsed.data)
        .where(eq(salaryRegisters.id, id))
        .returning();
      
      if (!updated) return res.status(404).json({ message: "Register not found" });
      res.json(updated);
    } catch (error: any) {
      console.error("Update salary register error:", error);
      res.status(500).json({ message: error.message });
    }
  });

  app.delete("/api/admin/salary-registers/:id", verifyAdminSession, requireSettingsUnlock, async (req, res) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) return res.status(400).json({ message: "Invalid ID" });

      await db.delete(salaryRegisters).where(eq(salaryRegisters.id, id));
      res.json({ success: true });
    } catch (error: any) {
      console.error("Delete salary register error:", error);
      res.status(500).json({ message: error.message });
    }
  });

  // Seeding route (can be called once manually or left here as an admin tool)
  app.post("/api/admin/seed-salary-registers", verifyAdminSession, async (req, res) => {
    try {
      const countResult = await db.execute(sql`SELECT count(*) FROM salary_registers`);
      if (parseInt(countResult.rows[0].count as string) > 0) {
        return res.json({ message: "Already seeded" });
      }

      const rawData = fs.readFileSync(path.join(__dirname, "../client/src/lib/register-nos.json"), "utf8");
      const data: { value: string; label: string }[] = JSON.parse(rawData);
      
      // Fetch departments for matching
      const depts = await db.select({ id: departments.id, name: departments.name }).from(departments);
      
      const mappedData = data.map(item => {
        let departmentId = null;
        const parts = item.label.split(" - ");
        if (parts.length > 1) {
          const deptNamePart = parts[1].trim().toLowerCase();
          
          // Exact match first
          let match = depts.find(d => d.name.toLowerCase() === deptNamePart);
          
          // If no exact match, try partial match
          if (!match) {
            match = depts.find(d => 
              d.name.toLowerCase().includes(deptNamePart) || 
              deptNamePart.includes(d.name.toLowerCase())
            );
          }
          
          if (match) {
            departmentId = match.id;
          }
        }
        return {
          value: item.value,
          label: item.label,
          departmentId: departmentId
        };
      });

      // To avoid massive inserts blowing up, insert in chunks
      for (let i = 0; i < mappedData.length; i += 500) {
        await db.insert(salaryRegisters).values(mappedData.slice(i, i + 500)).onConflictDoNothing();
      }

      res.json({ success: true, count: mappedData.length });
    } catch (error: any) {
      console.error("Seed error:", error);
      res.status(500).json({ message: error.message });
    }
  });
  // ================= END SALARY REGISTERS =================

  // ================= REPORTING EMPLOYEES (Admin Non Teaching) =================
  registerReportingEmployeeRoutes(app, storage, verifyAdminSession);

  // ================= ADMIN PREFERENCES (salary register order) =================
  registerAdminPreferenceRoutes(app, storage);
  registerSettingsPinRoutes(app, verifyAdminSession);
  registerStaffRoutes(app);
  registerOracleSyncRoutes(app, verifyAdminSession);
  registerPaybillRoutes(app, verifyAdminSession);

  return httpServer;
}
