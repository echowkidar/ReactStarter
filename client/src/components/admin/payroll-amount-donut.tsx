import { useQuery } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { PieChart, Pie, Cell, Tooltip, ResponsiveContainer } from "recharts";
import { apiRequest } from "@/lib/queryClient";

// Dashboard donut: the month's Wages Payroll amount by stage (Accounts / Bill / Students sections).
// Same figures as the cards on the Payroll page: gross + employer EPF + ESI of the rolls,
// and the estimate: received attendance not on a roll yet, plus staff whose attendance has not come (full month).
type MonthDept = {
  roll: { status: "draft" | "finalised" | "passed"; totals: Record<string, number> | null } | null;
  supplementary?: { status: "draft" | "finalised" | "passed"; totals: Record<string, number> | null }[];
  estimate?: { gross: number; employer: number; missing?: number; missingAmount?: number } | null;
};

const API = "/api/admin/payroll";

// ₹1.13 Cr / ₹21.0 L / ₹45,000
export function shortInr(n: number) {
  const v = Math.round(Number(n) || 0);
  if (v >= 1e7) return `₹${(v / 1e7).toFixed(2)} Cr`;
  if (v >= 1e5) return `₹${(v / 1e5).toFixed(1)} L`;
  return `₹${v.toLocaleString("en-IN")}`;
}
const fullInr = (n: number) => `₹${Math.round(Number(n) || 0).toLocaleString("en-IN")}`;

export default function PayrollAmountDonut({ section, month, year }: { section: string; month: number; year: number }) {
  const [, navigate] = useLocation();
  const { data, isError } = useQuery<{ departments: MonthDept[] }>({
    // same key as the Payroll page, so both share the cache
    queryKey: [`${API}/month`, section, month, year],
    queryFn: async () => (await apiRequest("GET", `${API}/month?month=${month}&year=${year}&section=${encodeURIComponent(section)}`)).json(),
    retry: false,
    staleTime: 60_000,
  });
  if (isError || !data) return null; // no payroll access, or still loading: the space stays as before

  let passed = 0, inProgress = 0, est = 0;
  for (const d of data.departments || []) {
    // estimate: received attendance not on a roll yet + staff whose attendance has not come (full month)
    est += d.estimate?.missingAmount || 0;
    const add = (r: { status: string; totals: Record<string, number> | null }) => {
      const t = r.totals || {};
      const amt = (Number(t.gross) || 0) + (Number(t.er_epf_total) || 0) + (Number(t.er_esi) || 0);
      if (r.status === "passed") passed += amt; else inProgress += amt;
    };
    // held staff on a supplementary roll count like any other roll
    for (const s of d.supplementary || []) add(s);
    if (!d.roll) { if (d.estimate) est += (d.estimate.gross || 0) + (d.estimate.employer || 0); continue; }
    add(d.roll);
  }
  const total = passed + inProgress + est;
  const parts = [
    { name: "Passed", value: passed, color: "#16a34a" },
    { name: "Draft / Finalised", value: inProgress, color: "#d97706" },
    { name: "Not prepared (estimate)", value: est, color: "#ef4444" },
  ];
  const open = () => navigate(`/admin/payroll?month=${month}&year=${year}`);

  return (
    <button type="button" onClick={open} className="flex items-center gap-2 text-left shrink-0"
      title={`Wages Payroll, estimated expenditure of the month (gross + employer EPF + ESI): ${fullInr(total)}. Click to open Payroll.`}>
      <div className="h-[160px] w-[160px] relative">
        <ResponsiveContainer width="100%" height="100%">
          <PieChart>
            <Pie data={total > 0 ? parts : [{ name: "None", value: 1, color: "#e5e7eb" }]} cx="50%" cy="50%"
              innerRadius={55} outerRadius={75} paddingAngle={total > 0 ? 2 : 0} dataKey="value" stroke="none" isAnimationActive={false}>
              {(total > 0 ? parts : [{ color: "#e5e7eb" }]).map((p, i) => <Cell key={i} fill={p.color} />)}
            </Pie>
            {total > 0 && <Tooltip formatter={(v: number, n: string) => [fullInr(v), n]}
              contentStyle={{ borderRadius: "8px", border: "none", boxShadow: "0 4px 6px -1px rgb(0 0 0 / 0.1)" }} />}
          </PieChart>
        </ResponsiveContainer>
        <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
          <div className="flex flex-col items-center justify-center text-center">
            <span className="text-lg font-extrabold text-gray-900 leading-none tabular-nums">{shortInr(total)}</span>
            <span className="text-[10px] text-gray-500 font-semibold leading-tight mt-1">est. month<br />expenditure</span>
          </div>
        </div>
      </div>
      <div className="flex flex-col gap-1.5 text-[10px] leading-tight min-w-[92px]">
        {parts.map((p) => (
          <div key={p.name} title={`${p.name}: ${fullInr(p.value)}`}>
            <div className="flex items-center gap-1 text-gray-500 font-semibold">
              <span className="h-2 w-2 rounded-full shrink-0" style={{ background: p.color }} />
              {p.name === "Not prepared (estimate)" ? "Not prepared" : p.name}
            </div>
            <div className="pl-3 font-bold text-gray-900 tabular-nums">{p.name.startsWith("Not") ? "~" : ""}{shortInr(p.value)}</div>
          </div>
        ))}
      </div>
    </button>
  );
}
