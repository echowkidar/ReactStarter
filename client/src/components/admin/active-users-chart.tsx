// Admin dashboard: Active Users timeline.
// Stacked areas per type (Departments / Admins / Employees, same colours as the
// count boxes) with a thin line for the total on top. Mid-tone colours that read on
// both the light and the dark theme. Hover: counts and names. Click: the full list.
// The server sends one point per time bucket (1 min for 1h / 6h, larger for
// longer periods): the highest count of each type in it and everyone online in it.
import { useMemo, useState } from "react";
import { Area, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

export type ActiveUserKind = "a" | "d" | "e";
export type ActiveHistoryPoint = {
  timestamp: string;
  total: number;
  admins: number;
  departments: number;
  employees: number;
  users: { t: ActiveUserKind; n: string; x: string | null }[];
};
export type ActiveHistory = { stepSeconds: number; start: string; points: ActiveHistoryPoint[] };

type SeriesKey = "departments" | "admins" | "employees";
const SERIES: { key: SeriesKey; t: ActiveUserKind; short: string; label: string; color: string }[] = [
  { key: "departments", t: "d", short: "Depts", label: "Departments", color: "#6366f1" }, // indigo
  { key: "admins", t: "a", short: "Admins", label: "Admins", color: "#f59e0b" },           // amber
  { key: "employees", t: "e", short: "Emps", label: "Employees", color: "#14b8a6" },       // teal
];

type Row = { ts: number; departments: number; admins: number; employees: number; total: number; users: ActiveHistoryPoint["users"]; gap?: boolean; shown?: number };

const MUTED = "hsl(var(--muted-foreground))";

const TZ = "Asia/Kolkata";
const hm = (t: number) => new Date(t).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: TZ });
const dayMonth = (t: number) => new Date(t).toLocaleDateString("en-IN", { day: "2-digit", month: "short", timeZone: TZ });

/** "07 Dec, 14:05" for one minute, "07 Dec, 14:00 – 14:30" for a longer bucket */
function whenLabel(ts: number, stepSeconds: number) {
  if (stepSeconds <= 60) return `${dayMonth(ts)}, ${hm(ts)}`;
  const end = ts + stepSeconds * 1000;
  return dayMonth(ts) === dayMonth(end - 1)
    ? `${dayMonth(ts)}, ${hm(ts)} – ${hm(end)}`
    : `${dayMonth(ts)} ${hm(ts)} – ${dayMonth(end)} ${hm(end)}`;
}

function ChartTooltip({ active, payload, stepSeconds, hidden }: any) {
  const row: Row | undefined = active && payload?.length ? payload[0].payload : undefined;
  if (!row || row.gap) return null;
  const exact = stepSeconds <= 60;
  return (
    <div className="max-w-[280px] rounded-md border bg-popover p-2 text-[11px] text-popover-foreground shadow-lg">
      <div className="mb-1 flex items-center justify-between gap-3">
        <span className="font-semibold">{whenLabel(row.ts, stepSeconds)}</span>
        <span className="text-muted-foreground">{exact ? "Online" : "Most at once"}: <b className="text-foreground">{row.total}</b></span>
      </div>
      {SERIES.filter((s) => !hidden.has(s.key)).map((s) => {
        const names = row.users.filter((u) => u.t === s.t);
        return (
          <div key={s.key} className="border-t py-1 first-of-type:border-t-0">
            <div className="flex items-center gap-1.5">
              <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: s.color }} />
              <span className="font-medium">{s.label}</span>
              <span className="ml-auto font-semibold tabular-nums">{row[s.key]}</span>
            </div>
            {names.length > 0 && (
              <div className="mt-0.5 pl-3.5 leading-snug text-muted-foreground">
                {names.slice(0, 4).map((u) => u.n).join(", ")}
                {names.length > 4 && <span className="text-foreground"> +{names.length - 4} more</span>}
              </div>
            )}
          </div>
        );
      })}
      <div className="mt-1 border-t pt-1 text-[10px] text-muted-foreground">
        {exact ? "Click for the full list" : "Names: everyone online in this time · click for the full list"}
      </div>
    </div>
  );
}

export function ActiveUsersChart({ history, period }: { history?: ActiveHistory; period: string }) {
  const [hidden, setHidden] = useState<Set<SeriesKey>>(new Set());
  const [selected, setSelected] = useState<Row | null>(null);
  const stepSeconds = history?.stepSeconds || 60;

  const rows = useMemo<Row[]>(() => {
    const pts = (history?.points || []).map((p) => ({
      ts: new Date(p.timestamp).getTime(),
      departments: p.departments, admins: p.admins, employees: p.employees, total: p.total, users: p.users || [],
    }));
    // Missing buckets (server was not running) drop to zero instead of holding the last value
    const out: Row[] = [];
    const stepMs = stepSeconds * 1000;
    const empty = (ts: number): Row => ({ ts, departments: 0, admins: 0, employees: 0, total: 0, users: [], gap: true });
    for (const p of pts) {
      const prev = out[out.length - 1];
      if (prev && p.ts - prev.ts > 2 * stepMs) {
        out.push(empty(prev.ts + stepMs));
        out.push(empty(p.ts - stepMs));
      }
      out.push(p);
    }
    return out;
  }, [history, stepSeconds]);

  const domain = useMemo<[number, number]>(() => {
    const start = history?.start ? new Date(history.start).getTime() : Date.now() - 6 * 3600_000;
    const last = rows.length ? rows[rows.length - 1].ts : 0;
    return [start, Math.max(last, Date.now() - stepSeconds * 1000)];
  }, [history, rows, stepSeconds]);

  // At most ~120 points on the chart: neighbouring buckets are joined (highest count of
  // each type, everyone online in them), so minute-to-minute jitter does not turn the
  // chart into a comb. The hover and the click list use the joined bucket.
  const MAX_POINTS = 120;
  const factor = Math.max(1, Math.ceil(rows.length / MAX_POINTS));
  const chartStep = stepSeconds * factor;
  const chartRows = useMemo(() => {
    const joined: Row[] = [];
    for (let i = 0; i < rows.length; i += factor) {
      const part = rows.slice(i, i + factor);
      const seen = new Set<string>();
      const users = part.flatMap((r) => r.users).filter((u) => {
        const k = `${u.t}|${u.n}|${u.x ?? ""}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      joined.push({
        ts: part[0].ts,
        departments: Math.max(...part.map((r) => r.departments)),
        admins: Math.max(...part.map((r) => r.admins)),
        employees: Math.max(...part.map((r) => r.employees)),
        total: Math.max(...part.map((r) => r.total)),
        users,
        gap: part.every((r) => r.gap),
      });
    }
    // Total of the types on show: the line on top of the stack
    return joined.map((r) => ({ ...r, shown: SERIES.reduce((sum, s) => sum + (hidden.has(s.key) ? 0 : r[s.key]), 0) }));
  }, [rows, hidden, factor]);
  // Minute-by-minute steps for one hour; a smooth curve for longer periods (much calmer)
  const curve = period === "1h" ? "stepAfter" : "monotone";

  const shortAxis = period === "1h" || period === "6h" || period === "24h";
  const toggle = (k: SeriesKey) => setHidden((h) => {
    const n = new Set(h);
    if (n.has(k)) n.delete(k); else if (n.size < SERIES.length - 1) n.add(k);
    return n;
  });

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col">
      {/* Legend: click to show / hide a type */}
      <div className="flex h-4 shrink-0 items-center justify-end gap-2 pr-1">
        {SERIES.map((s) => (
          <button
            key={s.key}
            type="button"
            onClick={() => toggle(s.key)}
            title={hidden.has(s.key) ? `Show ${s.label}` : `Hide ${s.label}`}
            className={cn("inline-flex items-center gap-1 text-[9px] font-semibold uppercase tracking-wide transition-opacity", hidden.has(s.key) && "opacity-40 line-through")}
          >
            <span className="h-2 w-2 rounded-full" style={{ background: s.color }} />
            <span className="text-muted-foreground">{s.short}</span>
          </button>
        ))}
      </div>

      <div className="min-h-0 flex-1">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart
            data={chartRows}
            margin={{ top: 4, right: 4, left: -25, bottom: 0 }}
            onClick={(s: any) => {
              const row: Row | undefined = s?.activePayload?.[0]?.payload;
              if (row && !row.gap) setSelected(row);
            }}
            style={{ cursor: rows.length ? "pointer" : undefined }}
          >
            <defs>
              {SERIES.map((s) => (
                <linearGradient key={s.key} id={`au-fill-${s.key}`} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={s.color} stopOpacity={0.55} />
                  <stop offset="100%" stopColor={s.color} stopOpacity={0.18} />
                </linearGradient>
              ))}
            </defs>
            <CartesianGrid vertical={false} stroke={MUTED} strokeOpacity={0.15} />
            <XAxis
              dataKey="ts"
              type="number"
              scale="time"
              domain={domain}
              allowDataOverflow
              tick={{ fontSize: 9, fill: MUTED }}
              axisLine={false}
              tickLine={false}
              minTickGap={40}
              tickFormatter={(v) => (shortAxis ? hm(v) : dayMonth(v))}
            />
            <YAxis tick={{ fontSize: 9, fill: MUTED }} width={45} tickCount={4} axisLine={false} tickLine={false} allowDecimals={false} domain={[0, (max: number) => Math.max(2, max)]} />
            <Tooltip
              content={<ChartTooltip stepSeconds={chartStep} hidden={hidden} />}
              cursor={{ stroke: MUTED, strokeOpacity: 0.5, strokeDasharray: "3 3" }}
              wrapperStyle={{ zIndex: 50, outline: "none" }}
              allowEscapeViewBox={{ x: false, y: true }}
              isAnimationActive={false}
            />
            {SERIES.map((s) => (
              <Area
                key={s.key}
                dataKey={s.key}
                name={s.label}
                stackId="users"
                type={curve}
                // No outline: in a stack a type with 0 would draw its line on top of the others
                stroke="none"
                fill={`url(#au-fill-${s.key})`}
                hide={hidden.has(s.key)}
                isAnimationActive={false}
                dot={false}
                activeDot={(p: any) =>
                  p?.payload?.[s.key] > 0
                    ? <circle key={`${s.key}-${p.index}`} cx={p.cx} cy={p.cy} r={3} fill={s.color} stroke="hsl(var(--background))" strokeWidth={1.5} />
                    : <g key={`${s.key}-${p.index}`} />}
              />
            ))}
            {/* Thin outline of the total (the areas themselves have none) */}
            <Line
              dataKey="shown"
              type={curve}
              stroke={MUTED}
              strokeOpacity={0.55}
              strokeWidth={1}
              dot={false}
              activeDot={false}
              isAnimationActive={false}
              legendType="none"
            />
          </ComposedChart>
        </ResponsiveContainer>
      </div>

      {/* Who was online at the clicked time */}
      <Dialog open={!!selected} onOpenChange={(o) => { if (!o) setSelected(null); }}>
        <DialogContent className="max-h-[85vh] max-w-lg overflow-y-auto">
          {selected && (
            <>
              <DialogHeader>
                <DialogTitle>Online · {whenLabel(selected.ts, chartStep)}</DialogTitle>
                <DialogDescription>
                  {chartStep <= 60
                    ? `${selected.total} ${selected.total === 1 ? "person" : "people"} online at this minute.`
                    : `Most at one time: ${selected.total}. The list shows everyone who was online in this time.`}
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-3">
                {SERIES.map((s) => {
                  const list = selected.users.filter((u) => u.t === s.t);
                  return (
                    <div key={s.key}>
                      <div className="mb-1 flex items-center gap-2 text-sm font-semibold">
                        <span className="h-2.5 w-2.5 rounded-sm" style={{ background: s.color }} />
                        {s.label}
                        <span className="text-muted-foreground">({chartStep <= 60 ? selected[s.key] : list.length})</span>
                      </div>
                      {list.length === 0 ? (
                        <p className="pl-4 text-xs text-muted-foreground">{selected[s.key] > 0 ? "Names not recorded for this time." : "Nobody."}</p>
                      ) : (
                        <ul className="divide-y rounded-md border">
                          {list.map((u, i) => (
                            <li key={i} className="flex items-baseline justify-between gap-3 px-3 py-1.5 text-sm">
                              <span className="font-medium">{u.n}</span>
                              {u.x && <span className="truncate text-xs text-muted-foreground">{u.x}</span>}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default ActiveUsersChart;
