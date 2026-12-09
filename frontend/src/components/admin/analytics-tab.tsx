import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { ArrowLeft, Loader2, Pause, Play, RefreshCw, Search, X } from "lucide-react";
import { ApiError, apiFetch, getAdminToken } from "@/lib/api";
import { cn } from "@/lib/utils";

/* ── API ──────────────────────────────────────────────────────────────────── */

type Row = { key: string; total: number; uniques: number };
type Day = {
  day: string;
  visitors: number;
  pageviews: number;
  active: number;
  signups: number;
  clones: number;
  clonesFailed: number;
  purchases: number;
  revenue: number;
};
type KpiKey =
  | "online"
  | "visitors"
  | "sessions"
  | "pageviews"
  | "signups"
  | "signupRate"
  | "clones"
  | "cloneSuccessRate"
  | "checkoutsOpened"
  | "purchases"
  | "revenue"
  | "dau"
  | "wau"
  | "mau"
  | "events"
  | "avgSessionSeconds"
  | "pagesPerSession"
  | "bounceRate";
type BreakdownKey =
  | "pages"
  | "referrers"
  | "utmSources"
  | "campaigns"
  | "clicks"
  | "devices"
  | "browsers"
  | "os"
  | "timezones"
  | "languages"
  | "countries";
type Overview = {
  days: number;
  kpis: Partial<Record<KpiKey, number>>;
  daily: Day[];
  breakdowns: Partial<Record<BreakdownKey, Row[]>>;
  events: Row[];
  previous?: Partial<Record<KpiKey, number>>;
  hours?: Array<{ dow: number; hour: number; people: number }>;
  excludedPeople?: number;
};
type EventDetail = {
  name: string;
  series: Array<{ day: string; total: number; uniques: number }>;
  properties: Array<{ key: string; distinct: number; values: Array<{ value: string; n: number }> }>;
};
type LiveEvent = {
  id: string;
  name: string;
  pid: string;
  props: Record<string, unknown> | null;
  path: string | null;
  referrer: string | null;
  created_at: string;
  user_name: string | null;
  user_email: string | null;
  plan: string | null;
};
type Person = {
  pid: string;
  first_seen: string;
  last_seen: string;
  events: number;
  sessions: number;
  pageviews: number;
  last_path: string | null;
  ref: string | null;
  utm_source: string | null;
  device: string | null;
  tz: string | null;
  country: string | null;
  user_name: string | null;
  user_email: string | null;
  plan: string | null;
  signed_up: string | null;
};
type PersonDetail = {
  pid: string;
  userId: string | null;
  excluded?: boolean;
  user: null | {
    id: string;
    name: string;
    email: string;
    plan: string;
    billing_interval: string;
    plan_renews_at: string | null;
    created_at: string;
    blocked: boolean;
    clone_credits: number;
    whop_member: boolean;
  };
  events: Array<{
    id: string;
    name: string;
    props: Record<string, unknown> | null;
    path: string | null;
    referrer: string | null;
    created_at: string;
  }>;
  clones: Array<{ id: string; url: string; status: string; pages: number; started_at: string }>;
  payments: Array<{
    id: string;
    plan: string;
    interval: string;
    amount: number;
    currency: string;
    status: string;
    note: string | null;
    submitted_at: string;
  }>;
};
type Retention = { cohorts: Array<{ week: string; size: number; active: number[] }> };

// "Include test/internal accounts" switch (they're left out by default).
let includeInternal = false;
function adminGet<T>(path: string) {
  const sep = path.includes("?") ? "&" : "?";
  return apiFetch<T>(`/api/admin/analytics/${path}${includeInternal ? `${sep}internal=1` : ""}`, {
    auth: false,
    headers: { "X-Admin-Token": getAdminToken() },
    retries: 0,
  });
}

/* ── helpers ──────────────────────────────────────────────────────────────── */

const C = { blue: "#5b7cfa", green: "#1f9d6b", amber: "#d99a2b", red: "#d6455d", grey: "#8a8f98" };
const tooltipStyle = {
  background: "var(--background)",
  border: "1px solid var(--border)",
  borderRadius: 10,
  fontSize: 12,
  color: "var(--foreground)",
};
const EVENT_LABELS: Record<string, string> = {
  page_view: "Page view",
  landing_view: "Landing view",
  click: "Click",
  login: "Login",
  signup_view: "Sign-up page view",
  signup_completed: "Signed up",
  onboarding_started: "Onboarding started",
  onboarding_completed: "Onboarding completed",
  onboarding_question_1: "Onboarding Q1",
  onboarding_question_2: "Onboarding Q2",
  onboarding_question_3: "Onboarding Q3",
  clone_started: "Clone started",
  clone_completed: "Clone completed",
  clone_failed: "Clone failed",
  paywall_viewed: "Paywall viewed",
  downsell_viewed: "Downsell viewed",
  purchase_view: "Checkout page viewed",
  checkout_started: "Checkout started",
  purchase_completed: "Purchase completed",
  churn: "Cancelled",
  churn_reverted: "Cancellation reverted",
  subscription_renewed: "Renewed",
  subscription_ended: "Subscription ended",
};
const label = (name: string) => EVENT_LABELS[name] || name;
const DEFAULT_FUNNEL = [
  "landing_view",
  "signup_view",
  "signup_completed",
  "onboarding_started",
  "onboarding_completed",
  "paywall_viewed",
  "checkout_started",
  "purchase_completed",
];

function adminPut<T>(path: string, body: unknown) {
  return apiFetch<T>(`/api/admin/analytics/${path}`, {
    method: "PUT",
    auth: false,
    headers: { "X-Admin-Token": getAdminToken() },
    body,
    retries: 0,
  });
}

let regionNames: Intl.DisplayNames | null = null;
function countryName(code: string) {
  if (!/^[A-Z]{2}$/.test(code)) return code;
  try {
    regionNames = regionNames || new Intl.DisplayNames(["en"], { type: "region" });
    const flag = String.fromCodePoint(...[...code].map((c) => 0x1f1a5 + c.charCodeAt(0)));
    return `${flag} ${regionNames.of(code) || code}`;
  } catch {
    return code;
  }
}
function duration(sec: number) {
  if (!sec) return "0s";
  const m = Math.floor(sec / 60);
  return m ? `${m}m ${Math.round(sec % 60)}s` : `${Math.round(sec)}s`;
}
/** Change against the previous period of the same length. */
function delta(cur: number | undefined, prev: number | undefined) {
  if (cur === undefined || prev === undefined) return null;
  if (!prev) return cur ? { text: "new", up: true } : null;
  const pct = Math.round(((cur - prev) / prev) * 100);
  return { text: `${pct > 0 ? "+" : ""}${pct}%`, up: pct >= 0 };
}

function ago(iso: string) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${Math.floor(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
function dt(iso: string | null | undefined) {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? "—"
    : d.toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
}
function personName(p: { user_name?: string | null; user_email?: string | null; pid: string }) {
  if (p.user_email) return p.user_name ? `${p.user_name} · ${p.user_email}` : p.user_email;
  return `Anonymous ${p.pid.slice(2, 8)}`;
}
function eventDetail(e: {
  name: string;
  props: Record<string, unknown> | null;
  path: string | null;
}) {
  const p = e.props || {};
  if (e.name === "click") return `“${String(p["text"] || p["href"] || "?")}” on ${e.path || ""}`;
  if (e.name === "clone_completed" || e.name === "clone_failed") return String(p["url"] || "");
  const extra = ["plan", "interval", "source", "domain", "amount"]
    .filter((k) => p[k] !== undefined && p[k] !== null && p[k] !== "" && k !== "source")
    .map((k) => `${k}: ${String(p[k])}`)
    .join(" · ");
  return [e.path, extra].filter(Boolean).join(" · ");
}

function Card({
  title,
  children,
  className,
}: {
  title?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("min-w-0 rounded-xl border border-border p-4", className)}>
      {title && <h3 className="mb-3 text-sm font-semibold">{title}</h3>}
      {children}
    </section>
  );
}

function BreakdownTable({
  rows,
  empty = "No data yet",
  onPick,
  labelOf,
}: {
  rows: Row[] | undefined;
  labelOf?: (k: string) => string;
  empty?: string;
  onPick?: (k: string) => void;
}) {
  if (!rows?.length) return <p className="text-xs text-muted-foreground">{empty}</p>;
  const max = Math.max(...rows.map((r) => r.uniques), 1);
  return (
    <ul className="space-y-1.5">
      {rows.map((r) => (
        <li key={r.key}>
          <button
            type="button"
            disabled={!onPick}
            onClick={() => onPick?.(r.key)}
            className={cn(
              "relative block w-full overflow-hidden rounded-md px-2 py-1 text-left text-xs",
              onPick && "hover:bg-accent",
            )}
          >
            <span
              className="absolute inset-y-0 left-0 rounded-md bg-foreground/[0.07]"
              style={{ width: `${(r.uniques / max) * 100}%` }}
            />
            <span className="relative flex items-center justify-between gap-3">
              <span className="truncate">{labelOf ? labelOf(r.key) : r.key}</span>
              <span className="shrink-0 font-mono text-muted-foreground">
                {r.uniques}
                <span className="opacity-60"> · {r.total}</span>
              </span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/* ── main tab ─────────────────────────────────────────────────────────────── */

type View = "dashboard" | "events" | "funnels" | "retention" | "people" | "live";
const VIEWS: Array<[View, string]> = [
  ["dashboard", "Dashboard"],
  ["live", "Live"],
  ["people", "People"],
  ["events", "Events"],
  ["funnels", "Funnels"],
  ["retention", "Retention"],
];

export function AnalyticsTab({ onUnauthorized }: { onUnauthorized: () => void }) {
  const [view, setView] = useState<View>("dashboard");
  const [days, setDays] = useState(30);
  const [pid, setPid] = useState<string | null>(null);
  const [eventName, setEventName] = useState<string | null>(null);
  const [internal, setInternal] = useState(false);
  includeInternal = internal;

  const onError = useCallback(
    (err: unknown, set: (s: string) => void) => {
      if (err instanceof ApiError && err.status === 401) onUnauthorized();
      else set(err instanceof ApiError ? err.message : "Couldn't load analytics.");
    },
    [onUnauthorized],
  );

  if (pid) return <PersonView pid={pid} onBack={() => setPid(null)} onError={onError} />;

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 max-w-full gap-1 overflow-x-auto rounded-lg border border-border p-1">
          {VIEWS.map(([id, text]) => (
            <button
              key={id}
              type="button"
              onClick={() => {
                setView(id);
                setEventName(null);
              }}
              className={cn(
                "shrink-0 rounded-md px-3 py-1.5 text-xs",
                view === id
                  ? "bg-foreground font-semibold text-background"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {text}
            </button>
          ))}
        </div>
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={internal}
            onChange={(e) => setInternal(e.target.checked)}
          />
          Include test / internal accounts
        </label>
        {view !== "live" && view !== "retention" && (
          <select
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
            className="rounded-lg border border-border bg-background px-3 py-2 text-sm"
            aria-label="Period"
          >
            <option value={1}>Last 24 hours</option>
            <option value={7}>Last 7 days</option>
            <option value={30}>Last 30 days</option>
            <option value={90}>Last 90 days</option>
            <option value={365}>Last 12 months</option>
          </select>
        )}
      </div>
      <div className="mt-4" key={internal ? "all" : "real"}>
        {view === "dashboard" && (
          <DashboardView
            days={days}
            onError={onError}
            onEvent={(n) => {
              setEventName(n);
              setView("events");
            }}
          />
        )}
        {view === "events" && (
          <EventsView days={days} name={eventName} setName={setEventName} onError={onError} />
        )}
        {view === "funnels" && <FunnelView days={days} onError={onError} />}
        {view === "retention" && <RetentionView onError={onError} />}
        {view === "people" && <PeopleView days={days} onPick={setPid} onError={onError} />}
        {view === "live" && <LiveView onPick={setPid} onError={onError} />}
      </div>
    </div>
  );
}

type OnError = (err: unknown, set: (s: string) => void) => void;

function useLoad<T>(fn: () => Promise<T>, deps: unknown[], onError: OnError) {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setData(await fn());
    } catch (err) {
      onError(err, setError);
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => {
    void load();
  }, [load]);
  return { data, loading, error, reload: load };
}

function Status({
  loading,
  error,
  onReload,
}: {
  loading: boolean;
  error: string;
  onReload?: () => void;
}) {
  return (
    <>
      {error && (
        <p
          role="alert"
          className="mb-3 rounded-lg border border-border p-3 text-sm text-destructive"
        >
          {error}
        </p>
      )}
      {loading && (
        <p className="mb-3 flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading…
        </p>
      )}
      {!loading && onReload && (
        <button
          onClick={onReload}
          className="mb-3 inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
        >
          <RefreshCw className="h-3.5 w-3.5" /> Refresh
        </button>
      )}
    </>
  );
}

/* ── dashboard ────────────────────────────────────────────────────────────── */

function DashboardView({
  days,
  onError,
  onEvent,
}: {
  days: number;
  onError: OnError;
  onEvent: (n: string) => void;
}) {
  const { data, loading, error, reload } = useLoad(
    () => adminGet<Overview>(`overview?days=${days}`),
    [days],
    onError,
  );
  const [metric, setMetric] = useState<"traffic" | "product" | "money">("traffic");
  const k = data?.kpis || {};
  const pr = data?.previous || {};
  const cards: Array<
    [string, string, (string | undefined)?, (ReturnType<typeof delta> | undefined)?]
  > = [
    ["Online now", String(k.online ?? 0), "last 5 minutes"],
    ["Unique visitors", String(k.visitors ?? 0), undefined, delta(k.visitors, pr.visitors)],
    ["Visits (sessions)", String(k.sessions ?? 0), undefined, delta(k.sessions, pr.sessions)],
    ["Page views", String(k.pageviews ?? 0), undefined, delta(k.pageviews, pr.pageviews)],
    [
      "Avg. visit length",
      duration(k.avgSessionSeconds ?? 0),
      `${k.pagesPerSession ?? 0} pages per visit`,
    ],
    ["Bounce rate", `${k.bounceRate ?? 0}%`, "left after one page"],
    [
      "Sign-ups",
      String(k.signups ?? 0),
      `${k.signupRate ?? 0}% of visitors`,
      delta(k.signups, pr.signups),
    ],
    [
      "Clones",
      String(k.clones ?? 0),
      `${k.cloneSuccessRate ?? 0}% succeeded`,
      delta(k.clones, pr.clones),
    ],
    ["Checkouts opened", String(k.checkoutsOpened ?? 0)],
    [
      "Purchases",
      String(k.purchases ?? 0),
      `$${k.revenue ?? 0} revenue`,
      delta(k.purchases, pr.purchases),
    ],
    ["Active today (DAU)", String(k.dau ?? 0)],
    ["Active 7 days (WAU)", String(k.wau ?? 0)],
    ["Active 30 days (MAU)", String(k.mau ?? 0)],
    ["Events tracked", String(k.events ?? 0)],
  ];
  const daily = (data?.daily || []).map((d) => ({ ...d, label: d.day.slice(5) }));
  const b = data?.breakdowns || {};
  return (
    <>
      <Status loading={loading} error={error} onReload={reload} />
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        {cards.map(([t, v, sub, d]) => (
          <div key={t} className="rounded-xl border border-border p-4">
            <p className="text-xs text-muted-foreground">{t}</p>
            <p className="mt-1 flex items-baseline gap-2 text-2xl font-semibold tracking-tight">
              {v}
              {d && (
                <span
                  className="text-xs font-medium"
                  style={{ color: d.up ? C.green : C.red }}
                  title="Change against the previous period of the same length"
                >
                  {d.text}
                </span>
              )}
            </p>
            {sub && <p className="mt-0.5 text-[11px] text-muted-foreground">{sub}</p>}
          </div>
        ))}
      </div>

      <Card className="mt-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">Trend</h3>
          <div className="flex gap-1 text-xs">
            {(["traffic", "product", "money"] as const).map((m) => (
              <button
                key={m}
                onClick={() => setMetric(m)}
                className={cn(
                  "rounded-md border border-border px-2.5 py-1",
                  metric === m ? "bg-foreground text-background" : "hover:bg-accent",
                )}
              >
                {m === "traffic" ? "Traffic" : m === "product" ? "Sign-ups & clones" : "Revenue"}
              </button>
            ))}
          </div>
        </div>
        <div className="h-64 w-full">
          <ResponsiveContainer width="100%" height="100%">
            {metric === "money" ? (
              <BarChart data={daily} margin={{ top: 8, right: 8, left: -12, bottom: 0 }}>
                <CartesianGrid vertical={false} stroke="var(--border)" />
                <XAxis
                  dataKey="label"
                  tickLine={false}
                  axisLine={false}
                  tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
                  minTickGap={16}
                />
                <YAxis
                  allowDecimals={false}
                  tickLine={false}
                  axisLine={false}
                  tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
                />
                <Tooltip contentStyle={tooltipStyle} />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <Bar dataKey="revenue" name="Revenue $" fill={C.green} radius={[3, 3, 0, 0]} />
                <Bar dataKey="purchases" name="Purchases" fill={C.blue} radius={[3, 3, 0, 0]} />
              </BarChart>
            ) : (
              <AreaChart data={daily} margin={{ top: 8, right: 8, left: -12, bottom: 0 }}>
                <CartesianGrid vertical={false} stroke="var(--border)" />
                <XAxis
                  dataKey="label"
                  tickLine={false}
                  axisLine={false}
                  tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
                  minTickGap={16}
                />
                <YAxis
                  allowDecimals={false}
                  tickLine={false}
                  axisLine={false}
                  tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
                />
                <Tooltip contentStyle={tooltipStyle} />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                {metric === "traffic" && (
                  <Area
                    type="monotone"
                    dataKey="visitors"
                    name="Visitors"
                    stroke={C.blue}
                    fill={C.blue}
                    fillOpacity={0.15}
                    strokeWidth={2}
                  />
                )}
                {metric === "traffic" && (
                  <Area
                    type="monotone"
                    dataKey="pageviews"
                    name="Page views"
                    stroke={C.grey}
                    fill="none"
                    strokeWidth={1.5}
                  />
                )}
                {metric === "traffic" && (
                  <Area
                    type="monotone"
                    dataKey="active"
                    name="Active people"
                    stroke={C.amber}
                    fill="none"
                    strokeWidth={1.5}
                  />
                )}
                {metric === "product" && (
                  <Area
                    type="monotone"
                    dataKey="signups"
                    name="Sign-ups"
                    stroke={C.green}
                    fill={C.green}
                    fillOpacity={0.15}
                    strokeWidth={2}
                  />
                )}
                {metric === "product" && (
                  <Area
                    type="monotone"
                    dataKey="clones"
                    name="Clones"
                    stroke={C.blue}
                    fill="none"
                    strokeWidth={1.5}
                  />
                )}
                {metric === "product" && (
                  <Area
                    type="monotone"
                    dataKey="clonesFailed"
                    name="Failed clones"
                    stroke={C.red}
                    fill="none"
                    strokeWidth={1.5}
                  />
                )}
              </AreaChart>
            )}
          </ResponsiveContainer>
        </div>
      </Card>

      <p className="mt-6 text-xs text-muted-foreground">
        Tables: unique people · total. Sources, devices and time zones fill in as new visits are
        tracked.{" "}
        {data?.excludedPeople
          ? `${data.excludedPeople} test/internal account(s) are left out.`
          : ""}
      </p>
      <div className="mt-2 grid gap-3 md:grid-cols-2 lg:grid-cols-3">
        <Card title="Top pages">
          <BreakdownTable rows={b.pages} />
        </Card>
        <Card title="Referrers (where they came from)">
          <BreakdownTable rows={b.referrers} />
        </Card>
        <Card title="UTM source">
          <BreakdownTable rows={b.utmSources} />
        </Card>
        <Card title="UTM campaign">
          <BreakdownTable rows={b.campaigns} />
        </Card>
        <Card title="Most clicked">
          <BreakdownTable rows={b.clicks} empty="No clicks tracked yet" />
        </Card>
        <Card title="Device">
          <BreakdownTable rows={b.devices} />
        </Card>
        <Card title="Browser">
          <BreakdownTable rows={b.browsers} />
        </Card>
        <Card title="OS">
          <BreakdownTable rows={b.os} />
        </Card>
        <Card title="Country">
          <BreakdownTable rows={b.countries} labelOf={countryName} />
        </Card>
        <Card title="Location (time zone)">
          <BreakdownTable rows={b.timezones} />
        </Card>
        <Card title="Language">
          <BreakdownTable rows={b.languages} />
        </Card>
        <Card title="When people are active (Tbilisi time)" className="md:col-span-2 lg:col-span-3">
          <ActivityHeatmap hours={data?.hours || []} />
        </Card>
        <Card title="All events (click to explore)" className="md:col-span-2">
          <BreakdownTable rows={data?.events} labelOf={label} onPick={onEvent} />
        </Card>
      </div>
    </>
  );
}

function ActivityHeatmap({
  hours,
}: {
  hours: Array<{ dow: number; hour: number; people: number }>;
}) {
  const grid = new Map(hours.map((h) => [`${h.dow}:${h.hour}`, h.people]));
  const max = Math.max(1, ...hours.map((h) => h.people));
  const days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  return (
    <div className="overflow-x-auto">
      <table className="text-[10px]">
        <thead>
          <tr>
            <th />
            {Array.from({ length: 24 }, (_, h) => (
              <th key={h} className="px-0.5 font-normal text-muted-foreground">
                {h % 3 === 0 ? h : ""}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {days.map((d, i) => (
            <tr key={d}>
              <td className="pr-2 text-muted-foreground">{d}</td>
              {Array.from({ length: 24 }, (_, h) => {
                const n = grid.get(`${i + 1}:${h}`) || 0;
                return (
                  <td key={h} className="p-0.5">
                    <div
                      className="h-4 w-4 rounded-sm sm:h-5 sm:w-5"
                      style={{
                        background: n
                          ? `rgba(91,124,250,${0.15 + (n / max) * 0.85})`
                          : "var(--accent)",
                      }}
                      title={`${d} ${h}:00 — ${n} people`}
                    />
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ── events explorer ──────────────────────────────────────────────────────── */

function EventsView({
  days,
  name,
  setName,
  onError,
}: {
  days: number;
  name: string | null;
  setName: (n: string | null) => void;
  onError: OnError;
}) {
  const list = useLoad(() => adminGet<Overview>(`overview?days=${days}`), [days], onError);
  const events = list.data?.events || [];
  const current = name || events[0]?.key || null;
  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-[240px_minmax(0,1fr)]">
      <Card title="Events">
        <Status loading={list.loading} error={list.error} />
        <ul className="max-h-[520px] space-y-0.5 overflow-y-auto">
          {events.map((e) => (
            <li key={e.key}>
              <button
                onClick={() => setName(e.key)}
                className={cn(
                  "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs",
                  current === e.key ? "bg-foreground text-background" : "hover:bg-accent",
                )}
              >
                <span className="truncate">{label(e.key)}</span>
                <span className="font-mono opacity-70">{e.total}</span>
              </button>
            </li>
          ))}
        </ul>
      </Card>
      {current ? (
        <EventDetailCard name={current} days={days} onError={onError} />
      ) : (
        <Card>No events yet.</Card>
      )}
    </div>
  );
}

function EventDetailCard({
  name,
  days,
  onError,
}: {
  name: string;
  days: number;
  onError: OnError;
}) {
  const { data, loading, error } = useLoad(
    () => adminGet<EventDetail>(`event?name=${encodeURIComponent(name)}&days=${days}`),
    [name, days],
    onError,
  );
  const series = (data?.series || []).map((d) => ({ ...d, label: d.day.slice(5) }));
  return (
    <Card
      title={
        <>
          {label(name)}{" "}
          <span className="font-mono text-xs font-normal text-muted-foreground">{name}</span>
        </>
      }
    >
      <Status loading={loading} error={error} />
      <div className="h-56 w-full">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={series} margin={{ top: 8, right: 8, left: -12, bottom: 0 }}>
            <CartesianGrid vertical={false} stroke="var(--border)" />
            <XAxis
              dataKey="label"
              tickLine={false}
              axisLine={false}
              tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
              minTickGap={16}
            />
            <YAxis
              allowDecimals={false}
              tickLine={false}
              axisLine={false}
              tick={{ fontSize: 11, fill: "var(--muted-foreground)" }}
            />
            <Tooltip contentStyle={tooltipStyle} />
            <Legend wrapperStyle={{ fontSize: 12 }} />
            <Area
              type="monotone"
              dataKey="total"
              name="Total"
              stroke={C.blue}
              fill={C.blue}
              fillOpacity={0.15}
              strokeWidth={2}
            />
            <Area
              type="monotone"
              dataKey="uniques"
              name="Unique people"
              stroke={C.green}
              fill="none"
              strokeWidth={1.5}
            />
          </AreaChart>
        </ResponsiveContainer>
      </div>
      <h4 className="mt-5 text-xs font-semibold">Broken down by property</h4>
      <div className="mt-2 grid gap-3 sm:grid-cols-2">
        {(data?.properties || []).map((p) => (
          <div key={p.key} className="rounded-lg border border-border p-3">
            <p className="mb-2 font-mono text-[11px] text-muted-foreground">
              {p.key} · {p.distinct} values
            </p>
            <BreakdownTable
              rows={p.values.map((v) => ({ key: v.value, total: v.n, uniques: v.n }))}
            />
          </div>
        ))}
        {data && !data.properties.length && (
          <p className="text-xs text-muted-foreground">No properties.</p>
        )}
      </div>
    </Card>
  );
}

/* ── funnels ──────────────────────────────────────────────────────────────── */

function FunnelView({ days, onError }: { days: number; onError: OnError }) {
  const [steps, setSteps] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("clonyfy_admin_funnel") || "null");
      return Array.isArray(saved) && saved.length ? saved : DEFAULT_FUNNEL;
    } catch {
      return DEFAULT_FUNNEL;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem("clonyfy_admin_funnel", JSON.stringify(steps));
    } catch {
      /* ignore */
    }
  }, [steps]);
  const names = useLoad(() => adminGet<Overview>(`overview?days=365`), [], onError);
  const { data, loading, error } = useLoad(
    () =>
      adminGet<{ steps: Array<{ name: string; people: number }> }>(
        `steps?days=${days}&steps=${steps.map(encodeURIComponent).join(",")}`,
      ),
    [days, steps.join(",")],
    onError,
  );
  const first = data?.steps[0]?.people || 0;
  const available = (names.data?.events || []).map((e) => e.key).filter((n) => !steps.includes(n));
  return (
    <Card title="Funnel — people who did each step, in this order">
      <Status loading={loading} error={error} />
      <div className="space-y-2">
        {(data?.steps || []).map((s, i) => {
          const prev = i ? (data?.steps[i - 1]?.people ?? 0) : 0;
          const pct = first ? Math.round((s.people / first) * 1000) / 10 : 0;
          const step = prev ? Math.round((s.people / prev) * 1000) / 10 : null;
          return (
            <div key={s.name} className="rounded-lg border border-border p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="flex items-center gap-2">
                  <span className="grid h-5 w-5 place-items-center rounded-full bg-accent text-[11px]">
                    {i + 1}
                  </span>
                  {label(s.name)}
                  <button
                    onClick={() => setSteps(steps.filter((x) => x !== s.name))}
                    className="text-muted-foreground hover:text-foreground"
                    aria-label={`Remove ${s.name}`}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </span>
                <span className="font-mono text-xs text-muted-foreground">
                  {s.people} people{i > 0 ? ` · ${pct}% of start` : ""}
                  {step !== null ? ` · ${step}% from previous` : ""}
                  {i > 0 && prev > s.people ? ` · ${prev - s.people} dropped` : ""}
                </span>
              </div>
              <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-accent">
                <div
                  className="h-full rounded-full"
                  style={{ width: `${i === 0 ? (s.people ? 100 : 0) : pct}%`, background: C.blue }}
                />
              </div>
            </div>
          );
        })}
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <select
          value=""
          onChange={(e) => e.target.value && setSteps([...steps, e.target.value].slice(0, 10))}
          className="rounded-lg border border-border bg-background px-3 py-2 text-sm"
          aria-label="Add a step"
        >
          <option value="">+ Add step…</option>
          {available.map((n) => (
            <option key={n} value={n}>
              {label(n)}
            </option>
          ))}
        </select>
        <button
          onClick={() => setSteps(DEFAULT_FUNNEL)}
          className="rounded-lg border border-border px-3 py-2 text-sm hover:bg-accent"
        >
          Reset
        </button>
      </div>
    </Card>
  );
}

/* ── retention ────────────────────────────────────────────────────────────── */

function RetentionView({ onError }: { onError: OnError }) {
  const [weeks, setWeeks] = useState(8);
  const { data, loading, error } = useLoad(
    () => adminGet<Retention>(`retention?weeks=${weeks}`),
    [weeks],
    onError,
  );
  const maxCols = Math.max(0, ...(data?.cohorts || []).map((c) => c.active.length));
  return (
    <Card
      title={
        <span className="flex flex-wrap items-center justify-between gap-2">
          <span>Retention — share of each sign-up week that came back</span>
          <select
            value={weeks}
            onChange={(e) => setWeeks(Number(e.target.value))}
            className="rounded-lg border border-border bg-background px-2 py-1 text-xs font-normal"
          >
            {[4, 8, 12, 26].map((w) => (
              <option key={w} value={w}>
                {w} weeks
              </option>
            ))}
          </select>
        </span>
      }
    >
      <Status loading={loading} error={error} />
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="text-muted-foreground">
              <th className="px-2 py-1 text-left font-normal">Signed up (week of)</th>
              <th className="px-2 py-1 text-right font-normal">Users</th>
              {Array.from({ length: maxCols }, (_, i) => (
                <th key={i} className="px-2 py-1 text-center font-normal">
                  Week {i}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(data?.cohorts || []).map((c) => (
              <tr key={c.week}>
                <td className="px-2 py-1 font-mono">{c.week}</td>
                <td className="px-2 py-1 text-right font-mono">{c.size}</td>
                {Array.from({ length: maxCols }, (_, i) => {
                  const n = c.active[i];
                  if (n === undefined) return <td key={i} />;
                  const pct = c.size ? Math.round((n / c.size) * 100) : 0;
                  return (
                    <td key={i} className="px-1 py-1">
                      <div
                        className="rounded px-1.5 py-1 text-center font-mono"
                        style={{
                          background: `rgba(91,124,250,${0.08 + (pct / 100) * 0.75})`,
                          color: pct > 55 ? "#fff" : undefined,
                        }}
                        title={`${n} of ${c.size}`}
                      >
                        {pct}%
                      </div>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-3 text-[11px] text-muted-foreground">
        Active = any tracked event or a clone that week. Week 0 is the week they signed up.
      </p>
    </Card>
  );
}

/* ── people ───────────────────────────────────────────────────────────────── */

function PeopleView({
  days,
  onPick,
  onError,
}: {
  days: number;
  onPick: (pid: string) => void;
  onError: OnError;
}) {
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [onlyUsers, setOnlyUsers] = useState(false);
  const { data, loading, error } = useLoad(
    () =>
      adminGet<Person[]>(`people?days=${days}${query ? `&q=${encodeURIComponent(query)}` : ""}`),
    [days, query],
    onError,
  );
  const list = useMemo(
    () => (data || []).filter((p) => !onlyUsers || p.user_email),
    [data, onlyUsers],
  );
  return (
    <Card>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setQuery(q.trim());
        }}
        className="mb-3 flex flex-wrap items-center gap-2"
      >
        <div className="relative min-w-0 flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search name or email"
            className="w-full rounded-lg border border-border bg-background py-2 pl-9 pr-3 text-sm"
          />
        </div>
        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={onlyUsers}
            onChange={(e) => setOnlyUsers(e.target.checked)}
          />{" "}
          Signed-up only
        </label>
      </form>
      <Status loading={loading} error={error} />
      <p className="mb-2 text-xs text-muted-foreground">
        {list.length} people (latest first). Click one to see everything they did.
      </p>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] text-xs">
          <thead className="text-left text-muted-foreground">
            <tr>
              <th className="px-2 py-2 font-normal">Person</th>
              <th className="px-2 py-2 font-normal">Plan</th>
              <th className="px-2 py-2 font-normal">Last seen</th>
              <th className="px-2 py-2 font-normal">First seen</th>
              <th className="px-2 py-2 text-right font-normal">Events</th>
              <th className="px-2 py-2 font-normal">Source</th>
              <th className="px-2 py-2 font-normal">Country</th>
              <th className="px-2 py-2 font-normal">Device</th>
              <th className="px-2 py-2 font-normal">Last page</th>
            </tr>
          </thead>
          <tbody>
            {list.map((p) => (
              <tr
                key={p.pid}
                onClick={() => onPick(p.pid)}
                className="cursor-pointer border-t border-border hover:bg-accent/60"
              >
                <td className="max-w-[240px] truncate px-2 py-2 font-medium">{personName(p)}</td>
                <td className="px-2 py-2">{p.plan || (p.user_email ? "free" : "—")}</td>
                <td className="px-2 py-2">{ago(p.last_seen)}</td>
                <td className="px-2 py-2">{dt(p.first_seen)}</td>
                <td className="px-2 py-2 text-right font-mono">{p.events}</td>
                <td className="px-2 py-2">{p["utm_source"] || p.ref || "direct"}</td>
                <td className="px-2 py-2">{p.country ? countryName(p.country) : "—"}</td>
                <td className="px-2 py-2">
                  {[p["device"], p["tz"]].filter(Boolean).join(" · ") || "—"}
                </td>
                <td className="max-w-[160px] truncate px-2 py-2 font-mono">{p.last_path || "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function PersonView({
  pid,
  onBack,
  onError,
}: {
  pid: string;
  onBack: () => void;
  onError: OnError;
}) {
  const { data, loading, error, reload } = useLoad(
    () => adminGet<PersonDetail>(`person?pid=${encodeURIComponent(pid)}`),
    [pid],
    onError,
  );
  const [busy, setBusy] = useState(false);
  const toggleExcluded = async () => {
    if (!data?.userId) return;
    setBusy(true);
    try {
      await adminPut("exclusions", { userId: data.userId, excluded: !data.excluded });
      await reload();
    } catch (err) {
      onError(err, () => {});
    } finally {
      setBusy(false);
    }
  };
  const countryEv = data?.events.find((e) => e.props && e.props["country"]);
  const u = data?.user;
  const latest = data?.events.find((e) => e.props && (e.props["device"] || e.props["browser"]));
  const lp = latest?.props || {};
  const firstTouch = [...(data?.events || [])]
    .reverse()
    .find(
      (e) =>
        e.props &&
        (e.props["first_ref_domain"] || e.props["first_utm_source"] || e.props["ref_domain"]),
    );
  const fp = firstTouch?.props || {};
  const facts: Array<[string, string]> = [
    ["Email", u?.email || "—"],
    ["Name", u?.name || "—"],
    [
      "Plan",
      u ? `${u.plan}${u.plan !== "free" ? ` · ${u.billing_interval}` : ""}` : "not signed up",
    ],
    ["Renews", dt(u?.plan_renews_at)],
    ["Signed up", dt(u?.created_at)],
    ["Extra clone credits", String(u?.clone_credits ?? "—")],
    [
      "Came from",
      String(
        fp["first_utm_source"] ||
          fp["first_ref_domain"] ||
          fp["utm_source"] ||
          fp["ref_domain"] ||
          "direct / unknown",
      ),
    ],
    ["Landing page", String(fp["first_landing"] || "—")],
    ["Device", [lp["device"], lp["os"], lp["browser"]].filter(Boolean).join(" · ") || "—"],
    ["Country", countryEv ? countryName(String(countryEv.props?.["country"])) : "—"],
    ["Location (time zone)", String(lp["tz"] || "—")],
    ["Language", String(lp["lang"] || "—")],
    ["Events", String(data?.events.length ?? 0)],
  ];
  return (
    <div>
      <button
        onClick={onBack}
        className="mb-3 inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="h-4 w-4" /> Back
      </button>
      <Status loading={loading} error={error} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">
          {u ? u.name || u.email : `Anonymous visitor ${pid.slice(2, 10)}`}
          {data?.excluded && (
            <span className="ml-2 rounded-md border border-border px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground">
              left out of stats
            </span>
          )}
        </h2>
        {data?.userId && (
          <button
            onClick={() => void toggleExcluded()}
            disabled={busy}
            className="rounded-lg border border-border px-3 py-1.5 text-xs hover:bg-accent disabled:opacity-60"
            title="Leave your own or test accounts out of all numbers"
          >
            {data.excluded ? "Count in stats again" : "Exclude from stats (me / test account)"}
          </button>
        )}
      </div>
      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
        {facts.map(([t, v]) => (
          <div key={t} className="rounded-lg border border-border p-3">
            <p className="text-[11px] text-muted-foreground">{t}</p>
            <p className="mt-0.5 break-words text-sm">{v}</p>
          </div>
        ))}
      </div>
      <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_320px]">
        <Card title="Timeline (newest first)">
          <ol className="max-h-[640px] space-y-1 overflow-y-auto">
            {(data?.events || []).map((e) => (
              <li
                key={e.id}
                className="flex flex-wrap gap-x-3 gap-y-0.5 border-b border-border/60 py-1.5 text-xs last:border-0"
              >
                <span className="w-28 shrink-0 font-mono text-muted-foreground">
                  {dt(e.created_at)}
                </span>
                <span className="shrink-0 sm:w-40 font-medium">{label(e.name)}</span>
                <span className="w-full min-w-0 break-all sm:w-auto sm:flex-1 text-muted-foreground">
                  {eventDetail(e)}
                </span>
              </li>
            ))}
          </ol>
        </Card>
        <div className="space-y-3">
          <Card title={`Clones (${data?.clones.length ?? 0})`}>
            <ul className="max-h-72 space-y-1 overflow-y-auto text-xs">
              {(data?.clones || []).map((c) => (
                <li key={c.id} className="flex justify-between gap-2">
                  <span className="min-w-0 truncate">{c.url}</span>
                  <span className={cn("shrink-0", c.status === "error" && "text-destructive")}>
                    {c.status}
                  </span>
                </li>
              ))}
            </ul>
          </Card>
          <Card title={`Payments (${data?.payments.length ?? 0})`}>
            <ul className="space-y-1 text-xs">
              {(data?.payments || []).map((p) => (
                <li key={p.id} className="flex justify-between gap-2">
                  <span>
                    {dt(p.submitted_at)} · {p.plan} {p.interval}
                  </span>
                  <span>
                    ${p.amount} · {p.status}
                  </span>
                </li>
              ))}
            </ul>
          </Card>
        </div>
      </div>
    </div>
  );
}

/* ── live ─────────────────────────────────────────────────────────────────── */

function LiveView({ onPick, onError }: { onPick: (pid: string) => void; onError: OnError }) {
  const [paused, setPaused] = useState(false);
  const [hideViews, setHideViews] = useState(false);
  const { data, error, reload } = useLoad(
    () => adminGet<LiveEvent[]>(`live?limit=150`),
    [],
    onError,
  );
  useEffect(() => {
    if (paused) return;
    const t = setInterval(() => void reload(), 10_000);
    return () => clearInterval(t);
  }, [paused, reload]);
  const list = (data || []).filter((e) => !hideViews || e.name !== "page_view");
  return (
    <Card
      title={
        <span className="flex flex-wrap items-center justify-between gap-2">
          <span className="flex items-center gap-2">
            <span
              className={cn(
                "h-2 w-2 rounded-full",
                paused ? "bg-muted-foreground" : "animate-pulse bg-emerald-500",
              )}
            />
            Live activity {paused ? "(paused)" : "· refreshes every 10 s"}
          </span>
          <span className="flex items-center gap-3 text-xs font-normal">
            <label className="flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={hideViews}
                onChange={(e) => setHideViews(e.target.checked)}
              />{" "}
              Hide page views
            </label>
            <button
              onClick={() => setPaused(!paused)}
              className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 hover:bg-accent"
            >
              {paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
              {paused ? "Resume" : "Pause"}
            </button>
          </span>
        </span>
      }
    >
      <Status loading={false} error={error} />
      <ol className="space-y-0.5">
        {list.map((e) => (
          <li key={e.id}>
            <button
              onClick={() => onPick(e.pid)}
              className="flex w-full flex-wrap items-baseline gap-x-3 gap-y-0.5 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent"
            >
              <span className="w-16 shrink-0 font-mono text-muted-foreground">
                {ago(e.created_at)}
              </span>
              <span className="w-36 shrink-0 font-medium">{label(e.name)}</span>
              <span className="w-56 shrink-0 truncate">{personName(e)}</span>
              <span className="min-w-0 flex-1 truncate text-muted-foreground">
                {eventDetail(e)}
              </span>
            </button>
          </li>
        ))}
      </ol>
    </Card>
  );
}
