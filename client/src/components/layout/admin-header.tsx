import { retryImage } from "@/lib/retry-image";
import { serverLogout } from "@/lib/auth";
import { ThemeToggle } from "@/components/theme-toggle";
// Admin top bar — shared by every admin page
// ─────────────────────────────────────────────────────────────────────────────
// Left: who is logged in. Right: the admin menu (same on every page, the open
// page highlighted). Phones/tablets get a ☰ menu. Sub-pages also show a small
// breadcrumb ("Dashboard › Page") so the way back is always one click.
// Which menu items an admin sees comes from lib/admin-access.ts — the same
// rules ProtectedAdminRoute uses, so nobody sees a button they cannot open.
// "Dashboard" is styled as the home button (outlined, separated from the rest)
// so the way back to the main page is easy to spot from any other page.
import { useEffect, useState } from "react";
import { Link, useLocation } from "wouter";
import { useQuery } from "@tanstack/react-query";
import {
  User, ShieldCheck, Briefcase, LayoutDashboard, FileCheck, Users, Mail, FileImage, ScrollText,
  Send, Ticket, Megaphone, UserCog, Phone, Settings, LogOut, Menu, ChevronRight, FileSignature, Wallet, KeyRound,
} from "lucide-react";
import { AdminChangePasswordDialog } from "@/components/admin-change-password";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { apiRequest } from "@/lib/queryClient";
import { useHeartbeat } from "@/hooks/useHeartbeat";
import { cn } from "@/lib/utils";
import { getAdminAccess, useAdminSection, setAdminSectionView, isSectionLogin } from "@/lib/admin-access";
import { SECTIONS, sectionLabel, pageFitsSection, type SectionKey } from "@shared/sections";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ChevronDown } from "lucide-react";

interface AdminHeaderProps {
  className?: string;
}

type NavItem = {
  href: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  /** other routes that belong to this menu item (highlighting + breadcrumb) */
  match?: string[];
  badge?: "email" | "tickets" | "claims";
  /** show the text label already on medium-large screens */
  primary?: boolean;
};

// Titles for the breadcrumb of pages that are not menu items themselves
const EXTRA_TITLES: Array<{ prefix: string; title: string; parent?: string }> = [
  { prefix: "/admin/reports/", title: "Report Details", parent: "/admin/attendance-reports" },
  { prefix: "/admin/missing-employees", title: "Missing Employees", parent: "/admin/attendance-reports" },
  { prefix: "/admin/transfer-requests", title: "Transfer Requests" },
  { prefix: "/admin/help", title: "Help & Guide" },
  { prefix: "/admin/email", title: "Email Settings", parent: "/admin/mailbox" },
  { prefix: "/admin/settings/oracle-sync/paybill", title: "Sync · History", parent: "/admin/settings" },
  { prefix: "/admin/settings/oracle-sync", title: "Sync", parent: "/admin/settings" },
];

function readAdmin() {
  try { return JSON.parse(localStorage.getItem("admin") || "{}"); } catch { return {}; }
}

export function logoutAdmin(navigate: (to: string) => void) {
  // Remove from "active users"
  const sessionId = sessionStorage.getItem("heartbeat_session_id");
  if (sessionId) {
    const data = JSON.stringify({ sessionId });
    try {
      navigator.sendBeacon("/api/heartbeat/logout", new Blob([data], { type: "application/json" }));
    } catch {
      fetch("/api/heartbeat/logout", { method: "POST", headers: { "Content-Type": "application/json" }, body: data, keepalive: true }).catch(() => { });
    }
    sessionStorage.removeItem("heartbeat_session_id");
  }
  serverLogout("admin");
  localStorage.removeItem("admin");
  localStorage.removeItem("adminType");
  localStorage.removeItem("adminEmail");
  localStorage.removeItem("adminUsername");
  localStorage.removeItem("adminSessionToken");
  navigate("/admin/login");
}

export default function AdminHeader({ className }: AdminHeaderProps) {
  const [location, setLocation] = useLocation();
  // Super Admin switches the section: a page that belongs to the other side (Payroll ↔ LPC /
  // Claim Forms) cannot stay open, so go to the Dashboard of the chosen section
  const switchSection = (key: SectionKey) => {
    setAdminSectionView(key);
    if (!pageFitsSection(location, key)) setLocation("/admin/dashboard");
  };
  const [menuOpen, setMenuOpen] = useState(false);
  const [pwOpen, setPwOpen] = useState(false);
  const adminInfo = readAdmin();
  // "Active Users": every admin page (not only the Dashboard) tells the server this admin is here
  useHeartbeat({ type: "admin", name: String(adminInfo.name || adminInfo.email || "Admin"), email: adminInfo.email || "" });
  const access = getAdminAccess();
  const { email, isViewOnly, isQasim } = access;
  const section = useAdminSection();
  const sectionLogin = isSectionLogin();
  const canPickSection = access.isSuperAdmin && !access.isSalaryAdmin;

  useEffect(() => { setMenuOpen(false); }, [location]);

  // Same queries (and cache keys) the dashboard uses → no extra load
  const { data: unreadEmailData } = useQuery<{ success: boolean; count: number }>({
    queryKey: ["/api/email/unread-count", email, "admin"],
    queryFn: async () => {
      const res = await fetch(`/api/email/unread-count?userId=${encodeURIComponent(email)}&userType=admin`);
      if (!res.ok) throw new Error("Network error");
      return res.json();
    },
    enabled: !!email && !isQasim,
    refetchInterval: 60000,
  });
  const { data: ticketStats } = useQuery<{ open: number }>({
    queryKey: ["/api/tickets/stats"],
    queryFn: async () => (await apiRequest("GET", "/api/tickets/stats")).json(),
    enabled: !!email && !isViewOnly && !isQasim,
    refetchInterval: 120000,
  });
  const { data: claimCount } = useQuery<{ pending: number }>({
    queryKey: ["/api/admin/claim-forms/count"],
    queryFn: async () => (await apiRequest("GET", "/api/admin/claim-forms/count")).json(),
    enabled: !!email && !isQasim && section === "salary",
    refetchInterval: 60000,
  });
  const badgeCount = (b?: NavItem["badge"]) =>
    b === "email" ? unreadEmailData?.count || 0 : b === "tickets" ? ticketStats?.open || 0
      : b === "claims" ? claimCount?.pending || 0 : 0;

  const dashboardItem: NavItem = { href: "/admin/dashboard", label: "Dashboard", icon: LayoutDashboard, primary: true };
  const onDashboard = location === "/admin/dashboard";
  const items: NavItem[] = [
    dashboardItem,
    ...(access.detailedView ? [{ href: "/admin/attendance-reports", label: "Detailed View", icon: FileCheck, primary: true,
      match: ["/admin/reports/", "/admin/missing-employees"] }] : []),
    ...(access.users ? [{ href: "/admin/users", label: "Users", icon: UserCog }] : []),
    ...(access.employees ? [{ href: "/admin/employees", label: "Employees", icon: Users, primary: true }] : []),
    { href: "/admin/mailbox", label: "Email", icon: Mail, badge: "email" as const, match: ["/admin/email"] },
    { href: "/admin/documents", label: "Documents", icon: FileImage },
    // LPC and Claim Forms belong to the Salary Section: not for Accounts / Bill / Students
    ...(section === "salary" ? [{ href: "/admin/lpc", label: "LPC", icon: ScrollText }] : []),
    { href: "/admin/dispatch", label: "Dak", icon: Send },
    ...(section === "salary" ? [{ href: "/admin/claim-forms", label: "Claim Forms", icon: FileSignature, badge: "claims" as const }] : []),
    ...(sectionLogin || (canPickSection && section !== "salary") ? [{ href: "/admin/payroll", label: "Payroll", icon: Wallet }] : []),
    ...(access.tickets ? [{ href: "/admin/tickets", label: "Tickets", icon: Ticket, badge: "tickets" as const }] : []),
    ...(access.notices ? [{ href: "/admin/notices", label: "Notices", icon: Megaphone }] : []),
    ...(access.contacts ? [{ href: "/admin/department-contacts", label: "Contacts", icon: Phone }] : []),
    ...(access.settings ? [{ href: "/admin/settings", label: "Settings", icon: Settings }] : []),
  ];
  const otherItems = items.filter((i) => i !== dashboardItem);

  const isActive = (item: NavItem) =>
    location === item.href || location.startsWith(item.href + "/") ||
    (item.match || []).some((m) => location.startsWith(m));

  // Breadcrumb: Dashboard › [parent ›] current page
  const crumbs: Array<{ href?: string; label: string }> = [];
  if (location !== "/admin/dashboard") {
    crumbs.push({ href: "/admin/dashboard", label: "Dashboard" });
    const extra = EXTRA_TITLES.find((e) => location.startsWith(e.prefix));
    if (extra) {
      const parent = extra.parent ? items.find((i) => i.href === extra.parent) : undefined;
      if (parent) crumbs.push({ href: parent.href, label: parent.label });
      crumbs.push({ label: location.endsWith("/edit") ? "Edit Report" : extra.title });
    } else {
      const own = items.find((i) => location === i.href || location.startsWith(i.href + "/"));
      if (own) crumbs.push({ label: own.label });
    }
  }

  // Who is logged in
  const display = (() => {
    if (email === "admin@amu.ac.in") return { name: "Super Administrator", role: "Super Admin", Icon: ShieldCheck, color: "text-rose-600", bg: "bg-rose-50" };
    if (email === "salary@amu.ac.in") return { name: "Salary Officer", role: "Salary Admin", Icon: Briefcase, color: "text-emerald-600", bg: "bg-emerald-50" };
    const name = adminInfo.name && adminInfo.name !== "Admin"
      ? adminInfo.name
      : email ? email.split("@")[0].charAt(0).toUpperCase() + email.split("@")[0].slice(1) : "";
    // Accounts / Bill / Students Section logins are not Salary Section staff: plain "Admin"
    const role = (adminInfo.role === "superadmin" || adminInfo.role === "super" || adminInfo.role === "super_admin")
      ? "Super Admin" : sectionLogin ? "Admin" : "Salary Admin";
    return { name, role, Icon: User, color: "text-blue-600", bg: "bg-blue-50" };
  })();
  const AdminIcon = display.Icon;

  const Badge = ({ n, className: c }: { n: number; className?: string }) =>
    n > 0 ? (
      <span className={cn("min-w-[18px] rounded-full bg-red-500 px-1.5 text-center text-[10px] font-bold leading-[18px] text-white", c)}>
        {n > 99 ? "99+" : n}
      </span>
    ) : null;

  return (
    <div className={cn("sticky top-0 z-40 print:hidden", className)}>
      <header className="flex items-center justify-between gap-3 border-b bg-white/95 px-4 py-2.5 backdrop-blur supports-[backdrop-filter]:bg-white/80">
        {/* Who is logged in */}
        <Link href="/admin/dashboard" className="flex min-w-0 items-center gap-3" title="Go to Dashboard">
          <img src="/logo_favicon/favicon-32x32.png" onError={retryImage} alt="AMU Logo" className="h-8 w-auto shrink-0" />
          <div className={cn("hidden shrink-0 rounded-full p-2 sm:block lg:hidden min-[1700px]:block", display.bg)}>
            <AdminIcon className={cn("h-5 w-5", display.color)} />
          </div>
          <div className="min-w-0">
            <div className="truncate whitespace-nowrap font-medium leading-tight">{display.name}</div>
            <div className={cn("text-xs", display.color)}>{display.role}</div>
          </div>
        </Link>

        {/* Menu – large screens (right aligned) */}
        <nav className="hidden shrink-0 items-center gap-0.5 lg:flex" aria-label="Admin menu">
          {/* Home button: always outlined + labelled so it stands apart from the other menu items */}
          <Link
            href="/admin/dashboard"
            title="Back to main Dashboard"
            aria-current={onDashboard ? "page" : undefined}
            className={cn(
              "inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 text-sm font-semibold transition-colors",
              onDashboard
                ? "border-blue-600 bg-blue-600 text-white shadow-sm hover:bg-blue-700"
                : "border-blue-300 bg-blue-50 text-blue-700 hover:border-blue-500 hover:bg-blue-100",
            )}
          >
            <LayoutDashboard className="h-4 w-4 shrink-0" />
            <span>Dashboard</span>
          </Link>
          {canPickSection && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" title="Switch section" className="ml-1 inline-flex h-9 items-center gap-1 whitespace-nowrap rounded-md border px-2 text-sm font-medium text-slate-700 hover:bg-slate-100">
                  {sectionLabel(section)} <ChevronDown className="h-3.5 w-3.5" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                {SECTIONS.map((s) => (
                  <DropdownMenuItem key={s.key} onSelect={() => switchSection(s.key)} className={cn(s.key === section && "font-semibold")}>
                    {s.label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {sectionLogin && (
            <span className="ml-1 inline-flex h-9 items-center whitespace-nowrap rounded-md border bg-slate-50 px-2 text-sm font-medium text-slate-700">{sectionLabel(section)}</span>
          )}
          <span className="mx-1 h-6 w-px bg-slate-200" aria-hidden />
          {otherItems.map((item) => {
            const active = isActive(item);
            const Icon = item.icon;
            const n = badgeCount(item.badge);
            return (
              <Link
                key={item.href}
                href={item.href}
                title={item.label}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "relative inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-sm font-medium transition-colors",
                  active ? "bg-blue-600 text-white shadow-sm hover:bg-blue-700" : "text-slate-700 hover:bg-slate-100 hover:text-slate-900",
                )}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className={item.primary ? "hidden xl:inline" : "hidden 2xl:inline"}>{item.label}</span>
                {n > 0 && <Badge n={n} className="absolute -right-1.5 -top-1.5 border-2 border-white" />}
              </Link>
            );
          })}
          <span className="mx-1 h-6 w-px bg-slate-200" aria-hidden />
          <ThemeToggle />
          <button
            type="button"
            onClick={() => setPwOpen(true)}
            title="Change password"
            aria-label="Change password"
            className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100 hover:text-slate-900"
          >
            <KeyRound className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => logoutAdmin(setLocation)}
            title="Logout"
            className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-sm font-medium text-red-600 transition-colors hover:bg-red-50"
          >
            <LogOut className="h-4 w-4" />
            <span className="hidden xl:inline">Logout</span>
          </button>
        </nav>

        {/* Menu – phones and tablets */}
        <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
          <SheetTrigger asChild>
            <button
              type="button"
              className="relative inline-flex h-10 items-center gap-2 rounded-md border px-3 text-sm font-medium lg:hidden"
              aria-label="Open menu"
            >
              <Menu className="h-5 w-5" />
              <span>Menu</span>
              <Badge n={badgeCount("email") + badgeCount("tickets")} className="absolute -right-2 -top-2 border-2 border-white" />
            </button>
          </SheetTrigger>
          <SheetContent side="right" className="w-72 overflow-y-auto bg-white p-0">
            <SheetTitle className="border-b px-4 py-3 text-base">Admin Menu</SheetTitle>
            <nav className="flex flex-col gap-0.5 p-2" aria-label="Admin menu">
              <Link
                href="/admin/dashboard"
                aria-current={onDashboard ? "page" : undefined}
                className={cn(
                  "mb-1 flex items-center gap-3 rounded-md border px-3 py-2.5 text-sm font-semibold",
                  onDashboard ? "border-blue-600 bg-blue-600 text-white" : "border-blue-300 bg-blue-50 text-blue-700 hover:bg-blue-100",
                )}
              >
                <LayoutDashboard className="h-4 w-4" />
                <span className="flex-1">Dashboard</span>
              </Link>
              {canPickSection && (
                <div className="mb-1 px-1">
                  <div className="px-2 pb-1 text-xs font-medium text-slate-500">Section</div>
                  <select
                    value={section}
                    onChange={(e) => { switchSection(e.target.value as SectionKey); setMenuOpen(false); }}
                    className="h-10 w-full rounded-md border bg-white px-2 text-sm"
                  >
                    {SECTIONS.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
                  </select>
                </div>
              )}
              {sectionLogin && <div className="mb-1 px-3 py-1 text-sm font-medium text-slate-600">{sectionLabel(section)}</div>}
              {otherItems.map((item) => {
                const active = isActive(item);
                const Icon = item.icon;
                const n = badgeCount(item.badge);
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "flex items-center gap-3 rounded-md px-3 py-2.5 text-sm font-medium",
                      active ? "bg-blue-600 text-white" : "text-slate-700 hover:bg-slate-100",
                    )}
                  >
                    <Icon className="h-4 w-4" />
                    <span className="flex-1">{item.label}</span>
                    <Badge n={n} />
                  </Link>
                );
              })}
              <ThemeToggle showLabel className="mt-2 h-auto justify-start gap-3 px-3 py-2.5" />
              <button
                type="button"
                onClick={() => { setMenuOpen(false); setPwOpen(true); }}
                className="flex items-center gap-3 rounded-md px-3 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-100"
              >
                <KeyRound className="h-4 w-4" />
                Change password
              </button>
              <button
                type="button"
                onClick={() => logoutAdmin(setLocation)}
                className="mt-2 flex items-center gap-3 rounded-md border-t px-3 py-2.5 text-sm font-medium text-red-600 hover:bg-red-50"
              >
                <LogOut className="h-4 w-4" />
                Logout
              </button>
            </nav>
          </SheetContent>
        </Sheet>
      </header>
      <AdminChangePasswordDialog open={pwOpen} onOpenChange={setPwOpen} />

      {/* Breadcrumb on sub-pages */}
      {crumbs.length > 0 && (
        <nav aria-label="Breadcrumb" className="border-b bg-slate-50/95 px-4 py-1.5 text-sm backdrop-blur">
          <ol className="flex flex-wrap items-center gap-1 text-slate-500">
            {crumbs.map((c, i) => (
              <li key={i} className="flex items-center gap-1">
                {i > 0 && <ChevronRight className="h-3.5 w-3.5" aria-hidden />}
                {c.href ? (
                  <Link href={c.href} className="hover:text-slate-900 hover:underline">{c.label}</Link>
                ) : (
                  <span className="font-medium text-slate-900" aria-current="page">{c.label}</span>
                )}
              </li>
            ))}
          </ol>
        </nav>
      )}
    </div>
  );
}
