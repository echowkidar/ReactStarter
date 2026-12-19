// Load environment variables first, before any other imports
import 'dotenv/config';

import express, { type Request, Response, NextFunction } from "express";
import compression from "compression";
import { registerRoutes } from "./routes";
import { setupVite, serveStatic, log } from "./vite";
import { runMigrations } from "./migrations";
import { setupCronJobs } from "./cronJobs";
import { securityHeaders, uploadsGuard } from "./security";
import { registerLiveUpdateStream, liveChangeMiddleware, LIVE_PATH_PREFIX } from "./liveUpdates";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.disable("x-powered-by");
// Security headers on every response
app.use(securityHeaders);
// gzip API/JSON/HTML/JS responses (big lists were ~10x larger over the tunnel)
// (never for the live-update stream — compression would buffer the events)
app.use(compression({
  threshold: 1024,
  filter: (req: Request, res: Response) => !req.path.startsWith(LIVE_PATH_PREFIX) && compression.filter(req, res),
}));
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: false, limit: '5mb' }));



app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      // Only method, path, status and time: response bodies can hold personal data
      log(`${req.method} ${path} ${res.statusCode} in ${duration}ms`);
    }
  });

  next();
});

// Initialize app function
export async function initApp() {
  try {
    // Run database migrations
    await runMigrations();

    // Login sessions (cookie) + login check for every /api route — before any route
    const { setupSessions, apiAuthGate } = await import("./auth");
    await setupSessions(app);
    app.use(apiAuthGate);

    // Uploaded files: login / ownership check, then the files themselves
    app.use('/uploads', uploadsGuard, express.static(path.join(__dirname, '../uploads'), { dotfiles: 'deny', index: false, cacheControl: false }));

    // Live updates for department pages (SSE stream + change signals)
    registerLiveUpdateStream(app);
    app.use(liveChangeMiddleware);

    // Initialize PKI Certificate Authority for LPC PDF signing
    try {
      const { initializePKI } = await import('./pki.js');
      await initializePKI();
    } catch (pkiError) {
      console.warn('[PKI] PKI initialization failed (LPC signing may not work):', pkiError);
    }

    const server = await registerRoutes(app);

    // Register External API routes
    const { registerExternalRoutes } = await import("./external-api");
    registerExternalRoutes(app);

    // Register Document Dispatch routes
    const { registerDispatchRoutes } = await import("./dispatchRoutes");
    registerDispatchRoutes(app);

    // e-Office: dak extras (My Dak, reports, registers, QR verify…) and e-files
    const { registerDakExtraRoutes } = await import("./dakExtras");
    registerDakExtraRoutes(app);
    const { registerEfileRoutes } = await import("./efiles");
    registerEfileRoutes(app);
    const { registerNotificationRoutes } = await import("./notify");
    registerNotificationRoutes(app);

    // Online claim forms (NPA, HRA …): employee without login → department → Salary Section
    // (CEA rates and schools first: their addresses must not be taken for a claim id)
    const { registerCeaSettingsRoutes } = await import("./ceaSettings");
    registerCeaSettingsRoutes(app);
    const { registerClaimFormRoutes } = await import("./claimForms");
    registerClaimFormRoutes(app);

    // Wages / Fund Staff attendance report (letter-EPID staff → Accounts / Bill / Students sections)
    const { registerFundReportRoutes } = await import("./fundReports");
    registerFundReportRoutes(app);
    const { registerFundEmployeeImportRoutes } = await import("./fundEmployeeImport");
    registerFundEmployeeImportRoutes(app);

    // Wages payroll (Accounts / Bill / Students sections): rates, payment heads, muster rolls
    const { registerWagePayrollRoutes } = await import("./wagePayroll");
    registerWagePayrollRoutes(app);
    const { registerBankBranchRoutes } = await import("./bankBranches");
    registerBankBranchRoutes(app);
    const { registerRetirementInfoRoutes } = await import("./retirementInfo");
    registerRetirementInfoRoutes(app);
    const { registerDesignationRoutes } = await import("./designations");
    registerDesignationRoutes(app);
    const { registerPaperAttendanceRoutes } = await import("./paperAttendance");
    registerPaperAttendanceRoutes(app);
    // Public wage slips (no login; EPID + date of joining / bank account)
    const { registerWageSlipPublicRoutes } = await import("./wageSlipPublic");
    registerWageSlipPublicRoutes(app);
    const { registerEmployeeProfileRoutes } = await import("./employeeProfile");
    registerEmployeeProfileRoutes(app);

    // Setup Cron Jobs
    setupCronJobs();

    // Log if API Key is not set
    if (!process.env.EXTERNAL_API_KEY) {
      console.log("---------------------------------------------------");
      console.log("NOTICE: EXTERNAL_API_KEY not set. Using default: 'amu-secret-dept-key-2026'");
      console.log("---------------------------------------------------");
    }

    app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
      const status = err.status || err.statusCode || 500;
      const message = err.message || "Internal Server Error";

      if (status >= 500) console.error("[Error]", err);
      if (res.headersSent) return;
      // Hide internal error details from users
      res.status(status).json({ message: status >= 500 ? "Internal Server Error" : message });
    });

    // Set up environment
    if (app.get("env") === "development") {
      await setupVite(app, server);
    } else {
      serveStatic(app);
    }

    // Auto-seed salary registers if empty
    try {
      const { db } = await import("./db");
      const { salaryRegisters, departments } = await import("../shared/schema");
      const { sql } = await import("drizzle-orm");
      
      const countResult = await db.execute(sql`SELECT count(*) FROM salary_registers`);
      if (parseInt(countResult.rows[0].count as string) === 0) {
        console.log("Seeding salary registers from JSON...");
        const rawData = fs.readFileSync(path.join(__dirname, "../client/src/lib/register-nos.json"), "utf8");
        const data: { value: string; label: string }[] = JSON.parse(rawData);
        const depts = await db.select({ id: departments.id, name: departments.name }).from(departments);
        
        const mappedData = data.map(item => {
          let departmentId = null;
          const parts = item.label.split(" - ");
          if (parts.length > 1) {
            const deptNamePart = parts[1].trim().toLowerCase();
            let match = depts.find(d => d.name.toLowerCase() === deptNamePart) || 
                        depts.find(d => d.name.toLowerCase().includes(deptNamePart) || deptNamePart.includes(d.name.toLowerCase()));
            if (match) departmentId = match.id;
          }
          return { value: item.value, label: item.label, departmentId };
        });

        for (let i = 0; i < mappedData.length; i += 500) {
          await db.insert(salaryRegisters).values(mappedData.slice(i, i + 500)).onConflictDoNothing();
        }
        console.log(`Seeded ${mappedData.length} salary registers.`);
      }
    } catch (e) {
      console.error("Failed to seed salary registers:", e);
    }

    return { app, server };
  } catch (error) {
    console.error("Failed to initialize application:", error);
    throw error;
  }
}

// Start server for local development

(async () => {
  try {
    const { app, server } = await initApp();
    const PORT = parseInt(process.env.PORT || "5001");
    server.listen(PORT, "0.0.0.0", () => {
      log(`serving on port ${PORT}`);
    });
  } catch (error) {
    console.error("Failed to start server:", error);
    process.exit(1);
  }
})();

