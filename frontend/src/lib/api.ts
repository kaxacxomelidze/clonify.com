import { getAffiliateCode } from "@/lib/affiliate";

/** Browser-facing Backend API base (no trailing slash). */
export function getApiBaseUrl(): string {
  const raw = String(import.meta.env["VITE_API_BASE_URL"] || "")
    .trim()
    .replace(/\/$/, "");
  return raw || "http://localhost:5000";
}

export class ApiError extends Error {
  status: number;
  data: unknown;
  constructor(message: string, status: number, data?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.data = data;
  }
}

const TOKEN_KEY = "clonyfy_auth_token";
const WAKE_COOLDOWN_MS = 90_000;
let lastWakeOkAt = 0;
let wakeInFlight: Promise<boolean> | null = null;

export function getAuthToken(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setAuthToken(token: string | null) {
  if (typeof window === "undefined") return;
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* ignore quota / private mode */
  }
}

function isRemoteApiHost(): boolean {
  try {
    const host = new URL(getApiBaseUrl()).hostname;
    return host !== "localhost" && host !== "127.0.0.1";
  } catch {
    return false;
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientNetworkError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof ApiError)
    return err.status === 502 || err.status === 503 || err.status === 504;
  const name = err instanceof Error ? err.name : "";
  const msg = String(err instanceof Error ? err.message : err).toLowerCase();
  return (
    name === "AbortError" ||
    msg.includes("failed to fetch") ||
    msg.includes("networkerror") ||
    msg.includes("network request failed") ||
    msg.includes("load failed") ||
    msg.includes("aborted")
  );
}

function wakeUpMessage() {
  return "Cannot reach the server right now. Check your connection and try again in a moment.";
}

/**
 * Ping /api/health until the Backend answers. Mitigates Render free-tier cold starts.
 * Safe to call often — cached for ~90s after a successful wake.
 */
export async function ensureApiAwake(options?: {
  attempts?: number;
  timeoutMs?: number;
  force?: boolean;
}): Promise<boolean> {
  if (!isRemoteApiHost()) {
    lastWakeOkAt = Date.now();
    return true;
  }
  const attempts = options?.attempts ?? 8;
  const timeoutMs = options?.timeoutMs ?? 12_000;
  if (!options?.force && Date.now() - lastWakeOkAt < WAKE_COOLDOWN_MS) return true;
  if (wakeInFlight) return wakeInFlight;

  wakeInFlight = (async () => {
    let lastErr: unknown = null;
    for (let i = 0; i < attempts; i++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(`${getApiBaseUrl()}/api/health`, {
          signal: controller.signal,
          credentials: "omit",
          cache: "no-store",
        });
        if (res.ok) {
          lastWakeOkAt = Date.now();
          return true;
        }
        lastErr = new ApiError(`HTTP ${res.status}`, res.status);
      } catch (err) {
        lastErr = err;
      } finally {
        clearTimeout(timer);
      }
      // Back off while Render spins up Chromium / Node.
      await sleep(Math.min(2500 + i * 1500, 8000));
    }
    if (lastErr instanceof ApiError) throw lastErr;
    throw new ApiError(wakeUpMessage(), 503, { cause: String(lastErr) });
  })().finally(() => {
    wakeInFlight = null;
  });

  return wakeInFlight;
}

/** Lightweight keep-alive while the dashboard is open (reduces free-tier sleep). */
export function startApiKeepWarm(intervalMs = 8 * 60 * 1000): () => void {
  if (typeof window === "undefined" || !isRemoteApiHost()) return () => {};
  void ensureApiAwake({ attempts: 3, timeoutMs: 15_000 }).catch(() => {});
  const id = window.setInterval(() => {
    void ensureApiAwake({ attempts: 2, timeoutMs: 10_000, force: true }).catch(() => {});
  }, intervalMs);
  return () => window.clearInterval(id);
}

type ApiFetchOptions = Omit<RequestInit, "body"> & {
  body?: unknown;
  auth?: boolean;
  timeoutMs?: number;
  retries?: number;
  skipWake?: boolean;
};

export async function apiFetch<T = unknown>(
  path: string,
  options: ApiFetchOptions = {},
): Promise<T> {
  const {
    body,
    auth = true,
    timeoutMs = 60_000,
    retries = isRemoteApiHost() ? 2 : 0,
    skipWake = false,
    headers: initHeaders,
    ...rest
  } = options;

  if (!skipWake && isRemoteApiHost()) {
    try {
      await ensureApiAwake({ attempts: 6, timeoutMs: 12_000 });
    } catch {
      // Still attempt the real request — health may be blocked while app routes work.
    }
  }

  const headers = new Headers(initHeaders || {});
  if (body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  if (auth) {
    const token = getAuthToken();
    if (token) headers.set("X-Auth-Token", token);
  }

  let attempt = 0;

  while (true) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const init: RequestInit = {
        ...rest,
        headers,
        signal: rest.signal || controller.signal,
        credentials: "omit",
      };
      if (body !== undefined) init.body = JSON.stringify(body);
      const res = await fetch(
        `${getApiBaseUrl()}${path.startsWith("/") ? path : `/${path}`}`,
        init,
      );
      const text = await res.text();
      let data: unknown = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }
      }
      if (!res.ok) {
        const message =
          data && typeof data === "object" && data !== null && "error" in data
            ? String((data as { error: unknown }).error || `HTTP ${res.status}`)
            : res.status === 502 || res.status === 503 || res.status === 504
              ? wakeUpMessage()
              : `HTTP ${res.status}`;
        if (auth && res.status === 401) {
          setAuthToken(null);
          throw new ApiError(
            message.includes("authenticated") || message.includes("Sign in")
              ? "Session expired — sign in again."
              : message || "Session expired — sign in again.",
            401,
            data,
          );
        }
        const err = new ApiError(message, res.status, data);
        if (attempt < retries && (res.status === 502 || res.status === 503 || res.status === 504)) {
          attempt++;
          await sleep(1500 * attempt);
          await ensureApiAwake({ attempts: 4, timeoutMs: 12_000, force: true }).catch(() => {});
          continue;
        }
        throw err;
      }
      lastWakeOkAt = Date.now();
      return data as T;
    } catch (err) {
      if (err instanceof ApiError) throw err;
      if (attempt < retries && isTransientNetworkError(err)) {
        attempt++;
        await sleep(1500 * attempt);
        await ensureApiAwake({ attempts: 4, timeoutMs: 12_000, force: true }).catch(() => {});
        continue;
      }
      if (isTransientNetworkError(err)) {
        throw new ApiError(wakeUpMessage(), 503, { cause: String(err) });
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

export type PlanLimits = {
  clonesPerMonth: number | null;
  maxPages: number | null;
  fullSiteAllowed?: boolean;
  fullSiteMaxPages?: number | null;
  fullSiteDepth?: number | null;
  editsPerMonth?: number | null;
  savesPerMonth?: number | null;
  sharesPerMonth?: number | null;
};

export type AuthUser = {
  id: string;
  name: string;
  email: string;
  plan: string;
  planLabel?: string;
  planLimits?: PlanLimits;
  planRenewsAt?: string | null;
  billingInterval?: string | null;
  emailVerified?: boolean;
  cancelAtPeriodEnd?: boolean;
  /** Has a Whop subscription whose card/invoices can be managed on Whop. */
  hasWhopBilling?: boolean;
  /** Where a paid plan comes from; "manual" means granted without a subscription. */
  billingSource?: "whop" | "stripe" | "manual" | null;
  createdAt?: string;
  /** The Clonyfy Helper browser extension was installed (protected-site card never shows again). */
  helperInstalled?: boolean;
  /** One-time extra clone credits bought as an add-on, spent after the monthly quota runs out. */
  cloneCredits?: number;
};

export type UsageSummary = {
  periodStart?: string;
  editsThisMonth?: number;
  savesThisMonth?: number;
  sharesThisMonth?: number;
  clonesThisMonth?: number;
  cloneCredits?: number;
  limits?: PlanLimits;
  totalClones?: number;
  totalPages?: number;
  totalAssets?: number;
  limitThisMonth?: number | null;
};

export type AuthSession = {
  token: string;
  user: AuthUser;
  usage?: UsageSummary;
};

const ANON_KEY = "clonyfy_anon_id";
function getAnonId(): string {
  try {
    let id = localStorage.getItem(ANON_KEY);
    if (!id) {
      id =
        globalThis.crypto?.randomUUID?.() ||
        `a_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      localStorage.setItem(ANON_KEY, id);
    }
    return id;
  } catch {
    return "";
  }
}

/**
 * Funnel events sent from the browser (the client's list): landing_view → signup_view →
 * onboarding_started → onboarding_completed → paywall_viewed → purchase_view →
 * checkout_started. signup_completed, purchase_completed (confirmed by Whop) and churn are
 * recorded by the backend itself. The backend stores every event and relays it to Mixpanel.
 */
export type FunnelEvent =
  | "landing_view"
  | "page_view"
  | "clone_started"
  | "signup_view"
  | "onboarding_started"
  | "onboarding_completed"
  | "paywall_viewed"
  | "purchase_view"
  | "checkout_started"
  | "downsell_viewed"
  | "onboarding_question_1"
  | "onboarding_question_2"
  | "onboarding_question_3"
  | "click";

const SESSION_KEY = "clonyfy_session";
const ATTRIBUTION_KEY = "clonyfy_first_touch";
const SESSION_IDLE_MS = 30 * 60 * 1000;

/** A visit: new after 30 minutes without any event (same rule as Mixpanel/GA). */
function getSessionId(): string {
  try {
    const now = Date.now();
    const raw = localStorage.getItem(SESSION_KEY);
    const cur = raw ? (JSON.parse(raw) as { id?: string; last?: number }) : null;
    const id =
      cur?.id && cur.last && now - cur.last < SESSION_IDLE_MS
        ? cur.id
        : globalThis.crypto?.randomUUID?.() || `s_${now}_${Math.random().toString(36).slice(2)}`;
    localStorage.setItem(SESSION_KEY, JSON.stringify({ id, last: now }));
    return id;
  } catch {
    return "";
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

/** First-touch source (kept forever) plus this visit's UTM tags when present. */
function attribution(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const q = new URLSearchParams(location.search);
    const utm: Record<string, string> = {};
    for (const k of ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"]) {
      const v = q.get(k);
      if (v) utm[k] = v.slice(0, 100);
    }
    const ref = hostOf(document.referrer);
    // Sign-in and checkout round trips aren't where the visitor came from.
    const internal = new Set([
      location.hostname.replace(/^www\./, ""),
      "clonyfy.com",
      "preview.clonyfy.com",
      "accounts.google.com",
      "github.com",
      "whop.com",
      "checkout.stripe.com",
    ]);
    const external = ref && !internal.has(ref) ? ref : "";
    let first: Record<string, string> | null = null;
    try {
      first = JSON.parse(localStorage.getItem(ATTRIBUTION_KEY) || "null");
    } catch {
      first = null;
    }
    if (!first) {
      first = { ...utm, ref_domain: external || "", landing: location.pathname };
      localStorage.setItem(ATTRIBUTION_KEY, JSON.stringify(first));
    }
    Object.assign(out, utm);
    if (external) out["ref_domain"] = external;
    for (const k of ["utm_source", "utm_medium", "utm_campaign", "ref_domain", "landing"]) {
      if (first[k]) out[`first_${k}`] = first[k];
    }
    if (!out["utm_source"] && first["utm_source"]) out["utm_source"] = first["utm_source"];
    if (!out["ref_domain"] && first["ref_domain"]) out["ref_domain"] = first["ref_domain"];
  } catch {
    /* ignore */
  }
  return out;
}

let deviceCache: Record<string, string> | null = null;
function deviceProps(): Record<string, string> {
  if (deviceCache) return deviceCache;
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const device = /iPad|Tablet/i.test(ua)
    ? "tablet"
    : /Mobi|Android|iPhone/i.test(ua)
      ? "mobile"
      : "desktop";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\/|Opera/.test(ua)
      ? "Opera"
      : /SamsungBrowser/.test(ua)
        ? "Samsung"
        : /Firefox\//.test(ua)
          ? "Firefox"
          : /Chrome\//.test(ua)
            ? "Chrome"
            : /Safari\//.test(ua)
              ? "Safari"
              : "Other";
  const os = /Windows/.test(ua)
    ? "Windows"
    : /iPhone|iPad|iPod/.test(ua)
      ? "iOS"
      : /Mac OS X/.test(ua)
        ? "macOS"
        : /Android/.test(ua)
          ? "Android"
          : /Linux/.test(ua)
            ? "Linux"
            : "Other";
  let tz = "";
  try {
    tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    tz = "";
  }
  deviceCache = {
    device,
    browser,
    os,
    tz,
    lang: (typeof navigator !== "undefined" && navigator.language) || "",
    screen: typeof screen !== "undefined" ? `${screen.width}x${screen.height}` : "",
  };
  return deviceCache;
}

const trackedOnce = new Set<string>();

/**
 * Fire-and-forget self-hosted funnel analytics. Never throws into the UI. `once` de-dupes a
 * view event per page load; pass false for repeatable actions.
 */
export function track(event: FunnelEvent, props?: Record<string, unknown>, once = true) {
  try {
    if (typeof location !== "undefined" && location.pathname.startsWith("/admin")) return;
    if (once) {
      if (trackedOnce.has(event)) return;
      trackedOnce.add(event);
    }
    void apiFetch("/api/track", {
      method: "POST",
      body: {
        event,
        anonId: getAnonId(),
        // Event props first: the server keeps at most 30 keys.
        props: {
          ...(props || {}),
          session_id: getSessionId(),
          ...deviceProps(),
          ...attribution(),
        },
        path: typeof location !== "undefined" ? location.pathname : null,
        referrer: typeof document !== "undefined" ? document.referrer : null,
      },
      retries: 0,
      timeoutMs: 8000,
    }).catch(() => {});
  } catch {
    /* analytics must never break the app */
  }
}

const ADMIN_TOKEN_KEY = "clonyfy_admin_token";
export function getAdminToken(): string {
  try {
    return localStorage.getItem(ADMIN_TOKEN_KEY) || "";
  } catch {
    return "";
  }
}
export function setAdminToken(token: string | null) {
  try {
    if (token) localStorage.setItem(ADMIN_TOKEN_KEY, token);
    else localStorage.removeItem(ADMIN_TOKEN_KEY);
  } catch {
    /* ignore */
  }
}

export type AdminStats = {
  totalUsers: number;
  blockedUsers: number;
  totalClones: number;
  activeNow: number;
  totalRevenue: number;
  monthRevenue: number;
  mrr: number;
  arr: number;
  pendingPayments: number;
  totalErrors: number;
  starterUsers: number;
  growthUsers: number;
  unlimitedUsers: number;
  annualSubscribers?: number;
  cancellationsScheduled?: number;
  addonSales?: number;
  downsellSales?: number;
  purchases30d?: number;
  churn30d?: number;
  subscriptionsEnded30d?: number;
};
export type FunnelRow = { name: string; total: number; uniques: number };

export type AdminAuthBody =
  | { username: string; password: string; pow?: string; turnstileToken?: string }
  | { ticket: string; code: string };

/** One admin sign-in step; stores the token when the server hands one out. */
export async function adminLogin(body: AdminAuthBody) {
  const r = await apiFetch<{ token: string }>("/api/admin/auth", {
    method: "POST",
    auth: false,
    body,
    retries: 0,
  });
  setAdminToken(r.token);
  return r;
}

export type AdminChallenge =
  { provider: "turnstile"; sitekey: string } | { provider: "pow"; challenge: string; bits: number };

export function fetchAdminChallenge() {
  return apiFetch<AdminChallenge>("/api/admin/challenge", { auth: false, retries: 1 });
}

/** Ends this admin token on the server too, not just in this browser. */
export async function adminLogout() {
  const token = getAdminToken();
  setAdminToken(null);
  if (!token) return;
  await apiFetch("/api/admin/logout", {
    method: "POST",
    auth: false,
    headers: { "X-Admin-Token": token },
    retries: 0,
  }).catch(() => {});
}

export type AdminActivity = { action: string; details: string; ip: string; at: string };

export function adminSecurityCall<T>(path: string, body?: unknown) {
  return apiFetch<T>(`/api/admin/${path}`, {
    method: body === undefined ? "GET" : "POST",
    auth: false,
    headers: { "X-Admin-Token": getAdminToken() },
    retries: 0,
    ...(body === undefined ? {} : { body }),
  });
}

export async function fetchAdminStats() {
  return apiFetch<AdminStats>("/api/admin/stats", {
    auth: false,
    headers: { "X-Admin-Token": getAdminToken() },
  });
}

export async function fetchAdminFunnel(days = 30) {
  return apiFetch<{ days: number; since: string; funnel: FunnelRow[]; retention?: FunnelRow[] }>(
    `/api/admin/analytics/funnel?days=${days}`,
    { auth: false, headers: { "X-Admin-Token": getAdminToken() } },
  );
}

export type AdminUserRow = {
  id: string;
  name: string;
  email: string;
  plan: string;
  planLabel: string;
  planRenewsAt: string | null;
  billingInterval: string;
  blocked: boolean;
  createdAt: string;
  cloneCount: number;
  lastCloneAt: string | null;
};
export type AdminPaymentRow = {
  id: string;
  userName: string;
  userEmail: string;
  plan: string;
  interval: string;
  amount: number;
  currency: string;
  method: string;
  txId: string | null;
  note: string | null;
  status: string;
  submittedAt: string;
  processedAt: string | null;
};
export type AdminCloneRow = {
  id: string;
  userName: string;
  url: string;
  status: string;
  pages: number;
  assets: number;
  startedAt: string;
  completedAt: string | null;
};
export type AdminErrorRow = {
  id: string;
  userName: string;
  url: string;
  errorSummary: string;
  failedAt: string;
};

/** Admin lists (users, payments, clones, errors): one page plus the total. */
export async function fetchAdminList<T>(
  kind: "users" | "payments" | "clones" | "errors",
  params: Record<string, string | number> = {},
) {
  const qs = new URLSearchParams(
    Object.entries(params)
      .filter(([, v]) => v !== "" && v !== undefined)
      .map(([k, v]) => [k, String(v)]),
  ).toString();
  const data = await apiFetch<{
    users?: T[];
    items?: T[];
    total: number;
    page: number;
    pageSize: number;
  }>(`/api/admin/${kind}${qs ? `?${qs}` : ""}`, {
    auth: false,
    headers: { "X-Admin-Token": getAdminToken() },
  });
  return {
    rows: (data.users || data.items || []) as T[],
    total: data.total,
    page: data.page,
    pageSize: data.pageSize,
  };
}

/** Cloudflare Turnstile config for the auth forms; sitekey is "" when CAPTCHA is off. */
export async function fetchCaptchaConfig() {
  return apiFetch<{ provider: "turnstile" | null; sitekey: string }>("/api/auth/captcha-config", {
    auth: false,
  });
}

export async function loginRequest(
  email: string,
  password: string,
  remember = true,
  turnstileToken = "",
) {
  await ensureApiAwake({ attempts: 10, timeoutMs: 15_000 }).catch(() => {});
  return apiFetch<LoginResult>("/api/auth/login", {
    method: "POST",
    auth: false,
    body: { email, password, remember, turnstileToken },
    timeoutMs: 120_000,
    retries: 3,
  });
}

/** Login returns a session, or { needsCode, challenge } when a login code was emailed. */
export type LoginResult = AuthSession | { needsCode: true; email: string; challenge: string };

/** The 6-digit login code (anti-bot) → session. */
export async function loginVerifyRequest(challenge: string, code: string) {
  return apiFetch<AuthSession>("/api/auth/login/verify", {
    method: "POST",
    auth: false,
    body: { challenge, code },
    timeoutMs: 60_000,
  });
}

/** A new login code for the same attempt (the server allows one every 60 seconds). */
export async function loginResendRequest(challenge: string) {
  return apiFetch<{ ok: boolean }>("/api/auth/login/resend", {
    method: "POST",
    auth: false,
    body: { challenge },
  });
}

/** Register returns a session, or { needsCode } when email-code verification is required. */
export type RegisterResult = AuthSession | { needsCode: true; email: string };

export async function registerRequest(
  name: string,
  email: string,
  password: string,
  turnstileToken = "",
) {
  await ensureApiAwake({ attempts: 10, timeoutMs: 15_000 }).catch(() => {});
  return apiFetch<RegisterResult>("/api/auth/register", {
    method: "POST",
    auth: false,
    body: { name, email, password, affiliate: getAffiliateCode(), turnstileToken },
    timeoutMs: 120_000,
    retries: 3,
  });
}

/** Confirm the 6-digit sign-up code and receive a session. */
export async function verifyCodeRequest(email: string, code: string) {
  return apiFetch<AuthSession>("/api/auth/verify-code", {
    method: "POST",
    auth: false,
    body: { email, code },
    timeoutMs: 60_000,
    retries: 1,
  });
}

export async function resendCodeRequest(email: string) {
  return apiFetch<{ ok: boolean }>("/api/auth/resend-code", {
    method: "POST",
    auth: false,
    body: { email },
  });
}

export async function fetchMe() {
  return apiFetch<{ user: AuthUser; usage: UsageSummary }>("/api/auth/me");
}

export async function logoutRequest() {
  try {
    await apiFetch<{ ok: boolean }>("/api/auth/logout", { method: "POST" });
  } catch {
    /* still clear local session */
  } finally {
    setAuthToken(null);
  }
}

/** Carries the Whop affiliate code through OAuth so it is saved on the new account. */
function oauthAffiliateQuery() {
  const code = getAffiliateCode();
  return code ? `?a=${encodeURIComponent(code)}` : "";
}

export function googleAuthUrl() {
  return `${getApiBaseUrl()}/api/auth/google${oauthAffiliateQuery()}`;
}

export function githubAuthUrl() {
  return `${getApiBaseUrl()}/api/auth/github${oauthAffiliateQuery()}`;
}

export type AffiliateInfo = {
  username: string;
  link: string;
  commission: string;
  whopUrl: string;
  whopName?: string;
};

export async function fetchAffiliate() {
  return apiFetch<AffiliateInfo>("/api/affiliate");
}

/** Validates the Whop username with Whop and saves it; empty string removes it. */
export async function saveAffiliateUsername(username: string) {
  return apiFetch<AffiliateInfo>("/api/affiliate", { method: "PUT", body: { username } });
}

export type CloneJobResponse = {
  id: string;
  url: string;
  hostname?: string;
  status: string;
  logs?: string[];
  outDir?: string;
  startedAt?: string;
  pages?: number | null;
  apiRoutes?: number | null;
  assets?: number | null;
  maxPages?: number;
  depth?: number;
  ignoreRobots?: boolean;
  fullSite?: boolean;
  /** status "needs_helper": the site blocks automated browsers; capture it with the Clonyfy Helper. */
  helper?: {
    vendor: string;
    url: string;
    token: string;
    expiresAt: number;
    /** The clone's page budget: the helper follows links up to it. */
    maxPages?: number;
    depth?: number;
  } | null;
};

export type OutputItem = {
  id?: string;
  name?: string;
  dir: string;
  targetOrigin?: string;
  capturedAt?: string;
  /** When the clone started and finished (capture details: Started / Elapsed). */
  startedAt?: string | null;
  completedAt?: string | null;
  status?: string;
  pages?: number;
  assets?: number;
  apiRoutes?: number;
  label?: string | null;
};

export async function startClone(input: {
  url: string;
  maxPages: number;
  depth: number;
  ignoreRobots?: boolean;
  /** Scale plan: crawl all discoverable same-origin pages (server applies full-site budget). */
  fullSite?: boolean;
  /** Clone exactly these pages of the site (picked from discoverPages), nothing else. */
  pages?: string[];
}) {
  await ensureApiAwake({ attempts: 8, timeoutMs: 12_000 }).catch(() => {});
  const job = await apiFetch<CloneJobResponse>("/api/clone", {
    method: "POST",
    body: {
      url: input.url,
      maxPages: input.maxPages,
      depth: input.depth,
      ignoreRobots: !!input.ignoreRobots,
      ...(input.fullSite ? { fullSite: true } : {}),
      ...(input.pages?.length ? { pages: input.pages } : {}),
    },
    timeoutMs: 120_000,
    retries: 2,
  });
  track("clone_started", { source: "clonyfy_app" }, false);
  return job;
}

export type DiscoveredPage = { url: string; source: "start" | "link" | "sitemap" };

/** The site's pages (start page links first, then the sitemap) for the page picker. */
export async function discoverPages(url: string) {
  await ensureApiAwake({ attempts: 4, timeoutMs: 12_000 }).catch(() => {});
  return apiFetch<{ url: string; pages: DiscoveredPage[]; total: number }>("/api/clone/discover", {
    method: "POST",
    body: { url },
    timeoutMs: 60_000,
  });
}

/** Remember that the Clonyfy Helper is installed, so the install card never shows again. */
export async function markHelperInstalled() {
  return apiFetch<{ ok: boolean; helperInstalled: boolean }>("/api/helper/installed", {
    method: "POST",
  });
}

export async function stopClone(id: string) {
  return apiFetch<{ ok: boolean }>("/api/clone/cancel", { method: "POST", body: { id } });
}

export async function fetchJobStatus(id: string, logsFrom = 0) {
  return apiFetch<CloneJobResponse>(
    `/api/status?id=${encodeURIComponent(id)}&logsFrom=${logsFrom}`,
    { timeoutMs: 30_000 },
  );
}

export async function fetchOutputs(limit = 50) {
  return apiFetch<OutputItem[]>(`/api/outputs?limit=${limit}`);
}

export async function fetchDashboard() {
  return apiFetch<{
    user: AuthUser;
    usage: UsageSummary;
    recentClones: Array<{
      id: string;
      url: string;
      status: string;
      pages?: number;
      startedAt?: string;
    }>;
  }>("/api/user/dashboard");
}

export async function updateProfile(body: { name?: string; password?: string }) {
  return apiFetch<{ ok: boolean }>("/api/user/profile", { method: "PUT", body });
}

export async function fetchPlans() {
  return apiFetch<{
    plans: Record<string, { monthly: number; annual: number }>;
    limits: Record<string, PlanLimits>;
    labels: Record<string, string>;
  }>("/api/payments/plans", { auth: false });
}

export async function fetchBillingHistory() {
  return apiFetch<{ payments: Array<Record<string, unknown>> }>("/api/user/billing");
}

/**
 * Starts a Whop checkout. `returnPath` (an in-app path such as the user's clone in the
 * onboarding) is where Whop sends the buyer back to after paying.
 */
export async function startWhopCheckout(
  plan: string,
  interval: "monthly" | "annual" = "monthly",
  returnPath?: string,
  extra: { addon?: boolean; offer?: "downsell" | undefined } = {},
) {
  return apiFetch<{ url: string; checkoutId?: string; promoCode?: string }>(
    "/api/payments/whop/checkout",
    {
      method: "POST",
      body: {
        plan,
        interval,
        affiliate: getAffiliateCode(),
        ...(returnPath ? { returnPath } : {}),
        ...(extra.addon ? { addon: true } : {}),
        ...(extra.offer ? { offer: extra.offer } : {}),
      },
    },
  );
}

export async function syncWhopCheckout() {
  return apiFetch<{ ok: boolean; user?: AuthUser }>("/api/payments/whop/sync", { method: "POST" });
}

/** One-time "Extra Website Clones" add-on: +15 clones for $20 (instant access). */
export async function startWhopAddon() {
  return apiFetch<{ url: string; checkoutId?: string }>("/api/payments/whop/addon", {
    method: "POST",
    body: { affiliate: getAffiliateCode() },
  });
}

/** Exit-intent downsell: Growth, first year 50% off then renews at the standard annual price. */
export async function startWhopDownsell(returnPath?: string) {
  return apiFetch<{ url: string; checkoutId?: string }>("/api/payments/whop/downsell", {
    method: "POST",
    body: { affiliate: getAffiliateCode(), ...(returnPath ? { returnPath } : {}) },
  });
}

export async function openBillingPortal() {
  return apiFetch<{ url: string }>("/api/payments/whop/portal", { method: "POST" });
}

export async function cancelSubscription() {
  return apiFetch<{ ok: boolean; redirectUrl?: string }>("/api/user/cancel-subscription", {
    method: "POST",
  });
}

export async function previewClone(outDir: string) {
  return apiFetch<{ ok: boolean; url: string; hosted?: boolean }>("/api/preview", {
    method: "POST",
    body: { outDir },
  });
}

export function pagePreviewUrl(outDir: string, route = "/", mode?: "editor") {
  const token = getAuthToken();
  const params = new URLSearchParams({
    outDir,
    route,
  });
  if (mode) params.set("mode", mode);
  if (token) params.set("access_token", token);
  return `${getApiBaseUrl()}/api/page?${params.toString()}`;
}

/**
 * Interactive clone preview: the saved clone with the original site's scripts running,
 * served from an isolated origin under a clone-scoped token. `scripts` is false when no
 * isolated origin is available (scripts then stay disabled for safety).
 */
export async function fetchInteractivePreviewUrl(outDir: string, route = "/") {
  return apiFetch<{ url: string; scripts: boolean }>("/api/preview-url", {
    method: "POST",
    body: { outDir, route },
  });
}

/** Live JS preview — auth-gated redirect to the clone's real targetOrigin (embedded as-is). */
export function pageLivePreviewUrl(outDir: string, route = "/") {
  const token = getAuthToken();
  const params = new URLSearchParams({
    outDir,
    route,
  });
  if (token) params.set("access_token", token);
  return `${getApiBaseUrl()}/api/live-page?${params.toString()}`;
}

export async function fetchClonePages(outDir: string) {
  return apiFetch<string[]>(`/api/pages?outDir=${encodeURIComponent(outDir)}`);
}

export async function fetchPageHtml(outDir: string, route = "/", mode?: "editor") {
  await ensureApiAwake({ attempts: 4, timeoutMs: 12_000 }).catch(() => {});
  const token = getAuthToken();
  const params = new URLSearchParams({ outDir, route });
  if (mode) params.set("mode", mode);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90_000);
  try {
    const res = await fetch(`${getApiBaseUrl()}/api/page?${params.toString()}`, {
      headers: token ? { "X-Auth-Token": token } : {},
      signal: controller.signal,
      credentials: "omit",
      cache: "no-store",
    });
    const text = await res.text();
    if (!res.ok) {
      let message = `HTTP ${res.status}`;
      try {
        const data = JSON.parse(text) as { error?: string };
        if (data.error) message = data.error;
      } catch {
        if (text) message = text.slice(0, 200);
      }
      throw new ApiError(message, res.status);
    }
    return text;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new ApiError("Loading the page timed out. Try again in a moment.", 504);
    }
    if (isTransientNetworkError(err)) {
      throw new ApiError("Could not reach the server to load this page.", 503, {
        cause: String(err),
      });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function savePage(outDir: string, route: string, html: string) {
  return apiFetch<{ ok: boolean; usage?: { kind: string; used: number; limit: number | null } }>(
    "/api/save-page",
    {
      method: "POST",
      body: { outDir, route, html },
      timeoutMs: 120_000,
    },
  );
}

export type ThemeModel = {
  id: string;
  name: string;
  group: string;
  colors: {
    bg: string;
    surface: string;
    surface2: string;
    inverse: string;
    text: string;
    muted: string;
    border: string;
    accent: string;
    accent2: string;
    onAccent: string;
  };
  fonts: { heading: string; body: string };
};

export type ThemeEngine = {
  models: ThemeModel[];
  apply: (doc: Document, id: string | null) => { elements: number; tokens: number } | null;
};

declare global {
  interface Window {
    ClonyfyTheme?: ThemeEngine;
  }
}

let themeEnginePromise: Promise<ThemeEngine> | null = null;

/** Loads the backend theme engine once (same code that runs inside exported pages). */
export function loadThemeEngine(): Promise<ThemeEngine> {
  if (typeof window === "undefined") return Promise.reject(new Error("No window"));
  if (window.ClonyfyTheme) return Promise.resolve(window.ClonyfyTheme);
  if (themeEnginePromise) return themeEnginePromise;
  themeEnginePromise = new Promise<ThemeEngine>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = `${getApiBaseUrl()}/api/theme-engine.js`;
    script.async = true;
    script.onload = () => {
      if (window.ClonyfyTheme) resolve(window.ClonyfyTheme);
      else reject(new Error("Theme engine did not initialize"));
    };
    script.onerror = () => reject(new Error("Could not load theme engine"));
    document.head.appendChild(script);
  }).catch((err) => {
    themeEnginePromise = null;
    throw err;
  });
  return themeEnginePromise;
}

export async function fetchCloneTheme(outDir: string) {
  return apiFetch<{ themeId: string | null }>(
    `/api/clone-theme?outDir=${encodeURIComponent(outDir)}`,
  );
}

export async function setCloneTheme(outDir: string, themeId: string | null) {
  return apiFetch<{ ok: boolean; themeId: string | null; pages: number }>("/api/clone-theme", {
    method: "POST",
    body: { outDir, themeId },
    timeoutMs: 180_000,
  });
}

export async function importAsset(outDir: string, dataUrl: string, filename?: string) {
  return apiFetch<{
    ok: boolean;
    path: string;
    previewUrl?: string;
    mimeType?: string;
    size?: number;
  }>("/api/import-asset", {
    method: "POST",
    body: { outDir, dataUrl, filename },
    timeoutMs: 120_000,
  });
}

export async function consumeUsage(kind: "edit" | "save" | "share", outDir?: string) {
  return apiFetch<{ ok: boolean; usage?: { kind: string; used: number; limit: number | null } }>(
    "/api/usage/consume",
    {
      method: "POST",
      body: { kind, outDir },
    },
  );
}

export function downloadFigmaSvgUrl(outDir: string, route = "/") {
  const params = new URLSearchParams({ outDir, route });
  return `${getApiBaseUrl()}/api/download-figma?${params.toString()}`;
}

export function downloadFigmaZipUrl(outDir: string) {
  const params = new URLSearchParams({ outDir });
  return `${getApiBaseUrl()}/api/download-figma-zip?${params.toString()}`;
}

async function downloadAuthedBlob(
  url: string,
  fallbackName: string,
  options?: { timeoutMs?: number },
): Promise<{ blob: Blob; filename: string; skipped?: number; truncated?: number; pages?: number }> {
  const timeoutMs = options?.timeoutMs ?? 120_000;
  await ensureApiAwake({ attempts: 4, timeoutMs: 12_000 }).catch(() => {});
  const token = getAuthToken();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: token ? { "X-Auth-Token": token } : {},
      signal: controller.signal,
      credentials: "omit",
      cache: "no-store",
    });
    const contentType = String(res.headers.get("content-type") || "");
    if (contentType.includes("application/json")) {
      const data = (await res.json()) as { error?: string };
      if (res.status === 401) setAuthToken(null);
      throw new ApiError(
        res.status === 401
          ? "Session expired — sign in again."
          : data.error || `HTTP ${res.status}`,
        res.status,
        data,
      );
    }
    if (!res.ok) {
      if (res.status === 401) setAuthToken(null);
      const text = await res.text().catch(() => "");
      let message = `HTTP ${res.status}`;
      try {
        const parsed = text ? (JSON.parse(text) as { error?: string }) : null;
        if (parsed?.error) message = parsed.error;
      } catch {
        if (
          /timed out|timeout|gateway|502|503|504/i.test(text) ||
          res.status === 502 ||
          res.status === 503 ||
          res.status === 504
        ) {
          message = "Figma export timed out. Try Export for Figma Desktop, or retry once.";
        }
      }
      if (res.status === 401) message = "Session expired — sign in again.";
      throw new ApiError(message, res.status);
    }
    const disposition = res.headers.get("content-disposition") || "";
    const match = disposition.match(/filename="?([^"]+)"?/i);
    const skipped = Number(res.headers.get("X-Clonyfy-Figma-Skipped") || 0);
    const truncated = Number(res.headers.get("X-Clonyfy-Figma-Truncated") || 0);
    const pages = Number(res.headers.get("X-Clonyfy-Figma-Pages") || 0);
    return {
      blob: await res.blob(),
      filename: match?.[1] || fallbackName,
      ...(skipped ? { skipped } : {}),
      ...(truncated ? { truncated } : {}),
      ...(pages ? { pages } : {}),
    };
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new ApiError(
        "Figma export took too long. Try Export for Figma Desktop, or a smaller page.",
        504,
      );
    }
    if (isTransientNetworkError(err)) {
      throw new ApiError(
        "Could not reach the server for Figma export. Try again in a moment.",
        503,
        { cause: String(err) },
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function downloadFigmaSvgBlob(outDir: string, route = "/") {
  return downloadAuthedBlob(downloadFigmaSvgUrl(outDir, route), "page.svg", { timeoutMs: 130_000 });
}

export async function downloadFigmaZipBlob(outDir: string) {
  return downloadAuthedBlob(downloadFigmaZipUrl(outDir), "clone-figma.zip", { timeoutMs: 240_000 });
}

export type FigmaScene = {
  kind?: string;
  version?: number;
  name?: string;
  route?: string;
  page?: Record<string, unknown>;
  nodes?: unknown[];
  [key: string]: unknown;
};

export type PublicConfig = {
  figma_community_plugin_url?: string;
  google_oauth_enabled?: boolean;
  github_oauth_enabled?: boolean;
  affiliate_commission?: string;
  email_enabled?: boolean;
  mixpanel_token?: string;
  /** The hard paywall's exit offer (Growth, 50% off the first year) can be bought. */
  downsell_enabled?: boolean;
  addon_bundle_enabled?: boolean;
};

export async function fetchPublicConfig() {
  return apiFetch<PublicConfig>("/api/public-config", { auth: false });
}

let publicConfigPromise: Promise<PublicConfig> | null = null;
/** The public config, fetched once per page load (never rejects). */
export function getPublicConfig(): Promise<PublicConfig> {
  if (!publicConfigPromise) {
    publicConfigPromise = fetchPublicConfig().catch(() => {
      publicConfigPromise = null; // retry on the next call
      return {} as PublicConfig;
    });
  }
  return publicConfigPromise;
}

/** Resolve Scene Graph for Figma Desktop plugin (clipboard import). */
export async function fetchFigmaScene(
  outDir: string,
  route = "/",
): Promise<{
  scene: FigmaScene;
  warning?: string;
}> {
  await ensureApiAwake({ attempts: 4, timeoutMs: 12_000 }).catch(() => {});
  const token = getAuthToken();
  const params = new URLSearchParams({ outDir, route });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 130_000);
  try {
    const res = await fetch(`${getApiBaseUrl()}/api/figma/scene?${params.toString()}`, {
      headers: token ? { "X-Auth-Token": token } : {},
      signal: controller.signal,
      credentials: "omit",
      cache: "no-store",
    });
    const contentType = String(res.headers.get("content-type") || "");
    const data = (contentType.includes("application/json") ? await res.json() : null) as {
      error?: string;
      ok?: boolean;
      scene?: FigmaScene;
      warning?: string;
      kind?: string;
      downloadUrl?: string;
      mode?: string;
      parts?: Array<{ url: string; index: number }>;
    } | null;
    if (!res.ok || !data || data.error) {
      if (res.status === 401) setAuthToken(null);
      throw new ApiError(
        res.status === 401
          ? "Session expired — sign in again."
          : data?.error ||
              (res.status === 502 || res.status === 503 || res.status === 504
                ? "Figma Desktop export timed out. Try again."
                : `HTTP ${res.status}`),
        res.status,
        data,
      );
    }
    if (data.scene)
      return { scene: data.scene, ...(data.warning ? { warning: data.warning } : {}) };

    // Large scenes are delivered via signed Storage (same pattern as ZIP exports).
    if (data.kind === "figma-scene-ref" || data.downloadUrl || data.mode === "parts") {
      let text = "";
      if (data.mode === "parts" && Array.isArray(data.parts)) {
        const ordered = data.parts.slice().sort((a, b) => (a.index || 0) - (b.index || 0));
        const chunks: string[] = [];
        for (const part of ordered) {
          const partRes = await fetch(part.url);
          if (!partRes.ok)
            throw new ApiError(`Could not download scene part ${part.index + 1}`, partRes.status);
          chunks.push(await partRes.text());
        }
        text = chunks.join("");
      } else if (data.downloadUrl) {
        const fileRes = await fetch(data.downloadUrl);
        if (!fileRes.ok) throw new ApiError("Could not download Figma scene", fileRes.status);
        text = await fileRes.text();
      } else {
        throw new ApiError("Figma scene reference was incomplete", 500, data);
      }
      const parsed = JSON.parse(text) as { scene?: FigmaScene; ok?: boolean; warning?: string };
      if (!parsed.scene) throw new ApiError("Downloaded Figma scene was empty", 500, parsed);
      return {
        scene: parsed.scene,
        ...(parsed.warning || data.warning ? { warning: parsed.warning || data.warning } : {}),
      };
    }

    throw new ApiError("Figma scene export did not return a scene", 500, data);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new ApiError(
        "Figma Desktop scene took too long. Try Download SVG for Figma Web, or retry once.",
        504,
      );
    }
    if (isTransientNetworkError(err)) {
      throw new ApiError(
        "Could not reach the server for Figma Desktop export. Try again in a moment.",
        503,
        { cause: String(err) },
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Clipboard soft limit — browsers / OS often fail silently above ~1–2MB. */
const FIGMA_CLIPBOARD_SOFT_MAX = 20_000_000;

export async function copyFigmaSceneToClipboard(scene: FigmaScene): Promise<{
  bytes: number;
  usedClipboard: boolean;
}> {
  const payload: FigmaScene = {
    ...scene,
    kind: "clonyfy-figma-scene",
    version: 1,
  };
  const text = JSON.stringify(payload);
  if (text.length > FIGMA_CLIPBOARD_SOFT_MAX) {
    throw new Error("SCENE_TOO_LARGE_FOR_CLIPBOARD");
  }
  if (!navigator.clipboard?.writeText) {
    throw new Error("CLIPBOARD_UNAVAILABLE");
  }
  await navigator.clipboard.writeText(text);
  return { bytes: text.length, usedClipboard: true };
}

export async function fetchGitHubBranches(token: string, repo: string) {
  return apiFetch<{ ok: boolean; branches: string[] }>("/api/github/branches", {
    method: "POST",
    body: { token, repo },
  });
}

export function triggerBrowserDownload(blob: Blob, filename: string) {
  const href = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = href;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(href), 1500);
}

export async function createShareLink(outDir: string, route = "/") {
  return apiFetch<{ shareId: string; url: string }>("/api/share/create", {
    method: "POST",
    body: { outDir, route },
  });
}

export async function deleteOutput(outDir: string) {
  return apiFetch<{ ok: boolean }>("/api/output", {
    method: "DELETE",
    body: { outDir },
  });
}

export function downloadZipUrl(outDir: string) {
  const params = new URLSearchParams({ outDir });
  return `${getApiBaseUrl()}/api/download-zip?${params.toString()}`;
}

export function downloadZipJobUrl(jobId: string) {
  const params = new URLSearchParams({ jobId });
  return `${getApiBaseUrl()}/api/download-zip?${params.toString()}`;
}

export type ZipExportProgress = {
  progress: number;
  stage: string;
  status?: string;
};

async function fetchZipBlobFromResponse(res: Response): Promise<Blob> {
  const contentType = String(res.headers.get("content-type") || "");
  if (contentType.includes("application/json")) {
    const data = (await res.json()) as {
      error?: string;
      downloadUrl?: string;
      mode?: string;
      parts?: Array<{ url: string; index: number }>;
    };
    if (!res.ok || data.error)
      throw new ApiError(data.error || `HTTP ${res.status}`, res.status, data);
    if (data.mode === "parts" && Array.isArray(data.parts)) {
      const ordered = data.parts.slice().sort((a, b) => (a.index || 0) - (b.index || 0));
      const chunks: ArrayBuffer[] = [];
      for (const part of ordered) {
        const partRes = await fetch(part.url);
        if (!partRes.ok)
          throw new ApiError(`Could not download part ${part.index + 1}`, partRes.status);
        chunks.push(await partRes.arrayBuffer());
      }
      return new Blob(chunks, { type: "application/zip" });
    }
    if (data.downloadUrl) {
      const zipRes = await fetch(data.downloadUrl);
      if (!zipRes.ok) throw new ApiError("Could not download export", zipRes.status);
      return zipRes.blob();
    }
    throw new ApiError("Export did not return a download URL", 500, data);
  }
  if (!res.ok) throw new ApiError(`HTTP ${res.status}`, res.status);
  return res.blob();
}

export async function forgotPasswordRequest(email: string) {
  return apiFetch<{ ok: boolean }>("/api/auth/forgot-password", {
    method: "POST",
    auth: false,
    body: { email },
  });
}

export async function resetPasswordRequest(token: string, password: string) {
  return apiFetch<{ ok: boolean }>("/api/auth/reset-password", {
    method: "POST",
    auth: false,
    body: { token, password },
  });
}

export async function connectGitHub(token: string) {
  return apiFetch<{
    ok: boolean;
    user: { login: string; name: string; avatarUrl?: string };
    repos: Array<{
      fullName: string;
      defaultBranch: string;
      private: boolean;
      htmlUrl: string;
      pushedAt?: string;
    }>;
  }>("/api/github/connect", {
    method: "POST",
    body: { token },
  });
}

export async function getMixpanelConnection() {
  return apiFetch<{ connected: boolean }>("/api/integrations/mixpanel");
}

export async function connectMixpanel(projectToken: string) {
  return apiFetch<{ ok: boolean; connected: boolean }>("/api/integrations/mixpanel", {
    method: "PUT",
    body: { projectToken },
  });
}

export async function disconnectMixpanel() {
  return apiFetch<{ ok: boolean; connected: boolean }>("/api/integrations/mixpanel", {
    method: "DELETE",
  });
}

export async function pushToGitHub(input: {
  outDir: string;
  token: string;
  repo: string;
  branch?: string;
  commitMessage?: string;
  createRepo?: boolean;
}) {
  await ensureApiAwake({ attempts: 4, timeoutMs: 12_000 }).catch(() => {});
  return apiFetch<{
    ok: boolean;
    url?: string;
    commitUrl?: string;
    repoUrl?: string;
    createdRepo?: boolean;
    files?: number;
    commits?: number;
    lfsFiles?: number;
  }>("/api/github/push", {
    method: "POST",
    body: input,
    // Large clones upload many blobs in batches; allow up to 10 minutes.
    timeoutMs: 600_000,
  });
}

/**
 * Start async ZIP export, poll real backend progress (0–100), then download.
 * Hosted builds skip Next.js regen so packing finishes sooner for large clones.
 */
export async function downloadZipBlob(
  outDir: string,
  onProgress?: (info: ZipExportProgress) => void,
): Promise<Blob> {
  await ensureApiAwake({ attempts: 4, timeoutMs: 12_000 }).catch(() => {});
  onProgress?.({ progress: 2, stage: "Starting export…", status: "running" });

  const start = await apiFetch<{
    id: string;
    status: string;
    progress: number;
    stage: string;
  }>("/api/export-zip", {
    method: "POST",
    body: { outDir, async: true },
    timeoutMs: 60_000,
  });

  const jobId = start.id;
  onProgress?.({
    progress: Math.max(3, Number(start.progress) || 3),
    stage: start.stage || "Preparing…",
    status: start.status,
  });

  const startedAt = Date.now();
  const maxWaitMs = 20 * 60 * 1000;
  while (Date.now() - startedAt < maxWaitMs) {
    await sleep(900);
    const status = await apiFetch<{
      id: string;
      status: string;
      progress: number;
      stage: string;
      error?: string | null;
      ready?: boolean;
      zipName?: string | null;
    }>(`/api/export-zip/status?id=${encodeURIComponent(jobId)}`, {
      timeoutMs: 30_000,
      skipWake: true,
    });

    onProgress?.({
      progress: Math.max(1, Math.min(99, Number(status.progress) || 1)),
      stage: status.stage || "Working…",
      status: status.status,
    });

    if (status.status === "error") {
      throw new ApiError(status.error || "ZIP export failed", 500, status);
    }
    if (status.status === "done" || status.ready) {
      onProgress?.({ progress: 99, stage: "Downloading ZIP…", status: "done" });
      const token = getAuthToken();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 600_000);
      try {
        const res = await fetch(downloadZipJobUrl(jobId), {
          headers: token ? { "X-Auth-Token": token } : {},
          signal: controller.signal,
          credentials: "omit",
          cache: "no-store",
        });
        if (res.status === 401) setAuthToken(null);
        const blob = await fetchZipBlobFromResponse(res);
        onProgress?.({ progress: 100, stage: "Complete", status: "done" });
        return blob;
      } catch (err) {
        if (err instanceof ApiError) throw err;
        if (err instanceof DOMException && err.name === "AbortError") {
          throw new ApiError("ZIP download timed out. Try again.", 504);
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
  }
  throw new ApiError("ZIP export took too long. Try again, or export fewer pages.", 504);
}
