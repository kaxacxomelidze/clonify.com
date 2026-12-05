// Whop payments: checkout creation, membership management and webhook verification.
// API reference: https://docs.whop.com/api-reference (v1, bearer auth).
import { createHmac, timingSafeEqual } from 'crypto';

const WHOP_API_BASE = (process.env.WHOP_API_BASE || 'https://api.whop.com/api/v1').replace(/\/+$/, '');
const WEBHOOK_TOLERANCE_SECONDS = 5 * 60;

// The top tier is sold as "Pro" (internal key "unlimited"). WHOP_PLAN_PRO_* is preferred;
// the older WHOP_PLAN_SCALE_* names keep working.
const PLAN_ENV = {
  starter: { monthly: ['WHOP_PLAN_STARTER_MONTHLY'], annual: ['WHOP_PLAN_STARTER_ANNUAL'] },
  growth: { monthly: ['WHOP_PLAN_GROWTH_MONTHLY'], annual: ['WHOP_PLAN_GROWTH_ANNUAL'] },
  unlimited: {
    monthly: ['WHOP_PLAN_PRO_MONTHLY', 'WHOP_PLAN_SCALE_MONTHLY'],
    annual: ['WHOP_PLAN_PRO_ANNUAL', 'WHOP_PLAN_SCALE_ANNUAL'],
  },
};
function envFirst(names) {
  for (const name of names || []) {
    const v = String(process.env[name] || '').trim();
    if (v) return v;
  }
  return '';
}

// ── Payload normalizers: Whop's API versions name the same fields differently ──
/** The Whop plan/variant id a payment or membership is for. */
export function whopPlanIdOf(o) {
  return String(o?.plan?.id || o?.variant?.id || o?.variant_id || o?.plan_id || '').trim();
}
/** The membership a payment belongs to. */
export function whopMembershipIdOf(o) {
  return String(o?.membership?.id || o?.membership_id || '').trim() || null;
}
/** Buyer email on a payment or membership. */
export function whopEmailOf(o) {
  return String(o?.user?.email || o?.member?.email || o?.customer_email || o?.email || '').trim().toLowerCase() || null;
}
/** Whop user id on a membership. */
export function whopUserIdOf(m) {
  return String(m?.user?.id || m?.user_id || '').trim() || null;
}
/** When the current paid period ends (a valid Date), or null. */
export function whopPeriodEndOf(m) {
  const raw = m?.renewal_period_end || m?.current_period_end || m?.expires_at || null;
  if (!raw) return null;
  const d = new Date(typeof raw === 'number' && raw < 1e12 ? raw * 1000 : raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** One-time "Extra Website Clones" add-on: +15 clones for $20, granted on payment.succeeded. */
export const ADDON_CLONE_CREDITS = 15;

/** Whop plan id (plan_…) for the +15-clones checkout add-on, or '' when not configured. */
export function whopAddonPlanId() {
  return String(process.env.WHOP_PLAN_ADDON_CLONES15 || '').trim();
}

/**
 * Whop plan id for the exit-intent downsell (Growth, first year 50% off then renews at the
 * standard annual price). Grants the Growth plan on an annual interval. '' when not configured.
 */
export function whopDownsellPlanId() {
  return String(process.env.WHOP_PLAN_GROWTH_DOWNSELL || '').trim();
}

export function whopApiKey() {
  return String(process.env.WHOP_API_KEY || '').trim();
}

export function whopWebhookSecret() {
  return String(process.env.WHOP_WEBHOOK_SECRET || '').trim();
}

/** Whop plan id (plan_xxx) for one of our plans + billing interval, or '' when not configured. */
export function whopPlanId(plan, interval = 'monthly') {
  return envFirst(PLAN_ENV[plan]?.[interval === 'annual' ? 'annual' : 'monthly']);
}

/**
 * The same plan with the +15 clones add-on bundled into the first payment: a Whop renewal
 * plan whose initial_price ($20) is charged on top of the first renewal_price, then it renews
 * at the plain price. Env: WHOP_PLAN_<PLAN>_<MONTHLY|ANNUAL>_ADDON. '' when not configured.
 */
export function whopAddonBundlePlanId(plan, interval = 'monthly') {
  const names = PLAN_ENV[plan]?.[interval === 'annual' ? 'annual' : 'monthly'] || [];
  return envFirst(names.map((name) => `${name}_ADDON`));
}

/** Whop promo code for the exit offer (50% off Growth yearly, first billing cycle only). */
export function whopDownsellPromoCode() {
  return String(process.env.WHOP_DOWNSELL_PROMO || '').trim();
}

/**
 * Retired plan ids that existing memberships may still renew on, as
 * "plan_x:starter,plan_y:growth:annual" (interval defaults to monthly).
 */
function legacyWhopPlans() {
  return String(process.env.WHOP_LEGACY_PLANS || '')
    .split(',')
    .map((entry) => entry.trim().split(':'))
    .filter(([id, plan]) => id && PLAN_ENV[plan]);
}

/** Reverse lookup: which of our plans/intervals a Whop plan id belongs to. */
export function planFromWhopPlanId(whopPlan) {
  const id = String(whopPlan || '').trim();
  if (!id) return null;
  // The exit-intent downsell is a Growth annual plan priced for a first-year discount.
  if (id && id === whopDownsellPlanId()) return { plan: 'growth', interval: 'annual' };
  for (const [plan, intervals] of Object.entries(PLAN_ENV)) {
    for (const [interval, envNames] of Object.entries(intervals)) {
      if (envNames.some((name) => String(process.env[name] || '').trim() === id)) return { plan, interval };
      if (envNames.some((name) => String(process.env[`${name}_ADDON`] || '').trim() === id)) return { plan, interval, addon: true };
    }
  }
  for (const [legacyId, plan, interval] of legacyWhopPlans()) {
    if (legacyId === id) return { plan, interval: interval === 'annual' ? 'annual' : 'monthly' };
  }
  return null;
}

/** Human-readable reason Whop checkout can't run, or '' when it can. */
export function whopUnavailableReason(plan = null, interval = 'monthly') {
  if (!whopApiKey()) return 'Whop is not configured (WHOP_API_KEY missing).';
  if (plan && !whopPlanId(plan, interval)) return `No Whop plan is set up for ${plan} (${interval}).`;
  return '';
}

export function whopConfigured() {
  return !!whopApiKey() && Object.keys(PLAN_ENV).some((p) => whopPlanId(p, 'monthly') || whopPlanId(p, 'annual'));
}

async function whopRequest(method, path, body) {
  const key = whopApiKey();
  if (!key) throw new Error('Whop is not configured');
  const res = await fetch(`${WHOP_API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      // Optional pin of the API version the key was created with (see docs/whop-setup.md).
      ...(process.env.WHOP_API_VERSION_DATE ? { 'Api-Version-Date': String(process.env.WHOP_API_VERSION_DATE).trim() } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || text.slice(0, 200) || res.statusText;
    const err = new Error(`Whop API ${res.status}: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function absoluteWhopUrl(url) {
  if (!url) return '';
  return /^https?:\/\//i.test(url) ? url : `https://whop.com${url.startsWith('/') ? '' : '/'}${url}`;
}

/** Attribution window for a Whop affiliate link (`?a=<username>`), matching Whop's cookie. */
export const WHOP_AFFILIATE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** A Whop username usable as `affiliate_code`, or '' when the value can't be one. */
export function cleanWhopAffiliateCode(value) {
  const code = String(value || '').trim().replace(/^@/, '');
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(code) ? code : '';
}

/**
 * Creates a hosted checkout for an existing Whop plan. Returns { id, url, affiliateCode }.
 * An affiliate code Whop doesn't recognise is dropped rather than blocking the purchase.
 */
export async function createWhopCheckout({ planId, metadata, redirectUrl, affiliateCode = '' }) {
  // Whop copies checkout metadata to the payment and its webhooks; values must be strings.
  metadata = Object.fromEntries(Object.entries(metadata || {}).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]));
  const body = {
    mode: 'payment',
    plan_id: planId,
    metadata,
    redirect_url: redirectUrl,
    // Instant methods only: bank transfers (ACH) take days to clear, and plans
    // are granted only once the money has arrived.
    payment_method_configuration: {
      enabled: ['card', 'apple_pay', 'google_pay'],
      disabled: [],
      include_platform_defaults: false,
    },
  };
  let data;
  if (affiliateCode) {
    try {
      data = await whopRequest('POST', '/checkout_configurations', { ...body, affiliate_code: affiliateCode });
    } catch (err) {
      if (!(err.status === 400 && /affiliate/i.test(err.message))) throw err;
      affiliateCode = '';
    }
  }
  data ??= await whopRequest('POST', '/checkout_configurations', body);
  const url = absoluteWhopUrl(data?.purchase_url);
  if (!url) throw new Error('Whop did not return a checkout URL');
  return { id: data.id, url, affiliateCode };
}

/** Public profile of a Whop user by username, or null when no such user exists. */
export async function lookupWhopUser(username) {
  const name = cleanWhopAffiliateCode(username);
  if (!name) return null;
  try {
    const u = await whopRequest('GET', `/users/${encodeURIComponent(name)}`);
    return u?.username ? { id: u.id, username: u.username, name: u.name || '' } : null;
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

export function retrieveWhopMembership(membershipId) {
  return whopRequest('GET', `/memberships/${encodeURIComponent(membershipId)}`);
}

/** Most recent memberships (newest first) — used to match a just-finished checkout. */
export async function listRecentWhopMemberships(limit = 50) {
  const data = await whopRequest('GET', `/memberships?first=${limit}&order=created_at&direction=desc`);
  return Array.isArray(data?.data) ? data.data : [];
}

let accountIdPromise = null;
/** The biz_ account this API key belongs to (list endpoints need it). */
export function whopAccountId() {
  if (process.env.WHOP_ACCOUNT_ID) return Promise.resolve(process.env.WHOP_ACCOUNT_ID);
  accountIdPromise ??= whopRequest('GET', '/accounts/me')
    .then((a) => a?.id)
    .catch((err) => { accountIdPromise = null; throw err; });
  return accountIdPromise;
}

/** Most recent payments (newest first), with their status and checkout id. */
export async function listRecentWhopPayments(limit = 50) {
  const accountId = await whopAccountId();
  const data = await whopRequest('GET', `/payments?account_id=${encodeURIComponent(accountId)}&first=${limit}`);
  return Array.isArray(data?.data) ? data.data : [];
}

export function retrieveWhopPayment(paymentId) {
  return whopRequest('GET', `/payments/${encodeURIComponent(paymentId)}`);
}

export function cancelWhopMembership(membershipId, mode = 'at_period_end') {
  return whopRequest('POST', `/memberships/${encodeURIComponent(membershipId)}/cancel`, {
    cancellation_mode: mode,
  });
}

export function whopManageUrl(membership) {
  return absoluteWhopUrl(membership?.manage_url) || 'https://whop.com/@me/settings/memberships/';
}

/**
 * Verifies a Whop webhook (Standard Webhooks: HMAC-SHA256 over
 * `${webhook-id}.${webhook-timestamp}.${rawBody}`, keyed with the `ws_…` secret as-is).
 * Returns the parsed event or throws.
 */
export function verifyWhopWebhook(rawBody, headers, secret = whopWebhookSecret(), nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!secret) throw new Error('Whop webhook secret not configured');
  const id = String(headers['webhook-id'] || '');
  const timestamp = String(headers['webhook-timestamp'] || '');
  const signatureHeader = String(headers['webhook-signature'] || '');
  if (!id || !timestamp || !signatureHeader) throw new Error('Missing webhook signature headers');
  const ts = parseInt(timestamp, 10);
  if (!Number.isFinite(ts) || Math.abs(nowSeconds - ts) > WEBHOOK_TOLERANCE_SECONDS) {
    throw new Error('Webhook timestamp outside tolerance');
  }
  const body = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody);
  const expected = createHmac('sha256', secret).update(`${id}.${timestamp}.${body}`).digest();
  // Header may hold several space-separated "v1,<base64>" signatures (secret rotation).
  const ok = signatureHeader.split(' ').some((part) => {
    const [version, sig] = part.split(',');
    if (version !== 'v1' || !sig) return false;
    const given = Buffer.from(sig, 'base64');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!ok) throw new Error('Invalid webhook signature');
  return { id, event: JSON.parse(body) };
}
