import { createServer } from 'http';
import { spawn } from 'child_process';
import { randomUUID, randomBytes, createHash, createHmac, timingSafeEqual } from 'crypto';
import { resolve, join, dirname, relative } from 'path';
import { fileURLToPath } from 'url';
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, mkdirSync, rmSync, createReadStream, createWriteStream, copyFileSync, openSync, closeSync, readSync } from 'fs';
import { request as httpsRequest } from 'https';
import { request as httpRequestPlain } from 'http';
import { lookup as dnsLookup, Resolver as DnsResolver } from 'dns/promises';
import { createRequire } from 'module';
import { tmpdir, totalmem } from 'os';
import 'dotenv/config';
import { runClone, regenerateCloneProject, backfillPageMedia, runHelperCapture, isSiblingHost, probeAliasHost, discoverPages } from './packages/cloner/dist/runClone.js';
import {
  getUserById, getUserByEmail, getAllUsers, getUsersPage, getClonesByUserIds, insertUser, updateUser, deleteUser,
  getUserByVerifyToken, getUserByResetToken,
  getUserByGoogleId, getUserByGithubId, getUserByStripeCustomerId, getUserByWhopMembershipId, insertOAuthUser,
  getSession, insertSession, deleteSession, deleteUserSessions, cleanExpiredSessions,
  insertClone, updateCloneLabel, updateCloneStatus, getClonesByUser, getAllClones, deleteCloneById, deleteUserClones, getCloneCountThisMonth,
  getAllPayments, getPaymentsByUser, getPaymentById, insertPayment, updatePayment, getPendingPaymentByUserPlan, getAdminStats,
  getPaymentByTxId, updatePaymentFields,
  getSettings, saveSettings,
  getSetting, setSetting,
  getUserBlockReason, getUserBlockReasons, setUserBlockReason,
  getShare, insertShare, insertUsageEvent, deleteUsageEvent, countUsageEventsSince,
  getAllPromoCodes, getPromoCode, insertPromoCode, incrementPromoUsed, deletePromoCode,
  getAllErrors, insertError, deleteError, clearErrors, pruneErrors,
  insertAudit, getAuditLog, getAuditCount, pruneAuditLog, pruneAbandonedWhopCheckouts, audit,
  insertAnnouncement, getAllAnnouncements,
  insertContactSubmission, getContactSubmissions,
  getCloneByOutDir, uploadCloneFile, downloadCloneFile, saveCloneTextFile, getCloneTextFile,
  createCloneFileSignedUrl, uploadExportZipForDownload, isStorageSizeLimitError,
} from './db.js';
import { gitAvailable, pushCloneWithGit } from './lib/gitPush.js';
import { htmlToFigmaSvg, htmlToFigmaScene, exportCloneToFigmaZip, routeToSvgFilename } from './lib/figmaExport.js';
import { svgToFigmaScene, slimFigmaSceneForTransport } from './lib/figmaSceneGraph.js';
import { buildVisibilityPatchHtml, buildScrollAnimationsPatchHtml, bakeStaticMediaVisibilityHtml, restoreUiLayerClasses, stripTrackingNoscript, localizeSvgSpriteRefs } from './lib/cloneServePatches.js';
import { buildPreviewNavigationScript, buildInteractionRuntimeScript, buildAnimationRuntimeScript, buildLiveBridgeScript } from './lib/clonePreviewRuntime.js';
import { getThemeModel, buildThemeEngineModule, stripThemeArtifacts, applyThemeScriptToHtml } from './lib/themeModels.js';
import { ensureLocalSchema, claimWebhookEvent, releaseWebhookEvent, purgeCloneArtifacts, insertTrackEvent, getFunnelCounts, getPool as getLocalPool } from './local-supabase-compat.js';
import { ensureAnalyticsSchema, handleAdminAnalytics, isBotUserAgent, withCountry } from './lib/analytics.js';
import {
  loadAdminSecurity, adminSecurityReady, adminTokenEpoch, twoFactorEnabled, isRevokedNonce, revokeNonce,
  bumpEpoch, verifyAdminCode, startTwoFactorSetup, confirmTwoFactorSetup, disableTwoFactor, recentAdminActivity,
  adminUsername, usernameMatches, setAdminUsername, setAdminSigningKey, newPowChallenge, verifyPow,
  issueLoginTicket, useLoginTicket, hasLoginTicket,
} from './lib/admin-security.js';
import {
  whopPlanId, planFromWhopPlanId, whopUnavailableReason, whopConfigured, createWhopCheckout,
  retrieveWhopMembership, cancelWhopMembership, whopManageUrl, verifyWhopWebhook,
  listRecentWhopPayments, retrieveWhopPayment, cleanWhopAffiliateCode, WHOP_AFFILIATE_WINDOW_MS, lookupWhopUser,
  whopAddonPlanId, whopDownsellPlanId, whopAddonBundlePlanId, whopDownsellPromoCode, ADDON_CLONE_CREDITS,
  whopPlanIdOf, whopMembershipIdOf, whopEmailOf, whopUserIdOf, whopPeriodEndOf,
} from './lib/whop.js';

const _cjsRequire = createRequire(import.meta.url);
let bcrypt = null, nodemailer = null, StripeLib = null;
try { bcrypt = _cjsRequire('bcryptjs'); } catch {}
try { nodemailer = _cjsRequire('nodemailer'); } catch {}
try { StripeLib = _cjsRequire('stripe'); } catch {}

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dirname, 'packages', 'cloner', 'dist', 'cli.js');
const EMAILS_DIR = join(__dirname, 'templates', 'emails');
const PORT = process.env.PORT ? parseInt(process.env.PORT) : 5000;
const RENDER_EXTERNAL_URL = String(process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
const DEFAULT_APP_URL = (
  process.env.APP_URL
  || RENDER_EXTERNAL_URL
  || `http://localhost:${PORT}`
).replace(/\/$/, '');
// Only use an explicit override — never hardcode production domain on preview deploys.
const CANONICAL_APP_URL = (process.env.PUBLIC_APP_URL || process.env.SHARE_BASE_URL || '').replace(/\/$/, '');

const jobs = new Map();
const ACTIVE_JOB_STATUSES = new Set(['running', 'saving', 'queued']);
const isActiveJob = (job) => ACTIVE_JOB_STATUSES.has(job?.status);

// ── Clone capacity ────────────────────────────────────────────────────────────
// Each clone runs its own Chromium (~0.5–1.5 GB). Default: one clone per ~1.5 GB of RAM.
const MAX_ACTIVE_CLONES = Math.max(1, parseInt(process.env.CLONYFY_MAX_ACTIVE_CLONES || String(Math.floor(totalmem() / (1.5 * 1024 ** 3))), 10) || 1);
const CLONE_NO_PAGE_TIMEOUT_MS = Math.max(60_000, parseInt(process.env.CLONYFY_NO_PAGE_TIMEOUT_MS || String(6 * 60_000), 10) || 6 * 60_000);
const CLONE_STALL_TIMEOUT_MS = Math.max(60_000, parseInt(process.env.CLONYFY_STALL_TIMEOUT_MS || String(8 * 60_000), 10) || 8 * 60_000);
const runningCloneProcs = new Set();
const cloneQueue = [];
function drainCloneQueue() {
  while (runningCloneProcs.size < MAX_ACTIVE_CLONES && cloneQueue.length) {
    const next = cloneQueue.shift();
    const job = jobs.get(next.id);
    if (!job || job.status !== 'queued') continue; // cancelled while waiting
    job.logs.push('[INFO] Starting — your turn in the queue.');
    try { next.start(); } catch (err) {
      runningCloneProcs.delete(next.id);
      job.status = 'error';
      job.logs.push(`[ERROR] Could not start clone: ${err?.message || err}`);
      persistJob(job, { force: true });
    }
  }
  cloneQueue.forEach((q, i) => {
    const job = jobs.get(q.id);
    if (job && job.status === 'queued') job.queuePosition = i + 1;
  });
}
/** Async ZIP export jobs (progress for Download ZIP UI). */
const zipJobs = new Map();
const ZIP_JOB_TTL_MS = 45 * 60 * 1000;

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of zipJobs) {
    if (now - (job.createdAt || 0) > ZIP_JOB_TTL_MS) {
      if (job.zipPath) { try { rmSync(job.zipPath, { force: true }); } catch {} }
      zipJobs.delete(id);
    }
  }
}, 60_000).unref?.();

// ── Security constants ────────────────────────────────────────────────────────
// Set PASSWORD_PEPPER and SHARE_PASSWORD_PEPPER in your .env file.
// Defaults keep backward-compatibility with existing password hashes.
const PASSWORD_PEPPER = process.env.PASSWORD_PEPPER || 'wc_secret_2025';
const SHARE_PASSWORD_PEPPER = process.env.SHARE_PASSWORD_PEPPER || 'wc_share_2025';
if (!process.env.PASSWORD_PEPPER) {
  console.warn('[WARN] PASSWORD_PEPPER is not set — using insecure default. Add PASSWORD_PEPPER=<random> to .env');
}

// ── Admin ─────────────────────────────────────────────────────────────────────
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) { console.error('[FATAL] ADMIN_PASSWORD env var is not set. Admin login is disabled.'); }

// Admin sessions persisted to disk so they survive server restarts.
const ADMIN_SESSIONS_FILE = join(__dirname, '.admin-sessions.json');
const adminSessions = new Map(); // token → expiresAt
const ADMIN_TOKEN_TTL_MS = 8 * 3600 * 1000;
setAdminSigningKey(`${ADMIN_PASSWORD || ''}:${PASSWORD_PEPPER}`);

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64url');
}

function base64UrlDecode(input) {
  return Buffer.from(String(input || ''), 'base64url').toString('utf8');
}

function signAdminPayload(payload) {
  // The epoch is part of the key: "sign out everywhere" changes it and ends every token.
  return createHmac('sha256', `${ADMIN_PASSWORD || ''}:${PASSWORD_PEPPER}:${adminTokenEpoch()}`)
    .update(payload)
    .digest('base64url');
}

function createAdminToken() {
  const payload = base64UrlEncode(JSON.stringify({
    exp: Date.now() + ADMIN_TOKEN_TTL_MS,
    nonce: randomUUID(),
  }));
  return `adm1.${payload}.${signAdminPayload(payload)}`;
}

function readSignedAdminToken(token) {
  if (!ADMIN_PASSWORD || !adminSecurityReady() || !String(token || '').startsWith('adm1.')) return null;
  const parts = String(token).split('.');
  if (parts.length !== 3 || !parts[1] || !parts[2]) return false;
  const expected = signAdminPayload(parts[1]);
  const got = Buffer.from(parts[2]);
  const exp = Buffer.from(expected);
  if (got.length !== exp.length || !timingSafeEqual(got, exp)) return null;
  try {
    const payload = JSON.parse(base64UrlDecode(parts[1]));
    if (!(Number(payload.exp || 0) > Date.now()) || isRevokedNonce(payload.nonce)) return null;
    return payload;
  } catch {
    return null;
  }
}

function verifySignedAdminToken(token) {
  return !!readSignedAdminToken(token);
}

function _loadAdminSessions() {
  try {
    if (!existsSync(ADMIN_SESSIONS_FILE)) return;
    const raw = JSON.parse(readFileSync(ADMIN_SESSIONS_FILE, 'utf8'));
    const now = Date.now();
    for (const [token, exp] of Object.entries(raw)) {
      if (exp > now) adminSessions.set(token, exp);
    }
    if (adminSessions.size) console.log(`[Admin] Restored ${adminSessions.size} active admin session(s).`);
  } catch { /* first run or corrupted file — start fresh */ }
}

function _persistAdminSessions() {
  try {
    const now = Date.now();
    const out = {};
    for (const [token, exp] of adminSessions) {
      if (exp > now) out[token] = exp;
    }
    writeFileSync(ADMIN_SESSIONS_FILE, JSON.stringify(out), 'utf8');
  } catch (e) { console.warn('[Admin] Could not persist sessions:', e.message); }
}

_loadAdminSessions();

function isAdmin(req) {
  const t = req.headers['x-admin-token'] || '';
  if (!t) return false;
  if (verifySignedAdminToken(t)) return true;
  const exp = adminSessions.get(t);
  if (!exp) return false;
  if (Date.now() > exp) { adminSessions.delete(t); _persistAdminSessions(); return false; }
  return true;
}
setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const [k, v] of adminSessions) { if (now > v) { adminSessions.delete(k); changed = true; } }
  if (changed) _persistAdminSessions();
}, 3600000);

// ── Rate limiting ──────────────────────────────────────────────────────────────
const rateLimits = new Map();
function checkRateLimit(key, maxReq = 10, windowMs = 60000) {
  const now = Date.now();
  let rl = rateLimits.get(key);
  if (!rl || now > rl.resetAt) { rl = { count: 0, resetAt: now + windowMs }; }
  rl.count++;
  rateLimits.set(key, rl);
  return rl.count <= maxReq;
}
/** Returns ms until the next request under `key` is allowed (0 = allowed now). Does not consume. */
function peekRateLimit(key, maxReq) {
  const rl = rateLimits.get(key);
  if (!rl || Date.now() > rl.resetAt) return 0;
  return rl.count < maxReq ? 0 : rl.resetAt - Date.now();
}
const CLONE_HOURLY_LIMITS = { free: 3, starter: 10, growth: 20, unlimited: 60 };
function cloneHourlyLimit(plan) {
  const override = parseInt(process.env.CLONYFY_CLONES_PER_HOUR || '', 10);
  if (override > 0) return override;
  return CLONE_HOURLY_LIMITS[normalizePlan(plan)] || CLONE_HOURLY_LIMITS.free;
}
// Give a slot back (a clone that captured nothing shouldn't burn the user's hourly quota).
function refundRateLimit(key) {
  const rl = rateLimits.get(key);
  if (rl && rl.count > 0) rl.count--;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of rateLimits) { if (now > v.resetAt) rateLimits.delete(k); } }, 300000);
setInterval(async () => { try { await cleanExpiredSessions(Date.now()); } catch {} }, 3600000);
setInterval(async () => { try { await pruneAuditLog(); } catch {} }, 3600000);
setInterval(async () => { try { await pruneAbandonedWhopCheckouts(); } catch {} }, 3600000);
setTimeout(async () => { try { await pruneAbandonedWhopCheckouts(); } catch {} }, 60_000);
// Evict finished jobs older than 4 hours from memory; they remain in DB and on disk.
setInterval(() => {
  const cutoff = Date.now() - 4 * 60 * 60 * 1000;
  for (const [id, job] of jobs) {
    if (!isActiveJob(job) && new Date(job.startedAt).getTime() < cutoff) {
      jobs.delete(id);
    }
  }
}, 3600000);

// ── Plan limits ────────────────────────────────────────────────────────────────
const PLAN_LIMITS = {
  free:       { clonesPerMonth: 3,        maxPages: 20,  fullSite: false, editsPerMonth: 50, savesPerMonth: 50, sharesPerMonth: 2  },
  starter:    { clonesPerMonth: 10,       maxPages: 500, fullSite: false, editsPerMonth: Infinity, savesPerMonth: Infinity, sharesPerMonth: 25 },
  growth:     { clonesPerMonth: 30,       maxPages: 500, fullSite: false, editsPerMonth: Infinity, savesPerMonth: Infinity, sharesPerMonth: Infinity },
  unlimited:  { clonesPerMonth: Infinity, maxPages: 500, fullSite: true,  editsPerMonth: Infinity, savesPerMonth: Infinity, sharesPerMonth: Infinity },
};
const USAGE_KIND_LIMIT_KEY = { edit: 'editsPerMonth', save: 'savesPerMonth', share: 'sharesPerMonth' };
const PAID_PLAN_KEYS = ['starter', 'growth', 'unlimited'];
/** Plan order for upgrade rules: a customer may only move to a higher rank. */
const PLAN_RANK = { free: 0, starter: 1, growth: 2, unlimited: 3 };
function planRank(plan) {
  return PLAN_RANK[normalizePlan(plan)] ?? 0;
}
/** Figma export is a Growth and Pro feature (pricing table: Starter ❌ Figma Export). */
function hasGrowthFeatures(plan) {
  return planRank(plan) >= PLAN_RANK.growth;
}
const GROWTH_FEATURE_ERROR = (feature) => `${feature}: available on the Growth and Pro plans. Upgrade to use it.`;
/** Clones counted against the monthly quota (deleting a clone does not give it back). */
function clonesUsedThisPeriod(user) {
  return countUsageEventsSince(user.id, 'clone', planPeriodStart(user).toISOString());
}
const PLAN_ALIASES = { popular: 'growth', pro: 'unlimited', scale: 'unlimited', enterprise: 'unlimited' };
const LEGACY_PAID_PLAN_KEYS = Object.keys(PLAN_ALIASES);
const ALL_PAID_PLAN_KEYS = [...PAID_PLAN_KEYS, ...LEGACY_PAID_PLAN_KEYS];
const IS_RENDER = !!(process.env.RENDER || process.env.RENDER_EXTERNAL_URL);
const IS_VERCEL = process.env.VERCEL === '1'
  || process.env.VERCEL === 'true'
  || !!process.env.VERCEL_ENV;
/** Serverless = Vercel / Lambda / explicit opt-in. Dedicated Node hosts (Render) leave unset. */
const IS_SERVERLESS = IS_VERCEL
  || process.env.CLONYFY_SERVERLESS === '1'
  || process.env.CLONYFY_SERVERLESS === 'true'
  || !!process.env.AWS_LAMBDA_FUNCTION_NAME
  || !!process.env.LAMBDA_TASK_ROOT;
/** Production / Render / Vercel: serve clone preview via /api/page instead of spawning local Next. */
const IS_HOSTED = IS_RENDER
  || IS_VERCEL
  || process.env.CLONYFY_HOSTED === '1'
  || process.env.CLONYFY_HOSTED === 'true'
  || process.env.NODE_ENV === 'production';
/**
 * Low-memory / Free-tier mode: prefer concurrency 1 and softer exports.
 * Auto-on for Render/Vercel unless CLONYFY_LOW_MEMORY=0.
 */
const IS_LOW_MEMORY = process.env.CLONYFY_LOW_MEMORY === '1'
  || process.env.CLONYFY_LOW_MEMORY === 'true'
  || ((IS_RENDER || IS_VERCEL) && process.env.CLONYFY_LOW_MEMORY !== '0' && process.env.CLONYFY_LOW_MEMORY !== 'false');
/** Inline clone only for serverless (no child process). Render/dedicated hosts spawn the CLI so /api/clone returns immediately and the UI can poll. */
const USE_INLINE_CLONE = IS_SERVERLESS || process.env.CLONYFY_INLINE_CLONE === '1';
/** Parallel page capture (1–4). Hosted Free defaults to 1 to avoid OOM during Chromium crawl. */
const CLONE_CONCURRENCY = Math.max(1, Math.min(4, parseInt(
  process.env.CLONYFY_CLONE_CONCURRENCY || (IS_HOSTED ? (IS_LOW_MEMORY || IS_SERVERLESS ? '1' : '2') : '1'),
  10,
) || (IS_HOSTED && !IS_LOW_MEMORY && !IS_SERVERLESS ? 2 : 1)));
/** Wall-clock limit so jobs cannot spin forever. Vercel maxDuration is ~300s — default ~240s there. */
const CLONE_DEADLINE_DEFAULT_MS = IS_VERCEL
  ? 280_000
  : ((IS_LOW_MEMORY ? 12 : 18) * 60 * 1000);
const CLONE_DEADLINE_MS = Math.max(
  60_000,
  parseInt(process.env.CLONYFY_CLONE_DEADLINE_MS || String(CLONE_DEADLINE_DEFAULT_MS), 10)
    || CLONE_DEADLINE_DEFAULT_MS,
);
/** Scale Max / full-site: long-running dedicated hosts need hours, not ~18 minutes. */
const FULL_SITE_DEADLINE_DEFAULT_MS = IS_VERCEL
  ? CLONE_DEADLINE_MS
  : (4 * 60 * 60 * 1000);
const FULL_SITE_DEADLINE_MS = Math.max(
  CLONE_DEADLINE_MS,
  parseInt(process.env.CLONYFY_FULL_SITE_DEADLINE_MS || String(FULL_SITE_DEADLINE_DEFAULT_MS), 10)
    || FULL_SITE_DEADLINE_DEFAULT_MS,
);
function cloneDeadlineMs(fullSite = false) {
  return fullSite ? FULL_SITE_DEADLINE_MS : CLONE_DEADLINE_MS;
}
const SERVERLESS_MAX_PAGES = Math.max(1, parseInt(process.env.CLONYFY_SERVERLESS_MAX_PAGES || (IS_VERCEL ? '5' : '500'), 10) || (IS_VERCEL ? 5 : 500));
/** Safety ceiling for Scale "Select all pages" (same-origin deep crawl). Raise on dedicated hosts. */
const FULL_SITE_MAX_PAGES = Math.max(500, parseInt(process.env.CLONYFY_FULL_SITE_MAX_PAGES || '10000', 10) || 10000);
const FULL_SITE_DEPTH = Math.max(50, parseInt(process.env.CLONYFY_FULL_SITE_DEPTH || '256', 10) || 256);
const SERVERLESS_FULL_SITE_MAX_PAGES = Math.max(1, parseInt(process.env.CLONYFY_SERVERLESS_FULL_SITE_MAX_PAGES || String(SERVERLESS_MAX_PAGES), 10) || SERVERLESS_MAX_PAGES);
// Whole dollars (no x.99). Yearly = 45% off rounded up to a whole monthly figure, x12.
// Must match frontend lib/pricing.ts and the Whop plans in WHOP_PLAN_* (.env.production).
const PLAN_PRICES = {
  starter:    { monthly: 18, annual: 120 },
  growth:     { monthly: 27, annual: 180 },
  unlimited:  { monthly: 80, annual: 528 },
};
/** Exit offer: Growth yearly at 50% off the first year (Whop promo code), then the yearly price. */
const DOWNSELL_FIRST_YEAR = PLAN_PRICES.growth.annual / 2;
const ADDON_PRICE = 20;
const PLAN_LABELS = {
  free: 'Free',
  starter: 'Starter',
  growth: 'Growth',
  unlimited: 'Pro',
};
function legacyAliasesForPlan(plan) {
  const normalized = normalizePlan(plan);
  return Object.keys(PLAN_ALIASES).filter(alias => PLAN_ALIASES[alias] === normalized);
}
function normalizePlan(plan) {
  const key = String(plan || 'free').toLowerCase();
  return PLAN_ALIASES[key] || (PLAN_LIMITS[key] ? key : 'free');
}
function isPaidPlan(plan) {
  return normalizePlan(plan) !== 'free';
}
function getPlanLimits(plan) {
  return PLAN_LIMITS[normalizePlan(plan)] || PLAN_LIMITS.free;
}
function getEffectivePlanLimits(plan) {
  const limits = getPlanLimits(plan);
  const maxPages = IS_SERVERLESS ? Math.min(limits.maxPages, SERVERLESS_MAX_PAGES) : limits.maxPages;
  const fullSiteAllowed = limits.fullSite === true;
  const fullSiteMaxPages = IS_SERVERLESS
    ? Math.min(FULL_SITE_MAX_PAGES, SERVERLESS_FULL_SITE_MAX_PAGES)
    : FULL_SITE_MAX_PAGES;
  return {
    ...limits,
    maxPages,
    fullSiteAllowed,
    fullSiteMaxPages,
    fullSiteDepth: FULL_SITE_DEPTH,
  };
}
function finiteLimit(value) {
  return value === Infinity ? null : value;
}
function usageLimitLabel(kind) {
  return { edit: 'editor sessions', save: 'saves', share: 'share links' }[kind] || kind;
}
function usageLimitError(kind, used, limit) {
  return `Monthly ${usageLimitLabel(kind)} limit reached (${used}/${limit}). Upgrade for more.`;
}
async function getUserUsageSummary(user) {
  const plan = normalizePlan(user.plan);
  const limits = getEffectivePlanLimits(plan);
  const periodStart = planPeriodStart(user).toISOString();
  const [editsThisMonth, savesThisMonth, sharesThisMonth, clonesThisMonth] = await Promise.all([
    countUsageEventsSince(user.id, 'edit', periodStart),
    countUsageEventsSince(user.id, 'save', periodStart),
    countUsageEventsSince(user.id, 'share', periodStart),
    countUsageEventsSince(user.id, 'clone', periodStart),
  ]);
  return {
    periodStart,
    editsThisMonth,
    savesThisMonth,
    sharesThisMonth,
    clonesThisMonth,
    cloneCredits: Math.max(0, Number(user.clone_credits) || 0),
    limits: {
      clonesPerMonth: finiteLimit(limits.clonesPerMonth),
      maxPages: limits.maxPages,
      fullSiteAllowed: !!limits.fullSiteAllowed,
      fullSiteMaxPages: limits.fullSiteMaxPages,
      fullSiteDepth: limits.fullSiteDepth,
      editsPerMonth: finiteLimit(limits.editsPerMonth),
      savesPerMonth: finiteLimit(limits.savesPerMonth),
      sharesPerMonth: finiteLimit(limits.sharesPerMonth),
    },
  };
}
async function consumeUsageQuota(user, kind, { outDir, record = true } = {}) {
  const limits = getEffectivePlanLimits(normalizePlan(user.plan));
  const limitKey = USAGE_KIND_LIMIT_KEY[kind];
  const limit = limitKey ? limits[limitKey] : Infinity;
  if (limit === Infinity) return { allowed: true, used: 0, limit: null };
  const periodStart = planPeriodStart(user).toISOString();
  const used = await countUsageEventsSince(user.id, kind, periodStart);
  if (used >= limit) {
    return { allowed: false, used, limit, error: usageLimitError(kind, used, limit) };
  }
  if (!record) return { allowed: true, used, limit };
  await insertUsageEvent({
    id: randomUUID(),
    userId: user.id,
    kind,
    outDir: outDir || null,
    createdAt: new Date().toISOString(),
  });
  return { allowed: true, used: used + 1, limit };
}

// Usage window: limits are MONTHLY (calendar month reloads on the 1st) AND
// reset on plan change (after an upgrade, "previous" usage doesn't count
// against the new plan).
//
// Window start = max(calendar month start, plan activation timestamp).
//   - Free user, no plan change this month: window = month start ✅
//   - Mid-month upgrade (e.g. 3/3 → buy 10-clone plan): activation is AFTER
//     month start, so window = activation time → counter shows 0/10 ✅
//   - Next calendar month after upgrade: month start is AFTER activation, so
//     window = month start → 0/10 again, fresh monthly quota ✅
//
// Plan activation timestamp is derived from plan_renews_at - billing_interval
// (set by activatePaidPlanForUser on every paid-plan change/renewal).
function planPeriodStart(user) {
  const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
  if (!user || !user.plan_renews_at) return monthStart;
  const renews = new Date(user.plan_renews_at);
  if (Number.isNaN(renews.getTime())) return monthStart;
  const activated = new Date(renews);
  if (user.billing_interval === 'annual') activated.setFullYear(activated.getFullYear() - 1);
  else activated.setMonth(activated.getMonth() - 1);
  if (activated.getTime() > Date.now()) return monthStart; // future renews_at quirk
  // max(monthStart, activated): later of the two — monthly reset + upgrade reset
  return activated.getTime() > monthStart.getTime() ? activated : monthStart;
}
function getPlanPrices(plan) {
  return PLAN_PRICES[normalizePlan(plan)] || { monthly: 0, annual: 0 };
}
function getPlanLabel(plan) {
  return PLAN_LABELS[normalizePlan(plan)] || 'Free';
}
function planFromStripePriceId(priceId) {
  if (!priceId) return 'free';
  const s = getStripeSettings();
  for (const plan of ALL_PAID_PLAN_KEYS) {
    const normalized = normalizePlan(plan);
    for (const interval of ['monthly', 'annual']) {
      if (s[STRIPE_PRICE_KEY(plan, interval)] === priceId) return normalized;
    }
  }
  return 'free';
}
async function activatePaidPlanForUser(userId, { plan, interval = 'monthly', renewsAt = null, stripeSubscriptionId = null, whopMembershipId = null, whopUserId = null, cancelAtPeriodEnd = 0 } = {}) {
  const confirmedPlan = normalizePlan(plan);
  if (!isPaidPlan(confirmedPlan)) return null;
  const fields = {
    plan: confirmedPlan,
    billing_interval: interval === 'annual' ? 'annual' : 'monthly',
    renewal_reminder_sent: 0,
    usage_alert_sent: 0,
    cancel_at_period_end: cancelAtPeriodEnd ? 1 : 0,
  };
  if (renewsAt) fields.plan_renews_at = renewsAt instanceof Date ? renewsAt.toISOString() : String(renewsAt);
  if (stripeSubscriptionId) fields.stripe_subscription_id = stripeSubscriptionId;
  if (whopMembershipId) fields.whop_membership_id = whopMembershipId;
  if (whopUserId) fields.whop_user_id = whopUserId;
  await updateUser(userId, fields);
  _invalidateUserSessions(userId);
  return confirmedPlan;
}
function stripeSubscriptionPlan(sub, fallbackPlan = 'free') {
  const metaPlan = normalizePlan(sub?.metadata?.plan || fallbackPlan);
  if (isPaidPlan(metaPlan)) return metaPlan;
  for (const item of sub?.items?.data || []) {
    const price = item?.price;
    const pricePlan = normalizePlan(price?.metadata?.plan || planFromStripePriceId(price?.id));
    if (isPaidPlan(pricePlan)) return pricePlan;
  }
  return 'free';
}

// ── Whop billing ─────────────────────────────────────────────────────────────
/** Which of our users a Whop membership/payment belongs to. */
async function resolveWhopUser(obj, membershipId) {
  const userId = obj?.metadata?.userId;
  if (userId) { const u = await getUserById(userId); if (u) return { user: u, pending: null }; }
  const checkoutId = obj?.checkout_configuration_id;
  if (checkoutId) {
    const pending = await getPaymentByTxId(checkoutId);
    if (pending?.user_id) { const u = await getUserById(pending.user_id); if (u) return { user: u, pending }; }
  }
  if (membershipId) { const u = await getUserByWhopMembershipId(membershipId); if (u) return { user: u, pending: null }; }
  const email = whopEmailOf(obj);
  if (email) { const u = await getUserByEmail(email); if (u) return { user: u, pending: null }; }
  return { user: null, pending: null };
}

function whopPlanFor(obj, fallbackPlan, fallbackInterval) {
  const mapped = planFromWhopPlanId(whopPlanIdOf(obj));
  if (mapped) return mapped;
  const metaPlan = normalizePlan(obj?.metadata?.plan || fallbackPlan);
  return { plan: metaPlan, interval: obj?.metadata?.interval || fallbackInterval || 'monthly' };
}

/**
 * After an upgrade the old membership would keep renewing; stop it at period end. If the
 * API key may not cancel, record an admin error so it is cancelled by hand (no silent
 * double billing).
 */
async function retireReplacedWhopMembership(user, oldMembershipId, newMembershipId) {
  try {
    await cancelWhopMembership(oldMembershipId, 'at_period_end');
    audit(user.id, user.name, 'whop_membership_replaced', `old=${oldMembershipId} new=${newMembershipId}`, null);
  } catch (err) {
    console.error('[whop] could not cancel replaced membership', oldMembershipId, err.message);
    try {
      await insertError({
        id: randomUUID(), userId: user.id, userName: user.name, url: '/api/whop/webhook',
        errorSummary: `ACTION NEEDED: cancel old Whop membership ${oldMembershipId} for ${user.email} (upgraded to ${newMembershipId}); API cancel failed: ${err.message}`,
        logs: '[]', startedAt: new Date().toISOString(), failedAt: new Date().toISOString(),
      });
    } catch {}
  }
}

/** True once Whop reported a settled payment for this membership (recorded by payment.succeeded). */
async function hasPaidWhopPayment(userId, membershipId) {
  const rows = await getPaymentsByUser(userId).catch(() => []);
  return rows.some((p) => p.method === 'whop' && p.status === 'confirmed' && Number(p.amount) > 0
    && String(p.tx_id || '').startsWith('pay_') && String(p.note || '').includes(membershipId));
}

/** Grant the paid plan for an active Whop membership. Idempotent. */
async function applyWhopMembership(m, { userId = null, fallbackPlan = null, fallbackInterval = null } = {}) {
  let user = userId ? await getUserById(userId) : null;
  let pending = null;
  if (!user) ({ user, pending } = await resolveWhopUser(m, m.id));
  if (!user) throw new Error(`No Clonyfy user for Whop membership ${m.id}`);
  const { plan, interval } = whopPlanFor(m, fallbackPlan || pending?.plan, fallbackInterval || pending?.interval);
  if (!isPaidPlan(plan)) throw new Error(`Unknown plan for Whop membership ${m.id} (plan ${whopPlanIdOf(m)})`);
  const renewsAt = whopPeriodEndOf(m);
  const previousMembershipId = user.whop_membership_id && user.whop_membership_id !== m.id ? user.whop_membership_id : null;
  // An older, lower membership (e.g. the one replaced by an upgrade) must never pull the user back down.
  if (previousMembershipId && isPaidPlan(user.plan) && planRank(plan) < planRank(user.plan)) {
    audit(user.id, user.name, 'whop_membership_ignored', `membership=${m.id} plan=${plan} kept=${normalizePlan(user.plan)}`, null);
    return { user, plan: normalizePlan(user.plan), interval, renewsAt, ignored: true };
  }
  await activatePaidPlanForUser(user.id, {
    plan, interval, renewsAt,
    whopMembershipId: m.id, whopUserId: whopUserIdOf(m),
    cancelAtPeriodEnd: m.cancel_at_period_end ? 1 : 0,
  });
  if (previousMembershipId) await retireReplacedWhopMembership(user, previousMembershipId, m.id);
  if (m.checkout_configuration_id) {
    const p = pending || await getPaymentByTxId(m.checkout_configuration_id);
    if (p && (p.status === 'pending' || p.status === 'abandoned')) {
      await updatePaymentFields(p.id, { status: 'confirmed', processed_at: new Date().toISOString(), note: `Whop membership ${m.id}` });
    }
  }
  return { user, plan, interval, renewsAt };
}

/** Whop money fields come either as numbers or as { amount: "19.99", currency } objects. */
function whopAmount(...values) {
  for (const v of values) {
    const n = Number(v && typeof v === 'object' ? v.amount : v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}
function whopCurrency(data) {
  return String(data?.currency || data?.total?.currency || 'usd').toUpperCase();
}

async function handleWhopEvent(event) {
  const type = event?.type || '';
  const data = event?.data || {};

  if (type === 'membership.activated') {
    // A membership alone is not money: the plan is granted from payment.succeeded. This
    // event only refreshes dates when that payment was already recorded (events can arrive
    // in either order).
    if (!['active', 'trialing'].includes(data.status)) return;
    const { user } = await resolveWhopUser(data, data.id);
    if (!user || !(await hasPaidWhopPayment(user.id, data.id))) return;
    await applyWhopMembership(data, { userId: user.id });
    return;
  }

  if (type === 'payment.succeeded') {
    // The webhook and /sync can deliver the same payment at the same moment: one at a time.
    return withPaymentLock(data.id, () => handleWhopPaymentSucceeded(data));
  }

  if (type === 'membership.cancel_at_period_end_changed') {
    const user = data.id ? await getUserByWhopMembershipId(data.id) : null;
    if (user) {
      const cancelling = !!data.cancel_at_period_end;
      const was = !!user.cancel_at_period_end;
      await updateUser(user.id, { cancel_at_period_end: cancelling ? 1 : 0 });
      _invalidateUserSessions(user.id);
      if (cancelling !== was) {
        // Churn = the subscriber cancelled (access runs to the end of the paid period).
        void trackServerEvent(cancelling ? 'churn' : 'churn_reverted', {
          user, insertId: `${data.id}-${cancelling ? 'c' : 'r'}-${Date.now()}`,
          props: { plan: normalizePlan(user.plan), interval: user.billing_interval || null, source: 'whop' },
        });
      }
    }
    return;
  }

  if (type === 'membership.deactivated') {
    const user = data.id ? await getUserByWhopMembershipId(data.id) : null;
    if (!user) return; // a membership we never linked (or already replaced)
    await updateUser(user.id, { plan: 'free', plan_renews_at: null, whop_membership_id: null, cancel_at_period_end: 0, renewal_reminder_sent: 0, usage_alert_sent: 0 });
    _invalidateUserSessions(user.id);
    sendEmail(user.email, 'Your account has been downgraded to Free',
      renderEmail('downgraded', { SUBJECT: 'Account downgraded to Free', NAME: user.name })
    ).catch(() => {});
    audit(user.id, user.name, 'whop_membership_deactivated', `membership=${data.id}`, null);
    void trackServerEvent('subscription_ended', {
      user, insertId: `${data.id}-end`,
      props: { plan: normalizePlan(user.plan), interval: user.billing_interval || null, source: 'whop' },
    });
    return;
  }

  if (type === 'payment.failed') {
    const membershipId = whopMembershipIdOf(data);
    const existing = data.id ? await getPaymentByTxId(data.id) : null;
    if (existing?.status === 'confirmed') return; // a late failure event for a payment that went through
    const { user } = await resolveWhopUser(data, membershipId);
    if (!user) return;
    if (!existing) {
      await insertPayment({
        id: randomUUID(), userId: user.id, userName: user.name, userEmail: user.email,
        plan: (() => { const p = whopPlanFor(data, user.plan, user.billing_interval).plan; return isPaidPlan(p) ? p : normalizePlan(user.plan); })(),
        amount: whopAmount(data.total, data.usd_total, data.subtotal),
        currency: whopCurrency(data), method: 'whop',
        txId: data.id || null, note: data.failure_message ? `Payment failed: ${String(data.failure_message).slice(0, 200)}` : 'Payment failed', promoCode: null, discountPercent: 0,
        interval: user.billing_interval || 'monthly', status: 'failed', submittedAt: new Date().toISOString(),
      }).catch(() => {});
    }
    let portalUrl = publicAppUrl() + '/dashboard/billing';
    if (membershipId) { try { portalUrl = whopManageUrl(await retrieveWhopMembership(membershipId)); } catch {} }
    sendEmail(user.email, 'Payment failed — action required',
      renderEmail('payment-failed', { SUBJECT: 'Payment failed', NAME: user.name, PLAN: getPlanLabel(user.plan), PORTAL_URL: portalUrl })
    ).catch(() => {});
    audit(user.id, user.name, 'whop_payment_failed', `payment=${data.id}`, null);
  }
}

const _paymentLocks = new Map();
/** Runs fn for one Whop payment at a time (single API process). */
async function withPaymentLock(key, fn) {
  if (!key) return fn();
  while (_paymentLocks.has(key)) await _paymentLocks.get(key).catch(() => {});
  const run = Promise.resolve().then(fn);
  _paymentLocks.set(key, run);
  try {
    return await run;
  } finally {
    if (_paymentLocks.get(key) === run) _paymentLocks.delete(key);
  }
}

/**
 * payment.succeeded. Idempotent: a payment already recorded as confirmed is skipped, and a
 * payment first reported as failed and then paid on Whop's retry (same pay_ id) upgrades
 * its row instead of being ignored.
 */
async function handleWhopPaymentSucceeded(data) {
  const membershipId = whopMembershipIdOf(data);
  const whopPlan = whopPlanIdOf(data);
  const amount = whopAmount(data.total, data.usd_total, data.subtotal, data.final_amount);
  // Only money that actually arrived upgrades anyone: paid status, a real amount, one of our plans.
  const settled = (data.status ? data.status === 'paid' : true) && (data.substatus ? data.substatus === 'succeeded' : true);
  const existing = data.id ? await getPaymentByTxId(data.id) : null;
  if (existing?.status === 'confirmed') return; // already processed
  // One-time "Extra Website Clones" add-on: grant clone credits instead of a plan.
  const addonPlanId = whopAddonPlanId();
  if (settled && amount > 0 && addonPlanId && whopPlan === addonPlanId) {
    const { user } = await resolveWhopUser(data, membershipId);
    if (!user) throw new Error(`No Clonyfy user for Whop add-on payment ${data.id}`);
    const addonNote = `Add-on: +${ADDON_CLONE_CREDITS} clones`;
    if (existing) {
      await updatePaymentFields(existing.id, { status: 'confirmed', amount, currency: whopCurrency(data), processed_at: new Date().toISOString(), note: addonNote });
    } else {
      await insertPayment({
        id: randomUUID(), userId: user.id, userName: user.name, userEmail: user.email,
        plan: normalizePlan(user.plan), amount, currency: whopCurrency(data), method: 'whop',
        txId: data.id || null, note: addonNote,
        promoCode: null, discountPercent: 0, interval: 'one_time', status: 'confirmed',
        submittedAt: new Date().toISOString(),
      });
    }
    // Re-read right before adding so credits spent by a clone a moment ago aren't overwritten.
    const fresh = await getUserById(user.id);
    await updateUser(user.id, { clone_credits: Math.max(0, Number(fresh?.clone_credits) || 0) + ADDON_CLONE_CREDITS });
    _invalidateUserSessions(user.id);
    audit(user.id, user.name, 'whop_addon_clones', `payment=${data.id} credits=+${ADDON_CLONE_CREDITS}`, null);
    void trackServerEvent('purchase_completed', {
      user, insertId: data.id,
      props: { product: 'addon_clones15', amount, currency: whopCurrency(data), source: 'whop' },
    });
    return;
  }
  const mappedPlan = planFromWhopPlanId(whopPlan);
  if (!settled || amount <= 0 || !mappedPlan) {
    console.log(`[whop] payment ${data.id} ignored (status=${data.status}/${data.substatus} amount=${amount} plan=${whopPlan})`);
    return;
  }
  const { user } = await resolveWhopUser(data, membershipId);
  if (!user) throw new Error(`No Clonyfy user for Whop payment ${data.id}`);
  const { plan, interval } = mappedPlan;
  // A membership that already had a confirmed payment is renewing, not a new purchase.
  const renewal = data.billing_reason === 'subscription_cycle'
    || (!!membershipId && await hasPaidWhopPayment(user.id, membershipId));
  // Keep "Downsell" on the first payment's note: it marks the one-time offer as used and
  // feeds the admin stats (renewals at the standard price don't carry it).
  const promoUsed = String(data.promo_code?.code || data.promo_code_code || '').toLowerCase();
  const isDownsell = !renewal && (
    (whopPlan && whopPlan === whopDownsellPlanId())
    || data.metadata?.offer === 'downsell'
    || (!!whopDownsellPromoCode() && promoUsed === whopDownsellPromoCode().toLowerCase())
  );
  const offerNote = isDownsell ? 'Downsell (Growth, 50% first year) · ' : '';
  // Plan + add-on in one payment: the first payment also carries the +15 clones.
  const bundledAddon = !renewal && !!mappedPlan.addon;
  const addonNote = bundledAddon ? `Add-on: +${ADDON_CLONE_CREDITS} clones · ` : '';
  const note = `${offerNote}${addonNote}${membershipId ? `Whop membership ${membershipId}` : ''}`.replace(/ · $/, '');
  // First payment of a checkout: complete that checkout's row instead of adding a second one.
  const checkoutRow = data.checkout_configuration_id ? await getPaymentByTxId(data.checkout_configuration_id) : null;
  if (existing) {
    // Failed first, paid on Whop's retry: the same row becomes the confirmed payment.
    await updatePaymentFields(existing.id, {
      status: 'confirmed', amount, currency: whopCurrency(data),
      processed_at: new Date().toISOString(), note,
    });
  } else if (checkoutRow && checkoutRow.user_id === user.id) {
    await updatePaymentFields(checkoutRow.id, {
      status: 'confirmed', amount, currency: whopCurrency(data), tx_id: data.id || checkoutRow.tx_id,
      processed_at: new Date().toISOString(), note,
    });
  } else {
    await insertPayment({
      id: randomUUID(), userId: user.id, userName: user.name, userEmail: user.email,
      plan: isPaidPlan(plan) ? plan : normalizePlan(user.plan),
      amount, currency: whopCurrency(data), method: 'whop',
      txId: data.id || null, note,
      promoCode: null, discountPercent: 0, interval, status: 'confirmed',
      submittedAt: new Date().toISOString(),
    });
  }
  // Paid: grant/extend the plan. Prefer the membership's own dates; if Whop hasn't
  // exposed it yet, use the payment (applyWhopMembership never lowers a plan).
  if (membershipId) {
    let m = null;
    try { m = await retrieveWhopMembership(membershipId); } catch (err) { console.error('[whop] membership fetch failed:', err.message); }
    if (!m || !['active', 'trialing'].includes(m.status)) {
      m = { id: membershipId, status: 'active', plan: data.plan, user: data.user, metadata: data.metadata,
        checkout_configuration_id: data.checkout_configuration_id, renewal_period_end: null, cancel_at_period_end: false };
    }
    await applyWhopMembership(m, { userId: user.id, fallbackPlan: plan, fallbackInterval: interval });
  }
  if (bundledAddon) {
    // Re-read right before adding so credits spent by a clone a moment ago aren't overwritten.
    const current = await getUserById(user.id);
    await updateUser(user.id, { clone_credits: Math.max(0, Number(current?.clone_credits) || 0) + ADDON_CLONE_CREDITS });
    _invalidateUserSessions(user.id);
    audit(user.id, user.name, 'whop_addon_clones', `payment=${data.id} credits=+${ADDON_CLONE_CREDITS} (bundled with ${plan})`, null);
  }
  audit(user.id, user.name, 'whop_payment_succeeded', `payment=${data.id} amount=${amount}`, null);
  const fresh = await getUserById(user.id).catch(() => null);
  void trackServerEvent(renewal ? 'subscription_renewed' : 'purchase_completed', {
    user: fresh || user, insertId: data.id,
    props: {
      product: 'plan', plan, interval, amount, currency: whopCurrency(data), source: 'whop',
      offer: isDownsell ? 'downsell' : 'standard', addon: bundledAddon,
    },
  });
  if (!renewal) mixpanelProfile(fresh || user);
}

// ── Auth ──────────────────────────────────────────────────────────────────────
function hashPassword(password, salt) {
  return createHash('sha256').update(salt + password + PASSWORD_PEPPER).digest('hex');
}
async function hashPw(password) {
  if (bcrypt) return { hash: await bcrypt.hash(password, 12), salt: null };
  const salt = randomUUID().replace(/-/g, '');
  return { hash: hashPassword(password, salt), salt };
}
async function verifyPw(password, user) {
  const h = user.hash || '';
  if (h.startsWith('$2b$') || h.startsWith('$2a$')) {
    return bcrypt ? bcrypt.compare(password, h) : false;
  }
  return h === hashPassword(password, user.salt || '');
}

// Cache validated sessions for 60 s — avoids 2 Supabase round-trips on every request.
const _sessionCache = new Map(); // token → { user, exp }
function _invalidateSession(token) { _sessionCache.delete(token); }
function _invalidateUserSessions(userId) {
  for (const [t, e] of _sessionCache) { if (e.user?.id === userId) _sessionCache.delete(t); }
}
setInterval(() => { const now = Date.now(); for (const [t, e] of _sessionCache) if (now > e.exp) _sessionCache.delete(t); }, 120000);

async function userBlockedReason(user) {
  const columnReason = String(user?.blocked_reason || '').trim();
  if (columnReason) return columnReason;
  return user?.id ? String(await getUserBlockReason(user.id) || '').trim() : '';
}

async function userBlockedMessage(user) {
  const reason = await userBlockedReason(user);
  return reason
    ? `Your account has been suspended. Reason: ${reason}`
    : 'Your account has been suspended. Contact support.';
}

async function blockedUserResponse(res, user) {
  const reason = await userBlockedReason(user);
  return json(res, { error: reason ? `Your account has been suspended. Reason: ${reason}` : await userBlockedMessage(user), blocked: true, blockedReason: reason }, 403);
}

async function getSessionUser(req) {
  // The preview host runs third-party site scripts — it never acts as a logged-in user.
  if (isPreviewHostRequest(req)) return null;
  const cookieToken = String(req.headers.cookie || '')
    .split(';')
    .map(part => part.trim())
    .find(part => part.startsWith('wc_auth_token='))
    ?.slice('wc_auth_token='.length);
  let token = req.headers['x-auth-token'] || (cookieToken ? decodeURIComponent(cookieToken) : '');
  // Allow iframe/preview URLs to authenticate via query (cross-origin Frontend → Backend).
  if (!token && req.url) {
    try {
      const q = new URL(req.url, 'http://localhost').searchParams;
      token = q.get('access_token') || q.get('authToken') || '';
    } catch {}
  }
  if (!token) return null;
  const hit = _sessionCache.get(token);
  if (hit) {
    if (Date.now() > hit.exp) { _sessionCache.delete(token); } else return hit.user;
  }
  const session = await getSession(token);
  if (!session) return null;
  if (Date.now() > session.expires_at) { await deleteSession(token); return null; }
  const user = await getUserById(session.user_id);
  if (!user) return null;
  user._sessionToken = token;
  user._impersonatedBy = session.impersonated_by || null;
  _sessionCache.set(token, { user, exp: Date.now() + 60000 });
  return user;
}

// ── Settings cache ────────────────────────────────────────────────────────────
const SETTINGS_DEFAULTS = {
  btc:'', eth:'', usdt_trc20:'', paypal_email:'', paypal_me:'', app_note:'',
  smtp_host:'', smtp_port:'587', smtp_user:'', smtp_pass:'', smtp_from:'',
  smtp_secure: false, app_url: DEFAULT_APP_URL, support_email:'',
};
let _settingsCache = { ...SETTINGS_DEFAULTS };
async function initSettings() { _settingsCache = await getSettings(); }
const getCachedSettings = () => _settingsCache;
const invalidateSettingsCache = async () => {
  _settingsCache = await getSettings();
  _emailTemplateCache.clear(); // templates may reference APP_URL / SUPPORT_EMAIL from settings
};

function publicAppUrl(req = null) {
  // Explicit share-host override (optional). Prefer this only when set on purpose.
  const shareBase = String(process.env.SHARE_BASE_URL || '').replace(/\/$/, '');
  if (shareBase) return shareBase;

  const host = req?.headers?.['x-forwarded-host'] || req?.headers?.host;
  const firstHost = host ? String(host).split(',')[0].trim() : '';
  const isLocalHost = (value) => /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(value);

  // Prefer the request host so share links match the deployment the user is on
  // (e.g. a Render onrender.com URL), not a hardcoded production domain.
  if (req && firstHost) {
    const defaultProto = isLocalHost(firstHost) ? 'http' : 'https';
    const proto = String(req.headers['x-forwarded-proto'] || defaultProto).split(',')[0].trim() || defaultProto;
    return `${proto}://${firstHost}`.replace(/\/$/, '');
  }

  // Fallbacks when there is no request (emails, background jobs).
  const configured = String(getCachedSettings().app_url || '').replace(/\/$/, '');
  const isLocalUrl = (value) => /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(value);
  if (CANONICAL_APP_URL) return CANONICAL_APP_URL;
  if (configured && !isLocalUrl(configured)) return configured;
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/$/, '');
  if (RENDER_EXTERNAL_URL) return RENDER_EXTERNAL_URL;
  return configured || DEFAULT_APP_URL;
}

/** Browser UI origin (separate Frontend app). Falls back to publicAppUrl. */
function frontendPublicUrl(req = null) {
  const fe = String(process.env.FRONTEND_URL || process.env.PUBLIC_APP_URL || '').replace(/\/$/, '');
  if (fe) return fe;
  return publicAppUrl(req);
}

/** This Backend's public origin (OAuth callback must hit the API host). */
function apiPublicUrl(req = null) {
  if (RENDER_EXTERNAL_URL) return RENDER_EXTERNAL_URL;
  if (process.env.APP_URL) return String(process.env.APP_URL).replace(/\/$/, '');
  return publicAppUrl(req);
}

// ── Email templates ───────────────────────────────────────────────────────────
const _emailTemplateCache = new Map();
function renderEmail(templateName, vars) {
  const s = getCachedSettings();
  const appUrl = (s.app_url || `http://localhost:${PORT}`).replace(/\/$/, '');
  const host = (() => { try { return new URL(appUrl).host; } catch { return appUrl; } })();
  const base = {
    APP_URL: appUrl,
    APP_HOST: host,
    SUPPORT_EMAIL: s.support_email || s.smtp_from || `support@${host}`,
    YEAR: new Date().getFullYear(),
    SUBJECT: vars.SUBJECT || 'CLONYFY',
    ...vars,
  };

  const contentPath = join(EMAILS_DIR, `${templateName}.html`);
  const basePath = join(EMAILS_DIR, '_base.html');

  let content = _emailTemplateCache.get(contentPath);
  if (!content) {
    try { content = readFileSync(contentPath, 'utf8'); } catch { content = `<p>{{SUBJECT}}</p>`; }
    _emailTemplateCache.set(contentPath, content);
  }
  let baseHtml = _emailTemplateCache.get(basePath);
  if (!baseHtml) {
    try { baseHtml = readFileSync(basePath, 'utf8'); } catch { baseHtml = '{{CONTENT}}'; }
    _emailTemplateCache.set(basePath, baseHtml);
  }

  const fill = (tpl, data) => tpl.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, k) =>
    data[k] !== undefined ? htmlEsc(String(data[k])) : '');

  const filledContent = fill(content, base);
  return fill(baseHtml.replace('{{CONTENT}}', filledContent), base);
}

// ── Stripe ────────────────────────────────────────────────────────────────────
let _stripeInstance = null, _stripeKey = '';
function getStripe() {
  const s = getStripeSettings();
  const key = s.stripe_secret_key || '';
  if (!key || !StripeLib) return null;
  if (_stripeInstance && _stripeKey === key) return _stripeInstance;
  const Ctor = StripeLib.default || StripeLib;
  _stripeInstance = new Ctor(key, { apiVersion: '2024-06-20' });
  _stripeKey = key;
  return _stripeInstance;
}
function stripeUnavailableReason() {
  const s = getStripeSettings();
  if (!StripeLib) return 'Stripe package is not installed on the server.';
  if (!s.stripe_secret_key) return 'Missing STRIPE_SECRET_KEY environment variable or admin Stripe Secret Key.';
  return '';
}

// Map of plan+interval → settings key for Stripe price IDs
const STRIPE_PRICE_KEY = (plan, interval) => `stripe_price_${plan}_${interval}`;
const STRIPE_PRICE_ENV_KEY = (plan, interval) => `STRIPE_PRICE_${plan}_${interval}`.toUpperCase();
const SECRET_MASK = '••••••••';
function isMaskedSecret(value) {
  const v = String(value || '').trim();
  return v === SECRET_MASK || /^â€¢+$/.test(v);
}
function cleanSettingValue(value) {
  if (value === undefined || value === null || isMaskedSecret(value)) return '';
  return String(value).trim();
}
function validateStripeSetting(key, value) {
  if (!value) return '';
  if (key === 'stripe_secret_key' && !/^sk_(test|live)_[A-Za-z0-9_]+$/.test(value)) {
    return 'Stripe Secret Key must start with sk_test_ or sk_live_.';
  }
  if (key === 'stripe_publishable_key' && !/^pk_(test|live)_[A-Za-z0-9_]+$/.test(value)) {
    return 'Stripe Publishable Key must start with pk_test_ or pk_live_.';
  }
  if (key === 'stripe_webhook_secret' && !/^whsec_[A-Za-z0-9_]+$/.test(value)) {
    return 'Stripe Webhook Secret must start with whsec_.';
  }
  if (key.startsWith('stripe_price_') && !/^price_[A-Za-z0-9_]+$/.test(value)) {
    return `${key} must be a Stripe price id that starts with price_.`;
  }
  return '';
}
function envFirst(...keys) {
  for (const key of keys) {
    const value = process.env[key];
    if (value) return String(value).trim();
  }
  return '';
}

// ── Cloudflare Turnstile (CAPTCHA) ───────────────────────────────────────────
// Enabled when TURNSTILE_SECRET_KEY is set in env. Sitekey is also read from
// env and exposed via /api/auth/captcha-config so the client can render the
// widget. When unconfigured, auth endpoints skip verification (back-compat).
function turnstileSiteKey() { return envFirst('TURNSTILE_SITE_KEY', 'NEXT_PUBLIC_TURNSTILE_SITE_KEY'); }
function turnstileSecretKey() { return envFirst('TURNSTILE_SECRET_KEY'); }
function turnstileEnabled() { return !!(turnstileSiteKey() && turnstileSecretKey()); }
async function verifyTurnstile(token, remoteIp) {
  // Returns true if verification passes or CAPTCHA isn't configured.
  if (!turnstileEnabled()) return true;
  if (!token || typeof token !== 'string') return false;
  try {
    const body = new URLSearchParams();
    body.set('secret', turnstileSecretKey());
    body.set('response', token);
    if (remoteIp) body.set('remoteip', String(remoteIp));
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8000);
    try {
      const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST', body, signal: ctl.signal,
      });
      const data = await res.json().catch(() => ({}));
      return !!data?.success;
    } finally { clearTimeout(timer); }
  } catch { return false; }
}
function getGoogleOAuthSettings(raw = getCachedSettings()) {
  return {
    ...raw,
    google_client_id: cleanSettingValue(raw.google_client_id) || envFirst('GOOGLE_CLIENT_ID'),
    google_client_secret: cleanSettingValue(raw.google_client_secret) || envFirst('GOOGLE_CLIENT_SECRET'),
  };
}
function getGithubOAuthSettings(raw = getCachedSettings()) {
  return {
    ...raw,
    github_client_id: cleanSettingValue(raw.github_client_id) || envFirst('GITHUB_CLIENT_ID', 'GITHUB_OAUTH_CLIENT_ID'),
    github_client_secret: cleanSettingValue(raw.github_client_secret) || envFirst('GITHUB_CLIENT_SECRET', 'GITHUB_OAUTH_CLIENT_SECRET'),
  };
}
function getStripeSettings(raw = getCachedSettings()) {
  const out = { ...raw };
  out.stripe_secret_key = cleanSettingValue(raw.stripe_secret_key) || envFirst('STRIPE_SECRET_KEY', 'STRIPE_SECRET', 'STRIPE_SK', 'STRIPE_PRIVATE_KEY');
  out.stripe_webhook_secret = cleanSettingValue(raw.stripe_webhook_secret) || envFirst('STRIPE_WEBHOOK_SECRET');
  out.stripe_publishable_key = cleanSettingValue(raw.stripe_publishable_key) || envFirst('STRIPE_PUBLISHABLE_KEY', 'NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY', 'STRIPE_PK');
  for (const plan of PAID_PLAN_KEYS) {
    for (const interval of ['monthly', 'annual']) {
      const key = STRIPE_PRICE_KEY(plan, interval);
      const legacyKeys = legacyAliasesForPlan(plan).map(alias => STRIPE_PRICE_KEY(alias, interval));
      const legacyEnvKeys = legacyAliasesForPlan(plan).map(alias => STRIPE_PRICE_ENV_KEY(alias, interval));
      out[key] = cleanSettingValue(raw[key])
        || envFirst(STRIPE_PRICE_ENV_KEY(plan, interval))
        || legacyKeys.map(k => cleanSettingValue(raw[k])).find(Boolean)
        || envFirst(...legacyEnvKeys);
      for (const legacyKey of legacyKeys) out[legacyKey] = cleanSettingValue(raw[legacyKey]) || out[key];
    }
  }
  return out;
}
function stripePeriodEnd(sub) {
  return sub?.current_period_end || sub?.items?.data?.[0]?.current_period_end || null;
}
async function ensureStripePrice(stripe, plan, interval) {
  plan = normalizePlan(plan);
  const s = getStripeSettings();
  const key = STRIPE_PRICE_KEY(plan, interval);
  if (s[key]) return s[key];

  const amount = getPlanPrices(plan)?.[interval];
  if (!amount) throw new Error(`No local price exists for ${plan} ${interval}.`);

  // Search Stripe for an existing active price matching this plan+interval
  // before creating a new one — prevents duplicate products on settings loss.
  const existing = await stripe.prices.search({
    query: `metadata['app']:'clonyfy' AND metadata['plan']:'${plan}' AND metadata['billing_interval']:'${interval}' AND active:'true'`,
    limit: 1,
  }).catch(() => ({ data: [] }));

  let priceId = existing.data[0]?.id || '';

  if (!priceId) {
    const product = await stripe.products.create({
      name: `CLONYFY ${getPlanLabel(plan)}`,
      metadata: { app: 'clonyfy', plan },
    });
    const price = await stripe.prices.create({
      currency: 'usd',
      unit_amount: Math.round(amount * 100),
      recurring: { interval: interval === 'annual' ? 'year' : 'month' },
      product: product.id,
      metadata: { app: 'clonyfy', plan, billing_interval: interval },
    });
    priceId = price.id;
  }

  try {
    const current = { ...getCachedSettings(), [key]: priceId };
    await saveSettings(current);
    await invalidateSettingsCache();
  } catch (err) {
    console.warn('[Stripe] could not save price ID to settings:', err.message);
  }
  return priceId;
}

// ── Google OAuth state ────────────────────────────────────────────────────────
const _oauthStates = new Map(); // state → { exp, affiliate }
setInterval(() => { const now = Date.now(); for (const [k, v] of _oauthStates) if (now > v.exp) _oauthStates.delete(k); }, 300000);

/** Saves the Whop affiliate who referred a new sign-up (or a user with no live referral). */
async function rememberSignupAffiliate(user, code) {
  const clean = cleanWhopAffiliateCode(code);
  if (!user || !clean || clean.toLowerCase() === String(user.whop_username || '').toLowerCase()) return;
  const live = user.whop_affiliate_code
    && Date.now() - Date.parse(user.whop_affiliate_at || 0) < WHOP_AFFILIATE_WINDOW_MS;
  if (live) return;
  await updateUser(user.id, { whop_affiliate_code: clean, whop_affiliate_at: new Date().toISOString() }).catch(() => {});
  _invalidateUserSessions(user.id);
}

// ── Email ─────────────────────────────────────────────────────────────────────
let _mailerTransport = null;
let _mailerKey = '';
/** SMTP config: admin settings first, then SMTP_* env vars (as for the OAuth keys). */
function getMailSettings(raw = getCachedSettings()) {
  return {
    smtp_host: cleanSettingValue(raw.smtp_host) || envFirst('SMTP_HOST'),
    smtp_port: cleanSettingValue(raw.smtp_host) ? raw.smtp_port : (envFirst('SMTP_PORT') || raw.smtp_port),
    smtp_user: cleanSettingValue(raw.smtp_user) || envFirst('SMTP_USER'),
    smtp_pass: cleanSettingValue(raw.smtp_pass) || envFirst('SMTP_PASS'),
    smtp_from: cleanSettingValue(raw.smtp_from) || envFirst('SMTP_FROM'),
    smtp_secure: raw.smtp_secure || envFirst('SMTP_SECURE'),
  };
}

async function sendEmail(to, subject, html) {
  const s = getMailSettings();
  if (!s.smtp_host || !nodemailer) {
    // Never log the body: it can carry password-reset and verification tokens.
    console.log(`[Email not sent — SMTP not configured] to=${to} subject=${JSON.stringify(subject)}`);
    return;
  }
  const key = `${s.smtp_host}:${s.smtp_port}:${s.smtp_user}:${s.smtp_pass}:${s.smtp_secure}`;
  if (!_mailerTransport || key !== _mailerKey) {
    _mailerTransport = nodemailer.createTransport({
      host: s.smtp_host,
      port: parseInt(s.smtp_port, 10) || 587,
      secure: s.smtp_secure === true || s.smtp_secure === '1' || s.smtp_secure === 'true' || String(s.smtp_port) === '465',
      auth: s.smtp_user ? { user: s.smtp_user, pass: s.smtp_pass } : undefined,
    });
    _mailerKey = key;
  }
  try {
    await _mailerTransport.sendMail({ from: s.smtp_from || s.smtp_user || 'noreply@clonyfy.app', to, subject, html });
  } catch(err) {
    console.error('[Email error]', err.message);
    _mailerTransport = null; // force recreate on next send
  }
}

// ── Funnel analytics: own database + Mixpanel ────────────────────────────────
// Every event lands in the events table (admin funnel) and, when MIXPANEL_TOKEN is set, in
// Mixpanel. Browser events are relayed by /api/track; money and churn events are sent from
// here because only Whop's webhooks can confirm them. distinct_id is the user id once known
// ($device_id = the browser's anonymous id, $user_id = user id → Mixpanel merges the two).
function mixpanelToken() {
  return String(process.env.MIXPANEL_TOKEN || '').trim();
}
/** Ingestion host: EU-residency projects only accept https://api-eu.mixpanel.com. */
function mixpanelApiHost() {
  return (String(process.env.MIXPANEL_API_HOST || '').trim() || 'https://api.mixpanel.com').replace(/\/+$/, '');
}
const mixpanelSettingKey = (userId) => `mixpanel_project_token:${String(userId || '')}`;

function mixpanelTrackingSnippet(projectToken) {
  const token = JSON.stringify(String(projectToken || ''));
  return `<script>(function(){var t=${token};if(!t)return;var s=document.createElement('script');s.async=true;s.src='https://cdn.mxpnl.com/libs/mixpanel-2-latest.min.js';s.onload=function(){if(!window.mixpanel)return;window.mixpanel.init(t,{autocapture:false,track_pageview:false,persistence:'localStorage'});window.mixpanel.track('clone_page_view',{source:'clonyfy_export',pathname:location.pathname});};document.head.appendChild(s);})();</script>`;
}

function injectMixpanelIntoClone(dir, projectToken) {
  if (!projectToken || !existsSync(dir)) return 0;
  const snippet = mixpanelTrackingSnippet(projectToken);
  let updated = 0;
  const walk = (folder) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!['node_modules', '.next', '.git'].includes(entry.name)) walk(join(folder, entry.name));
        continue;
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.html')) continue;
      const path = join(folder, entry.name);
      const html = readFileSync(path, 'utf8');
      if (html.includes("source:'clonyfy_export'")) continue;
      const next = /<\/body\s*>/i.test(html) ? html.replace(/<\/body\s*>/i, `${snippet}</body>`) : `${html}\n${snippet}`;
      writeFileSync(path, next, 'utf8');
      updated++;
    }
  };
  walk(dir);
  return updated;
}

async function forwardToConnectedMixpanel(name, { userId, props = {}, path = null } = {}) {
  if (!userId) return;
  const token = String((await getSetting(mixpanelSettingKey(userId)).catch(() => null))?.value || '').trim();
  if (!token) return;
  fetch('https://api.mixpanel.com/track', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/plain' },
    body: JSON.stringify([{ event: name, properties: {
      token, distinct_id: String(userId), time: Date.now(), $insert_id: randomUUID(),
      source: 'clonyfy_app', ...(path ? { path } : {}), ...(props || {}),
    } }]),
    signal: AbortSignal.timeout(8000),
  }).catch(() => {});
}
function mixpanelInsertId(value) {
  return String(value || randomUUID()).replace(/[^A-Za-z0-9-]/g, '').slice(0, 36) || randomUUID();
}
function forwardToMixpanel(name, { userId = null, anonId = null, insertId = null, props = {}, ip = null } = {}) {
  const token = mixpanelToken();
  const distinctId = userId || anonId;
  if (!token || !distinctId) return;
  const properties = {
    token, distinct_id: distinctId, time: Date.now(), $insert_id: mixpanelInsertId(insertId), ...props,
  };
  if (anonId) properties.$device_id = anonId;
  if (userId) properties.$user_id = userId;
  if (ip) properties.ip = ip;
  fetch(`${mixpanelApiHost()}/track`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/plain' },
    body: JSON.stringify([{ event: name, properties }]),
    signal: AbortSignal.timeout(8000),
  }).catch(() => {});
}
/** Mixpanel user profile (name, email, plan) so people can be looked up in reports. */
function mixpanelProfile(user) {
  const token = mixpanelToken();
  if (!token || !user?.id) return;
  fetch(`${mixpanelApiHost()}/engage#profile-set`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/plain' },
    body: JSON.stringify([{
      $token: token, $distinct_id: user.id,
      $set: { $name: user.name || '', $email: user.email || '', plan: normalizePlan(user.plan), $created: user.created_at || user.createdAt || undefined },
    }]),
    signal: AbortSignal.timeout(8000),
  }).catch(() => {});
}
async function trackServerEvent(name, { user = null, anonId = null, props = null, path = null, referrer = null, ip = null, insertId = null } = {}) {
  try {
    await insertTrackEvent({ id: randomUUID(), userId: user?.id || null, anonId, name, props: withCountry(props, ip), path, referrer, ip });
  } catch (err) {
    console.error('[track] insert failed:', err.message);
  }
  forwardToMixpanel(name, {
    userId: user?.id || null, anonId, insertId, ip,
    props: { ...(user?.plan ? { plan: normalizePlan(user.plan) } : {}), ...(props || {}), ...(path ? { path } : {}) },
  });
  void forwardToConnectedMixpanel(name, { userId: user?.id, props: { ...(props || {}) }, path });
}

// ── Login codes (anti-bot) ────────────────────────────────────────────────────
// After a correct password, a 6-digit code is emailed and the session starts only once it is
// entered. Pending logins live in memory (10 min); only a keyed hash of the code is kept.
// On whenever SMTP works. Without SMTP, logins fall back to password-only (with a warning);
// CLONYFY_AUTH_CODES_DEV_LOG=1 (non-production) turns codes on and prints them to the log.
// CLONYFY_LOGIN_CODES=0 turns the step off.
const LOGIN_CODE_TTL_MS = 10 * 60 * 1000;
const LOGIN_CODE_RESEND_MS = 60 * 1000;
const LOGIN_CODE_MAX_ATTEMPTS = 5;
const LOGIN_CODE_MAX_RESENDS = 3;
const loginChallenges = new Map();
let _loginCodesWarned = false;

function loginCodesDevLog() {
  return process.env.CLONYFY_AUTH_CODES_DEV_LOG === '1' && process.env.NODE_ENV !== 'production';
}
function loginCodesEnabled() {
  if (process.env.CLONYFY_LOGIN_CODES === '0') return false;
  if (getMailSettings().smtp_host && nodemailer) return true;
  if (loginCodesDevLog()) return true;
  if (!_loginCodesWarned) {
    _loginCodesWarned = true;
    console.warn('[Auth] Login codes are OFF: SMTP is not configured, so a password alone signs users in. Configure SMTP to enable them.');
  }
  return false;
}
function loginCodeHash(challengeId, code) {
  return createHmac('sha256', `login-code:${PASSWORD_PEPPER}:${challengeId}`).update(String(code)).digest('hex');
}
function newLoginCode() {
  // Uniform 000000–999999 from a CSPRNG (no modulo bias worth caring about at 2^32).
  return String(randomBytes(4).readUInt32BE(0) % 1000000).padStart(6, '0');
}
function refreshLoginChallenge(challenge) {
  const code = newLoginCode();
  challenge.code = code; // kept only until it is sent (see sendLoginCode)
  challenge.codeHash = loginCodeHash(challenge.id, code);
  challenge.attempts = 0;
  challenge.lastSentAt = Date.now();
  challenge.expiresAt = Date.now() + LOGIN_CODE_TTL_MS;
}
function createLoginChallenge(user, remember) {
  const now = Date.now();
  for (const [id, c] of loginChallenges) if (c.expiresAt < now || c.userId === user.id) loginChallenges.delete(id);
  const challenge = { id: randomBytes(24).toString('hex'), userId: user.id, remember, resends: 0 };
  refreshLoginChallenge(challenge);
  loginChallenges.set(challenge.id, challenge);
  return challenge;
}
async function sendLoginCode(user, challenge) {
  const code = challenge.code;
  delete challenge.code;
  if (getMailSettings().smtp_host && nodemailer) {
    await sendEmail(user.email, 'Your Clonyfy login code',
      renderEmail('login-code', { SUBJECT: 'Your login code', NAME: user.name, CODE: code }));
  } else if (loginCodesDevLog()) {
    console.log(`[Auth dev] login code for ${user.email}: ${code}`);
  }
}

// ── Dunning / subscription expiry ─────────────────────────────────────────────
async function runDunning() {
  try {
    const users = await getAllUsers();
    const now = Date.now();
    const s = getCachedSettings();
    const appUrl = s.app_url || `http://localhost:${PORT}`;
    for (const u of users) {
      if (!u.plan_renews_at || u.plan === 'free') continue;
      const renewsAt = new Date(u.plan_renews_at).getTime();
      if (now < renewsAt) continue;
      // Whop drives its own members: it retries failed renewals and sends membership.deactivated
      // when access really ends. Ask Whop before treating the period as over.
      if (u.whop_membership_id) {
        let m = null;
        try { m = await retrieveWhopMembership(u.whop_membership_id); } catch { continue; } // unsure → never downgrade
        if (m && ['active', 'trialing', 'past_due'].includes(String(m.status))) {
          const end = whopPeriodEndOf(m);
          if (end && end.getTime() > now) await updateUser(u.id, { plan_renews_at: end.toISOString(), renewal_reminder_sent: 0 });
          continue;
        }
      }
      const graceEnd = renewsAt + 7 * 24 * 3600 * 1000;
      if (!u.renewal_reminder_sent) {
        await updateUser(u.id, { renewal_reminder_sent: 1 });
        sendEmail(u.email, 'Your CLONYFY subscription has expired',
          renderEmail('renewal-reminder', { SUBJECT: 'Your subscription has expired', NAME: u.name, PLAN: getPlanLabel(u.plan), EXPIRED_AT: new Date(renewsAt).toLocaleDateString() })
        ).catch(() => {});
      }
      if (u.cancel_at_period_end || now > graceEnd) {
        await updateUser(u.id, { plan: 'free', plan_renews_at: null, cancel_at_period_end: 0, renewal_reminder_sent: 0, usage_alert_sent: 0 });
        sendEmail(u.email, 'Your account has been downgraded to Free',
          renderEmail('downgraded', { SUBJECT: 'Account downgraded to Free', NAME: u.name })
        ).catch(() => {});
      }
    }
  } catch(err) {
    console.error('[Dunning error]', err.message);
  }
}

// ── Usage alerts ──────────────────────────────────────────────────────────────
async function checkUsageAlert(userId) {
  try {
    const user = await getUserById(userId);
    if (!user || !isPaidPlan(user.plan) || user.usage_alert_sent) return;
    const plan = normalizePlan(user.plan);
    const limits = getEffectivePlanLimits(plan);
    if (limits.clonesPerMonth === Infinity) return;
    const used = await clonesUsedThisPeriod(user);
    const pct = used / limits.clonesPerMonth;
    if (pct >= 0.8) {
      await updateUser(userId, { usage_alert_sent: 1 });
      const s = getCachedSettings();
      const appUrl = s.app_url || `http://localhost:${PORT}`;
      sendEmail(user.email, "You've used 80% of your monthly clone quota",
        renderEmail('usage-alert', { SUBJECT: "You've used 80% of your quota", NAME: user.name, USED: String(used), LIMIT: String(limits.clonesPerMonth), PCT: String(Math.round(pct * 100)) })
      ).catch(() => {});
    }
  } catch {}
}

// ── Helpers ───────────────────────────────────────────────────────────────────
// Vercel/Lambda: writable space is /tmp only. Local/Render can use ./output.
const OUTPUT_DIR = resolve(
  process.env.CLONYFY_OUTPUT_DIR
    || (IS_SERVERLESS ? join(tmpdir(), 'clonyfy-output') : './output'),
);

function ensureOutputDir() {
  mkdirSync(OUTPUT_DIR, { recursive: true });
}

// Ephemeral disks fill up with old clones. Before each new clone we wipe every
// clone directory except the ones in `keepDirs` (active jobs). Safe locally —
// no-op when there's nothing old.
function cleanupTmpClones(keepDirs = []) {
  try {
    if (!existsSync(OUTPUT_DIR)) return;
    const keepSet = new Set(keepDirs.map(d => String(d).replace(/[\\/]+$/, '')));
    const entries = readdirSync(OUTPUT_DIR, { withFileTypes: true });
    let freed = 0;
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const full = join(OUTPUT_DIR, ent.name);
      if (keepSet.has(full)) continue;
      try {
        // Best-effort cumulative size (capped) for logging
        rmSync(full, { recursive: true, force: true });
        freed++;
      } catch {}
    }
    if (freed > 0) console.log(`[tmp cleanup] removed ${freed} old clone dir(s) from ${OUTPUT_DIR}`);
  } catch (err) {
    console.warn('[tmp cleanup] failed:', err?.message || err);
  }
}

function cleanupServerlessTemp(keepDirs = []) {
  cleanupTmpClones(keepDirs);
  if (!IS_SERVERLESS) return;
  try {
    const tmp = tmpdir();
    for (const ent of readdirSync(tmp, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const name = ent.name;
      if (!/^(playwright|chromium|puppeteer|chrome|clonyfy-figma)/i.test(name)) continue;
      try {
        rmSync(join(tmp, name), { recursive: true, force: true });
      } catch {}
    }
  } catch (err) {
    console.warn('[tmp cleanup] serverless temp failed:', err?.message || err);
  }
}

async function offloadCloneArtifact(outDir, event) {
  if (!event?.absPath || !existsSync(event.absPath)) return;
  const relPath = String(event.relPath || '').replace(/\\/g, '/');
  if (!relPath) return;
  const data = readFileSync(event.absPath);
  const storagePath = cloneStoragePath(outDir, relPath);
  await uploadCloneFileWithRetry(storagePath, data, contentTypeForPath(relPath));
  if (event.kind === 'page' || event.kind === 'asset') {
    try { rmSync(event.absPath, { force: true }); } catch {}
  }
}

async function uploadCloneFileWithRetry(storagePath, data, contentType, attempts = 4) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      await uploadCloneFile(storagePath, data, contentType);
      return;
    } catch (err) {
      lastErr = err;
      if (i + 1 < attempts) {
        await new Promise((resolve) => setTimeout(resolve, 250 * (i + 1)));
      }
    }
  }
  throw lastErr;
}

function createCloneOffloadQueue(outDir, onWarn) {
  const pending = new Set();
  let serial = Promise.resolve();

  function offload(event) {
    const task = serial.then(async () => {
      await offloadCloneArtifact(outDir, event);
    }).catch((err) => {
      const critical = event?.kind === 'page' || event?.kind === 'route-map' || event?.kind === 'manifest';
      if (critical) throw err;
      onWarn?.(`Could not offload ${event?.relPath}: ${err?.message || err}`);
    });
    serial = task.catch(() => {});
    pending.add(task);
    task.finally(() => pending.delete(task));
    return task;
  }

  return {
    offload,
    flush: async () => {
      const results = await Promise.allSettled([...pending]);
      const hardFail = results.find((r) => r.status === 'rejected');
      if (hardFail) throw hardFail.reason;
    },
  };
}

async function verifyCloneReadableWithRetry(outDir, attempts = 5) {
  let last = { ok: false, error: 'Unknown error' };
  for (let i = 0; i < attempts; i++) {
    last = await verifyCloneReadable(outDir);
    if (last.ok) return last;
    if (i + 1 < attempts) {
      await new Promise((resolve) => setTimeout(resolve, 400 * (i + 1)));
    }
  }
  return last;
}

/** Best-effort page count from disk or persisted storage (route-map / captured-pages). */
async function countClonePagesBestEffort(outDir) {
  try {
    const readable = await verifyCloneReadable(outDir);
    if (readable?.ok && readable.pages > 0) return readable.pages;
  } catch {}
  try {
    const pagesDir = join(outDir, 'captured-pages');
    if (existsSync(pagesDir)) {
      const n = readdirSync(pagesDir).filter(
        (f) => f.endsWith('.html') && f !== '__login__.html' && f !== '__register__.html',
      ).length;
      if (n > 0) return n;
    }
  } catch {}
  try {
    const map = (await loadRouteMapAsync(outDir)) || (await inferRouteMapFromCapturedPages(outDir));
    if (map && Object.keys(map).length) return new Set(Object.values(map)).size;
  } catch {}
  return 0;
}

const _fileCache = new Map();
/** Inject public frontend config (e.g. Community plugin URL after Figma publish). */
function injectPublicRuntimeConfig(html) {
  if (!html) return html;
  const figmaPluginUrl = String(process.env.FIGMA_COMMUNITY_PLUGIN_URL || '').trim();
  const script = `<script>window.__CLONYFY_FIGMA_PLUGIN_URL__=${JSON.stringify(figmaPluginUrl)};</script>`;
  if (/window\.__CLONYFY_FIGMA_PLUGIN_URL__\s*=/.test(html)) {
    return html.replace(
      /<script>\s*window\.__CLONYFY_FIGMA_PLUGIN_URL__\s*=\s*[^;]*;\s*<\/script>/i,
      script,
    );
  }
  if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, `${script}\n</head>`);
  return `${script}\n${html}`;
}

function serveFile(res, filePath, contentType, cacheSecs = 0) {
  try {
    let data = _fileCache.get(filePath);
    if (!data) {
      data = readFileSync(filePath);
      if (cacheSecs > 0) _fileCache.set(filePath, data);
    }
    if (String(contentType || '').toLowerCase().includes('text/html')) {
      let html = data.toString('utf8');
      html = injectPublicRuntimeConfig(html);
      data = Buffer.from(html, 'utf8');
    }
    const headers = { 'Content-Type': contentType };
    if (String(contentType || '').toLowerCase().includes('text/html')) {
      headers['Cache-Control'] = 'no-store, no-cache, must-revalidate, max-age=0';
    }
    if (cacheSecs > 0) headers['Cache-Control'] = `public, max-age=${cacheSecs}`;
    res.writeHead(200, headers);
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
}

function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

/** Return a Figma scene inline, or via signed/chunked Storage when too large for a direct response. */
async function respondWithFigmaScene(res, scene, user) {
  const slimmed = slimFigmaSceneForTransport(scene);
  if (!Array.isArray(slimmed.nodes) || !slimmed.nodes.length) {
    return json(res, { error: 'Empty scene — this page has no exportable layers. Re-clone or open a page with visible content.' }, 422);
  }
  const payload = JSON.stringify({ ok: true, scene: slimmed });
  const SAFE = 3 * 1024 * 1024;
  if (!IS_SERVERLESS || payload.length <= SAFE) {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(payload),
    });
    res.end(payload);
    return;
  }

  const tmpPath = join(tmpdir(), `clonyfy-figma-scene-${randomUUID()}.json`);
  writeFileSync(tmpPath, payload);
  try {
    const delivered = await uploadExportZipForDownload(
      `figma-scenes/${user.id}/${randomUUID().slice(0, 8)}`,
      tmpPath,
      'scene.json',
    );
    return json(res, { ok: true, kind: 'figma-scene-ref', sceneMeta: { nodes: slimmed.nodes.length, name: slimmed.name }, ...delivered });
  } catch (err) {
    if (isStorageSizeLimitError(err)) {
      // Last resort: strip all embedded bitmaps and return a tiny layout scene.
      const tiny = slimFigmaSceneForTransport(slimmed, 500_000);
      const walk = (nodes) => {
        for (const node of nodes || []) {
          if (node.type === 'IMAGE') {
            node.type = 'RECT';
            node.fill = '#c4c4c4';
            delete node.src;
            delete node.objectFit;
          }
          if (Array.isArray(node.children)) walk(node.children);
        }
      };
      walk(tiny.nodes);
      return json(res, { ok: true, scene: tiny, warning: 'Large images were replaced with placeholders so Figma export could complete.' });
    }
    throw err;
  } finally {
    try { rmSync(tmpPath, { force: true }); } catch {}
  }
}

function isInsideOutputDir(candidate) {
  return isInsideDir(OUTPUT_DIR, candidate);
}

function isInsideDir(baseDir, candidate) {
  const base = resolve(baseDir);
  const resolved = resolve(candidate || '');
  return resolved === base || resolved.startsWith(base + '\\') || resolved.startsWith(base + '/');
}

/** Stable folder name for a clone output path (works across hosts / redeploys). */
function outDirBasename(outDir) {
  const parts = String(outDir || '').replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || '';
}

/**
 * Normalize client/DB outDir to an absolute path under OUTPUT_DIR.
 * Accepts absolute paths, relative paths, or bare folder names so preview/ZIP
 * keep working after Render redeploys change the absolute prefix.
 */
function resolveCloneOutDir(candidate) {
  const raw = String(candidate || '').trim();
  if (!raw) return '';
  if (isInsideOutputDir(raw)) return resolve(raw);
  const base = outDirBasename(raw);
  if (!base || base === '..' || base.includes('..')) return '';
  // Clone folders look like www-shopify-com-a1b2c3 or builder-…
  if (!/^[A-Za-z0-9._-]+$/.test(base)) return '';
  const mapped = resolve(OUTPUT_DIR, base);
  return isInsideOutputDir(mapped) ? mapped : '';
}

function sameCloneOutDir(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const ba = outDirBasename(a);
  const bb = outDirBasename(b);
  return !!ba && ba === bb;
}

function normalizeCloneRelPath(input, allowedPrefixes = []) {
  const normalized = String(input || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/')
    .replace(/\/+$/g, '');
  if (!normalized || normalized.length > 500) throw new Error('Invalid clone file path');
  if (/[\x00-\x1F]/.test(normalized)) throw new Error('Invalid clone file path');
  const parts = normalized.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) throw new Error('Invalid clone file path');
  if (allowedPrefixes.length && !allowedPrefixes.some(prefix => normalized === prefix || normalized.startsWith(prefix + '/'))) {
    throw new Error('Invalid clone file path');
  }
  return normalized;
}

function posixCloneRel(...parts) {
  const joined = parts
    .map((part) => String(part ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').replace(/[\x00-\x1F]/g, ''))
    .filter(Boolean)
    .join('/');
  return normalizeCloneRelPath(joined);
}

function capturedPageStorageRel(filename) {
  let name = String(filename || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/[\x00-\x1F]/g, '').trim();
  if (name.startsWith('captured-pages/')) name = name.slice('captured-pages/'.length);
  if (!name) throw new Error('Page file missing');
  return posixCloneRel('captured-pages', name);
}

function assetStorageRel(input) {
  let rel = String(input || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/[\x00-\x1F]/g, '').trim();
  if (rel.startsWith('public/')) rel = rel.slice('public/'.length);
  const parts = rel.split('/').filter((part) => part && part !== '.' && part !== '..');
  if (!parts.length || parts[0] !== '_assets' || parts.length < 2) return null;
  return posixCloneRel('public', ...parts);
}

/** Preferred storage key: basename only (stable across absolute path changes). */
function cloneStoragePrefix(outDir) {
  const base = outDirBasename(outDir) || String(outDir || '');
  return createHash('sha1').update(base).digest('hex').slice(0, 24);
}

/** Legacy key used before basename-stable prefixes (full absolute outDir). */
function legacyCloneStoragePrefix(outDir) {
  return createHash('sha1').update(String(outDir || '')).digest('hex').slice(0, 24);
}

function cloneStoragePrefixes(outDir) {
  const preferred = cloneStoragePrefix(outDir);
  const legacy = legacyCloneStoragePrefix(outDir);
  return preferred === legacy ? [preferred] : [preferred, legacy];
}

function cloneStoragePath(outDir, relPath) {
  return `${cloneStoragePrefix(outDir)}/${normalizeCloneRelPath(relPath)}`;
}

/** Deletes a clone completely: output folder, stored copies, share links, job snapshot, DB row. */
async function purgeClone({ outDir = null, cloneId = null } = {}) {
  const dir = outDir ? resolveCloneOutDir(outDir) : '';
  if (dir && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  for (const [id, job] of jobs.entries()) {
    if ((dir && sameCloneOutDir(job.outDir, dir)) || (cloneId && id === cloneId)) jobs.delete(id);
  }
  await purgeCloneArtifacts({ outDir: dir || outDir, prefixes: outDir ? cloneStoragePrefixes(dir || outDir) : [], jobId: cloneId });
  if (cloneId) await deleteCloneById(cloneId);
}

async function purgeUserClones(userId) {
  for (const c of await getClonesByUser(userId).catch(() => [])) {
    await purgeClone({ outDir: c.out_dir, cloneId: c.id }).catch((err) => console.error('[purge clone]', c.id, err.message));
  }
  await deleteUserClones(userId);
}

function cloneStoragePathCandidates(outDir, relPath) {
  const rel = normalizeCloneRelPath(relPath);
  return cloneStoragePrefixes(outDir).map((prefix) => `${prefix}/${rel}`);
}

function cloneFileListStoragePath(outDir) {
  return cloneStoragePath(outDir, '__files.json');
}

function cloneAssetToken(outDir) {
  const key = outDirBasename(outDir) || String(outDir || '');
  return createHash('sha256').update(`${key}:${PASSWORD_PEPPER}`).digest('hex').slice(0, 32);
}

/* ── Script-enabled previews ───────────────────────────────────────────────────
 * The original site's JavaScript may only run on an origin that holds nothing of
 * value: PREVIEW_ORIGIN (e.g. https://preview.clonyfy.com), or — in local dev — the
 * API origin when the dashboard lives on a different origin. Those pages are
 * authorized by a short-lived, clone-scoped preview token, never a login token. */
const PREVIEW_TOKEN_TTL_MS = 6 * 60 * 60 * 1000;

function previewOriginUrl() {
  return String(process.env.PREVIEW_ORIGIN || '').trim().replace(/\/$/, '');
}

function requestHost(req) {
  return String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
}

/**
 * The server's own headless browser (editor animation/canvas backfill) opens interactive
 * previews at http://127.0.0.1:PORT — not the preview host — so it needs the file mirror
 * there too. Only a direct local connection to a loopback Host qualifies (never via nginx).
 */
function isLoopbackRequest(req) {
  const peer = String(req.socket?.remoteAddress || '');
  const host = requestHost(req).replace(/:\d+$/, '');
  return /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(peer) && /^(127\.0\.0\.1|localhost|\[::1\])$/.test(host)
    && !req.headers['x-forwarded-for'];
}

function isPreviewHostRequest(req) {
  const origin = previewOriginUrl();
  if (!origin) return false;
  try { return new URL(origin).host.toLowerCase() === requestHost(req); } catch { return false; }
}

function previewTokenSignature(payload) {
  return createHmac('sha256', PASSWORD_PEPPER).update(`clone-preview:${payload}`).digest('base64url').slice(0, 32);
}

/** `scripts` is decided at issue time (isolated origin) and baked into the signature. */
function createPreviewToken(outDir, { scripts }) {
  const exp = (Date.now() + PREVIEW_TOKEN_TTL_MS).toString(36);
  const flags = scripts ? 's' : '-';
  return `${exp}.${flags}.${previewTokenSignature(`${outDirBasename(outDir)}|${exp}|${flags}`)}`;
}

/**
 * The clone preview page — exactly what "Preview" opens. Share links embed this same
 * page, so a shared clone behaves like the preview: captured pages, the "not cloned yet"
 * notice for pages that weren't captured, and the site's own scripts only when the
 * preview never shares an origin with the dashboard (which holds the login).
 * `embedderOrigin` is the origin the preview is opened from.
 */
function clonePreviewPageUrl(req, outDir, route, embedderOrigin = '') {
  const base = previewOriginUrl() || apiPublicUrl(req).replace(/\/$/, '');
  let scripts = false;
  try {
    scripts = !!previewOriginUrl() || (!!embedderOrigin && new URL(base).origin !== embedderOrigin);
  } catch {}
  const qs = new URLSearchParams({
    outDir: outDirBasename(outDir),
    route: String(route || '/'),
    pt: createPreviewToken(outDir, { scripts }),
  });
  if (scripts) qs.set('scripts', '1');
  return { url: `${base}/api/page?${qs.toString()}`, scripts };
}

/** Origin of the dashboard app (where Preview is opened from). */
function frontendAppOrigin() {
  for (const raw of [process.env.FRONTEND_URL, process.env.PUBLIC_APP_URL]) {
    try { if (raw) return new URL(String(raw).split(',')[0].trim()).origin; } catch {}
  }
  return '';
}

const MOTION_STATE_FILE = 'motion-backfill.json';
const motionBackfills = new Map();

/**
 * The editor plays a page's scroll animations from the timeline recorded at capture.
 * Pages captured without one (older clones, lost recordings) get it recorded once, the
 * first time they're opened in the editor: from the interactive preview, where the
 * site's own JS still animates the original markup. The result is saved into the page,
 * so the offline preview and share links play it too. Never blocks longer than ~75s.
 */
async function ensureMotionTimeline(outDir, filename, route, data) {
  const html = data.toString('utf8');
  const needTimeline = !/id=["']__clonyfy_scroll_timeline__["']/.test(html);
  // A <canvas> the capture couldn't shoot (WebGL backgrounds) is empty without site JS.
  const needCanvas = /<canvas\b[^>]*data-clonyfy-canvas-id/i.test(html);
  if (!needTimeline && !needCanvas) return data;
  const key = `${outDir}|${filename}`;
  if (motionBackfills.has(key)) return motionBackfills.get(key);
  const job = (async () => {
    const stateData = await readCloneFile(outDir, MOTION_STATE_FILE).catch(() => null);
    const state = stateData ? safeJsonParse(stateData.toString('utf8'), {}) : {};
    const timelineKey = filename;
    const canvasKey = `${filename}#canvas`;
    const doTimeline = needTimeline && !state[timelineKey];
    const doCanvas = needCanvas && !state[canvasKey];
    if (!doTimeline && !doCanvas) return data; // tried before
    const remember = async (status) => {
      if (doTimeline) state[timelineKey] = status.timeline || status.all;
      if (doCanvas) state[canvasKey] = status.canvas || status.all;
      await writeCloneFile(outDir, MOTION_STATE_FILE, JSON.stringify(state), 'application/json').catch(() => {});
    };
    // Recording needs the site's JS on its original server HTML (retired once the page is edited).
    const modesData = await readCloneFile(outDir, 'preview-mode.json').catch(() => null);
    const modes = modesData ? safeJsonParse(modesData.toString('utf8'), {}) : {};
    const serverData = modes?.[filename] === 'offline'
      ? null
      : await readCloneFile(outDir, join('captured-pages', filename.replace(/\.html$/i, '.server.html'))).catch(() => null);
    if (!serverData?.length) { await remember({ all: 'no-interactive-preview' }); return data; }
    const qs = new URLSearchParams({
      outDir: outDirBasename(outDir),
      route,
      pt: createPreviewToken(outDir, { scripts: true }),
      scripts: '1',
    });
    const result = await backfillPageMedia(`http://127.0.0.1:${PORT}/api/page?${qs}`, html, {
      timeoutMs: 75_000,
      timeline: doTimeline,
      canvases: doCanvas,
    });
    if (!result.html) { await remember({ all: result.reason || 'none' }); return data; }
    for (const f of result.files) {
      await writeCloneFile(outDir, join('public', '_assets', f.name), f.data, contentTypeForPath(f.name));
    }
    await writeCloneFile(outDir, join('captured-pages', filename), result.html, 'text/html; charset=utf-8');
    _mirrorIndexCache.delete(outDir);
    await remember({
      timeline: result.tracks || result.regions ? `added ${result.tracks} tracks, ${result.regions} regions` : (result.reason || 'none'),
      canvas: result.canvases ? `added ${result.canvases} canvas loop(s)` : 'none',
    });
    console.log(`[motion] ${outDirBasename(outDir)} ${route}: recorded ${result.tracks} animation tracks, ${result.regions} regions, ${result.canvases} canvas loop(s)`);
    return Buffer.from(result.html, 'utf8');
  })().catch((err) => {
    console.warn('[motion] backfill failed:', err?.message || err);
    return data;
  }).finally(() => motionBackfills.delete(key));
  motionBackfills.set(key, job);
  return job;
}

function readPreviewToken(outDir, token) {
  const [exp, flags, sig] = String(token || '').split('.');
  if (!exp || !flags || !sig) return null;
  const expMs = parseInt(exp, 36);
  if (!Number.isFinite(expMs) || expMs < Date.now()) return null;
  const expected = Buffer.from(previewTokenSignature(`${outDirBasename(outDir)}|${exp}|${flags}`));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  return { scripts: flags === 's' };
}

/* Interactive previews serve the clone's captured files at their ORIGINAL paths
 * (/_next/static/chunks/x.js, /assets/app.js…): bundler runtimes match chunks by URL,
 * so remapped addresses leave the site's JS waiting forever. The clone is identified
 * by a cookie set on the preview origin (which holds no login) or by the Referer. */
const PREVIEW_COOKIE = 'clonyfy_preview';
const PREVIEW_CDN_PREFIX = '/__clonyfy_cdn/';

/** Point captured cross-origin URLs at the preview's CDN mirror (attributes + CSS only). */
function mirrorCdnUrls(text, cdnByUrl, { css = false } = {}) {
  if (!cdnByUrl?.size) return text;
  const map = (raw) => {
    const value = String(raw || '').trim();
    if (!/^(https?:)?\/\//i.test(value)) return null;
    try {
      const u = new URL(value, 'https://x.invalid');
      return cdnByUrl.get(u.origin + u.pathname + u.search) || cdnByUrl.get(u.origin + u.pathname) || null;
    } catch { return null; }
  };
  const rewriteCss = (s) => String(s).replace(/url\(\s*(['"]?)([^'")\s]+)\1\s*\)/gi, (m, q, v) => {
    const hit = map(v);
    return hit ? `url(${q}${hit}${q})` : m;
  });
  if (css) return rewriteCss(text);
  let out = String(text || '');
  // Attributes (never script bodies — framework data streams must stay byte-identical).
  out = out.replace(/(\s(?:src|href|poster|data-src)\s*=\s*)(["'])([^"']*)\2/gi, (m, pre, q, v) => {
    const hit = map(v);
    return hit ? `${pre}${q}${hit}${q}` : m;
  });
  out = out.replace(/(\s(?:srcset|imagesrcset|data-srcset)\s*=\s*)(["'])([^"']*)\2/gi, (m, pre, q, list) => {
    const next = list.split(/,\s+|(?<=\s[\d.]+[wxh]),/).map((part) => {
      const seg = part.trim();
      const sp = seg.search(/\s/);
      const u = sp === -1 ? seg : seg.slice(0, sp);
      const hit = map(u);
      return hit ? hit + (sp === -1 ? '' : seg.slice(sp)) : seg;
    }).join(', ');
    return `${pre}${q}${next}${q}`;
  });
  // Inline <style> blocks (@font-face sources, backgrounds).
  out = out.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_m, open, body, close) => open + rewriteCss(body) + close);
  return out;
}
/**
 * The site's own JS builds many URLs at runtime (React <img src>, srcset, fetch of JSON /
 * Lottie data) — the static rewrite above never sees them, so they went to the live CDN:
 * slow, blocked, or gone. Route every captured CDN file to the clone's copy at the moment
 * the page asks for it. Runs first in <head>, before any site script.
 */
function injectRuntimeCdnMirror(html, cdnByUrl) {
  if (!cdnByUrl?.size) return html;
  const json = JSON.stringify(Object.fromEntries(cdnByUrl)).replace(/</g, '\u003c');
  const tag = `<script data-clonyfy-cdn-mirror>(${cdnMirrorRuntime.toString()})(${json});</script>`;
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => `${m}${tag}`) : tag + html;
}

/** Runs in the preview page (serialized with toString — keep it self-contained). */
function cdnMirrorRuntime(M) {
  if (window.__clonyfyCdnMirror) return;
  window.__clonyfyCdnMirror = 1;
  function m(v) {
    if (typeof v !== 'string' || !/^(https?:)?\/\//i.test(v)) return v;
    try {
      var u = new URL(v, location.href);
      return M[u.origin + u.pathname + u.search] || M[u.origin + u.pathname] || v;
    } catch (e) { return v; }
  }
  function ms(v) {
    if (typeof v !== 'string') return v;
    return v.split(/,\s+|(?<=\s[\d.]+[wxh]),/).map(function (p) {
      p = p.trim();
      var i = p.search(/\s/);
      return i < 0 ? m(p) : m(p.slice(0, i)) + p.slice(i);
    }).join(', ');
  }
  var setAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (n, v) {
    var k = String(n).toLowerCase();
    if (k === 'src' || k === 'href' || k === 'poster' || k === 'data') v = m(String(v));
    else if (k === 'srcset' || k === 'imagesrcset') v = ms(String(v));
    return setAttr.call(this, n, v);
  };
  function hook(C, prop, fn) {
    try {
      var d = C && Object.getOwnPropertyDescriptor(C.prototype, prop);
      if (!d || !d.set) return;
      Object.defineProperty(C.prototype, prop, {
        configurable: true,
        enumerable: d.enumerable,
        get: d.get,
        set: function (v) { d.set.call(this, fn(v)); },
      });
    } catch (e) { /* ignore */ }
  }
  hook(window.HTMLImageElement, 'src', m);
  hook(window.HTMLImageElement, 'srcset', ms);
  hook(window.HTMLSourceElement, 'src', m);
  hook(window.HTMLSourceElement, 'srcset', ms);
  hook(window.HTMLVideoElement, 'poster', m);
  hook(window.HTMLMediaElement, 'src', m);
  hook(window.HTMLLinkElement, 'href', m);
  hook(window.HTMLScriptElement, 'src', m);
  var nativeFetch = window.fetch;
  if (nativeFetch) {
    window.fetch = function (input, init) {
      try {
        if (typeof input === 'string') input = m(input);
        else if (input && input.url && m(input.url) !== input.url) input = new Request(m(input.url), input);
      } catch (e) { /* ignore */ }
      return nativeFetch.call(this, input, init);
    };
  }
  var open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    arguments[1] = m(String(url));
    return open.apply(this, arguments);
  };
}

const _mirrorIndexCache = new Map(); // outDir → { exp, targetOrigin, byPath }

async function previewMirrorIndex(outDir) {
  const hit = _mirrorIndexCache.get(outDir);
  if (hit && hit.exp > Date.now()) return hit;
  const { assetSources, targetOrigin } = await buildPreviewAssetContext(outDir);
  const origin = String(targetOrigin || '').replace(/\/$/, '');
  const byPath = new Map();
  // Captured files from OTHER domains (CDN fonts/CSS/images) are served under
  // /__clonyfy_cdn/<host>/<path>: live CDNs often refuse fonts to foreign origins.
  const cdnByUrl = new Map(); // absolute original URL (with and without query) → mirror path
  for (const [relPath, original] of assetSources || []) {
    let u;
    try { u = new URL(original); } catch { continue; }
    if (!/^https?:$/.test(u.protocol)) continue;
    const local = relPath.startsWith('public/') ? relPath : `public/${relPath.replace(/^\/+/, '')}`;
    if (u.origin === origin) {
      byPath.set(u.pathname + u.search, local);
      if (!byPath.has(u.pathname)) byPath.set(u.pathname, local);
      continue;
    }
    const mirrorPath = `${PREVIEW_CDN_PREFIX}${u.host}${u.pathname}`;
    byPath.set(mirrorPath + u.search, local);
    if (!byPath.has(mirrorPath)) byPath.set(mirrorPath, local);
    cdnByUrl.set(u.origin + u.pathname + u.search, mirrorPath + u.search);
    if (!cdnByUrl.has(u.origin + u.pathname)) cdnByUrl.set(u.origin + u.pathname, mirrorPath);
  }
  const entry = { exp: Date.now() + 60_000, targetOrigin: origin, byPath, cdnByUrl };
  _mirrorIndexCache.set(outDir, entry);
  if (_mirrorIndexCache.size > 200) _mirrorIndexCache.delete(_mirrorIndexCache.keys().next().value);
  return entry;
}

/**
 * Interactive preview asked for a file the clone didn't save (the site's JS loads it later).
 * Fetch it from the original server and stream it back on the preview origin. Sending the
 * browser to the original instead (302) fails on every site that sends
 * Cross-Origin-Resource-Policy: same-origin — videos, images and models then never load.
 * Private/internal addresses are refused at connect time (checked in `lookup`, so DNS
 * can't be swapped between the check and the request). Returns false when it can't serve.
 */
const PREVIEW_PROXY_HOPS = 3;
function previewProxyLookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  if (isBlockedHostname(hostname)) return callback(Object.assign(new Error('blocked host'), { code: 'EBLOCKED' }));
  dnsLookup(hostname, { all: true }).then((addrs) => {
    const ok = addrs.filter((a) => !isPrivateIp(a.address));
    if (!ok.length || ok.length !== addrs.length) throw Object.assign(new Error('private address'), { code: 'EBLOCKED' });
    if (options && options.all) return callback(null, ok);
    return callback(null, ok[0].address, ok[0].family);
  }).catch((err) => callback(err));
}
function proxyPreviewMiss(req, res, absUrl, hop = 0) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(absUrl); } catch { return resolve(false); }
    if (!/^https?:$/.test(u.protocol) || hop > PREVIEW_PROXY_HOPS) return resolve(false);
    const mod = u.protocol === 'http:' ? httpRequestPlain : httpsRequest;
    const headers = {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
      Accept: String(req.headers.accept || '*/*'),
      Referer: `${u.origin}/`,
    };
    if (req.headers.range) headers.Range = String(req.headers.range);
    const up = mod(u, { method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers, lookup: previewProxyLookup, timeout: 20_000 }, (r) => {
      const code = r.statusCode || 502;
      if (code >= 300 && code < 400 && r.headers.location) {
        r.resume();
        let next;
        try { next = new URL(r.headers.location, u).href; } catch { return resolve(false); }
        return proxyPreviewMiss(req, res, next, hop + 1).then(resolve);
      }
      if (code !== 200 && code !== 206) { r.resume(); return resolve(false); }
      const out = { 'Cache-Control': 'public, max-age=3600', 'Accept-Ranges': r.headers['accept-ranges'] || 'bytes' };
      for (const h of ['content-type', 'content-length', 'content-range', 'last-modified', 'etag']) {
        if (r.headers[h]) out[h.replace(/(^|-)\w/g, (m) => m.toUpperCase())] = r.headers[h];
      }
      res.writeHead(code, out);
      if (req.method === 'HEAD') { r.resume(); res.end(); return resolve(true); }
      r.pipe(res);
      r.on('error', () => { try { res.destroy(); } catch {} });
      res.on('close', () => { try { r.destroy(); } catch {} });
      r.on('end', () => resolve(true));
    });
    up.on('timeout', () => up.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    up.on('error', () => { if (!res.headersSent) resolve(false); else { try { res.destroy(); } catch {} resolve(true); } });
    req.on('close', () => { if (!res.writableEnded) up.destroy(); });
    up.end();
  });
}

/** Which clone a mirrored-file request belongs to (preview page Referer, else cookie). */
function previewMirrorTarget(req) {
  const fromParams = (params) => {
    const outDir = resolveCloneOutDir(params.get('outDir'));
    const grant = outDir ? readPreviewToken(outDir, params.get('pt')) : null;
    return grant?.scripts ? outDir : null;
  };
  try {
    const ref = new URL(String(req.headers.referer || ''));
    if (ref.host.toLowerCase() === requestHost(req)) {
      const outDir = fromParams(ref.searchParams);
      if (outDir) return outDir;
    }
  } catch {}
  const raw = readRequestCookie(req, PREVIEW_COOKIE);
  if (!raw) return null;
  return fromParams(new URLSearchParams(raw));
}

/**
 * The preview serves captured copies of the site's CSS/JS (url() rewritten, CDN mirrored),
 * so their bytes never match the original `integrity` hashes: the browser then refused the
 * main stylesheet (every Webflow site ships one with SRI) and the page sat on its loader.
 */
function stripSubresourceIntegrity(html) {
  return String(html || '').replace(/<(link|script)\b[^>]*>/gi, (tag) => tag.replace(/\s+integrity\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, ''));
}

/** The original server HTML with only what an interactive preview needs added. */
function renderLivePreviewHtml(html, outDir, { routes = [], livePath = '/', targetOrigin = '', aliasHosts = [] } = {}) {
  const path = String(livePath || '/').split(/[?#]/)[0].replace(/\.html?$/i, '') || '/';
  // Runs before any site script: flag live mode, then show the page under its real path
  // (keeping the preview query) — client-side routers render nothing for "/api/page".
  const flag = '<script data-clonyfy-live-scripts>window.__clonyfyLiveScripts=true;'
    + `try{var q=new URLSearchParams(location.search);q.set("route",${JSON.stringify(path)});`
    + `history.replaceState(history.state,"",${JSON.stringify(path)}+"?"+q.toString()+location.hash)}catch(e){}</script>`;
  let out = stripSubresourceIntegrity(String(html || ''));
  out = /<head[^>]*>/i.test(out) ? out.replace(/<head[^>]*>/i, (m) => `${m}${flag}`) : flag + out;
  // Link clicks to captured pages load them as previews; everything else is the site's.
  return injectBeforeBodyEnd(out, previewNavigationPatch(outDir, targetOrigin, routes, aliasHosts));
}

/** Paths a preview-only host may serve; everything else 404s there. */
function isThirdPartyContentPath(pathname) {
  return pathname === '/api/page' || pathname === '/api/asset' || pathname === '/api/share-page'
    || pathname === '/api/live-page' || pathname === '/api/live-proxy'
    || pathname.startsWith('/api/live-site/') || pathname.startsWith('/_assets/');
}

function isPreviewSurfacePath(pathname) {
  return pathname === '/api/page' || pathname === '/api/asset' || pathname === '/api/health'
    || pathname.startsWith('/_assets/');
}

function cloneAssetTokenMatches(outDir, token) {
  if (!token) return false;
  if (token === cloneAssetToken(outDir)) return true;
  // Legacy tokens hashed the full absolute path.
  const legacy = createHash('sha256').update(`${String(outDir || '')}:${PASSWORD_PEPPER}`).digest('hex').slice(0, 32);
  return token === legacy;
}

function contentTypeForPath(filePath) {
  const ext = filePath.match(/\.\w+$/)?.[0]?.toLowerCase();
  return {
    '.html': 'text/html; charset=utf-8',
    '.json': 'application/json',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.svg': 'image/svg+xml',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.eot': 'application/vnd.ms-fontobject',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.avif': 'image/avif',
    // Module scripts and wasm are refused by the browser under the wrong type.
    '.mjs': 'application/javascript',
    '.wasm': 'application/wasm',
    '.otf': 'font/otf',
    '.glb': 'model/gltf-binary',
    '.gltf': 'model/gltf+json',
    '.mp3': 'audio/mpeg',
    '.m4a': 'audio/mp4',
    '.ogg': 'audio/ogg',
    '.wav': 'audio/wav',
    '.mov': 'video/quicktime',
    '.txt': 'text/plain; charset=utf-8',
    '.xml': 'application/xml',
    '.pdf': 'application/pdf',
  }[ext] || 'application/octet-stream';
}

/** storagePath → "size:mtime" of the last successful upload (mid-clone syncs skip unchanged files). */
const persistedFileStamps = new Map();

async function persistCloneOutput(outDir, options = {}) {
  const incremental = !!options.incremental;
  const deferAssets = !!options.deferAssets;
  const assetsOnly = !!options.assetsOnly;
  const requireCritical = options.requireCritical !== false;
  if (!isInsideOutputDir(outDir) || !existsSync(outDir)) {
    if (requireCritical && !assetsOnly) throw new Error('Output folder missing on disk — cannot persist clone');
    return { uploaded: 0, total: 0 };
  }
  const files = [];
  const addFile = (rel) => {
    const abs = join(outDir, rel);
    if (existsSync(abs) && statSync(abs).isFile()) files.push({ rel: rel.replace(/\\/g, '/'), abs });
  };
  addFile('route-map.json');
  addFile('manifest.json');
  const walk = (baseRel) => {
    const baseAbs = join(outDir, baseRel);
    if (!existsSync(baseAbs)) return;
    for (const entry of readdirSync(baseAbs, { withFileTypes: true })) {
      const rel = join(baseRel, entry.name);
      const abs = join(outDir, rel);
      if (entry.isDirectory()) walk(rel);
      else if (entry.isFile()) files.push({ rel: rel.replace(/\\/g, '/'), abs });
    }
  };
  walk('captured-pages');
  walk(join('public', '_assets'));

  let uploaded = 0;
  let skipped = 0;
  let fallbackSaved = 0;
  const failures = [];
  // Hosted Storage uploads time out on huge binaries — preview only needs HTML + modest assets.
  // Supabase Free global object cap is ~50MB; stay under that for every object.
  const maxAssetUploadBytes = IS_HOSTED ? 12 * 1024 * 1024 : 50 * 1024 * 1024;
  const maxObjectBytes = IS_HOSTED ? 45 * 1024 * 1024 : 50 * 1024 * 1024;

  const slimManifestBuffer = (buf) => {
    try {
      const parsed = JSON.parse(buf.toString('utf8'));
      const pages = Array.isArray(parsed?.pages) ? parsed.pages.map((page) => ({
        url: page?.url || '',
        route: page?.route || '',
        html: '',
        assets: Array.isArray(page?.assets)
          ? page.assets.map((a) => ({
            originalUrl: a?.originalUrl || a?.url || '',
            localPath: a?.localPath || a?.path || '',
            contentType: a?.contentType || '',
          })).filter((a) => a.originalUrl || a.localPath)
          : [],
        network: [],
        failedAssets: Array.isArray(page?.failedAssets) ? page.failedAssets.slice(0, 50) : [],
      })) : [];
      return Buffer.from(JSON.stringify({
        targetOrigin: parsed?.targetOrigin || '',
        capturedAt: parsed?.capturedAt || new Date().toISOString(),
        pages,
      }), 'utf8');
    } catch {
      return null;
    }
  };

  const uploadOne = async (file) => {
    const st = statSync(file.abs);
    const stamp = `${st.size}:${st.mtimeMs}`;
    const stampKey = cloneStoragePath(outDir, file.rel);
    if (incremental && persistedFileStamps.get(stampKey) === stamp) return;
    const beforeFailures = failures.length;
    await uploadOneInner(file, st.size);
    // Other uploads run in parallel, so only look for failures naming this file.
    const failed = failures.slice(beforeFailures).some((f) => String(f).startsWith(`${file.rel}:`) || String(f).startsWith(`${file.rel} `));
    if (!failed) {
      if (persistedFileStamps.size > 200_000) persistedFileStamps.clear();
      persistedFileStamps.set(stampKey, stamp);
    }
  };
  const uploadOneInner = async (file, size) => {
    const isPage = file.rel.startsWith('captured-pages/');
    const isRouteMap = file.rel === 'route-map.json';
    const isManifest = file.rel === 'manifest.json';
    // Pages + route-map are required for preview. Manifest is helpful but optional.
    const isRequiredCritical = isRouteMap || isPage;
    const isCritical = isRequiredCritical || isManifest;
    if (size > maxAssetUploadBytes && !isCritical) {
      skipped++;
      return;
    }
    if (size > maxObjectBytes && !isManifest && !isRequiredCritical) {
      skipped++;
      return;
    }
    const storagePath = cloneStoragePath(outDir, file.rel);
    let data = readFileSync(file.abs);
    if (isManifest && data.length > maxObjectBytes) {
      const slimmed = slimManifestBuffer(data);
      if (slimmed && slimmed.length <= maxObjectBytes) {
        data = slimmed;
        console.warn(`[clone storage] slimmed oversized manifest.json ${size} → ${data.length} bytes`);
      } else if (slimmed) {
        data = Buffer.from(JSON.stringify({
          targetOrigin: '',
          capturedAt: new Date().toISOString(),
          pages: [],
          truncated: true,
        }), 'utf8');
        console.warn(`[clone storage] replaced oversized manifest.json with stub (${size} bytes original)`);
      }
    }
    // Tiny JSON metadata: prefer DB text store first (avoids Free-tier Storage size quirks).
    if (isRouteMap && data.length <= 900_000) {
      try {
        await saveCloneTextFile(storagePath, data.toString('utf8'));
        // Also mirror under legacy prefix for older readers.
        const legacyPath = `${legacyCloneStoragePrefix(outDir)}/route-map.json`;
        if (legacyPath !== storagePath) {
          await saveCloneTextFile(legacyPath, data.toString('utf8')).catch(() => {});
        }
        fallbackSaved++;
        uploaded++;
      } catch (textErr) {
        failures.push(`${file.rel}: ${textErr?.message || textErr}`);
      }
      // Best-effort Storage copy; never fail the clone if text save succeeded.
      try {
        if (data.length <= maxObjectBytes) {
          await uploadCloneFileWithRetry(storagePath, data, contentTypeForPath(file.rel), 3);
        }
      } catch {}
      return;
    }
    if (data.length > maxObjectBytes) {
      if (isManifest) {
        skipped++;
        return;
      }
      failures.push(`${file.rel}: exceeds storage size cap (${data.length} bytes)`);
      return;
    }
    try {
      await uploadCloneFileWithRetry(storagePath, data, contentTypeForPath(file.rel), isRequiredCritical ? 6 : 4);
      uploaded++;
    } catch (err) {
      const msg = String(err?.message || err);
      if (isManifest) {
        console.warn(`[clone storage] optional ${file.rel} skipped: ${msg}`);
        return;
      }
      if (isRequiredCritical && data.length <= 900_000) {
        try {
          await saveCloneTextFile(storagePath, data.toString('utf8'));
          fallbackSaved++;
          uploaded++;
          console.warn(`[clone storage] ${file.rel} saved via text fallback after: ${msg}`);
          return;
        } catch (fallbackErr) {
          failures.push(`${file.rel}: ${msg}`);
          failures.push(`${file.rel} fallback: ${fallbackErr?.message || fallbackErr}`);
          return;
        }
      }
      failures.push(`${file.rel}: ${msg}`);
    }
  };
  const runLimited = async (items, limit = 8) => {
    for (let i = 0; i < items.length; i += limit) {
      await Promise.all(items.slice(i, i + limit).map(uploadOne));
    }
  };

  const criticalFiles = files.filter(file => file.rel === 'route-map.json' || file.rel === 'manifest.json' || file.rel.startsWith('captured-pages/'));
  const assetFiles = files.filter(file => !criticalFiles.includes(file))
    // Prefer smaller CSS/fonts/icons first so preview CSS resolves sooner.
    .sort((a, b) => {
      try { return statSync(a.abs).size - statSync(b.abs).size; } catch { return 0; }
    });

  if (!assetsOnly) {
    const hasLocalHtml = criticalFiles.some((f) => f.rel.startsWith('captured-pages/') && f.rel.endsWith('.html'));
    if (!hasLocalHtml) {
      // Serverless mid-clone offload uploads pages then deletes them from /tmp.
      // Treat Storage as source of truth so final persist does not false-fail.
      if (requireCritical) {
        const stored = await verifyCloneReadableFromStorage(outDir).catch(() => ({ ok: false }));
        if (stored?.ok) {
          const leftovers = criticalFiles.filter((f) => !f.rel.startsWith('captured-pages/'));
          if (leftovers.length) await runLimited(leftovers, IS_HOSTED ? 4 : 8);
          try {
            const list = [];
            for (const storagePath of cloneStoragePathCandidates(outDir, 'route-map.json')) {
              const raw = await getCloneTextFile(storagePath).catch(() => null)
                || (await downloadCloneFile(storagePath))?.toString('utf8');
              if (!raw) continue;
              const map = JSON.parse(raw);
              for (const filename of Object.values(map || {})) {
                if (!filename) continue;
                list.push({
                  rel: `captured-pages/${String(filename).replace(/\\/g, '/')}`,
                  size: 0,
                  contentType: 'text/html; charset=utf-8',
                });
              }
              list.push({ rel: 'route-map.json', size: Buffer.byteLength(raw), contentType: 'application/json' });
              break;
            }
            for (const f of leftovers) {
              list.push({
                rel: f.rel,
                size: statSync(f.abs).size,
                contentType: contentTypeForPath(f.rel),
              });
            }
            if (list.length) {
              await saveCloneTextFile(cloneFileListStoragePath(outDir), JSON.stringify(list)).catch(() => {});
            }
          } catch {}
          // Upload any remaining local assets (pages already live in Storage).
          if (assetFiles.length) {
            if (deferAssets) {
              void runLimited(assetFiles, IS_HOSTED ? 4 : 8).catch((err) => {
                console.warn(`[clone storage] background assets failed: ${err?.message || err}`);
              });
              return {
                uploaded: Math.max(stored.pages || 0, leftovers.length),
                total: files.length + (stored.pages || 0),
                deferred: assetFiles.length,
                critical: stored.pages || 0,
                fromStorage: true,
              };
            }
            await runLimited(assetFiles, IS_HOSTED ? 4 : 8);
          }
          console.log(`[clone storage] using Storage-backed pages (${stored.pages || 0}) for ${outDir}; local leftovers=${leftovers.length}`);
          return {
            uploaded: Math.max(stored.pages || 0, leftovers.length),
            total: files.length + (stored.pages || 0),
            deferred: 0,
            critical: stored.pages || 0,
            fromStorage: true,
          };
        }
        throw new Error('No captured HTML pages found on disk to persist');
      }
      return { uploaded: 0, total: files.length, deferred: 0, critical: 0 };
    }
    await runLimited(criticalFiles, IS_HOSTED ? 4 : 8);
    // Prefer matching the start of "rel: message" failure strings.
    // manifest.json is optional — oversized manifests must not fail the clone.
    const requiredFail = failures.filter((f) => {
      const rel = String(f).split(':')[0] || '';
      return rel === 'route-map.json' || rel.startsWith('captured-pages/');
    });
    if (requireCritical && requiredFail.length) {
      throw new Error(`Failed to save clone pages to storage: ${requiredFail[0]}`);
    }
    try {
      await saveCloneTextFile(cloneFileListStoragePath(outDir), JSON.stringify(criticalFiles.map(file => ({
        rel: file.rel,
        size: statSync(file.abs).size,
        contentType: contentTypeForPath(file.rel),
      }))));
      // Also write under legacy prefix so older readers can find the list.
      const legacyList = `${legacyCloneStoragePrefix(outDir)}/__files.json`;
      if (legacyList !== cloneFileListStoragePath(outDir)) {
        await saveCloneTextFile(legacyList, JSON.stringify(criticalFiles.map(file => ({
          rel: file.rel,
          size: statSync(file.abs).size,
          contentType: contentTypeForPath(file.rel),
        })))).catch(() => {});
      }
    } catch (err) {
      failures.push(`__files.json critical: ${err?.message || err}`);
      if (requireCritical) throw new Error(`Failed to save clone file index: ${err?.message || err}`);
    }
  }

  const finishAssets = async () => {
    await runLimited(assetFiles, IS_HOSTED ? 4 : 8);
    try {
      await saveCloneTextFile(cloneFileListStoragePath(outDir), JSON.stringify(files.map(file => ({
        rel: file.rel,
        size: statSync(file.abs).size,
        contentType: contentTypeForPath(file.rel),
      }))));
    } catch (err) {
      failures.push(`__files.json: ${err?.message || err}`);
    }
    console.log(`[clone storage] uploaded ${uploaded}/${files.length} files, skipped=${skipped}, fallback=${fallbackSaved} for ${outDir}`);
    if (failures.length) console.warn(`[clone storage] ${failures.slice(0, 5).join(' | ')}`);
  };

  if (deferAssets && !assetsOnly) {
    console.log(`[clone storage] critical ${criticalFiles.length} files uploaded; deferring ${assetFiles.length} assets for ${outDir}`);
    void finishAssets().catch((err) => console.warn(`[clone storage] background assets failed: ${err?.message || err}`));
    return { uploaded, total: files.length, deferred: assetFiles.length, critical: criticalFiles.length };
  }

  await finishAssets();
  return { uploaded, total: files.length, deferred: 0, critical: criticalFiles.length };
}

async function readCloneFile(outDir, relPath) {
  const normalized = normalizeCloneRelPath(relPath);
  const localPath = join(outDir, normalized);
  if (isInsideOutputDir(localPath) && existsSync(localPath)) return readFileSync(localPath);
  for (const storagePath of cloneStoragePathCandidates(outDir, normalized)) {
    const stored = await downloadCloneFile(storagePath);
    if (stored) return stored;
    if (normalized === 'route-map.json' || normalized === 'manifest.json' || normalized === 'theme.json' || normalized.startsWith('captured-pages/')) {
      const text = await getCloneTextFile(storagePath);
      if (text != null) return Buffer.from(text, 'utf8');
    }
  }
  return null;
}

async function writeCloneFile(outDir, relPath, bytes, contentType = contentTypeForPath(relPath), { skipFileList = false } = {}) {
  const normalized = normalizeCloneRelPath(relPath);
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes ?? ''), 'utf8');
  const localPath = join(outDir, normalized);
  if (isInsideOutputDir(localPath)) {
    try {
      mkdirSync(dirname(localPath), { recursive: true });
      writeFileSync(localPath, buffer);
    } catch (err) {
      console.warn(`[writeCloneFile] local write failed for ${normalized}:`, err?.message || err);
    }
  }
  const storagePath = cloneStoragePath(outDir, normalized);
  try {
    await uploadCloneFileWithRetry(storagePath, buffer, contentType, 5);
  } catch {
    if ((contentType.startsWith('text/') || contentType.includes('json')) && buffer.length <= 900_000) {
      await saveCloneTextFile(storagePath, buffer.toString('utf8'));
    } else {
      throw new Error('Could not persist clone file');
    }
  }
  const entry = { rel: normalized, size: buffer.length, contentType };
  if (skipFileList) return entry;
  await updateCloneFileList(outDir, [entry]);
  return entry;
}

async function updateCloneFileList(outDir, entries) {
  if (!entries.length) return;
  const changed = new Set(entries.map((e) => e.rel));
  const files = await readPersistedCloneFileList(outDir);
  const next = files.filter((f) => !changed.has(f.rel)).concat(entries);
  await saveCloneTextFile(cloneFileListStoragePath(outDir), JSON.stringify(next));
}

async function readCloneThemeId(outDir) {
  const data = await readCloneFile(outDir, 'theme.json').catch(() => null);
  const parsed = data ? safeJsonParse(data.toString('utf8'), null) : null;
  return getThemeModel(parsed?.themeId) ? parsed.themeId : null;
}

function jobStoragePath(id) {
  return `job:${id}`;
}

/** How long a "clone it with the Clonyfy Helper" offer stays valid. */
const HELPER_CAPTURE_TTL_MS = 60 * 60 * 1000;
/** Largest helper bundle accepted (page + its files, base64 inside JSON). */
const HELPER_BUNDLE_LIMIT_BYTES = 180_000_000;

/** The cloner logs this when a site's bot protection blocked the server's browser. */
function readNeedsHelper(logs) {
  for (let i = (logs?.length || 0) - 1; i >= 0; i--) {
    const line = String(logs[i] || '');
    const at = line.indexOf('[NEEDS_HELPER]');
    if (at < 0) continue;
    try { return JSON.parse(line.slice(at + '[NEEDS_HELPER]'.length).trim()); } catch { return { vendor: 'bot protection' }; }
  }
  return null;
}

/** The site the start URL redirected to, if the cloner followed one ("[REDIRECT] {from,to}"). */
function readRedirect(logs) {
  for (const line of logs || []) {
    const at = String(line).indexOf('[REDIRECT]');
    if (at < 0) continue;
    try {
      const r = JSON.parse(String(line).slice(at + '[REDIRECT]'.length).trim());
      return r?.to ? { from: String(r.from || ''), to: String(r.to), host: new URL(String(r.to)).hostname } : null;
    } catch { return null; }
  }
  return null;
}

/** Same site, ignoring "www." (zillow.com ↔ www.zillow.com). */
function sameSiteHost(a, b) {
  const bare = (h) => String(h || '').toLowerCase().replace(/^www\./, '');
  return !!a && !!b && bare(a) === bare(b);
}

function jobSnapshot(job) {
  return {
    ...job,
    logs: Array.isArray(job.logs) ? job.logs.slice(-500) : [],
  };
}

const persistJobTimers = new Map();
function persistJob(job, { force = false } = {}) {
  const id = job?.id;
  if (!id) return;
  const write = () => {
    persistJobTimers.delete(id);
    saveCloneTextFile(jobStoragePath(id), JSON.stringify(jobSnapshot(job))).catch(() => {});
  };
  if (force || job.status !== 'running') {
    const pending = persistJobTimers.get(id);
    if (pending) clearTimeout(pending);
    persistJobTimers.delete(id);
    write();
    return;
  }
  if (persistJobTimers.has(id)) return;
  persistJobTimers.set(id, setTimeout(write, 2500));
}

async function readPersistedJob(id) {
  const raw = await getCloneTextFile(jobStoragePath(id)).catch(() => null);
  if (!raw) return null;
  try {
    const job = JSON.parse(raw);
    // jobs Map is per process/isolate. On Vercel, /api/status often lands on a
    // different isolate than the one running waitUntil — absence from Map does
    // NOT mean the clone died. Keep reporting running until wall-clock expiry.
    // On dedicated hosts (Render), a restart really kills the crawl → mark error.
    if (isActiveJob(job) && !jobs.has(id)) {
      const startedMs = Date.parse(String(job.startedAt || '')) || 0;
      const ageMs = startedMs ? Date.now() - startedMs : 0;
      const pastDeadline = startedMs > 0 && ageMs > cloneDeadlineMs(!!job.fullSite) + 60_000;
      if (!IS_SERVERLESS || pastDeadline) {
        job.status = 'error';
        const msg = IS_SERVERLESS
          ? '[ERROR] Clone timed out — the serverless worker ended before this job finished.'
          : '[ERROR] Clone was interrupted — server restarted while this job was running.';
        job.logs = [...(job.logs || []), msg];
        saveCloneTextFile(jobStoragePath(id), JSON.stringify(jobSnapshot(job))).catch(() => {});
        updateCloneStatus({
          id,
          status: 'error',
          completedAt: new Date().toISOString(),
        }).catch(() => {});
      }
    }
    return job;
  } catch { return null; }
}

async function readPersistedCloneFileList(outDir) {
  let raw = null;
  for (const listPath of cloneStoragePathCandidates(outDir, '__files.json')) {
    raw = await getCloneTextFile(listPath).catch(() => null);
    if (raw) break;
  }
  if (!raw) {
    const map = await loadRouteMapAsync(outDir);
    if (!map) return [];
    const rels = new Set(['route-map.json']);
    for (const filename of Object.values(map)) {
      if (filename) rels.add(`captured-pages/${String(filename).replace(/\\/g, '/')}`);
    }
    for (const rel of [...rels].filter(r => r.startsWith('captured-pages/'))) {
      const data = await readCloneFile(outDir, rel);
      const html = data ? data.toString('utf8') : '';
      for (const match of html.matchAll(/["'(]\/_assets\/([^"'()?#]+)/g)) {
        try { rels.add(`public/_assets/${decodeURIComponent(match[1])}`); }
        catch { rels.add(`public/_assets/${match[1]}`); }
      }
    }
    return [...rels].map(rel => ({ rel, size: 0, contentType: contentTypeForPath(rel) }));
  }
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.map(f => {
          try { return { ...f, rel: normalizeCloneRelPath(f?.rel) }; }
          catch { return null; }
        }).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

/** True when a clone dir has at least one non-empty captured HTML page. */
function cloneOutputHasPages(dir) {
  if (!dir || !existsSync(dir)) return false;
  const pagesDir = join(dir, 'captured-pages');
  if (!existsSync(pagesDir)) return false;
  try {
    for (const entry of readdirSync(pagesDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.html')) continue;
      if (/^(login|register)\.html$/i.test(entry.name)) continue;
      if (statSync(join(pagesDir, entry.name)).size > 0) return true;
    }
  } catch {}
  return false;
}

async function materializeCloneOutput(outDir, { onProgress } = {}) {
  outDir = resolveCloneOutDir(outDir) || outDir;
  if (!isInsideOutputDir(outDir)) throw new Error('Invalid output folder');
  // Local dir may exist but be empty/incomplete (e.g. ephemeral disk wiped mid-flight,
  // or a leftover empty folder). Only trust it when real page HTML is present.
  if (existsSync(outDir) && cloneOutputHasPages(outDir)) {
    onProgress?.({ progress: 35, stage: 'Clone files ready' });
    return { dir: outDir, cleanup: () => {} };
  }
  if (existsSync(outDir) && !cloneOutputHasPages(outDir)) {
    try { rmSync(outDir, { recursive: true, force: true }); } catch {}
  }
  const files = await readPersistedCloneFileList(outDir);
  if (!files.length) throw new Error('Output folder not found');
  const tempDir = join(OUTPUT_DIR, `__materialized_${randomUUID().slice(0, 8)}`);
  mkdirSync(tempDir, { recursive: true });
  try {
    const total = Math.max(1, files.length);
    let done = 0;
    for (const file of files) {
      let rel;
      try { rel = normalizeCloneRelPath(file.rel); }
      catch { done++; continue; }
      const data = await readCloneFile(outDir, rel);
      if (!data) { done++; continue; }
      const dest = join(tempDir, rel);
      if (!isInsideDir(tempDir, dest)) { done++; continue; }
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, data);
      done++;
      if (done === 1 || done === total || done % 25 === 0) {
        const pct = 8 + Math.round((done / total) * 32);
        onProgress?.({ progress: pct, stage: `Loading files… ${done}/${total}` });
      }
    }
    if (!cloneOutputHasPages(tempDir)) {
      throw new Error('Clone pages could not be loaded for export. Open Run Preview first, then try Export Code again.');
    }
    onProgress?.({ progress: 42, stage: 'Clone files loaded' });
    return {
      dir: tempDir,
      cleanup: () => { try { rmSync(tempDir, { recursive: true, force: true }); } catch {} },
    };
  } catch (err) {
    try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
    throw err;
  }
}

function loadRouteMap(outDir) {
  if (!isInsideOutputDir(outDir)) return null;
  const mapPath = join(outDir, 'route-map.json');
  if (!existsSync(mapPath)) return null;
  try { return JSON.parse(readFileSync(mapPath, 'utf8')); }
  catch { return null; }
}

async function loadRouteMapAsync(outDir) {
  const local = loadRouteMap(outDir);
  if (local) return local;
  if (!isInsideOutputDir(outDir)) return null;
  const data = await readCloneFile(outDir, 'route-map.json');
  if (!data) return null;
  try { return JSON.parse(data.toString('utf8')); }
  catch { return null; }
}

/** Rematerialize from Storage when disk route-map is gone (hosted restart). */
async function loadRouteMapWithRematerialize(outDir) {
  let map = await loadRouteMapAsync(outDir) || await inferRouteMapFromCapturedPages(outDir);
  if (map) return map;
  try {
    const materialized = await materializeCloneOutput(outDir);
    map = loadRouteMap(materialized.dir) || await inferRouteMapFromCapturedPages(materialized.dir);
    if (materialized.dir !== outDir) {
      try {
        if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
        const pagesSrc = join(materialized.dir, 'captured-pages');
        const pagesDst = join(outDir, 'captured-pages');
        if (existsSync(pagesSrc)) {
          mkdirSync(pagesDst, { recursive: true });
          for (const name of readdirSync(pagesSrc)) {
            copyFileSync(join(pagesSrc, name), join(pagesDst, name));
          }
        }
        const rmSrc = join(materialized.dir, 'route-map.json');
        if (existsSync(rmSrc)) copyFileSync(rmSrc, join(outDir, 'route-map.json'));
        map = loadRouteMap(outDir) || map;
      } catch { /* best-effort sync back to canonical outDir */ }
      try { materialized.cleanup(); } catch {}
    }
  } catch (err) {
    console.warn('[route-map] rematerialize failed:', err?.message || err);
  }
  return map;
}

function inferredRouteFromPageFilename(filename) {
  const name = String(filename || '').replace(/\\/g, '/').split('/').pop() || '';
  if (!name.endsWith('.html')) return null;
  if (name === '__home__.html' || name === 'index.html' || name === '__root__.html') return '/';
  // Invert generator.safeName: path segments are joined with "__".
  let base = name.slice(0, -5); // drop .html
  // Truncated hashed names (name__abcd1234) cannot be reversed — skip them.
  if (/__[0-9a-f]{8}$/i.test(base) && base.length > 80) return null;
  base = base.replace(/^_+|_+$/g, '');
  if (!base || base === 'page') return null;
  const route = '/' + base.split('__').filter(Boolean).join('/');
  return route || '/';
}

async function inferRouteMapFromCapturedPages(outDir) {
  if (!isInsideOutputDir(outDir)) return null;
  const map = {};
  const pagesDir = join(outDir, 'captured-pages');
  if (existsSync(pagesDir)) {
    for (const entry of readdirSync(pagesDir, { withFileTypes: true })) {
      // *.server.html are interactive-preview sources, not pages of their own.
      if (!entry.isFile() || !entry.name.endsWith('.html') || entry.name.endsWith('.server.html')) continue;
      const route = inferredRouteFromPageFilename(entry.name);
      if (route) map[route] = entry.name;
    }
  }
  if (!Object.keys(map).length) {
    const files = await readPersistedCloneFileList(outDir).catch(() => []);
    for (const file of files) {
      const rel = String(file?.rel || '').replace(/\\/g, '/');
      if (!rel.startsWith('captured-pages/') || !rel.endsWith('.html') || rel.endsWith('.server.html')) continue;
      const filename = rel.slice('captured-pages/'.length);
      const route = inferredRouteFromPageFilename(filename);
      if (route) map[route] = filename;
    }
  }
  return Object.keys(map).length ? map : null;
}

async function verifyCloneReadable(outDir) {
  const map = await loadRouteMapAsync(outDir) || await inferRouteMapFromCapturedPages(outDir);
  if (!map || !Object.keys(map).length) return { ok: false, error: 'route-map.json is not readable' };
  for (const filename of Object.values(map)) {
    if (!filename) return { ok: false, error: 'A captured route has no page file' };
    const page = await readCloneFile(outDir, join('captured-pages', filename));
    if (!page || !page.length) return { ok: false, error: `Captured page missing: ${filename}` };
  }
  // Count page files, not routes: "/about" and its "/about.html" alias are one page.
  return { ok: true, pages: new Set(Object.values(map)).size };
}

/**
 * On hosted hosts, require pages to be reachable WITHOUT relying on ephemeral local disk.
 * Temporarily ignore local files by reading storage candidates only.
 */
async function verifyCloneReadableFromStorage(outDir) {
  const tryStorage = async (relPath) => {
    for (const storagePath of cloneStoragePathCandidates(outDir, relPath)) {
      const stored = await downloadCloneFile(storagePath);
      if (stored?.length) return stored;
      if (relPath === 'route-map.json' || relPath === 'manifest.json' || relPath.startsWith('captured-pages/')) {
        const text = await getCloneTextFile(storagePath);
        if (text != null && text.length) return Buffer.from(text, 'utf8');
      }
    }
    return null;
  };
  const mapData = await tryStorage('route-map.json');
  if (!mapData) return { ok: false, error: 'route-map.json not found in storage' };
  let map;
  try { map = JSON.parse(mapData.toString('utf8')); }
  catch { return { ok: false, error: 'route-map.json in storage is invalid JSON' }; }
  const entries = Object.entries(map || {}).filter(([, f]) => f);
  if (!entries.length) return { ok: false, error: 'route-map.json in storage has no pages' };
  for (const [, filename] of entries) {
    const page = await tryStorage(capturedPageStorageRel(filename));
    if (!page?.length) return { ok: false, error: `Storage missing page: ${filename}` };
  }
  return { ok: true, pages: new Set(entries.map(([, f]) => f)).size };
}

function addAssetMapVariants(map, from, to) {
  const add = (key, value) => { if (key && value && key !== '/') map[key] = value; };
  add(from, to);
  add(from.split('?')[0].split('#')[0], to);
  try {
    const u = new URL(from);
    add(`${u.pathname}${u.search}${u.hash}`, to);
    add(`${u.pathname}${u.search}`, to);
    add(u.pathname, to);
  } catch {}
}

async function buildPreviewAssetContext(outDir) {
  const prefix = `/api/asset?outDir=${encodeURIComponent(outDir)}&assetToken=${cloneAssetToken(outDir)}&path=`;
  const map = {};
  const originalByRelPath = {};
  // Every original address of every captured file. One file is often saved under two
  // addresses (cdn.x.com and public.x.com serve the same model): originalByRelPath keeps
  // only the last, so the preview mirror lost the address the home page asks for.
  const assetSources = [];
  const manifestData = await readCloneFile(outDir, 'manifest.json').catch(() => null);
  const manifest = manifestData ? safeJsonParse(manifestData.toString('utf8'), null) : null;
  // Clones salvaged without a manifest still know their site (clone record).
  const targetOrigin = String(manifest?.targetOrigin || '').replace(/\/$/, '') || await loadCloneTargetOrigin(outDir);
  const aliasHosts = Array.isArray(manifest?.aliasHosts) ? manifest.aliasHosts.map(String) : null;
  for (const page of manifest?.pages || []) {
    for (const asset of page.assets || []) {
      const original = String(asset.originalUrl || '');
      const local = String(asset.localPath || '');
      if (!original || !local) continue;
      const assetRel = local.replace(/^\/+/, '');
      const target = `${prefix}${encodeURIComponent(assetRel)}`;
      originalByRelPath[assetRel] = original;
      assetSources.push([assetRel, original]);
      addAssetMapVariants(map, original, target);
      addAssetMapVariants(map, local, target);
      addAssetMapVariants(map, local.replace(/^\/+/, ''), target);
    }
  }
  return { map, targetOrigin, originalByRelPath, assetSources, aliasHosts };
}

/**
 * Hosts that redirect to the cloned site (shop.nuts.com → nuts.com): the same pages under
 * another host name, so the preview opens their links as cloned pages instead of calling
 * them "External link — not cloned yet". New clones record them in the manifest; for older
 * clones, sibling hosts linked from the page are checked once each (cached per server).
 */
const aliasProbeCache = new Map();
async function cloneAliasHosts(html, targetOrigin, known) {
  if (Array.isArray(known)) return known;
  if (!targetOrigin) return [];
  const samples = new Map();
  for (const m of String(html || '').matchAll(/\bhref\s*=\s*["'](https?:\/\/[^"'#\s<>]+)/gi)) {
    let u;
    try { u = new URL(m[1].replace(/&amp;/g, '&')); } catch { continue; }
    const host = u.hostname.toLowerCase();
    if (samples.has(host) || !isSiblingHost(host, targetOrigin)) continue;
    samples.set(host, u.href);
    if (samples.size >= 6) break;
  }
  if (!samples.size) return [];
  const checks = [...samples].map(([host, sample]) => {
    const key = `${host}|${targetOrigin}`;
    if (!aliasProbeCache.has(key)) {
      aliasProbeCache.set(key, probeAliasHost(sample, targetOrigin).catch(() => false));
    }
    // Don't hold the page for a slow host: an answer that arrives later is cached.
    return Promise.race([
      aliasProbeCache.get(key).then((ok) => (ok ? host : null)),
      new Promise((resolve) => setTimeout(() => resolve(null), 2500)),
    ]);
  });
  return (await Promise.all(checks)).filter(Boolean);
}

function rewriteCssUrlsForPreview(css, assetMap, baseUrl) {
  const mapUrl = (rawUrl) => {
    const clean = String(rawUrl || '').split('?')[0].split('#')[0];
    if (assetMap.has(rawUrl)) return assetMap.get(rawUrl);
    if (assetMap.has(clean)) return assetMap.get(clean);
    if (baseUrl) {
      try {
        const abs = new URL(rawUrl, baseUrl).href;
        const absClean = abs.split('?')[0].split('#')[0];
        return assetMap.get(abs) || assetMap.get(absClean) || null;
      } catch {}
    }
    return null;
  };
  return String(css)
    .replace(/url\(\s*(['"]?)([^'")\s]+)\1\s*\)/g, (match, quote, rawUrl) => {
      const mapped = mapUrl(rawUrl);
      return mapped ? `url(${quote}${mapped}${quote})` : match;
    })
    .replace(/@import\s+(?:url\(\s*)?(?:(['"])([^'")]+)\1|([^'")\s;]+))\s*\)?/g, (match, _quote, quotedUrl, bareUrl) => {
      const rawUrl = quotedUrl || bareUrl;
      const mapped = mapUrl(rawUrl);
      return mapped ? match.replace(rawUrl, mapped) : match;
    });
}

async function rewritePreviewCssAsset(css, outDir, relPath) {
  const { map, originalByRelPath } = await buildPreviewAssetContext(outDir);
  const assetMap = new Map(Object.entries(map));
  const baseUrl = originalByRelPath[relPath] || originalByRelPath[relPath.replace(/^public\//, '')] || undefined;
  return rewriteCssUrlsForPreview(css, assetMap, baseUrl);
}

/* Bundlers (Vite, Rollup, webpack) reference sibling chunks by their ORIGINAL file
 * names — static `import "./app-boot-Cc.js"`, Vite preload lists `"assets/x.js"`,
 * absolute URLs. The clone stores those files under hashed /_assets names, so the
 * site's own JS can't load its modules unless the references are remapped. */
const _jsRemapCache = new Map(); // outDir → { exp, byName, byPath }

async function previewJsRemap(outDir) {
  const hit = _jsRemapCache.get(outDir);
  if (hit && hit.exp > Date.now()) return hit;
  const { assetSources, targetOrigin } = await buildPreviewAssetContext(outDir);
  const byName = new Map();
  const byPath = new Map();
  const ambiguous = new Set();
  for (const [relPath, original] of assetSources || []) {
    let u;
    try { u = new URL(original); } catch { continue; }
    if (!/\.(m?js|css)$/i.test(u.pathname)) continue;
    const local = relPath.replace(/^public\//, '');
    byPath.set(u.origin + u.pathname, local);
    const name = u.pathname.split('/').pop();
    if (!name) continue;
    if (byName.has(name) && byName.get(name) !== local) ambiguous.add(name);
    else byName.set(name, local);
  }
  for (const name of ambiguous) byName.delete(name);
  const entry = { exp: Date.now() + 60_000, byName, byPath, targetOrigin: String(targetOrigin || '') };
  _jsRemapCache.set(outDir, entry);
  if (_jsRemapCache.size > 200) _jsRemapCache.delete(_jsRemapCache.keys().next().value);
  return entry;
}

async function rewritePreviewJsAsset(js, outDir) {
  const { byName, byPath, targetOrigin } = await previewJsRemap(outDir);
  if (!byName.size && !byPath.size) return js;
  const assetUrl = (local) => `/api/asset?outDir=${encodeURIComponent(outDir)}&assetToken=${cloneAssetToken(outDir)}&path=${encodeURIComponent(local)}`;
  return String(js).replace(
    // File names may contain ~ % + (webpack/rspack shared-chunk names like "vendor~index~a.js").
    /(["'`])((?:https?:\/\/[^"'`\s/]+)?(?:\.{1,2}\/|\/)?(?:[\w@.~%+-]+\/){0,6})([\w@.~%+-]+\.(?:m?js|css))\1/g,
    (full, quote, dir, name) => {
      let local = null;
      if (/^https?:\/\//i.test(dir)) {
        try { const u = new URL(dir + name); local = byPath.get(u.origin + u.pathname) || null; } catch {}
      } else if (dir.startsWith('/') && targetOrigin) {
        local = byPath.get(targetOrigin.replace(/\/$/, '') + dir + name) || byName.get(name) || null;
      } else if (dir) {
        local = byName.get(name) || null;
      }
      if (!local) return full;
      // Vite preload lists are base-relative ("assets/x.js" gets "/" prepended) — keep them so.
      if (!/^(https?:\/\/|\.{1,2}\/|\/)/i.test(dir)) return `${quote}${local}${quote}`;
      return `${quote}${assetUrl(local)}${quote}`;
    },
  );
}

function previewReplayPatch(assetMap, targetOrigin = '') {
  return `<script data-clonyfy-preview-replay>
(() => {
  const assetMap = ${JSON.stringify(assetMap)};
  const targetOrigin = ${JSON.stringify(targetOrigin)};
  const localize = (value) => {
    if (!value) return value;
    const s = String(value);
    if (assetMap[s]) return assetMap[s];
    try {
      const url = new URL(s, window.location.href);
      const mapped = assetMap[url.href] || assetMap[url.pathname + url.search + url.hash] || assetMap[url.pathname + url.search] || assetMap[url.pathname];
      if (mapped) return mapped;
      if (targetOrigin && url.pathname.startsWith('/media/')) {
        const nextMediaPath = '/_next/static' + url.pathname;
        return assetMap[nextMediaPath + url.search] || assetMap[nextMediaPath] || (targetOrigin + nextMediaPath + url.search + url.hash);
      }
      if (targetOrigin && url.pathname === '/_next/image') return targetOrigin + url.pathname + url.search + url.hash;
      return s;
    } catch {}
    return s;
  };
  const rewriteSrcset = (value) => String(value || '').split(/,\s+|(?<=\s[\d.]+[wxh]),/).map((part) => {
    const trimmed = part.trim();
    const spaceIdx = trimmed.search(/\\s/);
    if (spaceIdx === -1) return localize(trimmed);
    return localize(trimmed.slice(0, spaceIdx)) + trimmed.slice(spaceIdx);
  }).join(', ');
  const nativeSetAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function(name, value) {
    const key = String(name || '').toLowerCase();
    if (key === 'src' || key === 'href' || key === 'poster' || key === 'action' || key === 'data') value = localize(value);
    else if (key === 'srcset' || key === 'imagesrcset') value = rewriteSrcset(value);
    else if (key === 'style') value = rewriteCssText(value);
    return nativeSetAttribute.call(this, name, value);
  };
  const patchUrlProperty = (proto, prop) => {
    const desc = Object.getOwnPropertyDescriptor(proto, prop);
    if (!desc || !desc.set || !desc.get) return;
    Object.defineProperty(proto, prop, {
      configurable: true,
      enumerable: desc.enumerable,
      get() { return desc.get.call(this); },
      set(value) { return desc.set.call(this, localize(value)); },
    });
  };
  patchUrlProperty(HTMLScriptElement.prototype, 'src');
  patchUrlProperty(HTMLLinkElement.prototype, 'href');
  patchUrlProperty(HTMLImageElement.prototype, 'src');
  patchUrlProperty(HTMLImageElement.prototype, 'srcset');
  if (window.HTMLSourceElement) {
    patchUrlProperty(HTMLSourceElement.prototype, 'src');
    patchUrlProperty(HTMLSourceElement.prototype, 'srcset');
  }
  if (window.HTMLMediaElement) patchUrlProperty(HTMLMediaElement.prototype, 'src');
  if (window.HTMLVideoElement) patchUrlProperty(HTMLVideoElement.prototype, 'poster');
  if (window.HTMLIFrameElement) patchUrlProperty(HTMLIFrameElement.prototype, 'src');
  if (window.HTMLObjectElement) patchUrlProperty(HTMLObjectElement.prototype, 'data');
  if (window.HTMLEmbedElement) patchUrlProperty(HTMLEmbedElement.prototype, 'src');
  if (window.HTMLFormElement) patchUrlProperty(HTMLFormElement.prototype, 'action');

  // Scripts that build markup as strings (el.innerHTML = '<img src="/flags/ge.svg">')
  // bypass the property/attribute hooks above — localize URLs inside the HTML too.
  const rewriteHtml = (html) => {
    if (typeof html !== 'string' || !/\\b(?:src|srcset|poster)\\s*=|url\\(/i.test(html)) return html;
    return html
      .replace(/\\b(src|poster)\\s*=\\s*(["'])([^"']*)\\2/gi, (m, attr, q, url) => attr + '=' + q + localize(url) + q)
      .replace(/\\b(srcset)\\s*=\\s*(["'])([^"']*)\\2/gi, (m, attr, q, value) => attr + '=' + q + rewriteSrcset(value) + q)
      .replace(/\\bstyle\\s*=\\s*(["'])([^"']*)\\1/gi, (m, q, css) => 'style=' + q + rewriteCssText(css) + q);
  };
  for (const prop of ['innerHTML', 'outerHTML']) {
    const desc = Object.getOwnPropertyDescriptor(Element.prototype, prop);
    if (!desc || !desc.set || !desc.get) continue;
    Object.defineProperty(Element.prototype, prop, {
      configurable: true,
      enumerable: desc.enumerable,
      get() { return desc.get.call(this); },
      set(value) { return desc.set.call(this, rewriteHtml(value)); },
    });
  }
  const nativeInsertAdjacentHTML = Element.prototype.insertAdjacentHTML;
  Element.prototype.insertAdjacentHTML = function(position, html) {
    return nativeInsertAdjacentHTML.call(this, position, rewriteHtml(html));
  };

  function rewriteCssText(value) {
    return String(value || '').replace(/url\\(\\s*(['"]?)([^'")\\s]+)\\1\\s*\\)/g, (match, quote, url) => {
      const next = localize(url);
      return next === url ? match : 'url(' + quote + next + quote + ')';
    });
  }

  if (window.CSSStyleDeclaration) {
    const nativeSetProperty = CSSStyleDeclaration.prototype.setProperty;
    CSSStyleDeclaration.prototype.setProperty = function(name, value, priority) {
      return nativeSetProperty.call(this, name, rewriteCssText(value), priority);
    };
    const bgDesc = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, 'backgroundImage');
    if (bgDesc && bgDesc.set && bgDesc.get) {
      Object.defineProperty(CSSStyleDeclaration.prototype, 'backgroundImage', {
        configurable: true,
        enumerable: bgDesc.enumerable,
        get() { return bgDesc.get.call(this); },
        set(value) { return bgDesc.set.call(this, rewriteCssText(value)); },
      });
    }
  }
  if (window.CSSStyleSheet) {
    const nativeInsertRule = CSSStyleSheet.prototype.insertRule;
    CSSStyleSheet.prototype.insertRule = function(rule, index) {
      return nativeInsertRule.call(this, rewriteCssText(rule), index);
    };
  }
})();
</script>`;
}

function previewNavigationPatch(outDir, targetOrigin = '', routes = [], aliasHosts = []) {
  return buildPreviewNavigationScript({ mode: 'preview', outDir, targetOrigin, routes, aliasHosts });
}

async function loadCloneTargetOrigin(outDir) {
  const manifestData = await readCloneFile(outDir, 'manifest.json').catch(() => null);
  const manifest = manifestData ? safeJsonParse(manifestData.toString('utf8'), null) : null;
  const fromManifest = String(manifest?.targetOrigin || '').replace(/\/$/, '');
  if (fromManifest) return fromManifest;
  // Fallback: first page URL in manifest
  const pageUrl = String(manifest?.pages?.[0]?.url || manifest?.startUrl || '');
  try { if (pageUrl) return new URL(pageUrl).origin; } catch { /* fall through */ }
  // Clones saved without a manifest — a long full-site crawl salvaged at its deadline,
  // or a manifest too large to store — still know their site: the clone record (and a
  // job still in memory) keeps the URL that was cloned. Without this, "Open preview"
  // failed on a 177-page clone with "Preview needs the clone target URL".
  const originOf = (u) => { try { return u ? new URL(String(u)).origin : ''; } catch { return ''; } };
  for (const job of jobs.values()) {
    if (job?.url && job.outDir && sameCloneOutDir(job.outDir, outDir)) {
      const o = originOf(job.url);
      if (o) return o;
    }
  }
  const cacheKey = outDirBasename(outDir) || String(outDir);
  if (cloneOriginCache.has(cacheKey)) return cloneOriginCache.get(cacheKey);
  let record = await getCloneByOutDir(outDir).catch(() => null);
  if (!record) {
    const all = await getAllClones().catch(() => []);
    record = (all || []).find((c) => sameCloneOutDir(c.out_dir, outDir)) || null;
  }
  const origin = originOf(record?.url);
  if (origin) cloneOriginCache.set(cacheKey, origin);
  return origin;
}
/** Clone folder → original site origin, for clones without a manifest (see above). */
const cloneOriginCache = new Map();

/**
 * The cloner writes manifest.json (site origin + pages) as its last step. A clone salvaged
 * after a deadline or crash has pages but no manifest, which preview, export and project
 * re-generation all read. Write a minimal one from the route map. Returns true if written.
 */
function ensureCloneManifest(outDir, siteUrl) {
  if (!outDir || !existsSync(outDir)) return false;
  const manifestPath = join(outDir, 'manifest.json');
  if (existsSync(manifestPath)) return false;
  let origin = '';
  try { origin = new URL(String(siteUrl || '')).origin; } catch { return false; }
  let routeMap = {};
  try { routeMap = JSON.parse(readFileSync(join(outDir, 'route-map.json'), 'utf8')) || {}; } catch { /* no map */ }
  const pages = Object.keys(routeMap)
    .filter((route) => route.startsWith('/'))
    .map((route) => ({ url: `${origin}${route}`, route, html: '', assets: [], network: [], failedAssets: [] }));
  writeFileSync(manifestPath, JSON.stringify({ targetOrigin: origin, capturedAt: new Date().toISOString(), salvaged: true, pages }), 'utf8');
  return true;
}

/** Number of asset files a clone saved (for clones whose cloner summary never ran). */
function countSavedCloneAssets(outDir) {
  try { return readdirSync(join(outDir, 'public', '_assets')).filter((name) => !name.startsWith('.')).length; } catch { return 0; }
}

function isPrivateOrLocalHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0') return true;
  if (host === '::1' || host === '[::1]') return true;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = +ipv4[1], b = +ipv4[2];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }
  return false;
}

function isAllowedLiveOriginUrl(rawUrl, targetOrigin) {
  try {
    const target = new URL(targetOrigin);
    const u = new URL(String(rawUrl || ''), target);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (u.origin !== target.origin) return false;
    if (isPrivateOrLocalHostname(u.hostname) && !isPrivateOrLocalHostname(target.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

// Many sites (many large marketing sites) refuse to be framed via
// X-Frame-Options or CSP frame-ancestors. Embedding them directly shows the
// browser's "refused to connect" page, so probe once per origin and cache.
const FRAMEABLE_CACHE_TTL_MS = 60 * 60 * 1000;
const frameableCache = new Map(); // origin → { ok, at }

function headersBlockFraming(headers) {
  const xfo = String(headers.get('x-frame-options') || '').trim().toLowerCase();
  if (xfo && xfo !== 'allowall') return true;
  const csp = String(headers.get('content-security-policy') || '');
  const fa = csp.split(';').map((d) => d.trim()).find((d) => /^frame-ancestors\b/i.test(d));
  if (fa) {
    const sources = fa.split(/\s+/).slice(1);
    if (!sources.includes('*')) return true;
  }
  return false;
}

async function originAllowsFraming(targetOrigin) {
  const cached = frameableCache.get(targetOrigin);
  if (cached && Date.now() - cached.at < FRAMEABLE_CACHE_TTL_MS) return cached.ok;
  let ok = false;
  try {
    if (!isPrivateOrLocalHostname(new URL(targetOrigin).hostname)) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 6_000);
      try {
        const r = await fetch(`${targetOrigin}/`, {
          method: 'GET',
          redirect: 'follow',
          signal: ac.signal,
          headers: { 'user-agent': 'Mozilla/5.0 (compatible; ClonyfyLivePreview/1.0)', accept: 'text/html' },
        });
        ok = r.ok && !headersBlockFraming(r.headers);
        r.body?.cancel().catch(() => {});
      } finally {
        clearTimeout(timer);
      }
    }
  } catch {
    ok = false; // unreachable or timed out — the offline clone is the safer preview
  }
  frameableCache.set(targetOrigin, { ok, at: Date.now() });
  return ok;
}

function liveSitePrefix(outDir) {
  const token = cloneAssetToken(outDir);
  const base = outDirBasename(outDir);
  return `/api/live-site/${token}/${encodeURIComponent(base)}`;
}

function parseLiveSitePath(pathname) {
  const m = String(pathname || '').match(/^\/api\/live-site\/([^/]+)\/([^/]+)(\/.*)?$/);
  if (!m) return null;
  let basename;
  try { basename = decodeURIComponent(m[2]); } catch { basename = m[2]; }
  if (!basename || basename.includes('..') || !/^[A-Za-z0-9._-]+$/.test(basename)) return null;
  const rest = m[3] && m[3] !== '/' ? m[3] : '/';
  return { token: m[1], basename, restPath: rest.startsWith('/') ? rest : `/${rest}` };
}

/** Rewrite live HTML so same-origin URLs pass through /api/live-site/... */
function rewriteLiveHtml(html, { prefix, targetOrigin, outDir, route }) {
  let out = String(html || '');
  const origin = String(targetOrigin || '').replace(/\/$/, '');
  const livePrefix = String(prefix || '').replace(/\/$/, '');
  if (!origin || !livePrefix) return out;

  const mapUrl = (raw) => {
    const value = String(raw || '').trim();
    if (!value || /^(mailto|tel|sms|javascript|data|blob|#)/i.test(value)) return value;
    try {
      const u = new URL(value, origin + '/');
      if (u.origin !== new URL(origin).origin) return value;
      return livePrefix + (u.pathname || '/') + u.search + u.hash;
    } catch {
      return value;
    }
  };

  out = out.replace(
    /\b(href|src|action|poster|data-src|data-href|formaction)\s*=\s*(["'])([^"']*)\2/gi,
    (_full, attr, quote, val) => `${attr}=${quote}${mapUrl(val)}${quote}`,
  );
  out = out.replace(/\bsrcset\s*=\s*(["'])([^"']*)\1/gi, (_m, quote, list) => {
    const next = list.split(/,\s+|(?<=\s[\d.]+[wxh]),/).map((part) => {
      const seg = part.trim();
      if (!seg) return seg;
      const sp = seg.search(/\s/);
      const url = sp === -1 ? seg : seg.slice(0, sp);
      const desc = sp === -1 ? '' : seg.slice(sp);
      return `${mapUrl(url)}${desc}`;
    }).join(', ');
    return `srcset=${quote}${next}${quote}`;
  });
  out = out.replace(/url\(\s*(['"]?)([^"')]+)\1\s*\)/gi, (full, q, val) => {
    const trimmed = val.trim();
    if (/^(data:|blob:|#)/i.test(trimmed)) return full;
    const mapped = mapUrl(trimmed);
    if (mapped === trimmed) return full;
    return `url(${q || ''}${mapped}${q || ''})`;
  });
  const escapedOrigin = origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  out = out.replace(
    new RegExp(`(["'])${escapedOrigin}(/[^"']*)\\1`, 'g'),
    (_m, quote, pathPart) => `${quote}${livePrefix}${pathPart}${quote}`,
  );

  out = out.replace(/<meta[^>]+http-equiv=["']Content-Security-Policy["'][^>]*>/gi, '');
  out = out.replace(/<meta[^>]+http-equiv=["']X-Frame-Options["'][^>]*>/gi, '');

  const bridge = buildLiveBridgeScript({
    prefix: livePrefix,
    targetOrigin: origin,
    outDir,
    route: route || '/',
  });
  if (out.includes('</head>')) out = out.replace('</head>', `${bridge}</head>`);
  else if (out.includes('<head>')) out = out.replace('<head>', `<head>${bridge}`);
  else out = bridge + out;
  return out;
}

function rewriteLiveCss(css, { prefix, targetOrigin }) {
  const origin = String(targetOrigin || '').replace(/\/$/, '');
  const livePrefix = String(prefix || '').replace(/\/$/, '');
  if (!origin || !livePrefix) return css;
  return String(css || '').replace(/url\(\s*(['"]?)([^"')]+)\1\s*\)/gi, (full, q, val) => {
    const trimmed = val.trim();
    if (!trimmed || /^(data:|blob:|#)/i.test(trimmed)) return full;
    try {
      const u = new URL(trimmed, origin + '/');
      if (u.origin !== new URL(origin).origin) return full;
      return `url(${q || ''}${livePrefix}${u.pathname}${u.search}${q || ''})`;
    } catch {
      return full;
    }
  });
}

async function proxyLiveOriginRequest(req, res, { targetUrl, prefix, targetOrigin, outDir, routePath }) {
  const headers = {};
  const forward = [
    'accept', 'accept-language', 'content-type', 'range',
    'if-none-match', 'if-modified-since',
    'rsc', 'next-router-state-tree', 'next-router-prefetch', 'next-url', 'next-action',
  ];
  for (const h of forward) {
    if (req.headers[h]) headers[h] = req.headers[h];
  }
  headers['user-agent'] = req.headers['user-agent'] || 'Mozilla/5.0 (compatible; ClonyfyLivePreview/1.0)';
  headers.accept = headers.accept || '*/*';
  // Do not forward cookies to origin (avoid leaking preview-user cookies; origin sets its own via Set-Cookie stripped).

  let body;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    body = await new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > 15_000_000) {
          reject(Object.assign(new Error('request too large'), { statusCode: 413 }));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 45_000);
  let upstream;
  try {
    upstream = await fetch(targetUrl, {
      method: req.method,
      headers,
      body: body && body.length ? body : undefined,
      redirect: 'manual',
      signal: ac.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err?.name === 'AbortError') {
      res.writeHead(504, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Live origin timed out');
      return;
    }
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Live origin unreachable');
    return;
  }
  clearTimeout(timer);

  // Follow one hop of same-origin redirects by rewriting Location into live-site
  if ([301, 302, 303, 307, 308].includes(upstream.status)) {
    const loc = upstream.headers.get('location');
    if (loc) {
      try {
        const abs = new URL(loc, targetUrl);
        if (abs.origin === new URL(targetOrigin).origin) {
          const dest = prefix + (abs.pathname || '/') + abs.search + abs.hash;
          res.writeHead(upstream.status, { Location: dest, 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
      } catch { /* fall through */ }
    }
  }

  const rawType = String(upstream.headers.get('content-type') || 'application/octet-stream');
  const buf = Buffer.from(await upstream.arrayBuffer());
  const outHeaders = {
    'Cache-Control': rawType.includes('text/html') ? 'no-store' : 'private, max-age=60',
    'Content-Type': rawType,
  };
  // Never allow origin CSP / frame killers into the iframe
  // (intentionally omit content-security-policy, x-frame-options, set-cookie)

  if (/text\/html/i.test(rawType)) {
    const html = rewriteLiveHtml(buf.toString('utf8'), {
      prefix,
      targetOrigin,
      outDir,
      route: routePath || '/',
    });
    outHeaders['Content-Type'] = 'text/html; charset=utf-8';
    res.writeHead(upstream.status, outHeaders);
    res.end(html);
    return;
  }
  if (/text\/css/i.test(rawType)) {
    const css = rewriteLiveCss(buf.toString('utf8'), { prefix, targetOrigin });
    res.writeHead(upstream.status, outHeaders);
    res.end(css);
    return;
  }
  res.writeHead(upstream.status, outHeaders);
  res.end(buf);
}

async function previewOutDirFromReferer(req) {
  const raw = String(req.headers.referer || '');
  if (!raw) return '';
  try {
    const ref = new URL(raw);
    if (ref.pathname.startsWith('/share/')) {
      const shareId = ref.pathname.slice(7).split('/')[0].replace(/[^a-z0-9]/gi, '');
      const share = shareId ? await getShare(shareId) : null;
      return share?.out_dir || '';
    }
    if (ref.pathname === '/api/share-page') {
      const sid = String(ref.searchParams.get('shareId') || '').replace(/[^a-z0-9]/gi, '');
      const share = sid ? await getShare(sid) : null;
      return share?.out_dir || '';
    }
    if (ref.pathname === '/api/page' || ref.pathname === '/api/asset') return ref.searchParams.get('outDir') || '';
  } catch {}
  return '';
}

function previewScrollAnimationsPatch() {
  return buildScrollAnimationsPatchHtml();
}

function rewriteBareAssetUrls(html, outDir) {
  const prefix = `/api/asset?outDir=${encodeURIComponent(outDir)}&assetToken=${cloneAssetToken(outDir)}&path=`;
  // Rewrite every bare /_assets/ path — the old quote-only regex missed srcset
  // candidates after the first comma (", /_assets/foo.png 640w").
  return String(html).replace(/\/_assets\//g, `${prefix}${encodeURIComponent('_assets/')}`);
}

/** Undo preview-only asset proxy URLs so exported / local Next apps use /_assets/ paths. */
function revertPreviewAssetUrls(html) {
  let out = String(html || '');
  // Absolute API host + relative /api/asset?…path= encodeURIComponent(_assets/…)
  out = out.replace(/(?:https?:\/\/[^"'>\s]+)?\/api\/asset\?[^"'>\s]*?\bpath=([^"'>&\s]+)/gi, (_m, encoded) => {
    try {
      const decoded = decodeURIComponent(String(encoded).replace(/\+/g, ' '));
      if (decoded.startsWith('/')) return decoded;
      if (decoded.startsWith('_assets/')) return `/${decoded}`;
      return `/${decoded}`;
    } catch {
      return '/_assets/';
    }
  });
  return out;
}

function restoreNeutralizedScripts(html) {
  let out = String(html || '');
  // Restore <script type="text/plain" data-clonyfy-disabled-script> to original type.
  out = out.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (match, attrs = '', body = '') => {
    if (!/data-clonyfy-disabled-script/i.test(attrs)) return match;
    let nextAttrs = String(attrs)
      .replace(/\sdata-clonyfy-disabled-script\s*=\s*(["'])[^"']*\1/gi, '')
      .replace(/\stype\s*=\s*(["'])text\/plain\1/gi, '');
    const originalType = nextAttrs.match(/\sdata-clonyfy-original-type\s*=\s*(["'])(.*?)\1/i);
    if (originalType) {
      nextAttrs = nextAttrs.replace(/\sdata-clonyfy-original-type\s*=\s*(["']).*?\1/gi, '');
      const restored = String(originalType[2] || '').replace(/&quot;/g, '"');
      if (restored) nextAttrs += ` type="${restored.replace(/"/g, '&quot;')}"`;
    }
    return `<script${nextAttrs}>${body}</script>`;
  });
  // Restore commented-out modulepreload / script preload links.
  out = out.replace(/<!--clonyfy-disabled-script-preload\s+([\s\S]*?)-->/gi, (_m, inner) => {
    const tag = String(inner || '').trim();
    return /^<link\b/i.test(tag) ? tag : '';
  });
  return out;
}

function sanitizeStoredCloneHtml(html) {
  let out = revertPreviewAssetUrls(html);
  out = stripPreviewNavigationPatch(out);
  out = stripThemeArtifacts(out);
  // Strip preview/editor-only Clonyfy injections so saves do not bake them in forever.
  out = out.replace(/<script\b[^>]*\bdata-clonyfy-preview-replay\b[^>]*>[\s\S]*?<\/script>/gi, '');
  out = out.replace(/<script\b[^>]*\bdata-clonyfy-preview-nav\b[^>]*>[\s\S]*?<\/script>/gi, '');
  out = out.replace(/<script\b[^>]*\bdata-clonyfy-share-nav\b[^>]*>[\s\S]*?<\/script>/gi, '');
  out = out.replace(/<script\b[^>]*\bdata-clonyfy-interactions-runtime\b[^>]*>[\s\S]*?<\/script>/gi, '');
  out = out.replace(/<script\b[^>]*\bdata-clonyfy-animation-runtime\b[^>]*>[\s\S]*?<\/script>/gi, '');
  out = out.replace(/<div\b[^>]*\bid\s*=\s*["']__clonyfy_toast_host__["'][^>]*>\s*<\/div>/gi, '');
  out = out.replace(/<div\b[^>]*\bid\s*=\s*["']__clonyfy_blocked_modal__["'][^>]*>[\s\S]*?<\/div>/gi, '');
  out = out.replace(/\sdata-clonyfy-editor-[a-z-]+(?:\s*=\s*(["'])[^"']*\1)?/gi, '');
  out = out.replace(/<script\b[^>]*\bdata-clonyfy-scroll-reveal\b[^>]*>[\s\S]*?<\/script>/gi, '');
  out = out.replace(/<script\b[^>]*\bid\s*=\s*["']__clonyfy_visibility_script__["'][^>]*>[\s\S]*?<\/script>/gi, '');
  out = out.replace(/<style\b[^>]*\bid\s*=\s*["']__clonyfy_visibility_(?:fix|css)__["'][^>]*>[\s\S]*?<\/style>/gi, '');
  out = out.replace(/<style\b[^>]*\bid\s*=\s*["']clonyfy-editor-style["'][^>]*>[\s\S]*?<\/style>/gi, '');
  out = out.replace(/<base\b[^>]*>/gi, '');
  out = out.replace(/\scontenteditable\s*=\s*(["']?)true\1/gi, '');
  out = out.replace(/\sclass\s*=\s*(["'])([^"']*)\1/gi, (_m, q, classes) => {
    const next = String(classes)
      .split(/\s+/)
      .filter((c) => c && c !== 'clonyfy-edit-target' && c !== 'clonyfy-edit-selected' && c !== 'clonyfy-preview')
      .join(' ');
    return next ? ` class=${q}${next}${q}` : '';
  });
  out = restoreNeutralizedScripts(out);
  return out;
}

/**
 * Neutralize original-site JS for preview/share. Captured HTML is already the
 * post-render DOM; re-running React/Remix/Next hydration on a foreign origin
 * (e.g. Shopify) replaces the page with their "Application Error" boundary.
 * Keep Clonyfy patches + JSON-LD / importmap metadata executable.
 */
function neutralizeCloneScripts(html) {
  let out = String(html || '');
  out = out.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (match, attrs = '', body = '') => {
    if (/data-clonyfy-/i.test(attrs) || /id\s*=\s*["']__clonyfy_/i.test(attrs)) return match;
    if (/data-clonyfy-disabled-script/i.test(attrs)) return match;
    if (/\btype\s*=\s*["']application\/(?:ld\+json|json)["']/i.test(attrs)) return match;
    if (/\btype\s*=\s*["']importmap["']/i.test(attrs)) return match;

    let nextAttrs = String(attrs);
    const typeMatch = nextAttrs.match(/\btype\s*=\s*(["'])(.*?)\1/i);
    if (typeMatch) {
      nextAttrs = nextAttrs.replace(/\btype\s*=\s*(["']).*?\1/i, '');
      nextAttrs += ` data-clonyfy-original-type="${String(typeMatch[2]).replace(/"/g, '&quot;')}"`;
    }
    nextAttrs += ' data-clonyfy-disabled-script="true" type="text/plain"';
    return `<script${nextAttrs}>${body}</script>`;
  });
  // Stop browsers from fetching framework bundles before our neutralize runs.
  // Idempotent: links already disabled (inside our comment) are left alone — wrapping
  // them again leaves a stray "-->" on the page as visible text (editor runs this twice).
  out = out.replace(/<!--clonyfy-disabled-script-preload[\s\S]*?-->|<link\b([^>]*)>/gi, (match, attrs = '') => {
    if (match.startsWith('<!--')) return match;
    const a = String(attrs);
    const isModulePreload = /\brel\s*=\s*["']modulepreload["']/i.test(a);
    const isScriptPreload = /\brel\s*=\s*["']preload["']/i.test(a) && /\bas\s*=\s*["']script["']/i.test(a);
    if (!isModulePreload && !isScriptPreload) return match;
    return `<!--clonyfy-disabled-script-preload ${match.replace(/<!--/g, '').replace(/-->/g, '')}-->`;
  });
  return out;
}

/** Insert before the LAST </body> (inline scripts can contain the literal string). */
function injectBeforeBodyEnd(html, snippet) {
  const out = String(html);
  const idx = out.toLowerCase().lastIndexOf('</body>');
  return idx === -1 ? out + snippet : out.slice(0, idx) + snippet + out.slice(idx);
}

function stripPreviewNavigationPatch(html) {
  return String(html).replace(/<script\b[^>]*\bdata-clonyfy-preview-nav\b[^>]*>[\s\S]*?<\/script>/gi, '');
}

function previewVisibilityFix(baseHref = '/') {
  return buildVisibilityPatchHtml(baseHref);
}

/**
 * Clones captured before the fix carry an unlayered fallback-font style; unlayered CSS
 * beats the site's layered rules (Tailwind v4 @layer base), forcing system fonts. Put it
 * in the lowest-priority layer so the site's own font wins, as on the live site.
 */
function layerFallbackFonts(html) {
  return String(html || '').replace(
    /(<style[^>]*id=["']clonyfy-fallback-fonts["'][^>]*>)([\s\S]*?)(<\/style>)/i,
    (m, open, body, close) => (/@layer/.test(body) ? m
      // <html> only: a body rule would beat the font body inherits from the site's html rule.
      : `${open}@layer clonyfy-fallback {${body.replace(/html\s*,\s*body\s*\{/, 'html {')}}${close}`),
  );
}

async function rewritePreviewAssetUrls(html, outDir, options = {}) {
  const {
    baseHref = '/',
    includeBase = true,
    injectPreviewNav = true,
    // Save As level: never re-hide text with fake scroll-reveal unless explicitly opted in.
    injectScrollReveal = process.env.CLONYFY_SCROLL_REVEAL === '1' || process.env.CLONYFY_SCROLL_REVEAL === 'true',
    injectInteractions = true,
    routes = null,
    assetContext = null,
    // Interactive preview on an isolated origin: the original site's JS runs.
    keepScripts = false,
  } = options;
  let out = bakeStaticMediaVisibilityHtml(rewriteBareAssetUrls(layerFallbackFonts(html), outDir));
  // Sprite icons (`<use href="/#id">`) must point into this document, not the site root.
  if (!keepScripts) out = localizeSvgSpriteRefs(out);
  // Force-show body even if the original site relies on JS hydration to reveal
  // content. Many SSG/SPA sites ship initial HTML with opacity:0 / visibility:hidden
  // and only reveal once React hydrates — but in a clone the hydration JS often
  // fails (CORS, missing chunks), leaving the page invisible. Inject a tiny CSS
  // override that forces visible state, and a tiny script that strips common
  // "loading" classes from <html>.
  // <base href="..."> forces relative URLs in cloned HTML to resolve against a
  // stable path (`/` for /api/page preview, `/share/{id}/` for public shares).
  // Subpages with path-relative assets break when base is forced to `/` — callers
  // can pass includeBase:false (dashboard preview) once assets are absolutized.
  const visibilityFix = buildVisibilityPatchHtml(baseHref, { includeBase });
  // Inject right after opening <head>, so a captured <base> (if any) doesn't override ours.
  if (out.match(/<head[^>]*>/i)) out = out.replace(/<head[^>]*>/i, m => `${m}${visibilityFix}`);
  else if (out.includes('<html')) out = out.replace(/<html[^>]*>/i, m => `${m}<head>${visibilityFix}</head>`);
  else out = `<head>${visibilityFix}</head>` + out;

  // Resolve the clone's original origin once (used for media rewrite + replay/nav patches).
  const context = assetContext || await buildPreviewAssetContext(outDir);
  const targetOrigin = context.targetOrigin;

  // Keep /_assets/… same-origin. Do NOT remap captured assets back to origin CDNs
  // (that caused CORS on fonts and fragile hotlinks). Missing files are served
  // from Storage via /_assets and /api/asset.

  // Point un-captured root-relative media/asset paths back to the original origin.
  // This works in BOTH the preview iframe (`/api/page` src) and the editor iframe
  // (`about:srcdoc`, where the Referer-based proxy fallback can't fire). We only
  // touch file-looking paths (known media/asset extensions) and never `/_assets/`,
  // `/api/`, protocol-relative `//`, or HTML routes — so navigation links are safe.
  if (targetOrigin && /^https?:\/\//.test(targetOrigin)) {
    const MEDIA_EXT = 'mp4|webm|ogg|ogv|mov|m4v|mp3|wav|m4a|flac|jpg|jpeg|png|gif|svg|webp|avif|ico|bmp|woff2?|ttf|eot|otf|pdf|css';
    const attrRe = new RegExp(
      `(\\b(?:src|href|poster|data-src|data-lazy-src|data-original|data-bg|data-image)\\s*=\\s*["'])(/(?!_assets/|api/|/)[^"'?#\\s]*\\.(?:${MEDIA_EXT}))`,
      'gi',
    );
    out = out.replace(attrRe, (_m, attr, path) => `${attr}${targetOrigin}${path}`);
    // srcset can carry several comma-separated candidates with width descriptors.
    const extTest = new RegExp(`\\.(?:${MEDIA_EXT})$`, 'i');
    out = out.replace(/(\bsrcset\s*=\s*["'])([^"']+)(["'])/gi, (_m, pre, val, post) => {
      const fixed = val.split(/,\s+|(?<=\s[\d.]+[wxh]),/).map((part) => {
        const seg = part.trim();
        if (!seg) return seg;
        const sp = seg.search(/\s/);
        const url = sp === -1 ? seg : seg.slice(0, sp);
        const desc = sp === -1 ? '' : seg.slice(sp);
        if (/^\/(?!_assets\/|api\/|\/)/.test(url) && extTest.test(url.split(/[?#]/)[0])) {
          return `${targetOrigin}${url}${desc}`;
        }
        return seg;
      }).join(', ');
      return `${pre}${fixed}${post}`;
    });
  }

  if (!out.includes('data-clonyfy-preview-replay')) {
    if (targetOrigin) {
      out = out
        .replace(/([("'=\s,])\/_next\/image\?/g, `$1${targetOrigin}/_next/image?`)
        .replace(/([("'=\s,])\/media\//g, `$1${targetOrigin}/_next/static/media/`);
    }
    const patch = previewReplayPatch(context.map, targetOrigin);
    if (out.includes('<head>')) out = out.replace('<head>', `<head>${patch}`);
    else if (out.includes('<head ')) out = out.replace(/(<head[^>]*>)/, `$1${patch}`);
    else out = patch + out;
  }
  if (injectPreviewNav && !out.includes('data-clonyfy-preview-nav')) {
    const routeList = Array.isArray(routes)
      ? routes
      : Object.keys((await loadRouteMapAsync(outDir).catch(() => null)) || {});
    const aliasHosts = await cloneAliasHosts(out, targetOrigin, context.aliasHosts);
    const navPatch = previewNavigationPatch(outDir, targetOrigin, routeList, aliasHosts);
    out = injectBeforeBodyEnd(out, navPatch);
  }
  if (injectInteractions && !out.includes('data-clonyfy-interactions-runtime')) {
    out = injectBeforeBodyEnd(out, buildInteractionRuntimeScript());
  }
  if (!out.includes('data-clonyfy-animation-runtime')) {
    out = injectBeforeBodyEnd(out, buildAnimationRuntimeScript());
  }
  if (injectScrollReveal && !out.includes('data-clonyfy-scroll-reveal')) {
    const scrollPatch = previewScrollAnimationsPatch();
    if (out.includes('</body>')) out = out.replace('</body>', `${scrollPatch}</body>`);
    else out += scrollPatch;
  }
  if (keepScripts) {
    // Tell the preview runtime the site's own JS is live, so it stops replaying
    // recorded scroll animations and doesn't flag buttons as "not cloned". Then show
    // the page under its real path (keeping the preview query) BEFORE any site script
    // runs: client-side routers render nothing for "/api/page".
    const path = String(options.livePath || '/').split(/[?#]/)[0].replace(/\.html?$/i, '') || '/';
    const flag = '<script data-clonyfy-live-scripts>window.__clonyfyLiveScripts=true;'
      + `try{var q=new URLSearchParams(location.search);q.set("route",${JSON.stringify(path)});`
      + `history.replaceState(history.state,"",${JSON.stringify(path)}+"?"+q.toString()+location.hash)}catch(e){}</script>`;
    if (/<head[^>]*>/i.test(out)) out = out.replace(/<head[^>]*>/i, (m) => `${m}${flag}`);
    else out = flag + out;
    return out;
  }
  // Must run AFTER Clonyfy patches are injected so only original-site scripts die.
  return neutralizeCloneScripts(out);
}

/** Serve clone assets to headless Figma export without inlining. */
async function readCloneAssetForFigmaExport(outDir, relPath) {
  let normalized;
  try { normalized = normalizeCloneRelPath(relPath, ['_assets', 'public/_assets']); }
  catch { return null; }
  const storageRel = assetStorageRel(normalized);
  if (!storageRel) return null;
  const data = await readCloneFile(outDir, storageRel).catch(() => null);
  if (!data?.length) return null;
  const assetName = storageRel.replace(/^public\/_assets\//, '');
  let contentType = contentTypeForPath(assetName);
  let body = data;
  if (contentType === 'application/octet-stream' && data.length) {
    const head = data.slice(0, 256).toString('utf8');
    if (/^\s*(\/\*|\/\/|!function|var |let |const |function |import |export |\(function|window\.|document\.|;|\(|\{)/.test(head)) {
      contentType = 'application/javascript';
    } else if (/^\s*([.#@a-zA-Z][^{]*\{|@(media|import|font-face|keyframes|charset))/.test(head)) {
      contentType = 'text/css';
    } else if (head.startsWith('<')) {
      contentType = 'text/html; charset=utf-8';
    }
  }
  if (contentType.startsWith('text/css')) {
    const css = await rewritePreviewCssAsset(data.toString('utf8'), outDir, storageRel.replace(/^public\//, '')).catch(() => data.toString('utf8'));
    body = Buffer.from(css, 'utf8');
  }
  return { body, contentType };
}

function figmaAssetReader(outDir) {
  return (relPath) => readCloneAssetForFigmaExport(outDir, relPath);
}

/**
 * Clones captured before hidden menus and backdrops were marked: put their original
 * hiding classes back from the page's server markup (see restoreUiLayerClasses).
 */
async function withRestoredUiLayers(outDir, filename, html) {
  const text = String(html || '');
  if (!filename || text.includes('data-clonyfy-ui-hidden')) return text;
  const serverFile = String(filename).replace(/.html$/i, '.server.html');
  if (serverFile === filename) return text;
  const server = await readCloneFile(outDir, join('captured-pages', serverFile)).catch(() => null);
  if (!server?.length) return text;
  try { return restoreUiLayerClasses(text, server.toString('utf8')); } catch { return text; }
}

async function prepareHtmlForFigmaExport(html, outDir, filename = '') {
  // Do not inject scroll-reveal — it sets opacity:0 on layers and the Figma
  // exporter skips them, producing an empty scene.
  let out = await rewritePreviewAssetUrls(await withRestoredUiLayers(outDir, filename, html), outDir, {
    injectPreviewNav: false,
    injectScrollReveal: false,
    injectInteractions: false,
  });
  // Assets are served by figmaAssetReader via Playwright route interception —
  // inlining them as data URLs duplicates each reference and can exceed
  // Chromium's page-content limits (e.g. 160MB+ for heavy marketing pages), killing the page.
  return String(out)
    .replace(/<script[^>]*data-clonyfy-scroll-reveal[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[^>]*id="clonyfy-scroll-reveal-style"[^>]*>[\s\S]*?<\/style>/gi, '');
}

function readRequestCookie(req, name) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    if (trimmed.slice(0, eq) === name) {
      try { return decodeURIComponent(trimmed.slice(eq + 1)); } catch { return trimmed.slice(eq + 1); }
    }
  }
  return '';
}

function shareAccessCookieName(shareId) {
  return `clonyfy_share_${String(shareId || '').replace(/[^a-z0-9]/gi, '')}`;
}

function shareAccessToken(share) {
  if (!share?.password_hash) return '';
  return createHash('sha256').update(`${share.id}:${share.password_hash}:${SHARE_PASSWORD_PEPPER}`).digest('hex');
}

function hasShareAccess(req, share) {
  if (!share?.password_hash) return true;
  const token = readRequestCookie(req, shareAccessCookieName(share.id));
  const expected = shareAccessToken(share);
  if (!token || !expected) return false;
  try {
    const a = Buffer.from(token, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function shareAccessSetCookie(share) {
  const token = shareAccessToken(share);
  return `${shareAccessCookieName(share.id)}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`;
}

/** Same rewrite pipeline as /api/page preview, with share-aware in-frame navigation. */
async function prepareHtmlForSharePreview(html, outDir, shareId, { routes = [], defaultRoute = '/' } = {}) {
  const context = await buildPreviewAssetContext(outDir);
  let out = await rewritePreviewAssetUrls(String(html), outDir, {
    baseHref: '/',
    injectPreviewNav: false,
    assetContext: context,
  });
  out = stripPreviewNavigationPatch(out);
  if (!out.includes('data-clonyfy-share-nav')) {
    const patch = buildPreviewNavigationScript({
      mode: 'share',
      shareId,
      targetOrigin: context.targetOrigin,
      routes,
      defaultRoute,
      aliasHosts: await cloneAliasHosts(out, context.targetOrigin, context.aliasHosts),
    });
    out = injectBeforeBodyEnd(out, patch);
  }
  return out;
}

function shareWrapperHtml(shareId, iframeSrc) {
  let frameOrigin = '';
  try { frameOrigin = new URL(iframeSrc).origin; } catch {}
  // The preview reports each page it shows; keep the share URL on that page so it can be
  // copied, reloaded and bookmarked like a normal site URL.
  // shareId is [a-z0-9] and frameOrigin a parsed URL origin, both safe inside <script>.
  const sync = `(function(){var base=${JSON.stringify(`/share/${shareId}`)},origin=${JSON.stringify(frameOrigin)};`
    + `addEventListener('message',function(e){var d=e.data;`
    + `if(e.origin!==origin||!d||d.type!=='clonyfy-preview-nav'||typeof d.route!=='string')return;`
    + `var r=d.route.charAt(0)==='/'?d.route:'/'+d.route;`
    + `try{history.replaceState(null,'',base+(r==='/'?'/':r))}catch(_){}});})();`;
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Shared preview</title>
<style>html,body{margin:0;height:100%;overflow:hidden;background:#0a0a0a}iframe{border:0;width:100%;height:100%;display:block}</style>
</head><body>
<iframe src="${htmlEsc(iframeSrc)}" title="Shared site preview" sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads" referrerpolicy="no-referrer-when-downgrade"></iframe>
<script>${sync}</script>
</body></html>`;
}

/**
 * A share link shows the clone exactly as Preview does — never the original live site
 * (which would ignore the user's edits and show pages that were never cloned).
 */
async function shareWrapperHtmlForShare(req, share, shareId, route = '/') {
  const outDir = resolveCloneOutDir(share.out_dir);
  if (!outDir) return null;
  const start = !route || route === '/' ? (share.route || '/') : route;
  const { url } = clonePreviewPageUrl(req, outDir, start, frontendAppOrigin());
  return shareWrapperHtml(shareId, url);
}

async function loadSharedPreviewHtml(share, shareId, requestedRoute) {
  const map = await loadRouteMapAsync(share.out_dir) || await inferRouteMapFromCapturedPages(share.out_dir);
  if (!map) return { error: 'Clone no longer exists', status: 404 };
  const defaultRoute = share.route || '/';
  const resolved = resolveSharedRoute(map, requestedRoute, defaultRoute);
  if (!resolved.filename) return { error: 'Route not found', status: 404 };
  let data;
  try { data = await readCloneFile(share.out_dir, join('captured-pages', resolved.filename)); }
  catch { return { error: 'Invalid page path', status: 400 }; }
  if (!data) return { error: 'Page file missing', status: 404 };
  const pageHtml = await withRestoredUiLayers(share.out_dir, resolved.filename, data.toString('utf8'));
  const html = await prepareHtmlForSharePreview(pageHtml, share.out_dir, shareId, {
    routes: Object.keys(map),
    defaultRoute: resolved.route,
  });
  return { html, route: resolved.route };
}

function safeJsonParse(str, fallback = []) {
  try { return JSON.parse(str); } catch { return fallback; }
}

function htmlEsc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

function shareRouteFromPath(pathname, shareId, search = '') {
  let rest = pathname.slice(`/share/${shareId}`.length) || '/';
  try { rest = decodeURIComponent(rest); } catch {}
  rest = rest.replace(/\/+/g, '/');
  const route = rest.startsWith('/') ? rest : `/${rest}`;
  return search && search !== '?' ? `${route}${search}` : route;
}

function shareRouteCandidates(route) {
  const clean = route.split('#')[0].split('?')[0] || '/';
  const noSlash = clean.replace(/\/$/, '') || '/';
  const query = route.includes('?') ? route.slice(route.indexOf('?')) : '';
  const candidates = [route, clean, noSlash];
  if (query && clean !== '/') candidates.push(`${clean}${query}`, `${noSlash}${query}`);
  if (clean.endsWith('.html')) candidates.push(clean.slice(0, -5) || '/');
  else candidates.push(`${noSlash}.html`);
  candidates.push(`${noSlash}/index`, `${noSlash}/index.html`);
  return [...new Set(candidates)];
}

function resolveSharedRoute(map, requestedRoute, defaultRoute = '/') {
  const want = String(requestedRoute || defaultRoute || '/');
  for (const candidate of shareRouteCandidates(want)) {
    if (map[candidate]) return { route: candidate, filename: map[candidate] };
  }
  const normalizedWant = want.split('?')[0].split('#')[0].replace(/\/$/, '') || '/';
  const normalizedDefault = String(defaultRoute || '/').split('?')[0].split('#')[0].replace(/\/$/, '') || '/';
  if (normalizedWant === normalizedDefault || normalizedWant === '/') {
    if (map[defaultRoute]) return { route: defaultRoute, filename: map[defaultRoute] };
    if (map['/']) return { route: '/', filename: map['/'] };
    // The site's home page wasn't captured (blocked, timed out…) — open the best
    // captured page instead of a "not cloned" notice.
    const landing = pickLandingRoute(map);
    if (landing) return { route: landing, filename: map[landing], fallback: true };
  }
  return { route: want, filename: null };
}

const LANDING_PRIORITY = ['/home', '/index', '/en', '/en-us', '/main', '/welcome', '/start', '/product', '/products', '/features', '/about', '/pricing'];

/** Best stand-in for a missing home page: known landing names first, then the shallowest clean route. */
function pickLandingRoute(map) {
  const routes = Object.keys(map || {}).filter((r) => map[r]);
  if (!routes.length) return null;
  const bare = (r) => r.split(/[?#]/)[0].replace(/\.html?$/i, '').replace(/\/(index)?$/i, '').toLowerCase() || '/';
  const score = (r) => {
    const path = bare(r);
    const named = LANDING_PRIORITY.indexOf(path);
    return [
      named === -1 ? LANDING_PRIORITY.length : named,                                         // landing names first
      path.split('/').filter(Boolean).length,                                                // shallow paths
      /[?#]/.test(r) ? 1 : 0,                                                                // no query strings
      /\.html?$/i.test(r) ? 1 : 0,                                                           // clean URL over .html twin
      /(login|signin|sign-in|signup|register|legal|privacy|terms|cookie|404|error)/i.test(path) ? 1 : 0, // not utility pages
      r.length,
    ];
  };
  return routes
    .map((r) => ({ r, s: score(r) }))
    .sort((a, b) => {
      for (let i = 0; i < a.s.length; i++) if (a.s[i] !== b.s[i]) return a.s[i] - b.s[i];
      return a.r.localeCompare(b.r);
    })[0].r;
}

/** A captured page that is really the site's "404 — page not found" screen. */
function isSoftNotFoundHtml(html) {
  const raw = String(html || '');
  const title = (raw.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || '').trim();
  const body = raw
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<(nav|header|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const notFound = /\b404\b|page (?:was )?not found|page (?:does ?n.t|could ?n.t be) (?:exist|found)|this page could not be found/i;
  if (/\b404\b|not found/i.test(title) && body.length < 1500) return true;
  return notFound.test(body) && body.length < 600;
}

function cloneMissingRouteHtml(requestedRoute, capturedRoutes = []) {
  const route = htmlEsc(requestedRoute || '/');
  const samples = capturedRoutes.slice(0, 12).map((r) => `<li><code>${htmlEsc(r)}</code></li>`).join('');
  const more = capturedRoutes.length > 12 ? `<p>…and ${capturedRoutes.length - 12} more captured routes.</p>` : '';
  return `<!doctype html><html><head><meta charset="utf-8"><title>Page not cloned</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#0b1220;color:#e8eefc;padding:40px;max-width:640px;margin:0 auto;line-height:1.5}
h1{font-size:22px;margin:0 0 12px}p{color:#9fb0d0;margin:0 0 16px}code{background:#1a2540;padding:2px 6px;border-radius:4px}ul{padding-left:20px}</style></head>
<body><h1>This page was not cloned</h1>
<p>The navbar link <code>${route}</code> points to a page that was not captured during cloning.</p>
<p>Try increasing <strong>Max pages</strong> and <strong>Depth</strong>, then re-clone. Or pick a captured route from the preview dropdown.</p>
<p><button type="button" onclick="history.length > 1 ? history.back() : (location.href = location.href.replace(/([?&]route=)[^&]*/, '$1%2F'))" style="font:inherit;color:#0b1220;background:#e8eefc;border:0;border-radius:999px;padding:8px 16px;cursor:pointer">← Back to the clone</button></p>
${samples ? `<p>Captured routes include:</p><ul>${samples}</ul>${more}` : ''}
</body></html>`;
}

function sharedNavigationPatch(shareId, targetOrigin = '') {
  const shareBase = `/share/${shareId}`;
  return `<script data-clonyfy-share-nav>
(() => {
  const shareBase = ${JSON.stringify(shareBase)};
  const targetOrigin = ${JSON.stringify(String(targetOrigin || '').replace(/\/$/, ''))};
  const sameShare = (url) => url.origin === location.origin && url.pathname.startsWith(shareBase);
  const shareUrl = (value) => {
    if (!value || /^#/.test(String(value))) return value;
    try {
      const url = new URL(value, location.href);
      if (sameShare(url) || url.pathname.startsWith('/api/') || url.pathname.startsWith('/_assets/')) return value;
      if (url.origin === location.origin || (targetOrigin && url.origin === targetOrigin)) {
        return shareBase + (url.pathname === '/' ? '/' : url.pathname) + url.search + url.hash;
      }
    } catch {}
    return value;
  };
  document.addEventListener('click', (event) => {
    const a = event.target && event.target.closest ? event.target.closest('a[href]') : null;
    if (!a || a.target || event.defaultPrevented || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const next = shareUrl(a.getAttribute('href'));
    if (next && next !== a.getAttribute('href')) {
      event.preventDefault();
      location.href = next;
    }
  }, true);
  document.addEventListener('submit', (event) => {
    const form = event.target;
    if (!form || !form.getAttribute) return;
    const next = shareUrl(form.getAttribute('action') || location.href);
    if (next && next !== form.getAttribute('action')) form.setAttribute('action', next);
  }, true);
  for (const name of ['pushState', 'replaceState']) {
    const native = history[name];
    history[name] = function(state, title, url) {
      if (url != null) url = shareUrl(url);
      return native.call(this, state, title, url);
    };
  }
  try {
    const nativeOpen = window.open;
    window.open = function(url, target, features) {
      return nativeOpen.call(window, shareUrl(url), target, features);
    };
  } catch {}
  try {
    const nativeAssign = Location.prototype.assign;
    const nativeReplace = Location.prototype.replace;
    Location.prototype.assign = function(url) { return nativeAssign.call(this, shareUrl(url)); };
    Location.prototype.replace = function(url) { return nativeReplace.call(this, shareUrl(url)); };
  } catch {}
})();
</script>`;
}

function injectSharedNavigationPatch(html, shareId, targetOrigin) {
  if (String(html).includes('data-clonyfy-share-nav')) return html;
  const patch = sharedNavigationPatch(shareId, targetOrigin);
  if (html.includes('</body>')) return html.replace('</body>', `${patch}</body>`);
  return html + patch;
}

function rewriteSharedNavigationUrls(html, shareId, targetOrigin = '') {
  const shareBase = `/share/${shareId}`;
  const cleanTargetOrigin = String(targetOrigin || '').replace(/\/$/, '');
  const rewrite = (raw) => {
    if (!raw) return raw;
    if (/^#/i.test(raw)) return raw;
    if (/^(?:mailto|tel|sms|javascript|data|blob):/i.test(raw)) return raw;
    if (raw.startsWith('/api/') || raw.startsWith('/_assets/') || raw.startsWith('/share/')) return raw;
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(raw)) {
      try {
        const u = new URL(raw, cleanTargetOrigin || undefined);
        if (cleanTargetOrigin && u.origin === cleanTargetOrigin) return `${shareBase}${u.pathname}${u.search}${u.hash}`;
      } catch {}
      return raw;
    }

    if (raw === '/') return `${shareBase}/`;
    if (raw.startsWith('/#')) return `${shareBase}/${raw.slice(1)}`;
    if (raw.startsWith('/')) return `${shareBase}${raw}`;
    return `${shareBase}/${raw.replace(/^\.?\//, '')}`;
  };
  const rewritten = String(html).replace(/\b(href|action)=("([^"]*)"|'([^']*)')/gi, (match, attr, quoted, dbl, sgl) => {
    const value = dbl ?? sgl ?? '';
    const next = rewrite(value);
    if (next === value) return match;
    const quote = quoted.startsWith("'") ? "'" : '"';
    return `${attr}=${quote}${next}${quote}`;
  });
  return injectSharedNavigationPatch(rewritten, shareId, cleanTargetOrigin);
}

function routeFilename(route) {
  if (route === '/') return '__home__.html';
  return `${route.replace(/^\/+/, '').replace(/[^a-z0-9]+/gi, '_') || 'page'}.html`;
}

function authPageHtml(siteName, kind) {
  const isRegister = kind === 'register';
  const title = isRegister ? 'Create account' : 'Sign in';
  const subtitle = isRegister ? `Start using ${siteName}` : `Welcome back to ${siteName}`;
  const altHref = isRegister ? '/login' : '/register';
  const altText = isRegister ? 'Already have an account? Sign in' : 'Need an account? Register';
  const fields = isRegister
    ? '<label>Full name<input name="name" autocomplete="name" placeholder="Jane Doe" required></label>'
    : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${htmlEsc(title)} | ${htmlEsc(siteName)}</title>
<style>*{box-sizing:border-box}body{margin:0;min-height:100vh;font-family:Inter,ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif;background:#f5f7fb;color:#111827;display:grid;place-items:center;padding:24px}.auth-shell{width:min(100%,420px);background:#fff;border:1px solid #e5e7eb;border-radius:8px;box-shadow:0 18px 55px rgba(15,23,42,.12);padding:32px}.brand{font-size:13px;font-weight:800;text-transform:uppercase;letter-spacing:.08em;color:#2563eb;margin-bottom:22px}h1{font-size:30px;line-height:1.1;margin:0 0 8px}p{margin:0 0 24px;color:#6b7280;line-height:1.6}form{display:grid;gap:14px}label{display:grid;gap:7px;font-size:13px;font-weight:700;color:#374151}input{height:44px;border:1px solid #d1d5db;border-radius:6px;padding:0 12px;font:inherit;color:#111827;background:#fff}input:focus{outline:3px solid rgba(37,99,235,.16);border-color:#2563eb}button{height:46px;border:0;border-radius:6px;background:#2563eb;color:#fff;font:inherit;font-weight:800;cursor:pointer;margin-top:4px}button:hover{background:#1d4ed8}.alt{display:block;margin-top:18px;color:#2563eb;text-decoration:none;font-size:14px;font-weight:700}.fine{font-size:12px;color:#9ca3af;margin-top:18px;margin-bottom:0}</style>
</head><body><main class="auth-shell"><div class="brand">${htmlEsc(siteName)}</div><h1>${htmlEsc(title)}</h1><p>${htmlEsc(subtitle)}</p><form>${fields}<label>Email<input type="email" name="email" autocomplete="email" placeholder="you@example.com" required></label><label>Password<input type="password" name="password" autocomplete="${isRegister ? 'new-password' : 'current-password'}" placeholder="********" required></label><button type="submit">${htmlEsc(title)}</button></form><a class="alt" href="${altHref}">${htmlEsc(altText)}</a><p class="fine">This generated auth page is ready to connect to your real backend.</p></main></body></html>`;
}

function writeAuthPage(outDir, kind) {
  const map = loadRouteMap(outDir);
  if (!map) throw new Error('No generated site found');
  const route = kind === 'register' ? '/register' : '/login';
  const filename = map[route] || routeFilename(route);
  const pagesDir = join(outDir, 'captured-pages');
  const htmlPath = join(pagesDir, filename);
  if (!isInsideOutputDir(htmlPath)) throw new Error('Invalid page path');
  mkdirSync(pagesDir, { recursive: true });
  writeFileSync(htmlPath, authPageHtml(outDir.split(/[\\/]/).pop() || 'site', kind), 'utf8');
  map[route] = filename;
  writeFileSync(join(outDir, 'route-map.json'), JSON.stringify(map, null, 2), 'utf8');
  return { route, filename };
}

function readJsonBody(req, limitBytes = 100_000) {
  return new Promise((resolveBody, reject) => {
    let body = '';
    let size = 0;
    let tooLarge = false;
    req.on('data', (c) => {
      size += Buffer.byteLength(c);
      if (size > limitBytes) { tooLarge = true; req.resume(); return; }
      body += c;
    });
    req.on('end', () => {
      if (tooLarge) return reject(new Error('request too large'));
      try { resolveBody(JSON.parse(body || '{}')); }
      catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}

function readRawBody(req, limitBytes = 2_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limitBytes) { req.destroy(); reject(new Error('too large')); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function extensionForAsset(filename, mimeType) {
  const ext = String(filename || '').match(/\.[a-z0-9]{1,8}$/i)?.[0];
  const safeExts = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.css', '.woff', '.woff2', '.ttf', '.mp4', '.webm', '.avif']);
  if (ext && safeExts.has(ext.toLowerCase())) return ext.toLowerCase();
  const mime = String(mimeType || '').toLowerCase();
  if (mime.includes('png')) return '.png';
  if (mime.includes('jpeg') || mime.includes('jpg')) return '.jpg';
  if (mime.includes('webp')) return '.webp';
  if (mime.includes('gif')) return '.gif';
  if (mime.includes('svg')) return '.svg';
  if (mime.includes('css')) return '.css';
  if (mime.includes('woff2')) return '.woff2';
  if (mime.includes('woff')) return '.woff';
  if (mime.includes('mp4')) return '.mp4';
  if (mime.includes('webm')) return '.webm';
  if (mime.includes('avif')) return '.avif';
  return '.bin';
}

function isAllowedImportedAssetMime(mimeType) {
  return /^(image\/(png|jpeg|webp|gif|svg\+xml|avif)|text\/css|font\/(woff|woff2|ttf)|video\/(mp4|webm))$/i.test(String(mimeType || ''));
}

let _outputsCache = null;
let _outputsCacheAt = 0;
function getOutputs(maxAgeMs = 2000) {
  const now = Date.now();
  if (_outputsCache && now - _outputsCacheAt < maxAgeMs) return _outputsCache;
  if (!existsSync(OUTPUT_DIR)) { _outputsCache = []; _outputsCacheAt = now; return []; }
  _outputsCache = readdirSync(OUTPUT_DIR)
    .map((name) => {
      const dir = join(OUTPUT_DIR, name);
      try {
        const stat = statSync(dir);
        if (!stat.isDirectory()) return null;
        const manifestPath = join(dir, 'manifest.json');
        const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : null;
        return { name, dir, targetOrigin: manifest?.targetOrigin ?? '', capturedAt: manifest?.capturedAt ?? stat.mtime.toISOString() };
      } catch { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));
  _outputsCacheAt = now;
  return _outputsCache;
}
function invalidateOutputsCache() { _outputsCache = null; }

function sharePasswordFormHtml(shareId, error, actionPath) {
  const formAction = actionPath && actionPath.startsWith(`/share/${shareId}`) ? actionPath : `/share/${shareId}`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Protected Preview</title><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;background:#07071a;font-family:Inter,system-ui,sans-serif;display:flex;align-items:center;justify-content:center;color:#e8e8ff}.card{background:#0c0c1c;border:1px solid rgba(255,255,255,.08);border-radius:18px;padding:40px 36px;width:min(400px,92vw)}.logo{width:150px;height:auto;display:block;margin-bottom:28px}.kicker{font-size:11px;font-weight:700;color:rgba(255,255,255,.28);letter-spacing:.08em;text-transform:uppercase;margin-bottom:10px}h2{font-size:22px;font-weight:800;margin:0 0 6px;letter-spacing:-.4px}p{margin:0 0 24px;color:rgba(255,255,255,.3);font-size:13px}.err{color:#e05070;font-size:12px;background:rgba(255,69,96,.07);border:1px solid rgba(255,69,96,.15);border-radius:8px;padding:10px 14px;margin-bottom:14px}input{width:100%;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.1);border-radius:10px;color:#e8e8ff;font-size:14px;padding:12px 16px;outline:none;font-family:inherit;margin-bottom:14px}input:focus{border-color:rgba(91,141,239,.45)}button{width:100%;padding:13px;background:linear-gradient(135deg,#5b8def,#a855f7);color:#fff;border:none;border-radius:10px;font-size:14px;font-weight:700;cursor:pointer;font-family:inherit}</style></head><body><div class="card"><img class="logo" src="/clonyfy-logo.png" alt="CLONYFY"><div class="kicker">Protected preview</div><h2>Password required</h2><p>This preview is password protected.</p>${error ? `<div class="err">${htmlEsc(error)}</div>` : ''}<form method="post" action="${htmlEsc(formAction)}"><input type="password" name="pw" placeholder="Enter password" autofocus required><button type="submit">View Preview</button></form></div></body></html>`;
}

function userPublic(u) {
  const plan = normalizePlan(u.plan);
  const limits = getEffectivePlanLimits(plan);
  return {
    id: u.id, name: u.name, email: u.email,
    plan,
    rawPlan: u.plan || 'free',
    planLabel: getPlanLabel(plan),
    planLimits: {
      clonesPerMonth: finiteLimit(limits.clonesPerMonth),
      maxPages: limits.maxPages,
      fullSiteAllowed: !!limits.fullSiteAllowed,
      fullSiteMaxPages: limits.fullSiteMaxPages,
      fullSiteDepth: limits.fullSiteDepth,
      editsPerMonth: finiteLimit(limits.editsPerMonth),
      savesPerMonth: finiteLimit(limits.savesPerMonth),
      sharesPerMonth: finiteLimit(limits.sharesPerMonth),
    },
    planRenewsAt: u.plan_renews_at || null,
    billingInterval: u.billing_interval || 'monthly',
    emailVerified: u.email_verified === 1 || u.email_verified === true,
    cancelAtPeriodEnd: u.cancel_at_period_end === 1,
    hasWhopBilling: !!u.whop_membership_id,
    // Paid plan with no subscription behind it = granted by hand (team, comp, support).
    billingSource: !isPaidPlan(plan) ? null : u.whop_membership_id ? 'whop' : u.stripe_subscription_id ? 'stripe' : 'manual',
    createdAt: u.created_at,
    helperInstalled: !!u.helper_installed_at,
    cloneCredits: Math.max(0, Number(u.clone_credits) || 0),
  };
}

// ── Request handler ────────────────────────────────────────────────────────────

// Returns true if the given outDir was created by (and belongs to) this user.
// Checks both in-memory running jobs and persisted DB clones so newly-started
// jobs (not yet written to the DB) still pass the ownership check.
async function userOwnsOutDir(user, outDir) {
  if (!outDir) return false;
  for (const job of jobs.values()) {
    if (job.userId === user.id && sameCloneOutDir(job.outDir, outDir)) return true;
  }
  const clones = await getClonesByUser(user.id);
  return clones.some(c => sameCloneOutDir(c.out_dir, outDir));
}

async function canReadOutDir(user, outDir) {
  if (!outDir) return false;
  if (user) return userOwnsOutDir(user, outDir);
  for (const job of jobs.values()) {
    if (job.userId === null && sameCloneOutDir(job.outDir, outDir)) return true;
  }
  const clone = await getCloneByOutDir(outDir).catch(() => null);
  if (clone && clone.user_id == null) return true;
  return false;
}

async function canReadCloneRecord(user, outDir) {
  if (!outDir) return false;
  let clone = await getCloneByOutDir(outDir).catch(() => null);
  if (!clone) {
    const clones = user
      ? await getClonesByUser(user.id).catch(() => [])
      : await getAllClones().catch(() => []);
    clone = (clones || []).find(c => sameCloneOutDir(c.out_dir, outDir)) || null;
  }
  if (!clone) return false;
  if (!clone.user_id) return true;
  return !!user && (clone.user_id === user.id || user.role === 'admin');
}

async function canUseCloneOutput(user, outDir) {
  if (!user || !outDir) return false;
  if (await userOwnsOutDir(user, outDir)) return true;
  return canReadCloneRecord(user, outDir);
}

function netlifyAPIRequest(method, path, token, body, contentType) {
  return new Promise((resolve, reject) => {
    const isBuffer = Buffer.isBuffer(body);
    const opts = {
      hostname: 'api.netlify.com', port: 443, path, method,
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': contentType,
        'Content-Length': isBuffer ? body.length : Buffer.byteLength(body),
      },
    };
    const req = httpsRequest(opts, (r) => {
      const chunks = [];
      r.on('data', c => chunks.push(c));
      r.on('end', () => {
        try { resolve({ status: r.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }); }
        catch { resolve({ status: r.statusCode, body: {} }); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function runProcess(file, args, opts = {}) {
  return new Promise((resolvePromise, reject) => {
    const p = spawn(file, args, { stdio: 'ignore', ...opts });
    p.on('error', reject);
    p.on('close', code => code === 0 ? resolvePromise() : reject(new Error(`${file} exited ${code}`)));
  });
}

function routeToStaticPath(route) {
  const cleanRoute = String(route || '/').split('?')[0].split('#')[0];
  if (cleanRoute === '/' || !cleanRoute.replace(/\//g, '')) return 'index.html';
  const parts = cleanRoute
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .map(part => part.trim())
    .filter(Boolean)
    .filter(part => part !== '.' && part !== '..')
    .map(part => part.replace(/[<>:"\\|?*\x00-\x1F]/g, '-'))
    .filter(Boolean);
  const last = parts[parts.length - 1] || '';
  if (/\.[a-z0-9]{1,8}$/i.test(last)) return join(...parts);
  return join(...parts, 'index.html');
}

function copyDirRecursive(src, dest) {
  if (!existsSync(src)) return;
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const srcPath = join(src, entry.name);
    const destPath = join(dest, entry.name);
    if (entry.isDirectory()) copyDirRecursive(srcPath, destPath);
    else if (entry.isFile()) copyFileSync(srcPath, destPath);
  }
}

async function materializeStaticWebsite(outDir) {
  const materialized = await materializeCloneOutput(outDir);
  const siteDir = join(OUTPUT_DIR, `__static_${randomUUID().slice(0, 8)}`);
  mkdirSync(siteDir, { recursive: true });
  try {
    const routeMapPath = join(materialized.dir, 'route-map.json');
    const capturedPagesDir = join(materialized.dir, 'captured-pages');
    const routeMap = existsSync(routeMapPath) ? JSON.parse(readFileSync(routeMapPath, 'utf8')) : null;
    if (routeMap && existsSync(capturedPagesDir)) {
      for (const [route, filename] of Object.entries(routeMap)) {
        let cleanFilename;
        try { cleanFilename = normalizeCloneRelPath(join('captured-pages', String(filename)), ['captured-pages']).slice('captured-pages/'.length); }
        catch { continue; }
        const srcPath = join(capturedPagesDir, cleanFilename);
        if (!existsSync(srcPath)) continue;
        const destPath = join(siteDir, routeToStaticPath(route));
        if (!isInsideDir(siteDir, destPath)) continue;
        mkdirSync(dirname(destPath), { recursive: true });
        copyFileSync(srcPath, destPath);
      }
    } else if (existsSync(capturedPagesDir)) {
      for (const file of readdirSync(capturedPagesDir)) {
        if (!file.endsWith('.html') || file.includes('..')) continue;
        const destName = file === '__root__.html' ? 'index.html' : file;
        copyFileSync(join(capturedPagesDir, file), join(siteDir, destName));
      }
    }
    copyDirRecursive(join(materialized.dir, 'public', '_assets'), join(siteDir, '_assets'));
    if (!existsSync(join(siteDir, 'index.html'))) {
      const firstHtml = readdirSync(siteDir, { recursive: true }).find(name => String(name).endsWith('.html'));
      if (firstHtml) copyFileSync(join(siteDir, String(firstHtml)), join(siteDir, 'index.html'));
    }
    return {
      dir: siteDir,
      cleanup: () => {
        try { materialized.cleanup(); } catch {}
        try { rmSync(siteDir, { recursive: true, force: true }); } catch {}
      },
    };
  } catch (err) {
    try { materialized.cleanup(); } catch {}
    try { rmSync(siteDir, { recursive: true, force: true }); } catch {}
    throw err;
  }
}

// Cross-platform ZIP creation. We previously shelled out to `tar -a` / `zip` /
// PowerShell, which produced inconsistent results: on some Linux runtimes
// (incl. some Linux containers) `tar -a -c -f x.zip` writes a TAR archive named
// `.zip` — the file lacks the PKZIP magic header (PK\x03\x04), so macOS
// Archive Utility refuses to open it. archiver is a pure-JS streaming
// implementation that always writes real PKZIP, identical on Mac/Linux/
// Windows and Linux hosts, so every user's OS unzips it without complaint.
// The crawl log is for us (server paths, request traces) — not part of the user's project.
const INTERNAL_EXPORT_FILES = new Set(['cloner.log']);

async function createCrossPlatformZip(srcDir, zipPath, { skipDirs = [], onProgress, compressionLevel } = {}) {
  if (!srcDir || !existsSync(srcDir)) throw new Error('ZIP source folder is missing');
  const { default: archiver } = await import('archiver');
  let fileCount = 0;
  const countWalk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (skipDirs.includes(entry.name)) continue;
        countWalk(join(dir, entry.name));
      } else if (entry.isFile()) {
        fileCount++;
      }
    }
  };
  countWalk(srcDir);
  if (fileCount === 0) throw new Error('ZIP source folder has no files');

  // Large clones: store faster (level 1). Smaller clones: better size (level 6).
  const level = Number.isFinite(compressionLevel)
    ? compressionLevel
    : ((IS_HOSTED || IS_LOW_MEMORY || fileCount > 1500) ? 1 : 6);
  onProgress?.({ progress: 48, stage: `Packing ${fileCount} files…` });

  await new Promise((resolvePromise, reject) => {
    const output = createWriteStream(zipPath);
    const archive = archiver('zip', { zlib: { level } });
    let settled = false;
    const fail = (err) => { if (!settled) { settled = true; reject(err); } };
    output.on('close', () => {
      if (settled) return;
      settled = true;
      try {
        const size = existsSync(zipPath) ? statSync(zipPath).size : 0;
        if (size < 64) {
          reject(new Error('ZIP archive is empty — no clone files were packed'));
          return;
        }
        onProgress?.({ progress: 96, stage: 'Finalizing ZIP…' });
        resolvePromise();
      } catch (err) {
        reject(err);
      }
    });
    output.on('error', fail);
    archive.on('error', fail);
    archive.on('warning', (err) => { if (err.code !== 'ENOENT') fail(err); });
    archive.on('progress', (progress) => {
      const processed = Number(progress?.entries?.processed || 0);
      const total = Math.max(fileCount, Number(progress?.entries?.total || 0), 1);
      const pct = 48 + Math.min(46, Math.round((processed / total) * 46));
      onProgress?.({
        progress: pct,
        stage: `Packing files… ${Math.min(processed, total)}/${total}`,
      });
    });
    archive.pipe(output);
    if (skipDirs.length) {
      const walk = (dir, prefix = '') => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            if (skipDirs.includes(entry.name)) continue;
            walk(join(dir, entry.name), prefix ? `${prefix}/${entry.name}` : entry.name);
          } else if (entry.isFile()) {
            if (!prefix && INTERNAL_EXPORT_FILES.has(entry.name)) continue;
            const name = prefix ? `${prefix}/${entry.name}` : entry.name;
            archive.file(join(dir, entry.name), { name });
          }
        }
      };
      walk(srcDir);
    } else {
      archive.directory(srcDir, false);
    }
    archive.finalize();
  });
}

function assertValidZipFile(zipPath) {
  if (!existsSync(zipPath)) throw new Error('ZIP was not created');
  const size = statSync(zipPath).size;
  if (size < 64) throw new Error('ZIP is empty — export failed. Open Run Preview, then try Export Code again.');
  const fd = openSync(zipPath, 'r');
  try {
    const magic = Buffer.alloc(4);
    const n = readSync(fd, magic, 0, 4, 0);
    if (n < 2 || magic[0] !== 0x50 || magic[1] !== 0x4b) {
      throw new Error('Export produced an invalid ZIP file');
    }
  } finally {
    closeSync(fd);
  }
  return size;
}

async function buildOutputZip(outDir, { onProgress, userId } = {}) {
  if (!isInsideOutputDir(outDir)) throw new Error('Invalid output folder');
  ensureOutputDir();
  onProgress?.({ progress: 4, stage: 'Starting export…' });
  const materialized = await materializeCloneOutput(outDir, { onProgress });
  const zipName = `${outDir.split(/[\\/]/).pop()}.zip`;
  const zipPath = join(tmpdir(), `clonyfy-export-${randomUUID()}.zip`);
  try { rmSync(zipPath, { force: true }); } catch {}
  try {
    if (!cloneOutputHasPages(materialized.dir)) {
      throw new Error('Clone has no captured pages to export. Open Run Preview first.');
    }
    // Hosted/low-memory: skip Next.js regen (slow/OOM). Zip captured HTML + assets.
    // Dedicated local hosts still regenerate a Next project when possible.
    const skipNext = IS_HOSTED || IS_LOW_MEMORY || IS_SERVERLESS
      || process.env.CLONYFY_ZIP_SKIP_NEXT === '1'
      || process.env.CLONYFY_ZIP_SKIP_NEXT === 'true';
    if (!skipNext) {
      onProgress?.({ progress: 44, stage: 'Building project scaffold…' });
      try {
        await regenerateCloneProject(materialized.dir);
      } catch (regenErr) {
        console.warn(`[export-zip] regenerateCloneProject failed, exporting captured pages only: ${regenErr?.message || regenErr}`);
        if (!cloneOutputHasPages(materialized.dir)) {
          throw new Error('Export regeneration failed and no captured pages remain. Re-run the clone, then export again.');
        }
      }
    } else {
      onProgress?.({ progress: 45, stage: 'Packing captured site…' });
    }
    if (!cloneOutputHasPages(materialized.dir)) {
      throw new Error('Export regeneration cleared page HTML. Re-run the clone, then export again.');
    }
    const projectToken = (await getSetting(mixpanelSettingKey(userId)))?.value || '';
    injectMixpanelIntoClone(materialized.dir, projectToken);
    await createCrossPlatformZip(materialized.dir, zipPath, {
      skipDirs: ['node_modules', '.next', '.git'],
      onProgress,
    });
    assertValidZipFile(zipPath);
    onProgress?.({ progress: 99, stage: 'ZIP ready' });
  } finally {
    materialized.cleanup();
  }
  return { zipName, zipPath };
}

function startZipExportJob({ userId, outDir }) {
  const id = randomUUID();
  const job = {
    id,
    userId,
    outDir,
    status: 'running',
    progress: 1,
    stage: 'Queued…',
    zipPath: null,
    zipName: null,
    error: null,
    createdAt: Date.now(),
  };
  zipJobs.set(id, job);
  void (async () => {
    try {
      const result = await buildOutputZip(outDir, {
        userId,
        onProgress: ({ progress, stage }) => {
          job.progress = Math.max(1, Math.min(99, Number(progress) || job.progress));
          if (stage) job.stage = stage;
        },
      });
      job.zipPath = result.zipPath;
      job.zipName = result.zipName;
      job.progress = 100;
      job.stage = 'Ready to download';
      job.status = 'done';
    } catch (err) {
      job.status = 'error';
      job.error = String(err?.message || err || 'ZIP export failed');
      job.stage = 'Failed';
      if (job.zipPath) { try { rmSync(job.zipPath, { force: true }); } catch {} }
      job.zipPath = null;
    }
  })();
  return job;
}

function githubAPIRequest(method, path, token, body = null) {
  return new Promise((resolvePromise, reject) => {
    const payload = body == null ? null : Buffer.from(JSON.stringify(body));
    const headers = {
      'Authorization': `Bearer ${token}`,
      'Accept': 'application/vnd.github+json',
      'User-Agent': 'clonyfy',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }
    const req = httpsRequest({ hostname: 'api.github.com', port: 443, path, method, headers }, (r) => {
      const chunks = [];
      r.on('data', c => chunks.push(c));
      r.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = {};
        try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { message: text }; }
        if (r.statusCode >= 200 && r.statusCode < 300) {
          resolvePromise({ status: r.statusCode, body: parsed });
        } else {
          const detail = parsed.message || `GitHub API HTTP ${r.statusCode}`;
          const err = new Error(detail);
          err.statusCode = r.statusCode;
          err.github = parsed;
          err.githubMethod = method;
          err.githubPath = path;
          reject(err);
        }
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function parseGitHubRepo(input) {
  const raw = String(input || '').trim();
  let match = raw.match(/^https?:\/\/github\.com\/([^/]+)\/([^/#?]+?)(?:\.git)?(?:[/?#].*)?$/i);
  if (!match) match = raw.match(/^([^/\s]+)\/([^/\s]+)$/);
  if (!match) return null;
  const owner = match[1];
  const repo = match[2].replace(/\.git$/i, '');
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) return null;
  return { owner, repo };
}

function cleanGitPath(input) {
  const cleaned = String(input || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter(Boolean);
  if (cleaned.some(part => part === '.' || part === '..')) throw new Error('Invalid GitHub path');
  return cleaned.join('/');
}

function normalizeTargetUrl(input) {
  let raw = String(input || '').trim();
  if (!raw) throw new Error('Enter a website URL');
  if (/^https?:\/\/https?:[/:\\]?/i.test(raw)) throw new Error('Enter one valid website URL');
  raw = raw.replace(/\\/g, '/').replace(/^https?:\/(?!\/)/i, m => m.toLowerCase() + '/');
  if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw.replace(/^\/+/, '');
  const parsed = new URL(raw);
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Use an http or https URL');
  if (!parsed.hostname || !parsed.hostname.includes('.') || ['http', 'https'].includes(parsed.hostname.toLowerCase()) || /[/:]/.test(parsed.hostname)) {
    throw new Error('Enter a valid website domain');
  }
  parsed.hash = '';
  return parsed;
}

// ── SSRF protection ──────────────────────────────────────────────────────────
// Block clone targets that resolve to private, loopback, link-local (incl. the
// 169.254.169.254 cloud-metadata endpoint) or other reserved address space, and
// obvious internal hostnames. Prevents using the cloner to reach internal
// services or steal cloud credentials.
function isPrivateIp(ip) {
  if (!ip) return true;
  ip = String(ip).toLowerCase().trim();
  if (ip.includes(':')) {
    if (ip === '::1' || ip === '::') return true;                 // loopback / unspecified
    if (ip.startsWith('fe80') || ip.startsWith('fc') || ip.startsWith('fd')) return true; // link-local / unique-local
    const mapped = ip.match(/(?:::ffff:)(\d+\.\d+\.\d+\.\d+)$/);  // IPv4-mapped IPv6
    if (mapped) return isPrivateIp(mapped[1]);
    return false;                                                 // global IPv6
  }
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(p => Number.isNaN(p) || p < 0 || p > 255)) return true; // malformed → block
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;              // this-network / 10/8 / loopback
  if (a === 169 && b === 254) return true;                        // link-local incl. 169.254.169.254 metadata
  if (a === 172 && b >= 16 && b <= 31) return true;               // 172.16/12
  if (a === 192 && b === 168) return true;                        // 192.168/16
  if (a === 100 && b >= 64 && b <= 127) return true;              // CGNAT 100.64/10
  if (a === 192 && b === 0) return true;                          // 192.0.0/24 + 192.0.2/24 (test)
  if (a >= 224) return true;                                      // multicast / reserved
  return false;
}
function isBlockedHostname(host) {
  host = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (['.local', '.internal', '.lan', '.home', '.intranet', '.corp'].some(s => host.endsWith(s))) return true;
  if (host === 'metadata.google.internal' || host === 'metadata') return true;
  return false;
}
// Does the domain exist at all? Asks two public resolvers so a flaky local resolver can't
// false-block a real site. Returns false only when both say NXDOMAIN / no address.
async function domainExists(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '');
  if (!host || /^[0-9.]+$/.test(host) || host.includes(':')) return true;
  const ask = async (server) => {
    const r = new DnsResolver({ timeout: 3000, tries: 2 });
    r.setServers([server]);
    const tryType = (fn) => fn.call(r, host).then((a) => a.length > 0).catch((e) => (e?.code === 'ENOTFOUND' || e?.code === 'ENODATA' ? false : null));
    const [v4, v6] = await Promise.all([tryType(r.resolve4), tryType(r.resolve6)]);
    if (v4 || v6) return true;
    if (v4 === false && v6 === false) return false;
    return null; // timeout / SERVFAIL → unknown
  };
  const answers = await Promise.all(['1.1.1.1', '8.8.8.8'].map(ask));
  if (answers.includes(true)) return true;
  return answers.every((a) => a === false) ? false : true;
}

// Can we open a connection to the site? Any HTTP answer (even 403/503) counts as reachable —
// only hard network failures (refused / unreachable / timeout, twice) return false.
function siteReachable(targetUrl) {
  const once = () => new Promise((resolveProbe) => {
    let u;
    try { u = new URL(targetUrl); } catch { return resolveProbe(true); }
    const mod = u.protocol === 'http:' ? httpRequestPlain : httpsRequest;
    const req = mod(u, { method: 'HEAD', timeout: 12_000, rejectUnauthorized: false, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ClonyfyCheck/1.0)' } }, (r) => { r.resume(); resolveProbe(true); });
    req.on('timeout', () => { req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })); });
    req.on('error', (e) => resolveProbe(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'ECONNRESET'].includes(e?.code) ? false : true));
    req.end();
  });
  return once().then((ok) => ok || once());
}

async function assertPublicTarget(parsedUrl) {
  const rawHost = parsedUrl.hostname.replace(/^\[|\]$/g, ''); // strip IPv6 brackets
  if (isBlockedHostname(parsedUrl.hostname)) throw new Error('That address is not allowed');
  const looksLikeIp = /^[0-9.]+$/.test(rawHost) || rawHost.includes(':');
  if (looksLikeIp) {
    if (isPrivateIp(rawHost)) throw new Error('That address is not allowed');
    return; // public IP literal — fine
  }
  // Best-effort DNS check: block domains that resolve into private/reserved
  // space, but FAIL OPEN on resolver errors. The serverless DNS resolver can be
  // flaky or stricter than the cloner's own fetch resolver, and we must not
  // reject real sites it can otherwise reach. The genuine SSRF vectors —
  // IP-literal private addresses and internal hostnames — are already
  // hard-blocked above, so failing open here is safe.
  try {
    // Cap the lookup at 2.5s — dns/promises lookup has no built-in timeout, and
    // a slow/hung resolver on serverless would otherwise stall (and time out)
    // the whole clone request. On timeout we fail open (resolve null).
    const addrs = await Promise.race([
      dnsLookup(rawHost, { all: true }),
      new Promise((r) => setTimeout(() => r(null), 2500)),
    ]);
    for (const { address } of (addrs || [])) {
      if (isPrivateIp(address)) throw new Error('That address is not allowed');
    }
  } catch (err) {
    if (err && err.message === 'That address is not allowed') throw err; // preserve our own block
    // DNS error (ENOTFOUND / timeout / SERVFAIL): allow — the cloner will fail
    // gracefully on a genuinely unreachable domain instead of us false-blocking.
  }
}

function listOutputFiles(outDir) {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (['node_modules', '.next', '.git'].includes(entry.name)) continue;
        walk(abs);
      } else if (entry.isFile()) {
        const rel = relative(outDir, abs).replace(/\\/g, '/');
        if (INTERNAL_EXPORT_FILES.has(rel)) continue;
        files.push({ abs, rel, size: statSync(abs).size });
      }
    }
  };
  walk(outDir);
  return files;
}

function githubErrorStatus(err) {
  const msg = String(err?.message || '');
  if (/bad credentials|requires authentication|unauthorized/i.test(msg)) return 401;
  if (/git repository is empty/i.test(msg)) return 409;
  if (/not found/i.test(msg)) return 404;
  if (/validation failed|invalid|name already exists/i.test(msg)) return 400;
  if (/rate limit/i.test(msg)) return 429;
  return 502;
}

function isGitHubEmptyRepoError(err) {
  const msg = String(err?.message || err || '');
  const status = Number(err?.statusCode) || 0;
  return status === 409 || /git repository is empty|no commit found|repository is empty/i.test(msg);
}

function friendlyGitHubError(err) {
  const msg = String(err?.message || err || 'GitHub request failed');
  const status = Number(err?.statusCode) || 0;
  const ghPath = String(err?.githubPath || '');
  // Clone/storage errors often contain "not found" — check before GitHub repo messaging.
  if (/Output folder not found|could not be loaded|Clone pages could not be loaded|Invalid output folder/i.test(msg)) {
    return 'Clone files are missing from storage. Re-run the clone, then push again.';
  }
  if (/bad credentials|requires authentication|unauthorized/i.test(msg)) {
    return 'GitHub rejected the token. Create a PAT with repo scope (classic) or Contents: Read and write (fine-grained).';
  }
  if (isGitHubEmptyRepoError(err)) {
    return 'Could not initialize the empty GitHub repo. Open the repo on GitHub, add a README (commit), then push again — or recreate the repo with “Add a README” checked.';
  }
  if (/rate limit/i.test(msg)) {
    return 'GitHub API rate limit hit. Wait a minute and try again.';
  }
  if (/sha wasn.?t supplied|already exists/i.test(msg)) {
    return 'GitHub repo already has commits — retry push (initialization step is not needed).';
  }
  // Only blame "repo missing" when the failing call was GET/POST /repos/:owner/:repo itself.
  const isRepoLookup = /\/repos\/[^/]+\/[^/]+\/?(\?|$)/.test(ghPath) || /\/user\/repos\/?$/.test(ghPath);
  if ((status === 404 || /not found/i.test(msg)) && isRepoLookup) {
    return 'GitHub repository not found (or this token cannot access it). Create the empty repo on GitHub first, or check owner/repo spelling and PAT access.';
  }
  if (status === 404 || /not found/i.test(msg)) {
    const where = ghPath ? ` (${err.githubMethod || 'GET'} ${ghPath})` : '';
    return `GitHub API returned Not Found${where}. The repo is reachable, but this push step failed — try again; if it keeps failing, re-run the clone then push.`;
  }
  const ghErrors = Array.isArray(err?.github?.errors) ? err.github.errors.map((e) => e.message || e.code).filter(Boolean).join('; ') : '';
  return ghErrors ? `${msg} (${ghErrors})` : msg;
}

async function ensureGitHubRepo(token, owner, repoName) {
  try {
    return await githubAPIRequest('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`, token);
  } catch (err) {
    const msg = String(err?.message || '');
    if (!/not found/i.test(msg)) throw err;
    // Create an empty public repo under the authenticated user when possible.
    const me = await githubAPIRequest('GET', '/user', token);
    const login = String(me.body?.login || '').toLowerCase();
    if (!login || login !== String(owner).toLowerCase()) {
      throw new Error(
        `Repository ${owner}/${repoName} was not found. Create it on GitHub first (this token can only auto-create repos under ${me.body?.login || 'your user'}).`,
      );
    }
    const created = await githubAPIRequest('POST', '/user/repos', token, {
      name: repoName,
      private: false,
      auto_init: true,
      description: 'Imported from Clonyfy',
    });
    return created;
  }
}

/**
 * True when the repo has never been pushed to (manual empty create, no README).
 * Do NOT use `size === 0` alone — GitHub often leaves size at 0 after the first commits.
 */
function isGitHubRepoEmpty(repoInfo) {
  const body = repoInfo?.body || repoInfo || {};
  return body.pushed_at == null;
}

/**
 * Empty repos cannot use Git Data refs until they have at least one commit.
 * Contents API reliably creates the first commit + default branch.
 */
async function bootstrapEmptyGitHubRepo(token, owner, repoName, branch) {
  const content = Buffer.from(
    '# Clonyfy\n\nThis repository was initialized so Clonyfy can push clone files.\n',
    'utf8',
  ).toString('base64');
  const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/contents/.clonyfy-init.md`;
  // Already initialized (e.g. prior push or README) — nothing to do.
  try {
    await githubAPIRequest('GET', `${path}?ref=${encodeURIComponent(branch)}`, token);
    return;
  } catch (probeErr) {
    if (!/not found/i.test(String(probeErr?.message || '')) && Number(probeErr?.statusCode) !== 404) {
      // Repo may still be empty (409) — continue to create.
      if (!isGitHubEmptyRepoError(probeErr)) {
        try {
          await githubAPIRequest('GET', path, token);
          return;
        } catch {
          /* create below */
        }
      }
    }
  }
  const payload = {
    message: 'Initialize repository for Clonyfy',
    content,
  };
  // Prefer requested branch; if GitHub rejects it on a brand-new empty repo, retry without branch.
  try {
    await githubAPIRequest('PUT', path, token, { ...payload, branch });
  } catch (err) {
    const m = String(err?.message || '');
    if (/already exists|sha wasn.?t supplied/i.test(m)) return;
    if (isGitHubEmptyRepoError(err) || /branch .* not found/i.test(m) || Number(err?.statusCode) === 404) {
      try {
        await githubAPIRequest('PUT', path, token, payload);
      } catch (err2) {
        if (/already exists|sha wasn.?t supplied/i.test(String(err2?.message || ''))) return;
        throw err2;
      }
    } else {
      throw err;
    }
  }
  // Give GitHub a moment to materialize the default branch ref.
  for (let i = 0; i < 6; i++) {
    try {
      await githubAPIRequest(
        'GET',
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/git/ref/heads/${encodeURIComponent(branch)}`,
        token,
      );
      return;
    } catch {
      const def = 'main';
      if (branch !== def) {
        try {
          await githubAPIRequest(
            'GET',
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/git/ref/heads/${encodeURIComponent(def)}`,
            token,
          );
          return;
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
}

async function githubUploadBlobsLimited(files, owner, repoName, token, prefix, concurrency = 4) {
  const entries = [];
  const nextPaths = new Set();
  let index = 0;
  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, files.length)) }, async () => {
    while (index < files.length) {
      const i = index++;
      const file = files[i];
      const gitPath = prefix ? `${prefix}/${file.rel}` : file.rel;
      nextPaths.add(gitPath);
      let lastErr;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const blob = await githubAPIRequest('POST', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/git/blobs`, token, {
            content: readFileSync(file.abs).toString('base64'),
            encoding: 'base64',
          });
          entries[i] = { path: gitPath, mode: '100644', type: 'blob', sha: blob.body.sha };
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          const status = Number(err?.statusCode) || 0;
          if (status === 401 || status === 403 || status === 422) throw err;
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        }
      }
      if (lastErr) {
        lastErr.message = `Failed uploading ${gitPath}: ${lastErr.message}`;
        throw lastErr;
      }
    }
  });
  await Promise.all(workers);
  return { entries: entries.filter(Boolean), nextPaths };
}

// Allowed origins for CORS. The app's own origin is always allowed.
// Stripe webhook calls have no Origin header and bypass this check.
function originsFromEnvValue(raw) {
  const out = new Set();
  const value = String(raw || '').trim();
  if (!value) return out;
  try {
    const url = new URL(value.includes('://') ? value : `https://${value}`);
    out.add(url.origin);
    const host = url.hostname;
    if (host.startsWith('www.')) {
      out.add(`${url.protocol}//${host.slice(4)}`);
    } else if (host.includes('.') && host !== 'localhost' && !/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      out.add(`${url.protocol}//www.${host}`);
    }
  } catch {
    /* ignore invalid */
  }
  return out;
}

function isAllowedOrigin(origin) {
  if (!origin) return true; // same-origin / server-to-server requests have no Origin
  const allowed = new Set();
  try {
    const appUrl = String(getCachedSettings()?.app_url || DEFAULT_APP_URL);
    for (const o of originsFromEnvValue(appUrl)) allowed.add(o);
  } catch {}
  for (const raw of [
    process.env.FRONTEND_URL,
    process.env.PUBLIC_APP_URL,
    process.env.CORS_ORIGINS,
  ]) {
    for (const part of String(raw || '').split(',')) {
      for (const o of originsFromEnvValue(part.trim())) allowed.add(o);
    }
  }
  if (allowed.has(origin)) return true;
  // Localhost and *.vercel.app previews are dev/Vercel-era conveniences; in
  // production they let any site on vercel.app make credentialed API calls.
  if (process.env.NODE_ENV !== 'production') {
    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
    if (/^https:\/\/[a-z0-9-]+-?[a-z0-9]*\.vercel\.app$/i.test(origin)) return true;
  }
  return false;
}

function contentSecurityPolicyForPath(pathname) {
  const isPreviewSurface = pathname === '/api/page' || pathname === '/api/share-page' || pathname === '/api/live-page' || pathname === '/api/live-proxy' || pathname.startsWith('/api/live-site/') || pathname.startsWith('/share/') || pathname === '/api/asset' || pathname.startsWith('/_assets/');
  const frameAncestors = (() => {
    const allowed = new Set(["'self'"]);
    for (const raw of [process.env.FRONTEND_URL, process.env.PUBLIC_APP_URL, process.env.CORS_ORIGINS]) {
      for (const part of String(raw || '').split(',')) {
        for (const o of originsFromEnvValue(part.trim())) allowed.add(o);
      }
    }
    // Share links (served by this API) embed the preview page, which may live on PREVIEW_ORIGIN.
    try { allowed.add(new URL(apiPublicUrl()).origin); } catch {}
    allowed.add('http://localhost:8080');
    allowed.add('http://127.0.0.1:8080');
    return [...allowed].join(' ');
  })();
  if (isPreviewSurface) {
    return [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' https: blob:",
      "style-src 'self' 'unsafe-inline' fonts.googleapis.com https:",
      "font-src 'self' fonts.gstatic.com data: https:",
      "img-src 'self' data: blob: https:",
      // Background / hero videos the site streams from its CDN (not every video is captured).
      "media-src 'self' data: blob: https:",
      "connect-src 'self' https: wss:",
      "frame-src 'self' https: blob: data: about:",
      `frame-ancestors ${frameAncestors}`,
      "worker-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self' https:",
      // Cloned site JS runs inside /api/page or /api/share-page (iframe), same as
      // the authenticated preview — not on the bare /share/ wrapper shell.
      // Live JS preview proxies the origin through /api/live-site.
    ].join('; ');
  }
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline' fonts.googleapis.com",
    "font-src 'self' fonts.gstatic.com data:",
    "img-src 'self' data: blob: https:",
    "connect-src 'self' https: wss:",
    "frame-src 'self'",
    "frame-ancestors 'none'",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
}

/** Normalize request URL (supports Vercel rewrite query/header if present). */
function parseRequestUrl(req) {
  const hostHeader = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  const host = String(hostHeader).split(',')[0].trim();
  const proto = req.headers['x-forwarded-proto'] || 'http';
  const base = `${proto}://${host}`;
  const url = new URL(req.url || '/', base);

  // vercel.json rewrites all traffic to /api?__clonyfy_path=/original/path so the
  // single serverless entry can recover the real route (otherwise /api/health → /api).
  if (url.pathname === '/api/index' || url.pathname === '/api') {
    const fromQuery = url.searchParams.get('__clonyfy_path');
    if (fromQuery !== null) {
      url.pathname = fromQuery ? `/${fromQuery.replace(/^\/+/, '')}` : '/';
      url.searchParams.delete('__clonyfy_path');
      return url;
    }
    const fromHeader = req.headers['x-invoke-path']
      || req.headers['x-forwarded-uri']
      || req.headers['x-original-url']
      || req.headers['x-rewrite-url'];
    if (typeof fromHeader === 'string' && fromHeader.startsWith('/')) {
      return new URL(fromHeader, base);
    }
  }

  return url;
}

async function handleRequest(req, res) {
  const url = parseRequestUrl(req);
  // Behind nginx the socket peer is always the proxy, so every client shared one
  // rate-limit bucket. Trust X-Real-IP only when the peer itself is private (nginx).
  const peerIp = req.socket?.remoteAddress || '';
  const ip = (isPrivateIp(peerIp) && String(req.headers['x-real-ip'] || '').trim()) || peerIp || 'unknown';
  const reqOrigin = req.headers['origin'] || '';

  // Interactive previews show pages under their real path (/home?outDir=…&pt=…) so
  // the site's own router works; a reload of that address is the same preview page.
  if (req.method === 'GET' && url.searchParams.get('pt') && url.searchParams.get('outDir')
    && !/^\/(api|_assets|share)\//.test(url.pathname)) {
    url.searchParams.set('route', url.pathname || '/');
    url.pathname = '/api/page';
  }

  // Interactive-preview file mirror: the clone's captured files at their original paths.
  // Only on an isolated preview origin (PREVIEW_ORIGIN, or the API origin in local dev
  // where the dashboard lives elsewhere), and only for a validly signed preview.
  if ((req.method === 'GET' || req.method === 'HEAD')
    && !/^\/(api|share|_assets)\//.test(url.pathname)
    && (isPreviewHostRequest(req) || !previewOriginUrl() || isLoopbackRequest(req))) {
    const mirrorOutDir = previewMirrorTarget(req);
    if (mirrorOutDir) {
      const index = await previewMirrorIndex(mirrorOutDir).catch(() => null);
      const rel = index && (index.byPath.get(url.pathname + url.search) || index.byPath.get(url.pathname));
      const data = rel ? await readCloneFile(mirrorOutDir, rel).catch(() => null) : null;
      if (data?.length) {
        let contentType = /\.m?js$/i.test(url.pathname) ? 'application/javascript' : contentTypeForPath(url.pathname);
        if (contentType === 'application/octet-stream') contentType = contentTypeForPath(rel);
        let body = data;
        // Stylesheets may reference other captured CDN files by absolute URL (fonts).
        if (contentType.startsWith('text/css')) body = Buffer.from(mirrorCdnUrls(data.toString('utf8'), index.cdnByUrl, { css: true }), 'utf8');
        res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=3600' });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }
      // Not captured: serve the original file through the preview origin (CORP-safe),
      // else send the browser to it (CDN mirror paths → their CDN).
      {
        let originalUrl = '';
        if (url.pathname.startsWith(PREVIEW_CDN_PREFIX)) {
          const rest = url.pathname.slice(PREVIEW_CDN_PREFIX.length);
          if (/^[a-z0-9.-]+(:\d+)?\//i.test(rest)) originalUrl = `https://${rest}${url.search}`;
        } else if (index?.targetOrigin) {
          originalUrl = `${index.targetOrigin}${url.pathname}${url.search}`;
        }
        // Documents (page navigations) keep the redirect; only files are streamed.
        const isDocument = String(req.headers['sec-fetch-dest'] || '') === 'document' || String(req.headers['sec-fetch-dest'] || '') === 'iframe';
        if (originalUrl && !isDocument && await proxyPreviewMiss(req, res, originalUrl)) return;
        if (res.headersSent) return;
      }
      if (url.pathname.startsWith(PREVIEW_CDN_PREFIX)) {
        const rest = url.pathname.slice(PREVIEW_CDN_PREFIX.length);
        if (/^[a-z0-9.-]+(:\d+)?\//i.test(rest)) {
          res.writeHead(302, { Location: `https://${rest}${url.search}`, 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
      }
      if (index?.targetOrigin) {
        res.writeHead(302, { Location: `${index.targetOrigin}${url.pathname}${url.search}`, 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
    }
  }

  // The preview host serves clone pages and their files only — no account APIs,
  // so scripts from a cloned site can't reach anything beyond the clone itself.
  if (isPreviewHostRequest(req) && !isPreviewSurfacePath(url.pathname)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }

  // CORS — only allow our own origin, not arbitrary third-party sites
  if (reqOrigin) {
    if (isAllowedOrigin(reqOrigin)) {
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
      res.setHeader('Vary', 'Origin');
    }
    // If origin is not allowed, we omit the CORS header — browser will block the request
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Auth-Token, X-CLONYFY-Token, X-Admin-Token');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const isEmbeddablePreview =
    url.pathname === '/api/page' ||
    url.pathname === '/api/share-page' ||
    url.pathname === '/api/live-page' ||
    url.pathname === '/api/live-proxy' ||
    url.pathname.startsWith('/api/live-site/') ||
    url.pathname === '/api/asset' ||
    url.pathname.startsWith('/share/') ||
    url.pathname.startsWith('/_assets/');
  // Cross-origin Frontend (Vercel) embeds /api/page in an iframe — SAMEORIGIN would blank it.
  if (!isEmbeddablePreview) {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  }
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  // HSTS only when the request actually arrived over HTTPS (Render/proxy
  // terminates TLS and sets x-forwarded-proto) — never on plain-HTTP local dev.
  if (req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  let csp = contentSecurityPolicyForPath(url.pathname);
  // Cloned pages and files are someone else's HTML/JS/SVG. Off the isolated preview host
  // they run in an opaque origin, so they can never read this site's sign-ins (admin included).
  if (previewOriginUrl() && !isPreviewHostRequest(req) && !isLoopbackRequest(req) && isThirdPartyContentPath(url.pathname)) {
    csp += '; sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads';
  }
  res.setHeader('Content-Security-Policy', csp);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  // Product UI lives in the separate Frontend app. This server is API + cloner only.
  const isPageRead = req.method === 'GET' || req.method === 'HEAD';
  const UI_MOVED = {
    error: 'UI moved',
    message: 'This Backend serves API and clone tooling only. Use the Frontend app for the product UI.',
  };
  const uiPagePaths = new Set([
    '/', '/app', '/app/', '/index.html', '/dashboard', '/affiliate',
    '/reset-password', '/tos', '/privacy', '/login', '/register', '/admin',
  ]);
  if (isPageRead && uiPagePaths.has(url.pathname)) {
    return json(res, UI_MOVED, 410);
  }
  if (req.method === 'GET' && (url.pathname === '/favicon.ico' || url.pathname === '/favicon.png')) {
    return json(res, UI_MOVED, 404);
  }
  if (req.method === 'GET' && url.pathname.startsWith('/media/')) {
    const outDir = await previewOutDirFromReferer(req);
    if (outDir) {
      const { map, targetOrigin } = await buildPreviewAssetContext(outDir);
      const nextMediaPath = '/_next/static' + url.pathname;
      const mapped = map[nextMediaPath + url.search] || map[nextMediaPath];
      if (mapped) {
        res.writeHead(302, { Location: mapped, 'Cache-Control': 'public, max-age=3600' });
        res.end();
        return;
      }
      if (targetOrigin) {
        res.writeHead(302, { Location: targetOrigin + nextMediaPath + url.search, 'Cache-Control': 'public, max-age=3600' });
        res.end();
        return;
      }
    }
  }
  // Former Backend/public static UI assets were removed; clone assets use /_assets/ and /api/page.
  if (req.method === 'GET' && url.pathname.startsWith('/_assets/')) {
    let relPath;
    try { relPath = normalizeCloneRelPath(url.pathname.replace(/^\//, ''), ['_assets']); }
    catch { return json(res, { error: 'Invalid asset' }, 400); }
    const mimeMap = {
      '.css': 'text/css', '.js': 'application/javascript', '.png': 'image/png', '.ico': 'image/x-icon',
      '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
      '.webp': 'image/webp', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
      '.eot': 'application/vnd.ms-fontobject', '.mp4': 'video/mp4', '.webm': 'video/webm', '.avif': 'image/avif',
    };
    const assetExt = relPath.match(/\.\w+$/)?.[0]?.toLowerCase();
    const type = mimeMap[assetExt] || 'application/octet-stream';
    const serveCloneAssetBytes = async (outDir, data) => {
      let contentType = type;
      if (contentType === 'application/octet-stream' && data.length) {
        const head = data.slice(0, 256).toString('utf8');
        if (/^\s*(\/\*|\/\/|!function|var |let |const |function |import |export |\(function|window\.|document\.|;|\(|\{)/.test(head)) {
          contentType = 'application/javascript';
        } else if (/^\s*([.#@a-zA-Z][^{]*\{|@(media|import|font-face|keyframes|charset))/.test(head)) {
          contentType = 'text/css';
        } else if (head.startsWith('<')) {
          contentType = 'text/html; charset=utf-8';
        }
      }
      if (contentType.startsWith('text/css')) {
        const css = await rewritePreviewCssAsset(data.toString('utf8'), outDir, relPath).catch(() => data.toString('utf8'));
        res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=3600' });
        res.end(css);
        return true;
      }
      if (contentType === 'application/javascript') {
        const js = await rewritePreviewJsAsset(data.toString('utf8'), outDir).catch(() => data.toString('utf8'));
        res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=3600' });
        res.end(js);
        return true;
      }
      res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=3600' });
      res.end(data);
      return true;
    };
    const refOutDir = await previewOutDirFromReferer(req);
    if (refOutDir && isInsideOutputDir(refOutDir)) {
      const stored = await readCloneFile(refOutDir, join('public', relPath));
      if (stored && await serveCloneAssetBytes(refOutDir, stored)) return;
    }
    const dirsToTry = getOutputs().map(o => o.dir);
    for (const dir of dirsToTry) {
      if (!dir || !isInsideOutputDir(dir)) continue;
      const stored = await readCloneFile(dir, join('public', relPath));
      if (stored && await serveCloneAssetBytes(dir, stored)) return;
    }
    console.warn(`[assets] miss ${relPath} (no local/Storage bytes)`);
    // Last-resort: redirect to original CDN URL from manifest so images still show.
    try {
      const outDirHint = refOutDir || dirsToTry.find(Boolean);
      if (outDirHint) {
        const ctx = await buildPreviewAssetContext(outDirHint);
        const assetKey = relPath.replace(/^public\//, '');
        const origUrl = ctx.originalByRelPath?.[assetKey]
          || ctx.originalByRelPath?.[`public/${assetKey}`]
          || ctx.originalByRelPath?.[`_assets/${assetKey.replace(/^_assets\//, '')}`];
        if (origUrl && /^https?:\/\//i.test(origUrl)) {
          console.warn(`[assets] last-resort redirect ${relPath} -> origin`);
          res.writeHead(302, { Location: origUrl, 'Cache-Control': 'public, max-age=300' });
          res.end();
          return;
        }
      }
    } catch {}
    res.writeHead(404); res.end(); return;
  }

  if (req.method === 'GET' && url.pathname === '/api/asset') {
    const assetUser = await getSessionUser(req);
    const outDir = resolveCloneOutDir(url.searchParams.get('outDir') || '');
    let relPath;
    try { relPath = normalizeCloneRelPath(url.searchParams.get('path') || '', ['_assets', 'public/_assets']); }
    catch { return json(res, { error: 'Invalid asset' }, 400); }
    const assetToken = String(url.searchParams.get('assetToken') || '');
    if (!outDir) return json(res, { error: 'Invalid asset' }, 400);
    let readable = await canReadOutDir(assetUser, outDir) || cloneAssetTokenMatches(outDir, assetToken);
    if (!readable) {
      const shareId = String(url.searchParams.get('shareId') || '').replace(/[^a-z0-9]/gi, '');
      if (shareId) {
        const share = await getShare(shareId);
        if (share && sameCloneOutDir(share.out_dir, outDir)) readable = true;
      }
    }
    if (!readable) return json(res, { error: assetUser ? 'Not found' : 'Not authenticated' }, assetUser ? 404 : 401);
    const storageRel = assetStorageRel(relPath);
    if (!storageRel) return json(res, { error: 'Invalid asset' }, 400);
    const data = await readCloneFile(outDir, storageRel);
    if (!data) {
      // Last resort only: asset missing from disk and Storage. Log and 302 to
      // original URL if known — prefer re-cloning so assets stay same-origin.
      try {
        const ctx = await buildPreviewAssetContext(outDir);
        const assetKey = storageRel.replace(/^public\//, '');
        const origUrl = ctx.originalByRelPath?.[assetKey] || ctx.originalByRelPath?.[storageRel];
        if (origUrl && /^https?:\/\//.test(origUrl)) {
          console.warn(`[api/asset] Storage miss for ${storageRel}; last-resort redirect to origin`);
          res.writeHead(302, { Location: origUrl, 'Cache-Control': 'public, max-age=300' });
          res.end();
          return;
        }
      } catch {}
      res.writeHead(404); res.end('Not found'); return;
    }
    let contentType = contentTypeForPath(storageRel.replace(/^public\/_assets\//, ''));
    // Sniff content for .bin / octet-stream — capture sometimes saves JS/CSS without proper extension
    if (contentType === 'application/octet-stream' && data.length) {
      const head = data.slice(0, 256).toString('utf8');
      if (/^\s*(\/\*|\/\/|!function|var |let |const |function |import |export |\(function|window\.|document\.|;|\(|\{)/.test(head)) {
        contentType = 'application/javascript';
      } else if (/^\s*([.#@a-zA-Z][^{]*\{|@(media|import|font-face|keyframes|charset))/.test(head)) {
        contentType = 'text/css';
      } else if (head.startsWith('<')) {
        contentType = 'text/html; charset=utf-8';
      }
    }
    if (contentType.startsWith('text/css')) {
      const css = await rewritePreviewCssAsset(data.toString('utf8'), outDir, storageRel.replace(/^public\//, '')).catch(() => data.toString('utf8'));
      res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=3600' });
      res.end(css);
      return;
    }
    if (/javascript/.test(contentType)) {
      const js = await rewritePreviewJsAsset(data.toString('utf8'), outDir).catch(() => data.toString('utf8'));
      res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=3600' });
      res.end(js);
      return;
    }
    res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=3600' });
    res.end(data);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/outputs') {
    const user = await getSessionUser(req);
    if (!user) return json(res, { error: 'Not authenticated' }, 401);
    const fast = url.searchParams.get('fast') === '1';
    const limit = Math.max(1, Math.min(500, parseInt(url.searchParams.get('limit') || (fast ? '100' : '500'), 10) || (fast ? 100 : 500)));
    const userClones = await getClonesByUser(user.id, limit);
    const labelByDir = Object.fromEntries(userClones.filter(c => c.out_dir && c.label).map(c => [c.out_dir, c.label]));
    const localByDir = fast ? {} : Object.fromEntries(getOutputs().map(o => [o.dir, o]));
    const normalized = [];
    for (const c of userClones.filter(c => c.out_dir)) {
      let status = c.status;
      let pages = c.pages;
      const startedMs = Date.parse(String(c.started_at || '')) || 0;
      const ageMs = startedMs ? Date.now() - startedMs : 0;
      const liveJob = jobs.get(c.id);
      if (
        (status === 'running' || status === 'queued' || status === 'saving') &&
        (!liveJob || !isActiveJob(liveJob)) &&
        ageMs > 30 * 60 * 1000
      ) {
        status = 'error';
        updateCloneStatus({
          id: c.id,
          status: 'error',
          completedAt: new Date().toISOString(),
        }).catch(() => {});
      }
      // Waiting for the Clonyfy Helper: valid only while its offer is live (an expired offer
      // or a server restart ends it — that clone failed and its quota slot is returned).
      const helperOfferLive = liveJob?.status === 'needs_helper' && (liveJob.helper?.expiresAt || 0) > Date.now();
      if (status === 'needs_helper' && !helperOfferLive && !(liveJob && isActiveJob(liveJob))) {
        status = 'error';
        updateCloneStatus({ id: c.id, status: 'error', completedAt: new Date().toISOString() }).catch(() => {});
        deleteUsageEvent(`clone:${c.id}`).catch(() => {});
      }
      if (helperOfferLive) status = 'needs_helper';
      if (!fast && (status === 'done' || status === 'error' || status === 'saving')) {
        try {
          const out = resolveCloneOutDir(c.out_dir) || c.out_dir;
          if (status === 'error') {
            // Sticky failure — never promote Failed → Complete because ephemeral disk still has HTML.
            if ((Number(pages) || 0) <= 0) {
              const recovered = await countClonePagesBestEffort(out);
              if (recovered > 0) pages = recovered;
            }
          } else {
            // Hosted: Complete only when Storage still has pages (disk disappears on restart).
            let readable = IS_HOSTED
              ? await verifyCloneReadableFromStorage(out)
              : await verifyCloneReadable(out);
            if (!readable.ok && !IS_HOSTED) {
              readable = await verifyCloneReadable(out);
            }
            // During the same uptime, allow local pages to keep a freshly finished clone usable
            // even if Storage list is briefly lagging — but never for prior DB errors.
            if (!readable.ok && IS_HOSTED && status === 'saving') {
              readable = await verifyCloneReadable(out);
            }
            if (readable.ok) {
              status = 'done';
              if (readable.pages > 0 && readable.pages !== pages) {
                pages = readable.pages;
                updateCloneStatus({ id: c.id, status: 'done', pages }).catch(() => {});
              }
            } else if (status === 'done' || status === 'saving') {
              const recovered = await countClonePagesBestEffort(out);
              if (recovered > 0 && !IS_HOSTED) {
                pages = recovered;
                status = 'done';
                updateCloneStatus({ id: c.id, status: 'done', pages: recovered }).catch(() => {});
              } else {
                status = 'error';
                updateCloneStatus({
                  id: c.id,
                  status: 'error',
                  pages: pages || recovered || 0,
                  completedAt: c.completed_at || new Date().toISOString(),
                }).catch(() => {});
              }
            }
          }
        } catch {
          /* keep stored metrics */
        }
      }
      if (liveJob && isActiveJob(liveJob)) {
        status = liveJob.status;
        pages = liveJob.pages ?? pages;
      }
      // Clones salvaged at a deadline were saved with "0 assets" (the cloner's summary never
      // ran). Count the saved files once and store the real number.
      let assets = c.assets;
      if (!assets && status === 'done') {
        const dir = resolveCloneOutDir(c.out_dir);
        const counted = dir ? countSavedCloneAssets(dir) : 0;
        if (counted > 0) {
          assets = counted;
          updateCloneStatus({ id: c.id, assets: counted }).catch(() => {});
        }
      }
      normalized.push({
        id: c.id,
        name: c.out_dir.split(/[\\/]/).pop(),
        dir: resolveCloneOutDir(c.out_dir) || c.out_dir,
        targetOrigin: c.url,
        capturedAt: c.completed_at || c.started_at,
        ...(localByDir[c.out_dir] || localByDir[resolveCloneOutDir(c.out_dir)] || {}),
        // A clone without a manifest has no local site URL: keep the record's, or the
        // dashboard shows the folder name ("nuts-com-dc59e6") instead of the site.
        targetOrigin: (localByDir[c.out_dir] || localByDir[resolveCloneOutDir(c.out_dir)] || {}).targetOrigin || c.url,
        // Capture details show when the clone started and how long it took.
        startedAt: c.started_at || null,
        completedAt: c.completed_at || null,
        // Prefer DB/recovered metrics over local folder metadata (local may omit pages).
        status,
        pages,
        assets,
        apiRoutes: c.api_routes,
        label: labelByDir[c.out_dir] || null,
      });
    }
    return json(res, normalized);
  }
  if (req.method === 'GET' && url.pathname === '/api/jobs') {
    const user = await getSessionUser(req);
    if (!user) return json(res, { error: 'Not authenticated' }, 401);
    return json(res, [...jobs.values()].filter(j => j.userId === user.id));
  }

  // ── Auth ───────────────────────────────────────────────────────────────────

  if (req.method === 'POST' && url.pathname === '/api/auth/register') {
    if (!checkRateLimit(`reg:${ip}`, 5, 3600000)) return json(res, { error: 'Too many accounts created from this address. Try again later.' }, 429);
    const body = await readJsonBody(req);
    const { name, email, password } = body;
    if (!await verifyTurnstile(body.turnstileToken, ip)) {
      return json(res, { error: 'Please complete the human verification and try again.' }, 400);
    }
    const affiliateCode = cleanWhopAffiliateCode(body.affiliate);
    if (!name || !email || !password) return json(res, { error: 'Name, email and password are required' }, 400);
    if (password.length < 8) return json(res, { error: 'Password must be at least 8 characters' }, 400);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(res, { error: 'Invalid email address' }, 400);
    if (await getUserByEmail(email.toLowerCase().trim())) return json(res, { error: 'An account with this email already exists' }, 409);
    const { hash, salt } = await hashPw(password);
    // Email-code verification (anti-bot) is used only when SMTP is configured; otherwise
    // the account is created instantly as before so sign-up never breaks without email.
    const mailOn = !!getMailSettings().smtp_host;
    const verifyCode = mailOn ? String(Math.floor(100000 + Math.random() * 900000)) : null;
    const user = {
      id: randomUUID(), name: name.trim(), email: email.toLowerCase().trim(),
      hash, salt,
      verifyToken: verifyCode,
      verifyExpiry: verifyCode ? Date.now() + 15 * 60 * 1000 : null,
      createdAt: new Date().toISOString(),
    };
    await insertUser(user);
    // Whop affiliate who sent this visitor; passed to Whop at checkout so they earn the commission.
    await rememberSignupAffiliate(user, affiliateCode);
    if (mailOn) {
      // Hold the session until the code sent to the real inbox is entered (see /api/auth/verify-code).
      sendEmail(user.email, 'Your Clonyfy verification code',
        renderEmail('verify-code', { SUBJECT: 'Your verification code', NAME: user.name, CODE: verifyCode })
      ).catch(() => {});
      audit(user.id, user.name, 'register_pending_code', null, ip);
      return json(res, { needsCode: true, email: user.email });
    }
    await updateUser(user.id, { email_verified: 1 });
    const token = randomUUID();
    await insertSession({ token, userId: user.id, createdAt: new Date().toISOString(), expiresAt: Date.now() + 30*24*60*60*1000, impersonatedBy: null });
    audit(user.id, user.name, 'register', null, ip);
    const freshUser = await getUserById(user.id);
    void trackServerEvent('signup_completed', { user: freshUser, ip, insertId: `${user.id}-signup`, props: { method: 'email' } });
    mixpanelProfile(freshUser);
    const usage = await getUserUsageSummary(freshUser);
    return json(res, { token, user: userPublic(freshUser), usage });
  }

  // POST /api/auth/verify-code — confirm the sign-up email code and start the session.
  if (req.method === 'POST' && url.pathname === '/api/auth/verify-code') {
    if (!checkRateLimit(`vcode:${ip}`, 10, 300000)) return json(res, { error: 'Too many attempts. Try again in a few minutes.' }, 429);
    const { email, code } = await readJsonBody(req);
    const user = await getUserByEmail(String(email || '').toLowerCase().trim());
    if (!user) return json(res, { error: 'Enter the 6-digit code we emailed you.' }, 400);
    // Only a pending sign-up can be confirmed here. An already-verified account must never get
    // a session from this endpoint: that would let anyone who knows an email log in as them.
    if (user.email_verified === 1 || user.email_verified === true) {
      return json(res, { error: 'That code is wrong or expired. Request a new one.' }, 400);
    }
    const expected = String(user.verify_token || '');
    const given = String(code || '').trim();
    const ok = expected.length === 6
      && given.length === expected.length
      && timingSafeEqual(Buffer.from(given), Buffer.from(expected))
      && Number(user.verify_expiry) > Date.now();
    if (!ok) return json(res, { error: 'That code is wrong or expired. Request a new one.' }, 400);
    await updateUser(user.id, { email_verified: 1, verify_token: null, verify_expiry: null });
    if (user.blocked) return await blockedUserResponse(res, user);
    const token = randomUUID();
    await insertSession({ token, userId: user.id, createdAt: new Date().toISOString(), expiresAt: Date.now() + 30*24*60*60*1000, impersonatedBy: null });
    audit(user.id, user.name, 'register', null, ip);
    const freshUser = await getUserById(user.id);
    void trackServerEvent('signup_completed', { user: freshUser, ip, insertId: `${user.id}-signup`, props: { method: 'email' } });
    mixpanelProfile(freshUser);
    const usage = await getUserUsageSummary(freshUser);
    return json(res, { token, user: userPublic(freshUser), usage });
  }

  // POST /api/auth/resend-code — new sign-up code. Always 200 (don't leak which emails exist).
  if (req.method === 'POST' && url.pathname === '/api/auth/resend-code') {
    if (!checkRateLimit(`vcoderesend:${ip}`, 4, 3600000)) return json(res, { error: 'Too many requests. Try again later.' }, 429);
    const { email } = await readJsonBody(req);
    const user = await getUserByEmail(String(email || '').toLowerCase().trim());
    if (user && !(user.email_verified === 1 || user.email_verified === true) && getMailSettings().smtp_host) {
      const verifyCode = String(Math.floor(100000 + Math.random() * 900000));
      await updateUser(user.id, { verify_token: verifyCode, verify_expiry: Date.now() + 15 * 60 * 1000 });
      sendEmail(user.email, 'Your Clonyfy verification code',
        renderEmail('verify-code', { SUBJECT: 'Your verification code', NAME: user.name, CODE: verifyCode })
      ).catch(() => {});
    }
    return json(res, { ok: true });
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/login') {
    if (!checkRateLimit(`login:${ip}`, 10, 300000)) return json(res, { error: 'Too many login attempts. Try again in 5 minutes.' }, 429);
    const body = await readJsonBody(req);
    const { email, password, remember } = body;
    if (!await verifyTurnstile(body.turnstileToken, ip)) {
      return json(res, { error: 'Please complete the human verification and try again.' }, 400);
    }
    if (!email || !password) return json(res, { error: 'Email and password are required' }, 400);
    const user = await getUserByEmail(email.toLowerCase().trim());
    const ok = user ? await verifyPw(password, user) : false;
    if (!ok) return json(res, { error: 'Invalid email or password' }, 401);
    if (user.blocked) return await blockedUserResponse(res, user);
    if (bcrypt && user.hash && !user.hash.startsWith('$2b$') && !user.hash.startsWith('$2a$')) {
      await updateUser(user.id, { hash: await bcrypt.hash(password, 12), salt: null });
    }
    // Anti-bot: a correct password is not enough — a 6-digit code goes to the inbox and the
    // session starts only after /api/auth/login/verify.
    if (loginCodesEnabled()) {
      const challenge = createLoginChallenge(user, remember !== false);
      await sendLoginCode(user, challenge);
      audit(user.id, user.name, 'login_code_sent', null, ip);
      return json(res, { needsCode: true, email: user.email, challenge: challenge.id });
    }
    const token = randomUUID();
    const ttl = remember === false ? 2 * 60 * 60 * 1000 : 30 * 24 * 60 * 60 * 1000; // 2h or 30d
    await insertSession({ token, userId: user.id, createdAt: new Date().toISOString(), expiresAt: Date.now() + ttl, impersonatedBy: null });
    audit(user.id, user.name, 'login', null, ip);
    const usage = await getUserUsageSummary(user);
    return json(res, { token, user: userPublic(user), usage });
  }

  // POST /api/auth/login/verify — the emailed login code → session.
  if (req.method === 'POST' && url.pathname === '/api/auth/login/verify') {
    if (!checkRateLimit(`lcode:${ip}`, 20, 300000)) return json(res, { error: 'Too many attempts. Try again in a few minutes.' }, 429);
    const { challenge: challengeId, code } = await readJsonBody(req);
    const challenge = loginChallenges.get(String(challengeId || ''));
    const wrong = { error: 'That code is wrong or expired. Request a new one.' };
    if (!challenge || challenge.expiresAt < Date.now()) {
      if (challenge) loginChallenges.delete(challenge.id);
      return json(res, { ...wrong, expired: true }, 400);
    }
    const given = String(code || '').trim();
    const givenHash = loginCodeHash(challenge.id, given);
    const match = /^\d{6}$/.test(given)
      && timingSafeEqual(Buffer.from(givenHash), Buffer.from(challenge.codeHash));
    if (!match) {
      challenge.attempts += 1;
      if (challenge.attempts >= LOGIN_CODE_MAX_ATTEMPTS) {
        loginChallenges.delete(challenge.id);
        return json(res, { error: 'Too many wrong codes. Log in again to get a new one.', expired: true }, 400);
      }
      return json(res, wrong, 400);
    }
    loginChallenges.delete(challenge.id);
    const user = await getUserById(challenge.userId);
    if (!user) return json(res, wrong, 400);
    if (user.blocked) return await blockedUserResponse(res, user);
    // The code reached the inbox: the address is proven.
    if (!(user.email_verified === 1 || user.email_verified === true)) {
      await updateUser(user.id, { email_verified: 1, verify_token: null, verify_expiry: null });
    }
    const token = randomUUID();
    const ttl = challenge.remember ? 30 * 24 * 60 * 60 * 1000 : 2 * 60 * 60 * 1000;
    await insertSession({ token, userId: user.id, createdAt: new Date().toISOString(), expiresAt: Date.now() + ttl, impersonatedBy: null });
    audit(user.id, user.name, 'login', null, ip);
    const freshUser = await getUserById(user.id);
    const usage = await getUserUsageSummary(freshUser);
    return json(res, { token, user: userPublic(freshUser), usage });
  }

  // POST /api/auth/login/resend — a new code for the same login attempt (60s apart).
  if (req.method === 'POST' && url.pathname === '/api/auth/login/resend') {
    if (!checkRateLimit(`lcoderesend:${ip}`, 6, 3600000)) return json(res, { error: 'Too many requests. Try again later.' }, 429);
    const { challenge: challengeId } = await readJsonBody(req);
    const challenge = loginChallenges.get(String(challengeId || ''));
    if (!challenge || challenge.expiresAt < Date.now()) {
      return json(res, { error: 'This login attempt expired. Log in again.', expired: true }, 400);
    }
    const wait = Math.ceil((challenge.lastSentAt + LOGIN_CODE_RESEND_MS - Date.now()) / 1000);
    if (wait > 0) return json(res, { error: `You can request a new code in ${wait}s.`, retryAfter: wait }, 429);
    if (challenge.resends >= LOGIN_CODE_MAX_RESENDS) {
      return json(res, { error: 'Too many codes sent. Log in again.', expired: true }, 429);
    }
    const user = await getUserById(challenge.userId);
    if (!user) return json(res, { error: 'This login attempt expired. Log in again.', expired: true }, 400);
    challenge.resends += 1;
    refreshLoginChallenge(challenge);
    await sendLoginCode(user, challenge);
    return json(res, { ok: true });
  }

  if (req.method === 'GET' && (url.pathname === '/api/health' || url.pathname === '/health')) {
    const mem = process.memoryUsage();
    return json(res, {
      ok: true,
      service: 'clonyfy-backend',
      uptimeSec: Math.round(process.uptime()),
      hosted: IS_HOSTED,
      lowMemory: IS_LOW_MEMORY,
      cloneConcurrency: CLONE_CONCURRENCY,
      memory: {
        rssMb: Math.round(mem.rss / 1024 / 1024),
        heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
      },
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/auth/captcha-config') {
    // Public: returns the Turnstile sitekey if CAPTCHA is configured, else
    // empty. No secrets exposed (the secret stays on the server).
    return json(res, turnstileEnabled() ? { provider: 'turnstile', sitekey: turnstileSiteKey() } : { provider: null, sitekey: '' });
  }

  if (req.method === 'GET' && url.pathname === '/api/auth/me') {
    const user = await getSessionUser(req);
    if (!user) return json(res, { error: 'Not authenticated' }, 401);
    if (user.blocked) return await blockedUserResponse(res, user);
    const usage = await getUserUsageSummary(user);
    return json(res, { user: userPublic(user), usage });
  }

  if (url.pathname === '/api/integrations/mixpanel') {
    const user = await getSessionUser(req);
    if (!user) return json(res, { error: 'Not authenticated' }, 401);
    if (req.method === 'GET') {
      const saved = await getSetting(mixpanelSettingKey(user.id));
      return json(res, { connected: !!saved?.value });
    }
    if (req.method === 'DELETE') {
      await setSetting(mixpanelSettingKey(user.id), '');
      return json(res, { ok: true, connected: false });
    }
    if (req.method === 'PUT') {
      const body = await readJsonBody(req, 10_000);
      const projectToken = String(body?.projectToken || '').trim();
      if (!/^[a-f0-9]{32}$/i.test(projectToken)) {
        return json(res, { error: 'Enter the 32-character Mixpanel Project Token.' }, 400);
      }
      try {
        const event = Buffer.from(JSON.stringify({
          event: 'mixpanel_connection_test',
          properties: { token: projectToken, time: Math.floor(Date.now() / 1000), source: 'clonyfy_app', ip: 0 },
        })).toString('base64');
        const check = await fetch('https://api.mixpanel.com/track?verbose=1&ip=0', {
          method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: event,
          signal: AbortSignal.timeout(10_000),
        });
        const response = await check.json().catch(() => null);
        if (!check.ok || response?.status !== 1) {
          return json(res, { error: 'Mixpanel did not accept that Project Token. Check the token and try again.' }, 400);
        }
      } catch {
        return json(res, { error: 'Could not verify the Project Token with Mixpanel. Try again.' }, 502);
      }
      await setSetting(mixpanelSettingKey(user.id), projectToken);
      return json(res, { ok: true, connected: true });
    }
    return json(res, { error: 'Method not allowed' }, 405);
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
    const cookieToken = String(req.headers.cookie || '')
      .split(';')
      .map(part => part.trim())
      .find(part => part.startsWith('wc_auth_token='))
      ?.slice('wc_auth_token='.length);
    const token = req.headers['x-auth-token'] || (cookieToken ? decodeURIComponent(cookieToken) : '');
    if (token) {
      const session = await getSession(token);
      const user = session ? await getUserById(session.user_id) : null;
      if (user) audit(user.id, user.name, 'logout', null, ip);
      await deleteSession(token);
      _invalidateSession(token);
    }
    return json(res, { ok: true });
  }

  // ── Templates ──────────────────────────────────────────────────────────────

  const TEMPLATES_META = {
    blank:      { name: 'Blank Page',      description: 'Start with a clean white canvas',                    category: 'Basic' },
    landing:    { name: 'SaaS Landing',    description: 'Product page with hero, features, pricing, and CTA', category: 'Marketing' },
    portfolio:  { name: 'Portfolio',       description: 'Showcase your work with a clean minimal design',     category: 'Personal' },
    blog:       { name: 'Blog',            description: 'Clean article layout with sidebar and newsletter',   category: 'Content' },
    business:   { name: 'Business',        description: 'Professional corporate site with services and team', category: 'Business' },
    restaurant: { name: 'Restaurant',      description: 'Elegant dining site with menu and reservations',     category: 'Food' },
    ecommerce:  { name: 'Online Store',    description: 'Product catalog with filters, cart, and promotions', category: 'Store' },
  };

  if (req.method === 'GET' && url.pathname === '/api/templates') {
    return json(res, Object.entries(TEMPLATES_META).map(([id, meta]) => ({ id, ...meta })));
  }

  if (req.method === 'POST' && url.pathname === '/api/create-from-template') {
    const templateUser = await getSessionUser(req);
    if (!templateUser) return json(res, { error: 'Not authenticated' }, 401);
    readJsonBody(req).then(async ({ templateId }) => {
      const safeId = String(templateId || '').replace(/[^a-z0-9-]/gi, '');
      if (!safeId || !TEMPLATES_META[safeId]) return json(res, { error: 'Template not found' }, 404);
      if (safeId !== 'blank' && !isPaidPlan(templateUser.plan)) {
        return json(res, { error: 'Templates are available on all paid plans. Upgrade to use them.' }, 403);
      }
      const templateFile = join(__dirname, 'templates', 'starter-pages', `${safeId}.html`);
      if (!existsSync(templateFile)) return json(res, { error: 'Template file missing' }, 404);
      const id = randomUUID();
      const outDir = join(OUTPUT_DIR, `builder-${safeId}-${id.slice(0, 6)}`);
      mkdirSync(join(outDir, 'captured-pages'), { recursive: true });
      mkdirSync(join(outDir, 'public', '_assets'), { recursive: true });
      writeFileSync(join(outDir, 'captured-pages', '__home__.html'), readFileSync(templateFile, 'utf8'), 'utf8');
      writeFileSync(join(outDir, 'route-map.json'), JSON.stringify({ '/': '__home__.html' }, null, 2), 'utf8');
      writeAuthPage(outDir, 'login');
      writeAuthPage(outDir, 'register');
      const now = new Date().toISOString();
      writeFileSync(join(outDir, 'manifest.json'), JSON.stringify({ targetOrigin: `builder:${safeId}`, capturedAt: now, pages: [] }, null, 2), 'utf8');
      await insertClone({ id, userId: templateUser.id, userName: templateUser.name, url: `builder:${safeId}`, outDir, status: 'done', pages: 1, assets: 0, apiRoutes: 0, startedAt: now, completedAt: now });
      try { await persistCloneOutput(outDir); } catch {}
      invalidateOutputsCache();
      json(res, { ok: true, outDir });
    }).catch(() => json(res, { error: 'bad json' }, 400));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/pages') {
    const pagesUser = await getSessionUser(req);
    const outDir = resolveCloneOutDir(url.searchParams.get('outDir'));
    if (!outDir) return json(res, []);
    if (!await canReadOutDir(pagesUser, outDir) && !await canReadCloneRecord(pagesUser, outDir)) {
      return json(res, { error: pagesUser ? 'Not found' : 'Not authenticated' }, pagesUser ? 404 : 401);
    }
    const map = await loadRouteMapWithRematerialize(outDir);
    if (!map) return json(res, []);
    // Hide pages the cloner captured from the site's own "404 / page not found" screen
    // (older clones; new clones no longer save them).
    const routes = Object.keys(map);
    const verdicts = await Promise.all(routes.map(async (route) => {
      if (route === '/') return true;
      const data = await readCloneFile(outDir, join('captured-pages', map[route])).catch(() => null);
      return !data || !isSoftNotFoundHtml(data.toString('utf8'));
    }));
    const kept = routes.filter((_, i) => verdicts[i]);
    return json(res, kept.length ? kept : routes);
  }

  if (req.method === 'GET' && url.pathname === '/api/page') {
    const pageUser = await getSessionUser(req);
    const outDir = resolveCloneOutDir(url.searchParams.get('outDir'));
    if (!outDir) { res.writeHead(404); res.end('No clone specified'); return; }
    const previewGrant = readPreviewToken(outDir, url.searchParams.get('pt'));
    // On a preview host, only a preview token may open pages (never a login).
    if (isPreviewHostRequest(req) && !previewGrant) { res.writeHead(404); res.end('Not found'); return; }
    if (!previewGrant && !await canReadOutDir(pageUser, outDir) && !await canReadCloneRecord(pageUser, outDir)) {
      if (!pageUser) return json(res, { error: 'Not authenticated' }, 401);
      res.writeHead(404); res.end('Not found'); return;
    }
    const route = url.searchParams.get('route') || '/';
    let map = await loadRouteMapWithRematerialize(outDir);
    if (!map) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('No clone loaded — output files are missing from disk and storage. Re-run the clone.');
      return;
    }
    const resolved = resolveSharedRoute(map, route, '/');
    if (!resolved.filename) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(cloneMissingRouteHtml(route, Object.keys(map)));
      return;
    }
    let data;
    try { data = await readCloneFile(outDir, join('captured-pages', resolved.filename)); }
    catch { return json(res, { error: 'Invalid page path' }, 400); }
    if (!data) { res.writeHead(404); res.end('File missing'); return; }
    const editorMode = url.searchParams.get('mode') === 'editor';
    if (editorMode) data = await ensureMotionTimeline(outDir, resolved.filename, resolved.route, data);
    let html = data.toString('utf8');
    if (editorMode) {
      html = stripTrackingNoscript(neutralizeCloneScripts(await withRestoredUiLayers(outDir, resolved.filename, html)));
      const apiBase = apiPublicUrl(req).replace(/\/$/, '');
      html = await rewritePreviewAssetUrls(html, outDir, {
        injectPreviewNav: false,
        injectScrollReveal: false,
        injectInteractions: false,
        baseHref: `${apiBase}/`,
      });
      // srcdoc resolves relative URLs against the Frontend origin — force API host.
      html = html.replace(/(["'(])\/api\/asset\?/g, `$1${apiBase}/api/asset?`);
      // Editor chrome (selection, inline text editing) is injected by the Frontend editor.
      html = html.replace(/(<body\b[^>]*?)\scontenteditable\s*=\s*(["']?)true\2/i, '$1');
    } else {
      let keepScripts = !!previewGrant?.scripts && url.searchParams.get('scripts') === '1';
      if (keepScripts) {
        // The site's JS hydrates the exact server markup it was built for; the post-load
        // snapshot (with Clonyfy's freezes) makes frameworks bail out and re-render.
        // Clones captured before server HTML was saved stay in offline mode rather than
        // running scripts against a snapshot they can't hydrate (blank pages).
        // The cloner measured at capture time whether this page's own JS still renders its
        // content without the original backend; pages marked offline preview offline.
        const modesData = await readCloneFile(outDir, 'preview-mode.json').catch(() => null);
        const modes = modesData ? safeJsonParse(modesData.toString('utf8'), {}) : {};
        const serverFile = resolved.filename.replace(/\.html$/i, '.server.html');
        const serverData = modes?.[resolved.filename] === 'offline'
          ? null
          : await readCloneFile(outDir, join('captured-pages', serverFile)).catch(() => null);
        if (serverData?.length) html = serverData.toString('utf8');
        else keepScripts = false;
      }
      if (keepScripts) {
        // Original markup + original asset paths (served by the preview mirror below).
        const targetOrigin = await loadCloneTargetOrigin(outDir);
        // Site Style lives in the edited snapshots; apply the clone's chosen style here too.
        html = applyThemeScriptToHtml(html, getThemeModel(await readCloneThemeId(outDir)));
        // Captured CDN files (fonts especially) come from the preview's own mirror.
        const mirror = await previewMirrorIndex(outDir).catch(() => null);
        if (mirror) html = mirrorCdnUrls(html, mirror.cdnByUrl);
        // Files the site's JS asks for at runtime (React-rendered <img>, fetch) too.
        if (mirror) html = injectRuntimeCdnMirror(html, mirror.cdnByUrl);
        const aliasHosts = await cloneAliasHosts(html, targetOrigin, null);
        html = renderLivePreviewHtml(html, outDir, { routes: Object.keys(map), livePath: resolved.route, targetOrigin, aliasHosts });
        // Lets the mirror find this clone for files requested without a usable Referer.
        // Only ever set on the isolated preview origin, which holds no login.
        const cookieVal = new URLSearchParams({ outDir, pt: url.searchParams.get('pt') || '' }).toString();
        const secure = String(req.headers['x-forwarded-proto'] || '').includes('https') ? '; Secure' : '';
        res.setHeader('Set-Cookie', `${PREVIEW_COOKIE}=${encodeURIComponent(cookieVal)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=21600${secure}`);
      } else {
        html = await withRestoredUiLayers(outDir, resolved.filename, html);
        html = await rewritePreviewAssetUrls(html, outDir, { routes: Object.keys(map), includeBase: false });
      }
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }

  // Live JS preview entry — redirect into path-mirrored /api/live-site so ES module
  // relative imports resolve correctly under the proxy prefix.
  if (req.method === 'GET' && url.pathname === '/api/live-page') {
    const liveUser = await getSessionUser(req);
    const outDir = resolveCloneOutDir(url.searchParams.get('outDir'));
    if (!outDir) { res.writeHead(404); res.end('No clone specified'); return; }
    if (!await canReadOutDir(liveUser, outDir) && !await canReadCloneRecord(liveUser, outDir)) {
      if (!liveUser) return json(res, { error: 'Not authenticated' }, 401);
      res.writeHead(404); res.end('Not found'); return;
    }
    const targetOrigin = await loadCloneTargetOrigin(outDir);
    if (!targetOrigin || !await originAllowsFraming(targetOrigin)) {
      // Origin can't be embedded (or is unknown) — show the offline clone instead.
      const fallback = new URLSearchParams(url.searchParams);
      res.writeHead(302, { Location: `/api/page?${fallback.toString()}`, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    let route = url.searchParams.get('route') || '/';
    try {
      const u = new URL(route, 'https://example.invalid');
      route = u.pathname + u.search + u.hash;
    } catch {
      route = '/';
    }
    if (!route.startsWith('/')) route = `/${route}`;
    // Direct origin embed — real site JS/routing/cookies. Path-prefix proxy breaks
    // Next.js apps (wrong pathname); keep /api/live-site for advanced use only.
    let location;
    try {
      location = new URL(route, targetOrigin.endsWith('/') ? targetOrigin : `${targetOrigin}/`).href;
    } catch {
      location = `${targetOrigin}${route}`;
    }
    res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  // Absolute-URL live proxy (fetch bridge / explicit). Origin-allowlisted only.
  if (url.pathname === '/api/live-proxy') {
    const liveUser = await getSessionUser(req);
    const outDir = resolveCloneOutDir(url.searchParams.get('outDir') || '');
    const assetToken = String(url.searchParams.get('assetToken') || '');
    if (!outDir) return json(res, { error: 'Invalid output folder' }, 400);
    let readable = await canReadOutDir(liveUser, outDir) || cloneAssetTokenMatches(outDir, assetToken);
    if (!readable) readable = await canReadCloneRecord(liveUser, outDir);
    if (!readable) return json(res, { error: liveUser ? 'Not found' : 'Not authenticated' }, liveUser ? 404 : 401);
    const targetOrigin = await loadCloneTargetOrigin(outDir);
    if (!targetOrigin) return json(res, { error: 'No targetOrigin' }, 404);
    const rawTarget = String(url.searchParams.get('url') || '');
    if (!isAllowedLiveOriginUrl(rawTarget, targetOrigin)) {
      return json(res, { error: 'URL not allowed for this clone origin' }, 403);
    }
    const targetUrl = new URL(rawTarget, targetOrigin).href;
    const prefix = liveSitePrefix(outDir);
    try {
      await proxyLiveOriginRequest(req, res, {
        targetUrl,
        prefix,
        targetOrigin,
        outDir,
        routePath: new URL(targetUrl).pathname,
      });
    } catch (err) {
      if (res.headersSent) return;
      if (err?.statusCode === 413) return json(res, { error: 'Request too large' }, 413);
      return json(res, { error: err?.message || 'Proxy failed' }, 502);
    }
    return;
  }

  // Path-mirrored live site: /api/live-site/<token>/<basename>/...
  if (url.pathname.startsWith('/api/live-site/')) {
    const parsed = parseLiveSitePath(url.pathname);
    if (!parsed) { res.writeHead(404); res.end('Not found'); return; }
    const outDir = resolveCloneOutDir(parsed.basename);
    if (!outDir) { res.writeHead(404); res.end('Not found'); return; }
    const liveUser = await getSessionUser(req);
    const readable = cloneAssetTokenMatches(outDir, parsed.token)
      || await canReadOutDir(liveUser, outDir)
      || await canReadCloneRecord(liveUser, outDir);
    if (!readable) {
      if (!liveUser) return json(res, { error: 'Not authenticated' }, 401);
      res.writeHead(404); res.end('Not found'); return;
    }
    const targetOrigin = await loadCloneTargetOrigin(outDir);
    if (!targetOrigin) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Clone has no targetOrigin');
      return;
    }
    const targetUrl = targetOrigin + parsed.restPath + (url.search || '');
    // Strip our auth query before forwarding to origin
    let forwardUrl = targetUrl;
    try {
      const tu = new URL(targetUrl);
      tu.searchParams.delete('access_token');
      tu.searchParams.delete('authToken');
      forwardUrl = tu.href;
    } catch { /* keep */ }
    if (!isAllowedLiveOriginUrl(forwardUrl, targetOrigin)) {
      return json(res, { error: 'URL not allowed for this clone origin' }, 403);
    }
    const prefix = liveSitePrefix(outDir);
    try {
      await proxyLiveOriginRequest(req, res, {
        targetUrl: forwardUrl,
        prefix,
        targetOrigin,
        outDir,
        routePath: parsed.restPath,
      });
    } catch (err) {
      if (res.headersSent) return;
      if (err?.statusCode === 413) return json(res, { error: 'Request too large' }, 413);
      return json(res, { error: err?.message || 'Proxy failed' }, 502);
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/share-page') {
    const shareId = String(url.searchParams.get('shareId') || '').replace(/[^a-z0-9]/gi, '');
    const share = shareId ? await getShare(shareId) : null;
    if (!share) { res.writeHead(404); res.end('Share link not found'); return; }
    if (share.expires_at && Date.now() > share.expires_at) { res.writeHead(410); res.end('Share link expired'); return; }
    if (!hasShareAccess(req, share)) {
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<p style="font-family:system-ui;padding:40px">This share link is password protected. Open the share URL and enter the password first.</p>');
      return;
    }
    const route = url.searchParams.get('route') || '/';
    const loaded = await loadSharedPreviewHtml(share, shareId, route);
    if (loaded.error) { res.writeHead(loaded.status || 404); res.end(loaded.error); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(loaded.html);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/save-page') {
    const saveUser = await getSessionUser(req);
    if (!saveUser) return json(res, { error: 'Not authenticated' }, 401);
    // 50MB limit — cloned pages with inlined assets can be several MB
    readJsonBody(req, 50_000_000).then(async ({ outDir: rawOutDir, route, html }) => {
      const outDir = resolveCloneOutDir(rawOutDir);
      if (!outDir) return json(res, { error: 'Invalid output folder' }, 400);
      if (!await canUseCloneOutput(saveUser, outDir)) return json(res, { error: 'Not found' }, 404);
      const quota = await consumeUsageQuota(saveUser, 'save', { outDir, record: false });
      if (!quota.allowed) return json(res, { error: quota.error, usage: { kind: 'save', used: quota.used, limit: quota.limit } }, 429);
      const map = await loadRouteMapWithRematerialize(outDir);
      if (!map) return json(res, { error: 'No clone loaded' }, 404);
      const resolved = resolveSharedRoute(map, route || '/', '/');
      if (!resolved.filename) return json(res, { error: 'Route not found: ' + route }, 404);
      const themeModel = getThemeModel(await readCloneThemeId(outDir));
      const stored = applyThemeScriptToHtml(sanitizeStoredCloneHtml(String(html ?? '')), themeModel);
      await writeCloneFile(outDir, join('captured-pages', resolved.filename), stored, 'text/html; charset=utf-8');
      // The page now carries the user's edits. Its original server HTML (used by the
      // interactive preview) knows nothing about them, so retire it: previews of this
      // page then show the edited version instead of silently showing the original.
      const serverRel = join('captured-pages', resolved.filename.replace(/\.html$/i, '.server.html'));
      if (await readCloneFile(outDir, serverRel).catch(() => null)) {
        await writeCloneFile(outDir, serverRel, '', 'text/html; charset=utf-8').catch(() => {});
      }
      const recorded = await consumeUsageQuota(saveUser, 'save', { outDir });
      json(res, { ok: true, route: resolved.route, usage: { kind: 'save', used: recorded.used, limit: recorded.limit } });
    }).catch(err => {
      if (res.headersSent) return;
      if (err?.message === 'request too large') return json(res, { error: 'Page HTML too large to save (limit 50MB)' }, 413);
      return json(res, { error: err?.message || 'Save failed' }, 500);
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/theme-engine.js') {
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
    });
    res.end(buildThemeEngineModule());
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/clone-theme') {
    const themeUser = await getSessionUser(req);
    if (!themeUser) return json(res, { error: 'Not authenticated' }, 401);
    const outDir = resolveCloneOutDir(url.searchParams.get('outDir'));
    if (!outDir) return json(res, { error: 'Invalid output folder' }, 400);
    if (!await canReadOutDir(themeUser, outDir) && !await canReadCloneRecord(themeUser, outDir)) {
      return json(res, { error: 'Not found' }, 404);
    }
    return json(res, { themeId: await readCloneThemeId(outDir) });
  }

  if (req.method === 'POST' && url.pathname === '/api/clone-theme') {
    const themeUser = await getSessionUser(req);
    if (!themeUser) return json(res, { error: 'Not authenticated' }, 401);
    readJsonBody(req).then(async ({ outDir: rawOutDir, themeId }) => {
      const outDir = resolveCloneOutDir(rawOutDir);
      if (!outDir) return json(res, { error: 'Invalid output folder' }, 400);
      if (!await canUseCloneOutput(themeUser, outDir)) return json(res, { error: 'Not found' }, 404);
      const model = themeId ? getThemeModel(String(themeId)) : null;
      if (themeId && !model) return json(res, { error: 'Unknown theme model' }, 400);
      const map = await loadRouteMapWithRematerialize(outDir);
      if (!map) return json(res, { error: 'No clone loaded' }, 404);
      const filenames = [...new Set(Object.values(map).filter((f) => typeof f === 'string' && f))];
      const entries = [];
      let cursor = 0;
      const worker = async () => {
        while (cursor < filenames.length) {
          const rel = join('captured-pages', filenames[cursor++]);
          const data = await readCloneFile(outDir, rel).catch(() => null);
          if (!data) continue;
          const html = applyThemeScriptToHtml(data.toString('utf8'), model);
          entries.push(await writeCloneFile(outDir, rel, html, 'text/html; charset=utf-8', { skipFileList: true }));
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, filenames.length) }, worker));
      entries.push(await writeCloneFile(outDir, 'theme.json', JSON.stringify({ themeId: model?.id || null, updatedAt: Date.now() }), 'application/json', { skipFileList: true }));
      await updateCloneFileList(outDir, entries);
      json(res, { ok: true, themeId: model?.id || null, pages: entries.length - 1 });
    }).catch((err) => {
      if (res.headersSent) return;
      json(res, { error: err instanceof Error ? err.message : 'Theme update failed' }, 500);
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/create-auth-page') {
    const authPageUser = await getSessionUser(req);
    if (!authPageUser) return json(res, { error: 'Not authenticated' }, 401);
    readJsonBody(req).then(async ({ outDir: rawOutDir, kind }) => {
      const outDir = resolveCloneOutDir(rawOutDir);
      if (!outDir) return json(res, { error: 'Invalid output folder' }, 400);
      if (!await canUseCloneOutput(authPageUser, outDir)) return json(res, { error: 'Not found' }, 404);
      const pageKind = kind === 'register' ? 'register' : 'login';
      const map = await loadRouteMapAsync(outDir) || await inferRouteMapFromCapturedPages(outDir);
      if (!map) return json(res, { error: 'No clone loaded' }, 404);
      const route = pageKind === 'register' ? '/register' : '/login';
      const filename = routeFilename(route);
      map[route] = filename;
      const html = authPageHtml(outDir.split(/[\\/]/).pop() || 'site', pageKind);
      await writeCloneFile(outDir, join('captured-pages', filename), html, 'text/html; charset=utf-8');
      await writeCloneFile(outDir, 'route-map.json', JSON.stringify(map, null, 2), 'application/json');
      const page = { route, filename };
      json(res, { ok: true, ...page });
    }).catch((err) => json(res, { error: err instanceof Error ? err.message : 'bad json' }, 400));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/import-asset') {
    const assetUser = await getSessionUser(req);
    if (!assetUser) return json(res, { error: 'Not authenticated' }, 401);
    readJsonBody(req).then(async ({ outDir: rawOutDir, dataUrl, filename }) => {
      const outDir = resolveCloneOutDir(rawOutDir);
      if (!outDir) return json(res, { error: 'Invalid output folder' }, 400);
      if (!await canUseCloneOutput(assetUser, outDir)) return json(res, { error: 'Not found' }, 404);
      const match = String(dataUrl || '').match(/^data:([^;]+);base64,(.+)$/);
      if (!match) return json(res, { error: 'Invalid file data' }, 400);
      if (!isAllowedImportedAssetMime(match[1])) return json(res, { error: 'Unsupported asset type' }, 400);
      const bytes = Buffer.from(match[2], 'base64');
      if (bytes.length > 50 * 1024 * 1024) return json(res, { error: 'File is larger than 50MB' }, 400);
      const assetsDir = join(outDir, 'public', '_assets');
      if (!isInsideOutputDir(assetsDir)) return json(res, { error: 'Invalid asset path' }, 400);
      const assetName = `user-${randomUUID().slice(0, 8)}${extensionForAsset(filename, match[1])}`;
      await writeCloneFile(outDir, join('public', '_assets', assetName), bytes, match[1]);
      const relPath = `_assets/${assetName}`;
      const previewPath = `/api/asset?outDir=${encodeURIComponent(outDir)}&assetToken=${cloneAssetToken(outDir)}&path=${encodeURIComponent(relPath)}`;
      const publicBase = apiPublicUrl(req).replace(/\/$/, '');
      json(res, {
        ok: true,
        path: `/_assets/${assetName}`,
        previewUrl: `${publicBase}${previewPath}`,
        mimeType: match[1],
        size: bytes.length,
      });
    }).catch(() => json(res, { error: 'bad json' }, 400));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/usage/consume') {
    const usageUser = await getSessionUser(req);
    if (!usageUser) return json(res, { error: 'Not authenticated' }, 401);
    if (usageUser.blocked) return await blockedUserResponse(res, usageUser);
    const { kind, outDir: rawOutDir } = await readJsonBody(req);
    if (!['edit', 'save', 'share'].includes(kind)) return json(res, { error: 'Invalid usage kind' }, 400);
    const outDir = rawOutDir ? resolveCloneOutDir(rawOutDir) : '';
    if (rawOutDir && !outDir) return json(res, { error: 'Invalid output folder' }, 400);
    if (outDir && !await canUseCloneOutput(usageUser, outDir)) return json(res, { error: 'Not found' }, 404);
    const quota = await consumeUsageQuota(usageUser, kind, { outDir });
    if (!quota.allowed) return json(res, { error: quota.error, usage: { kind, used: quota.used, limit: quota.limit } }, 429);
    return json(res, { ok: true, usage: { kind, used: quota.used, limit: quota.limit } });
  }

  if (req.method === 'GET' && url.pathname === '/api/usage') {
    const usageUser = await getSessionUser(req);
    if (!usageUser) return json(res, { error: 'Not authenticated' }, 401);
    if (usageUser.blocked) return await blockedUserResponse(res, usageUser);
    return json(res, await getUserUsageSummary(usageUser));
  }

  if (req.method === 'GET' && url.pathname === '/api/status') {
    const id = url.searchParams.get('id');
    const job = jobs.get(id) || await readPersistedJob(id);
    if (!job) return json(res, { error: 'not found' }, 404);
    const statusUser = await getSessionUser(req);
    const statusUserId = statusUser ? statusUser.id : null;
    if (job.userId !== statusUserId) return json(res, { error: 'not found' }, 404);
    const logsFrom = Math.max(0, parseInt(url.searchParams.get('logsFrom') || '0', 10) || 0);
    if (logsFrom > 0 && Array.isArray(job.logs)) {
      return json(res, { ...job, logs: job.logs.slice(logsFrom), logOffset: logsFrom });
    }
    return json(res, { ...job, logOffset: 0 });
  }

  // ── Cancel a running clone (keeps whatever pages were already captured) ──
  if (req.method === 'POST' && url.pathname === '/api/clone/cancel') {
    const cancelUser = await getSessionUser(req);
    if (!cancelUser) return json(res, { error: 'Not authenticated' }, 401);
    const { id } = await readJsonBody(req);
    const job = id ? jobs.get(String(id)) : null;
    if (!job || (job.userId !== cancelUser.id && cancelUser.role !== 'admin')) return json(res, { error: 'Not found' }, 404);
    if (job.status === 'queued') {
      // Not started yet: drop it from the queue (drainCloneQueue skips non-queued jobs).
      job.status = 'error';
      job.logs.push('[WARN] Clone cancelled by user before it started.');
      persistJob(job, { force: true });
      updateCloneStatus({ id: job.id, status: 'error', pages: 0, completedAt: new Date().toISOString() }).catch(() => {});
      if (job.userId) refundRateLimit(`clone_user:${job.userId}`);
      return json(res, { ok: true });
    }
    if (!isActiveJob(job) || !job.proc) return json(res, { error: 'This clone is not running.' }, 409);
    job.stoppedByUser = true;
    job.logs.push('[WARN] Clone stopped by user — saving pages captured so far.');
    persistJob(job, { force: true });
    try { job.proc.kill('SIGTERM'); } catch {}
    setTimeout(() => { try { job.proc?.kill('SIGKILL'); } catch {} }, 12_000);
    return json(res, { ok: true });
  }

  // ── Clone ──────────────────────────────────────────────────────────────────

  // ── Clonyfy Helper ───────────────────────────────────────────────────────────
  // The browser extension captured a protected page in the user's own tab. Turn that
  // bundle into the clone of the job that was blocked, through the normal pipeline.
  if (req.method === 'POST' && url.pathname === '/api/helper/capture') {
    const job = jobs.get(String(url.searchParams.get('job') || ''));
    const token = String(req.headers['x-helper-token'] || '');
    const expected = job?.helper?.token || '';
    const tokenOk = !!token && !!expected && token.length === expected.length
      && timingSafeEqual(Buffer.from(token), Buffer.from(expected));
    if (!job || !tokenOk) return json(res, { error: 'This capture is not valid any more. Start the clone again.' }, 404);
    if (Date.now() > job.helper.expiresAt) return json(res, { error: 'This capture expired. Start the clone again.' }, 410);
    // The Clonyfy Helper extension is a paid-plan feature.
    const helperOwner = job.userId ? await getUserById(job.userId).catch(() => null) : null;
    if (!helperOwner || !isPaidPlan(helperOwner.plan)) {
      return json(res, { error: 'The Clonyfy Helper extension is available after you buy a plan. Choose one on the Subscription page, then clone the site again.' }, 402);
    }
    if (job.status !== 'needs_helper' || typeof job.finalize !== 'function' || job.helperUploading) {
      return json(res, { error: 'This clone can no longer receive a capture. Start the clone again.' }, 409);
    }
    // Claim the offer before the (large, slow) body arrives: two uploads must never both
    // pass the check above and build into the same output folder at the same time.
    job.helperUploading = true;
    let bundle;
    try { bundle = await readJsonBody(req, HELPER_BUNDLE_LIMIT_BYTES); } catch (err) {
      job.helperUploading = false;
      const tooLarge = err?.message === 'request too large';
      return json(res, { error: tooLarge ? 'The captured page is too large to upload.' : 'Invalid capture data.' }, tooLarge ? 413 : 400);
    }
    // The blocked site, or the site its address redirects to (lovable.com → lovable.dev).
    const siteHost = readRedirect(job.logs)?.host || job.hostname;
    const onSite = (host) => sameSiteHost(host, siteHost) || sameSiteHost(host, job.hostname);
    let capturedHost = '';
    try { capturedHost = new URL(String(bundle?.url || '')).hostname; } catch {}
    if (!onSite(capturedHost)) {
      job.helperUploading = false;
      return json(res, { error: `The captured tab shows ${capturedHost || 'another page'}, not ${siteHost}.` }, 400);
    }
    // Every captured page must belong to the site that was blocked.
    for (const p of Array.isArray(bundle?.pages) ? bundle.pages : []) {
      let host = '';
      try { host = new URL(String(p?.url || '')).hostname; } catch {}
      if (!onSite(host)) {
        job.helperUploading = false;
        return json(res, { error: `A captured page is not on ${siteHost}.` }, 400);
      }
    }
    const vendor = job.helper.vendor;
    job.helper = null; // one capture per offer; a failure below issues a fresh one
    job.helperVendor = vendor;
    job.status = 'running';
    job.helperUploading = false; // the status now refuses further uploads
    job.logs.push(`[INFO] Received the page from the Clonyfy Helper — building the clone of ${job.hostname}.`);
    persistJob(job, { force: true });
    json(res, { ok: true, id: job.id }, 202);
    void (async () => {
      try {
        const result = await runHelperCapture(bundle, { out: job.outDir }, {
          onLog: (line) => { if (line) job.logs.push(line); persistJob(job); },
          onArtifactWritten: job.offloadQueue ? (event) => job.offloadQueue.offload(event) : undefined,
        });
        if (job.offloadQueue) await job.offloadQueue.flush();
        job.pages = result.pages;
        job.assets = result.assets;
        job.apiRoutes = result.apiRoutes;
        await job.finalize(0);
      } catch (err) {
        job.logs.push(`[ERROR] ${err?.message || err}`);
        await job.finalize(1).catch(() => {});
      }
    })();
    return;
  }

  // The extension is installed: remember it, so the install card never shows again.
  if (req.method === 'POST' && url.pathname === '/api/helper/installed') {
    const helperUser = await getSessionUser(req);
    if (!helperUser) return json(res, { error: 'Not authenticated' }, 401);
    if (!helperUser.helper_installed_at) {
      await updateUser(helperUser.id, { helper_installed_at: new Date().toISOString() }).catch((err) => {
        console.warn('[helper] could not save install flag:', err?.message || err);
      });
      _invalidateUserSessions(helperUser.id);
    }
    return json(res, { ok: true, helperInstalled: true });
  }

  // List a site's pages (start page links + sitemap) so the user can pick which to clone.
  if (req.method === 'POST' && url.pathname === '/api/clone/discover') {
    const discoverUser = await getSessionUser(req);
    if (!discoverUser) return json(res, { error: 'Sign in to clone a website.' }, 401);
    if (discoverUser.blocked) return await blockedUserResponse(res, discoverUser);
    const key = `clone_discover:${discoverUser.id}`;
    if (peekRateLimit(key, 30) > 0) return json(res, { error: 'Too many page lookups. Try again in a few minutes.' }, 429);
    checkRateLimit(key, 30, 600000);
    const parsed = await readJsonBody(req);
    let target;
    try { target = normalizeTargetUrl(parsed?.url); } catch (err) { return json(res, { error: err.message || 'Invalid URL' }, 400); }
    try {
      await assertPublicTarget(target);
    } catch (err) {
      if (err && err.message === 'That address is not allowed') {
        return json(res, { error: 'That address is not allowed (private or internal hosts cannot be cloned).' }, 400);
      }
    }
    try {
      const result = await discoverPages(target.href, 1000);
      return json(res, result);
    } catch (err) {
      return json(res, { error: `Could not list the pages of ${target.hostname}: ${err?.message || err}` }, 502);
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/clone') {
    const cloneUser = await getSessionUser(req);
    if (!cloneUser) return json(res, { error: 'Sign in to clone a website.' }, 401);
    if (cloneUser.blocked) return await blockedUserResponse(res, cloneUser);

    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      let parsed;
      try { parsed = JSON.parse(body); } catch { return json(res, { error: 'bad json' }, 400); }
      let target;
      try { target = normalizeTargetUrl(parsed.url); } catch (err) { return json(res, { error: err.message || 'Invalid URL' }, 400); }
      // SSRF guard: reject private/internal/metadata targets before cloning.
      // Only the explicit "not allowed" decision blocks a clone — any other
      // (transient/internal) error in the guard must NOT fail an otherwise-valid
      // clone, so legitimate sites never get blocked by a guard hiccup.
      try {
        await assertPublicTarget(target);
      } catch (err) {
        if (err && err.message === 'That address is not allowed') {
          return json(res, { error: 'That address is not allowed (private or internal hosts cannot be cloned).' }, 400);
        }
        // unexpected guard error — log and continue; the cloner will handle a bad URL.
        console.warn('[ssrf-guard] non-blocking error for', target.href, '-', err?.message || err);
      }
      // Fail fast on typos / dead sites instead of letting a crawler wait out the deadline.
      if (!await domainExists(target.hostname).catch(() => true)) {
        return json(res, { error: `This website doesn't exist: ${target.hostname} — the domain was not found. Check the address for typos.`, code: 'domain_not_found' }, 400);
      }
      if (!await siteReachable(target.href).catch(() => true)) {
        return json(res, { error: `${target.hostname} isn't responding (connection failed). Check that the site is online, then try again.`, code: 'site_unreachable' }, 400);
      }
      // Picked pages: clone exactly this list (pages of the same site), nothing else.
      let pickedPages = null;
      if (Array.isArray(parsed.pages) && parsed.pages.length) {
        const list = [];
        for (const raw of parsed.pages.slice(0, 5000)) {
          let page;
          try { page = normalizeTargetUrl(raw); } catch { continue; }
          if (page.origin !== target.origin || list.includes(page.href)) continue;
          list.push(page.href);
        }
        if (!list.length) return json(res, { error: `None of the selected pages are on ${target.hostname}.` }, 400);
        pickedPages = list;
      }
      // The crawl starts at the URL, so it must be one of the picked pages.
      const targetUrl = pickedPages && !pickedPages.includes(target.href) ? pickedPages[0] : target.href;
      const { ignoreRobots = false } = parsed;
      const wantFullSite = !pickedPages && !!(parsed.fullSite || parsed.selectAllPages);
      let depth = String(parsed.depth ?? '3');
      let maxPages = String(parsed.maxPages ?? '20');
      let fullSite = false;
      const requestedMaxPages = parseInt(maxPages, 10) || 20;

      if (cloneUser) {
        const plan = normalizePlan(cloneUser.plan);
        const limits = getEffectivePlanLimits(plan);
        if (limits.clonesPerMonth !== Infinity) {
          const used = await clonesUsedThisPeriod(cloneUser);
          // One-time add-on credits cover clones once the monthly plan quota is used up.
          const credits = cloneUser.clone_credits || 0;
          if (used >= limits.clonesPerMonth && credits <= 0) {
            return json(res, { error: `Monthly limit reached (${used}/${limits.clonesPerMonth} for ${plan} plan). Upgrade or add more clones to continue.` }, 429);
          }
        }
        // Cap concurrent running jobs per user
        const userRunning = [...jobs.values()].filter(j => j.userId === cloneUser.id && isActiveJob(j)).length;
        if (userRunning >= 2) {
          return json(res, { error: 'You already have 2 clones running. Wait for one to finish before starting another.' }, 429);
        }
        // Per-user hourly burst limit. Only clones that actually start count
        // (slot is taken below, after the target is validated).
        const hourlyMax = cloneHourlyLimit(plan);
        const retryAfterMs = peekRateLimit(`clone_user:${cloneUser.id}`, hourlyMax);
        if (retryAfterMs > 0) {
          const mins = Math.max(1, Math.ceil(retryAfterMs / 60000));
          return json(res, { error: `Hourly clone limit reached (${hourlyMax}/hour on your plan). You can start another clone in ${mins} minute${mins === 1 ? '' : 's'}.` }, 429);
        }

        if (pickedPages) {
          const cap = limits.fullSiteAllowed ? limits.fullSiteMaxPages : limits.maxPages;
          if (pickedPages.length > cap) {
            return json(res, { error: `Your plan clones up to ${cap} pages at a time. Select fewer pages${limits.fullSiteAllowed ? '' : ' or upgrade'}.` }, 403);
          }
          maxPages = String(pickedPages.length);
          depth = '1';
        } else if (wantFullSite) {
          if (!limits.fullSiteAllowed) {
            return json(res, { error: 'Select all pages is available on the Pro plan. Upgrade to clone the full site.' }, 403);
          }
          fullSite = true;
          maxPages = String(limits.fullSiteMaxPages);
          depth = String(limits.fullSiteDepth);
        } else {
          maxPages = String(Math.min(parseInt(maxPages, 10) || 20, limits.maxPages));
        }
      } else if (wantFullSite) {
        return json(res, { error: 'Sign in with a Pro plan to use Select all pages.' }, 401);
      }
      maxPages = String(Math.max(1, parseInt(maxPages, 10) || 1));
      depth = String(Math.max(1, parseInt(depth, 10) || 1));

      if (cloneUser) checkRateLimit(`clone_user:${cloneUser.id}`, cloneHourlyLimit(normalizePlan(cloneUser.plan)), 3600000);

      const id = randomUUID();
      if (cloneUser) {
        // Reserve the quota now, then re-count: two simultaneous requests can't both slip under the limit.
        await insertUsageEvent({ id: `clone:${id}`, userId: cloneUser.id, kind: 'clone', outDir: null, createdAt: new Date().toISOString() });
        const cloneLimit = getEffectivePlanLimits(normalizePlan(cloneUser.plan)).clonesPerMonth;
        if (cloneLimit !== Infinity) {
          const usedNow = await clonesUsedThisPeriod(cloneUser);
          // Past the monthly quota this clone must be paid for by an add-on credit; spend one.
          if (usedNow > cloneLimit) {
            const fresh = await getUserById(cloneUser.id).catch(() => null);
            const credits = fresh?.clone_credits || 0;
            if (credits <= 0) {
              await deleteUsageEvent(`clone:${id}`).catch(() => {});
              return json(res, { error: `Monthly limit reached (${cloneLimit}/${cloneLimit} for ${normalizePlan(cloneUser.plan)} plan). Upgrade or add more clones to continue.` }, 429);
            }
            await updateUser(cloneUser.id, { clone_credits: credits - 1 });
            _invalidateUserSessions(cloneUser.id);
            cloneUser.clone_credits = credits - 1;
          }
        }
      }
      const hostname = target.hostname.replace(/\./g, '-');
      const outDir = resolve(OUTPUT_DIR, `${hostname}-${id.slice(0, 6)}`);

      // On tight ephemeral disks, wipe previous clone directories so the new
      // clone has enough space. Keep dirs belonging to currently-active jobs.
      if (IS_SERVERLESS) {
        const activeDirs = [...jobs.values()]
          .filter(j => isActiveJob(j) && j.outDir)
          .map(j => j.outDir);
        cleanupServerlessTemp([...activeDirs, outDir]);
      }

      const job = {
        id, url: targetUrl, hostname: target.hostname,
        status: 'running', logs: [], outDir,
        startedAt: new Date().toISOString(),
        pages: null, apiRoutes: null, assets: null,
        maxPages: parseInt(maxPages, 10), depth: parseInt(depth, 10) || 3, ignoreRobots: !!ignoreRobots,
        fullSite,
        selectedPages: pickedPages ? pickedPages.length : 0,
        userId: cloneUser ? cloneUser.id : null,
        userName: cloneUser ? cloneUser.name : 'Anonymous',
      };
      if (pickedPages) {
        job.logs.push(`[INFO] Cloning ${pickedPages.length} selected page(s) of ${target.hostname}.`);
      } else if (fullSite) {
        job.logs.push(`[INFO] Full-site mode: cloning same-origin pages under ${target.hostname} (budget ${job.maxPages} pages, depth ${job.depth}).`);
        job.logs.push(`[INFO] Full-site wall-clock budget: ${Math.round(cloneDeadlineMs(true) / 60000)} min (override with CLONYFY_FULL_SITE_DEADLINE_MS).`);
        if (IS_SERVERLESS) {
          job.logs.push(`[WARN] Full-site clones on serverless are time/disk limited. Prefer a dedicated Node host (Render) and set CLONYFY_FULL_SITE_MAX_PAGES.`);
        }
      } else if (IS_SERVERLESS && requestedMaxPages > job.maxPages) {
        job.logs.push(`[WARN] Page limit capped to ${job.maxPages} on serverless deployment. Raise CLONYFY_SERVERLESS_MAX_PAGES (within function timeout) or use a dedicated Node host for larger clones.`);
      }
      jobs.set(id, job);
      persistJob(job, { force: true });
      const offloadQueue = IS_SERVERLESS
        ? createCloneOffloadQueue(outDir, (msg) => {
          job.logs.push(`[WARN] ${msg}`);
          persistJob(job);
        })
        : null;
      job.offloadQueue = offloadQueue;
      try {
        await insertClone({
          id: job.id, userId: job.userId, userName: job.userName,
          url: job.url, outDir: job.outDir, status: job.status,
          pages: job.pages, assets: job.assets, apiRoutes: job.apiRoutes,
          startedAt: job.startedAt, completedAt: null,
        });
      } catch (dbErr) {
        job.logs.push(`[WARN] Could not create initial clone record: ${dbErr?.message || dbErr}`);
        persistJob(job, { force: true });
      }

      if (cloneUser) audit(cloneUser.id, cloneUser.name, 'clone_start', targetUrl, ip);

      const args = ['clone', targetUrl, '--out', outDir, '--max-pages', String(maxPages), '--depth', String(depth), '--concurrency', String(CLONE_CONCURRENCY)];
      if (ignoreRobots) args.push('--ignore-robots');
      if (fullSite) args.push('--full-site');
      if (pickedPages) for (const page of pickedPages) args.push('--page', page);

      const finalizeCloneJob = async (code, signal = null) => {
        let exitCode = code;
        if (exitCode !== 0) {
          job.logs.push(`[ERROR] Clone process exited with code ${exitCode ?? 'null'}${signal ? ` signal ${signal}` : ''}`);
          // Salvage partial captures instead of discarding a long crawl with zero result.
          try {
            const salvaged = await countClonePagesBestEffort(outDir);
            if (salvaged > 0) {
              job.logs.push(`[WARN] Salvaging ${salvaged} captured page(s) after non-zero exit.`);
              exitCode = 0;
              if (job.pages == null || job.pages === 0) job.pages = salvaged;
            }
          } catch {}
        }
        job.status = exitCode === 0 ? 'saving' : 'error';
        persistJob(job, { force: true });
        if (exitCode === 0) { invalidateOutputsCache(); }
        const findNum = (pat) => {
          const line = job.logs.find((l) => l.includes(pat));
          if (!line) return null;
          const m = line.match(/:\s*(\d+)/);
          return m ? parseInt(m[1], 10) : null;
        };
        job.pages = findNum('Pages      :') ?? findNum('Pages       :') ?? findNum('Pages:') ?? job.pages ?? null;
        job.apiRoutes = findNum('API routes :') ?? findNum('API routes  :') ?? findNum('API routes:') ?? 0;
        job.assets = findNum('Total unique assets saved') ?? findNum('Assets      :') ?? findNum('Assets       :') ?? findNum('Assets:') ?? 0;
        if (job.pages === null || job.pages === 0) {
          try {
            const counted = await countClonePagesBestEffort(outDir);
            if (counted > 0) job.pages = counted;
            else if (job.pages === null) {
              const pagesDir = join(outDir, 'captured-pages');
              job.pages = existsSync(pagesDir)
                ? readdirSync(pagesDir).filter(f => f.endsWith('.html') && f !== '__login__.html' && f !== '__register__.html').length
                : 0;
            }
          } catch { if (job.pages === null) job.pages = 0; }
        }
        const completedAt = new Date().toISOString();
        let cloneReadable = exitCode !== 0 ? { ok: false, error: 'Clone process failed' } : null;
        if (exitCode === 0) {
          // A salvaged clone (a full-site crawl stopped at its deadline, or a crash after
          // pages were saved) never reached the cloner's summary: write the manifest it
          // would have written and count the assets it saved, before the files are stored.
          try {
            if (ensureCloneManifest(job.outDir, job.url)) job.logs.push('[INFO] Wrote the clone manifest for the salvaged pages.');
          } catch (err) {
            job.logs.push(`[WARN] Could not write the clone manifest: ${err?.message || err}`);
          }
          if (!job.assets) {
            const counted = countSavedCloneAssets(job.outDir);
            if (counted > 0) job.assets = counted;
          }
          try {
            if (job.offloadQueue) await job.offloadQueue.flush();
            // Serverless offload may already have pages in Storage (and deleted local HTML).
            // Prefer Storage verify first so we don't false-fail on empty /tmp.
            if (IS_SERVERLESS || IS_HOSTED) {
              const storedEarly = await verifyCloneReadableFromStorage(job.outDir).catch(() => ({ ok: false }));
              if (storedEarly?.ok) {
                // Upload remaining assets before preview — deferred uploads caused empty images.
                await persistCloneOutput(job.outDir, { deferAssets: false, requireCritical: false }).catch((err) => {
                  job.logs.push(`[WARN] Asset persist: ${err?.message || err}`);
                });
                cloneReadable = storedEarly;
                if (storedEarly.pages > 0) job.pages = storedEarly.pages;
                job.logs.push(`[INFO] Using ${storedEarly.pages} page(s) already persisted to Storage.`);
              }
            }
            if (!cloneReadable?.ok) {
              // Persist HTML + assets together so /_assets is available when preview opens.
              await persistCloneOutput(job.outDir, { deferAssets: false, requireCritical: true });
              cloneReadable = await verifyCloneReadableWithRetry(job.outDir);
              if (!cloneReadable.ok) {
                await persistCloneOutput(job.outDir, { deferAssets: false, requireCritical: true });
                cloneReadable = await verifyCloneReadableWithRetry(job.outDir, 3);
              }
            }
            // On Render/hosted, require Storage — local disk is ephemeral and will vanish on restart.
            if (IS_HOSTED && cloneReadable?.ok) {
              let stored = await verifyCloneReadableFromStorage(job.outDir);
              if (!stored.ok) {
                job.logs.push(`[WARN] Storage verify failed (${stored.error}) — re-uploading critical files`);
                await persistCloneOutput(job.outDir, { deferAssets: false, requireCritical: true });
                stored = await verifyCloneReadableFromStorage(job.outDir);
              }
              if (!stored.ok) {
                cloneReadable = { ok: false, error: stored.error || 'Clone pages were not saved to storage' };
                job.logs.push(`[ERROR] Clone finished on disk but Storage persist failed: ${cloneReadable.error}`);
              } else {
                cloneReadable = stored;
              }
            }
            if (cloneReadable?.ok && cloneReadable.pages > 0) {
              job.pages = cloneReadable.pages;
            } else if ((job.pages ?? 0) <= 0) {
              const recovered = await countClonePagesBestEffort(job.outDir);
              if (recovered > 0) {
                job.pages = recovered;
                // Hosted still requires storage — don't mark ok from disk-only recovery.
                if (!IS_HOSTED) cloneReadable = { ok: true, pages: recovered };
                else if (!cloneReadable?.ok) {
                  cloneReadable = { ok: false, error: 'Pages exist on disk but were not saved to durable storage' };
                }
              } else {
                cloneReadable = { ok: false, error: 'Clone captured 0 pages' };
              }
            }
            if (!cloneReadable.ok) {
              job.logs.push(`[ERROR] Clone output is not ready for preview: ${cloneReadable.error}`);
            }
            // On serverless: files are now in Supabase Storage, so free ephemeral disk
            // before the instance handles another clone.
            if (IS_SERVERLESS && cloneReadable?.ok) {
              try { rmSync(job.outDir, { recursive: true, force: true }); } catch {}
            }
          } catch (storageErr) {
            // Mid-clone offload may have already saved pages; don't fail if Storage can serve them.
            const stored = await verifyCloneReadableFromStorage(job.outDir).catch(() => null);
            if (stored?.ok) {
              cloneReadable = stored;
              if (stored.pages > 0) job.pages = stored.pages;
              job.logs.push(`[WARN] Disk persist skipped (${storageErr?.message || storageErr}); using ${stored.pages} page(s) already in Storage.`);
            } else {
              job.logs.push(`[ERROR] Could not persist clone files: ${storageErr?.message || storageErr}`);
              cloneReadable = { ok: false, error: storageErr?.message || String(storageErr) };
            }
          }
        }
        // Blocked by bot protection: not a failure — the clone continues in the user's browser
        // through the Clonyfy Helper, so history shows "Waiting for helper", not "Failed".
        const waitingForHelper = !(exitCode === 0 && cloneReadable?.ok) && !job.pages && !!readNeedsHelper(job.logs);
        let cloneRecordSaved = false;
        try {
          await insertClone({
            id: job.id, userId: job.userId, userName: job.userName,
            url: job.url, outDir: job.outDir,
            status: exitCode === 0 && cloneReadable?.ok ? 'done' : waitingForHelper ? 'needs_helper' : 'error',
            pages: job.pages, assets: job.assets, apiRoutes: job.apiRoutes,
            startedAt: job.startedAt, completedAt: waitingForHelper ? null : completedAt,
          });
          cloneRecordSaved = true;
        } catch (dbErr) {
          job.logs.push(`[WARN] Could not save clone record: ${dbErr?.message || dbErr}`);
        }
        // A clone that failed without capturing anything doesn't use up the monthly quota.
        // (One waiting for the helper is still in progress — it counts once it finishes.)
        if (!(exitCode === 0 && cloneReadable?.ok) && !job.pages && job.userId && !waitingForHelper) {
          await deleteUsageEvent(`clone:${job.id}`).catch(() => {});
        }
        const cloneSucceeded = exitCode === 0 && cloneReadable?.ok;
        if (exitCode === 0) {
          job.status = cloneSucceeded ? 'done' : 'error';
          if (!cloneRecordSaved && cloneReadable?.ok) {
            job.logs.push('[WARN] Clone finished, but history persistence failed. Preview and export may still work from local output.');
          }
        }
        persistJob(job, { force: true });
        // Blocked by bot protection: offer the Clonyfy Helper instead of a dead end. The user
        // captures the page in their own browser; the server never tries to get past the check.
        const needsHelper = !cloneSucceeded && !job.pages ? readNeedsHelper(job.logs) : null;
        if (needsHelper) {
          job.status = 'needs_helper';
          job.helper = {
            vendor: String(needsHelper.vendor || 'bot protection'),
            // The site the start URL redirects to (lovable.com → lovable.dev) is the one cloned.
            url: readRedirect(job.logs)?.to || job.url,
            token: randomBytes(24).toString('base64url'),
            expiresAt: Date.now() + HELPER_CAPTURE_TTL_MS,
            // The clone's own page budget: the helper follows links in the user's tab up to it.
            maxPages: Math.max(1, Math.min(60, parseInt(job.maxPages, 10) || 1)),
            depth: Math.max(1, Math.min(5, parseInt(job.depth, 10) || 1)),
          };
          job.logs.push(`[INFO] ${job.hostname} is protected by ${job.helper.vendor}. Clone it with the Clonyfy Helper: it captures the page in your own browser.`);
          persistJob(job, { force: true });
        }
        // A clone the user stopped isn't a failure to look into.
        if (!cloneSucceeded && !needsHelper && !job.stoppedByUser) {
          try {
            const errorLines = job.logs.filter(l => l.startsWith('[ERROR]') || l.toLowerCase().includes('error'));
            await insertError({
              id: job.id, userId: job.userId, userName: job.userName,
              url: job.url, errorSummary: errorLines[0] || job.logs[job.logs.length - 1] || 'Unknown error',
              logs: JSON.stringify(job.logs.slice(-100)),
              startedAt: job.startedAt, failedAt: completedAt,
            });
            await pruneErrors();
          } catch {}
        }
        if (cloneUser) {
          audit(cloneUser.id, cloneUser.name, cloneSucceeded ? 'clone_complete' : 'clone_error', `${targetUrl} pages=${job.pages}`, ip);
          if (cloneSucceeded) {
            checkUsageAlert(cloneUser.id);
            const s = getCachedSettings();
            const appUrl = (s.app_url || `http://localhost:${PORT}`).replace(/\/$/, '');
            sendEmail(cloneUser.email, `Clone complete — ${new URL(targetUrl).hostname}`,
              renderEmail('clone-complete', {
                SUBJECT: `Clone complete — ${new URL(targetUrl).hostname}`,
                NAME: cloneUser.name,
                SITE: new URL(targetUrl).hostname,
                PAGES: String(job.pages ?? 0),
                LINK: appUrl + '/dashboard',
              })
            ).catch(() => {});
          }
        }
      };

      // A helper capture (protected site) finishes through this exact same step.
      job.finalize = finalizeCloneJob;

      if (USE_INLINE_CLONE) {
        // Never block the HTTP response on the crawl — Frontend needs job.id immediately to poll.
        // On Vercel, register with waitUntil so the isolate keeps running after the response.
        const jobDeadlineMs = cloneDeadlineMs(fullSite);
        const cloneWork = (async () => {
          const deadlineTimer = setTimeout(() => {
            job.logs.push(`[WARN] Clone deadline (${Math.round(jobDeadlineMs / 60000)} min) reached — stopping and salvaging captured pages.`);
            persistJob(job, { force: true });
          }, jobDeadlineMs);
          try {
            const result = await Promise.race([
              runClone({
                url: targetUrl,
                out: outDir,
                maxPages: parseInt(maxPages, 10),
                depth: parseInt(depth, 10) || 3,
                concurrency: CLONE_CONCURRENCY,
                ignoreRobots: !!ignoreRobots,
                verbose: false,
                fullSite,
                ...(pickedPages ? { pages: pickedPages } : {}),
              }, {
                onLog: (line) => {
                  if (line) job.logs.push(line);
                  persistJob(job);
                },
                onArtifactWritten: offloadQueue
                  ? (event) => offloadQueue.offload(event)
                  : undefined,
              }),
              new Promise((_, reject) => {
                setTimeout(() => reject(new Error(`Clone deadline exceeded (${Math.round(jobDeadlineMs / 60000)} min)`)), jobDeadlineMs);
              }),
            ]);
            clearTimeout(deadlineTimer);
            if (offloadQueue) await offloadQueue.flush();
            job.pages = result.pages;
            job.assets = result.assets;
            job.apiRoutes = result.apiRoutes;
            await finalizeCloneJob(0);
          } catch (err) {
            clearTimeout(deadlineTimer);
            const msg = String(err?.message || err);
            job.logs.push(`[ERROR] ${msg}`);
            if (job.offloadQueue) {
              try { await job.offloadQueue.flush(); } catch {}
            }
            let salvageable = 0;
            try {
              const pagesDir = join(outDir, 'captured-pages');
              const routeMapPath = join(outDir, 'route-map.json');
              if (existsSync(routeMapPath)) {
                salvageable = existsSync(pagesDir)
                  ? readdirSync(pagesDir).filter(f => f.endsWith('.html')).length
                  : 0;
                if (salvageable === 0) {
                  const map = JSON.parse(readFileSync(routeMapPath, 'utf8'));
                  salvageable = Object.keys(map).length;
                }
              }
            } catch {}
            if (salvageable > 0) {
              const diskFull = /ENOSPC|no space left/i.test(msg);
              const deadline = /deadline/i.test(msg);
              job.logs.push(`[WARN] ${deadline ? 'Hit clone deadline' : diskFull ? 'Ran out of temporary storage during finalization' : 'Finalization failed'} — salvaging ${salvageable} captured page(s) so your clone is still usable.`);
              if (job.offloadQueue) await job.offloadQueue.flush();
              await finalizeCloneJob(0);
            } else {
              await finalizeCloneJob(1);
            }
          }
        })();
        if (IS_VERCEL) {
          try {
            const { waitUntil } = await import('@vercel/functions');
            waitUntil(cloneWork);
          } catch (err) {
            console.warn('[vercel] waitUntil unavailable:', err?.message || err);
            void cloneWork;
          }
        } else {
          void cloneWork;
        }
      } else {
        // Global cap: every clone is a Chromium; too many at once takes the whole server down.
        const startClone = () => {
          job.status = 'running';
          runningCloneProcs.add(job.id);
          const childEnv = {
            ...process.env,
            // Quality-first: never force lossy fast clone on hosted. Opt in with CLONYFY_FAST_CLONE=1.
            ...(IS_HOSTED && process.env.CLONYFY_FAST_CLONE == null && process.env.CLONYFY_QUALITY === '0'
              ? { CLONYFY_FAST_CLONE: '1' }
              : {}),
          };
          const proc = spawn(process.execPath, [CLI, ...args], {
            cwd: __dirname,
            env: childEnv,
          });
          job.proc = proc;
          // While Chromium runs, periodically push captured HTML to Storage so a mid-clone
          // crash/restart still leaves a previewable salvage.
          let midPersistRunning = false;
          const midPersistTimer = IS_HOSTED
            ? setInterval(() => {
              if (midPersistRunning || !isActiveJob(job) || !existsSync(outDir)) return;
              midPersistRunning = true;
              // Incremental + awaited assets: only new/changed files, and never overlapping runs.
              persistCloneOutput(outDir, { deferAssets: false, requireCritical: false, incremental: true })
                .catch((err) => {
                  job.logs.push(`[WARN] Mid-clone storage sync: ${err?.message || err}`);
                })
                .finally(() => { midPersistRunning = false; });
            }, 25_000)
            : null;
          const jobDeadlineMs = cloneDeadlineMs(fullSite);
          const deadlineTimer = setTimeout(() => {
            if (!isActiveJob(job)) return;
            job.logs.push(`[WARN] Clone deadline (${Math.round(jobDeadlineMs / 60000)} min) reached — stopping crawl and salvaging pages.`);
            persistJob(job, { force: true });
            try { proc.kill('SIGTERM'); } catch {}
            setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 12_000);
          }, jobDeadlineMs);
          // Stall watchdog: stop crawls that can't load a single page (bot protection, dead host)
          // or go silent, instead of holding a Chromium for the whole deadline.
          let lastOutputAt = Date.now();
          const procStartedAt = Date.now();
          const stallTimer = setInterval(() => {
            if (!isActiveJob(job) || job.stallReason) return;
            const age = Date.now() - procStartedAt;
            const quiet = Date.now() - lastOutputAt;
            let captured = 0;
            try {
              const pagesDir = join(outDir, 'captured-pages');
              captured = existsSync(pagesDir) ? readdirSync(pagesDir).filter((f) => f.endsWith('.html')).length : 0;
            } catch {}
            let reason = null;
            if (captured === 0 && age > CLONE_NO_PAGE_TIMEOUT_MS) {
              reason = `Could not load any page of ${target.hostname} in ${Math.round(age / 60000)} min. The site may block automated browsers (e.g. Cloudflare bot protection) or isn't responding.`;
            } else if (quiet > CLONE_STALL_TIMEOUT_MS) {
              reason = `Clone stalled — no progress for ${Math.round(quiet / 60000)} min. Stopping and keeping the ${captured} page(s) captured so far.`;
            }
            if (!reason) return;
            job.stallReason = reason;
            job.logs.push(`[ERROR] ${reason}`);
            persistJob(job, { force: true });
            try { proc.kill('SIGTERM'); } catch {}
            setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 12_000);
          }, 30_000);
          proc.stdout.on('data', (c) => {
            lastOutputAt = Date.now();
            c.toString().split('\n').filter(Boolean).forEach((l) => {
              job.logs.push(l);
              // "[12/500] ✓ url" — surface live progress so the dashboard isn't stuck at 0 pages.
              const progress = l.match(/\[(\d+)\/\d+\]\s+✓/);
              if (progress && job.status === 'running') job.pages = Math.max(job.pages || 0, parseInt(progress[1], 10));
            });
            persistJob(job);
          });
          proc.stderr.on('data', (c) => {
            lastOutputAt = Date.now();
            c.toString().split('\n').filter(Boolean).forEach((l) => job.logs.push(`[ERROR] ${l}`));
            persistJob(job);
          });
          proc.on('close', (code, signal) => {
            clearTimeout(deadlineTimer);
            clearInterval(stallTimer);
            runningCloneProcs.delete(job.id);
            drainCloneQueue();
            if (midPersistTimer) clearInterval(midPersistTimer);
            finalizeCloneJob(code, signal).then(() => {
              // Nothing captured → don't charge the user's hourly clone quota for it.
              if (job.userId && (job.status === 'error' || !job.pages)) refundRateLimit(`clone_user:${job.userId}`);
            }).catch((err) => {
              job.status = 'error';
              job.logs.push(`[ERROR] Could not finalize clone: ${err?.message || err}`);
              persistJob(job, { force: true });
            });
          });
          // A process that fails to start may never emit 'close' — free its queue slot anyway.
          proc.on('error', () => {
            runningCloneProcs.delete(job.id);
            drainCloneQueue();
          });
        };
        if (runningCloneProcs.size < MAX_ACTIVE_CLONES) startClone();
        else {
          job.status = 'queued';
          cloneQueue.push({ id: job.id, start: startClone });
          job.queuePosition = cloneQueue.length;
          job.logs.push(`[INFO] Server is busy — your clone is #${cloneQueue.length} in the queue and will start automatically.`);
          persistJob(job, { force: true });
        }
      }

      return json(res, job);
    });
    return;
  }

  // ── Clone rename ─────────────────────────────────────────────────────────
  if (req.method === 'PATCH' && url.pathname.startsWith('/api/clones/')) {
    const renameUser = await getSessionUser(req);
    if (!renameUser) return json(res, { error: 'Not authenticated' }, 401);
    const cloneId = url.pathname.slice('/api/clones/'.length);
    const { label } = await readJsonBody(req);
    if (!cloneId) return json(res, { error: 'Missing id' }, 400);
    const job = jobs.get(cloneId);
    let owns = job ? (job.userId === renameUser.id || renameUser.role === 'admin') : false;
    if (!owns && !job) {
      const clones = await getClonesByUser(renameUser.id);
      owns = clones.some(c => c.id === cloneId) || renameUser.role === 'admin';
    }
    if (!owns) return json(res, { error: 'Not found' }, 404);
    const safe = String(label || '').trim().slice(0, 80);
    await updateCloneLabel({ id: cloneId, label: safe || null });
    if (job) job.label = safe || null;
    return json(res, { ok: true, label: safe || null });
  }

  // ── Preview / export / delete ─────────────────────────────────────────────

  // Interactive clone preview: the saved clone with the original site's scripts,
  // served from an isolated origin under a clone-scoped token.
  if (req.method === 'POST' && url.pathname === '/api/preview-url') {
    const previewUser = await getSessionUser(req);
    if (!previewUser) return json(res, { error: 'Not authenticated' }, 401);
    const body = await readJsonBody(req);
    const outDir = resolveCloneOutDir(body?.outDir);
    if (!outDir) return json(res, { error: 'Invalid output folder' }, 400);
    if (!await canReadOutDir(previewUser, outDir) && !await canReadCloneRecord(previewUser, outDir)) {
      return json(res, { error: 'Not found' }, 404);
    }
    let embedder = '';
    try { embedder = new URL(String(req.headers.origin || req.headers.referer || '')).origin; } catch {}
    return json(res, clonePreviewPageUrl(req, outDir, body?.route || '/', embedder));
  }

  if (req.method === 'POST' && url.pathname === '/api/preview') {
    const previewUser = await getSessionUser(req);
    if (!previewUser) return json(res, { error: 'Not authenticated' }, 401);
    const body = await readJsonBody(req);
    const outDir = resolveCloneOutDir(body?.outDir);
    if (!outDir) return json(res, { error: 'Invalid output folder' }, 400);
    if (!await canUseCloneOutput(previewUser, outDir)) return json(res, { error: 'Not found' }, 404);

    const previewClone = await getCloneByOutDir(outDir).catch(() => null);

    if (previewClone?.status === 'running') {
      return json(res, {
        error: 'Clone is still running. Preview will be available when cloning finishes.',
        status: 'running',
      }, 409);
    }

    if (previewClone?.status === 'error') {
      return json(res, {
        error: 'Clone failed. Re-run the clone before opening Preview.',
        status: 'error',
      }, 409);
    }

    const targetOrigin = await loadCloneTargetOrigin(outDir);
    if (!targetOrigin) {
      return json(res, {
        error: 'Preview needs the clone target URL. Re-run the clone if this folder has no manifest.',
      }, 404);
    }
    const token = previewUser._sessionToken || '';
    const qs = new URLSearchParams({ outDir, route: '/' });
    if (token) qs.set('access_token', token);
    return json(res, {
      ok: true,
      url: `${apiPublicUrl(req)}/api/live-page?${qs.toString()}`,
      live: true,
      hosted: !!IS_HOSTED,
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/export-zip') {
    const zipUser = await getSessionUser(req);
    if (!zipUser) return json(res, { error: 'Not authenticated' }, 401);
    if (!isPaidPlan(zipUser.plan)) return json(res, { error: 'Export requires a paid plan. Upgrade to download your clones.' }, 403);
    const body = await readJsonBody(req);
    const outDir = resolveCloneOutDir(body?.outDir);
    if (!outDir) return json(res, { error: 'Invalid output folder' }, 400);
    if (!await canUseCloneOutput(zipUser, outDir)) return json(res, { error: 'Not found' }, 404);
    // Prefer async job with progress (Frontend polls /api/export-zip/status).
    if (body?.async !== false) {
      const running = [...zipJobs.values()].filter(
        (j) => j.userId === zipUser.id && j.status === 'running',
      ).length;
      if (running >= 2) {
        return json(res, { error: 'You already have 2 ZIP exports running. Wait for one to finish.' }, 429);
      }
      const job = startZipExportJob({ userId: zipUser.id, outDir });
      audit(zipUser.id, zipUser.name, 'export_zip_start', `outDir=${outDir} job=${job.id}`, ip);
      return json(res, {
        ok: true,
        id: job.id,
        status: job.status,
        progress: job.progress,
        stage: job.stage,
      });
    }
    try {
      const { zipName, zipPath } = await buildOutputZip(outDir, { userId: zipUser.id });
      return json(res, { ok: true, zipPath, zipName, folder: OUTPUT_DIR });
    } catch(err) {
      const message = err?.message || 'ZIP export failed';
      if (/paid plan|Upgrade/i.test(message)) return json(res, { error: message }, 403);
      if (/no captured pages|No clone|missing/i.test(message)) return json(res, { error: message }, 404);
      if (/heap|ENOMEM|out of memory|killed/i.test(message)) {
        return json(res, { error: 'ZIP export ran out of memory. Re-try once, or upgrade Backend RAM.' }, 500);
      }
      return json(res, { error: message }, 500);
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/export-zip/status') {
    const zipUser = await getSessionUser(req);
    if (!zipUser) return json(res, { error: 'Not authenticated' }, 401);
    const id = String(url.searchParams.get('id') || '');
    const job = zipJobs.get(id);
    if (!job || job.userId !== zipUser.id) return json(res, { error: 'not found' }, 404);
    return json(res, {
      id: job.id,
      status: job.status,
      progress: job.progress,
      stage: job.stage,
      error: job.error || null,
      zipName: job.zipName || null,
      ready: job.status === 'done' && !!job.zipPath,
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/download-zip') {
    const dlUser = await getSessionUser(req);
    if (!dlUser) return json(res, { error: 'Not authenticated' }, 401);
    if (!isPaidPlan(dlUser.plan)) return json(res, { error: 'Export requires a paid plan. Upgrade to download your clones.' }, 403);

    // Async job download (after /api/export-zip start + poll).
    const jobId = String(url.searchParams.get('jobId') || '');
    if (jobId) {
      const job = zipJobs.get(jobId);
      if (!job || job.userId !== dlUser.id) return json(res, { error: 'not found' }, 404);
      if (job.status === 'error') return json(res, { error: job.error || 'ZIP export failed' }, 500);
      if (job.status !== 'done' || !job.zipPath || !existsSync(job.zipPath)) {
        return json(res, {
          error: 'ZIP is not ready yet',
          status: job.status,
          progress: job.progress,
          stage: job.stage,
        }, 409);
      }
      try {
        const zipSize = assertValidZipFile(job.zipPath);
        const zipName = job.zipName || 'clone.zip';
        if (IS_SERVERLESS) {
          if (zipSize > 500 * 1024 * 1024) {
            try { rmSync(job.zipPath, { force: true }); } catch {}
            zipJobs.delete(jobId);
            return json(res, { error: 'Export ZIP is too large to deliver (>500MB). Lower max pages or contact support.' }, 413);
          }
          const storagePrefix = `exports/${dlUser.id}/${randomUUID().slice(0, 8)}`;
          let payload;
          try {
            payload = await uploadExportZipForDownload(storagePrefix, job.zipPath, zipName);
          } finally {
            try { rmSync(job.zipPath, { force: true }); } catch {}
            zipJobs.delete(jobId);
          }
          audit(dlUser.id, dlUser.name, 'export_zip_signed', `job=${jobId} size=${zipSize} mode=${payload.mode}`, ip);
          return json(res, { ok: true, ...payload });
        }
        audit(dlUser.id, dlUser.name, 'export_zip', `job=${jobId} size=${zipSize}`, ip);
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${zipName}"`,
          'Content-Length': zipSize,
          'Cache-Control': 'no-store',
        });
        const stream = createReadStream(job.zipPath);
        stream.pipe(res);
        stream.on('close', () => {
          try { rmSync(job.zipPath, { force: true }); } catch {}
          zipJobs.delete(jobId);
        });
      } catch (err) {
        return json(res, { error: err?.message || 'ZIP download failed' }, 500);
      }
      return;
    }

    const outDir = resolveCloneOutDir(url.searchParams.get('outDir') || '');
    if (!outDir) return json(res, { error: 'Invalid output folder' }, 400);
    if (!await canUseCloneOutput(dlUser, outDir)) return json(res, { error: 'Not found' }, 404);
    try {
      const { zipName, zipPath } = await buildOutputZip(outDir, { userId: dlUser.id });
      const zipSize = assertValidZipFile(zipPath);
      // Large ZIPs leave via signed Storage URLs (single object or chunked parts).
      if (IS_SERVERLESS) {
        if (zipSize > 500 * 1024 * 1024) {
          try { rmSync(zipPath, { force: true }); } catch {}
          return json(res, { error: 'Export ZIP is too large to deliver (>500MB). Lower max pages or contact support.' }, 413);
        }
        const storagePrefix = `exports/${dlUser.id}/${randomUUID().slice(0, 8)}`;
        let payload;
        try {
          payload = await uploadExportZipForDownload(storagePrefix, zipPath, zipName);
        } finally {
          try { rmSync(zipPath, { force: true }); } catch {}
        }
        audit(dlUser.id, dlUser.name, 'export_zip_signed', `outDir=${outDir} size=${zipSize} mode=${payload.mode}`, ip);
        return json(res, { ok: true, ...payload });
      }
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${zipName}"`,
        'Content-Length': zipSize,
        'Cache-Control': 'no-store',
      });
      const stream = createReadStream(zipPath);
      stream.pipe(res);
      stream.on('close', () => { try { rmSync(zipPath); } catch {} });
    } catch(err) {
      const message = err?.message || 'ZIP download failed';
      if (/heap|ENOMEM|out of memory|killed/i.test(message)) {
        return json(res, { error: 'ZIP export ran out of memory. Re-try once, or upgrade Backend RAM.' }, 500);
      }
      return json(res, { error: message }, 500);
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/figma/render') {
    const figmaUser = await getSessionUser(req);
    if (!figmaUser) return json(res, { error: 'Not authenticated' }, 401);
    if (!hasGrowthFeatures(figmaUser.plan)) return json(res, { error: GROWTH_FEATURE_ERROR('Figma export') }, 403);
    const { html, outDir: rawOutDir, viewportWidth: rawWidth, route, title } = await readJsonBody(req, 50_000_000);
    if (!html) return json(res, { error: 'No HTML provided' }, 400);
    const outDir = rawOutDir ? resolveCloneOutDir(rawOutDir) : '';
    const viewportWidth = Math.min(2560, Math.max(320, parseInt(rawWidth, 10) || 1440));
    try {
      let prepared = String(html);
      const canReadOut = !!outDir && await canUseCloneOutput(figmaUser, outDir);
      if (canReadOut) {
        prepared = await prepareHtmlForFigmaExport(prepared, outDir);
      }
      const svg = await htmlToFigmaSvg(prepared, {
        viewportWidth,
        title: title || route || 'Clonyfy export',
        readAsset: canReadOut ? figmaAssetReader(outDir) : null,
      });
      audit(figmaUser.id, figmaUser.name, 'figma_render', `outDir=${outDir || ''} route=${route || ''}`, ip);
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Content-Disposition': `attachment; filename="${routeToSvgFilename(route || '/')}"`,
        'Cache-Control': 'no-store',
      });
      res.end(svg);
    } catch (err) {
      const msg = String(err?.message || err || 'Figma export failed');
      const oom = /heap|ENOMEM|out of memory|killed|ENOSPC/i.test(msg);
      return json(res, {
        error: oom
          ? 'Figma export ran out of memory on this host. Try a smaller page or upgrade Backend RAM.'
          : (msg || 'Figma export failed'),
      }, 500);
    }
    return;
  }

  // Step 3: Scene Graph JSON for the Clonyfy Figma plugin (clipboard import).
  if (req.method === 'POST' && url.pathname === '/api/figma/scene') {
    const figmaUser = await getSessionUser(req);
    if (!figmaUser) return json(res, { error: 'Not authenticated' }, 401);
    if (!hasGrowthFeatures(figmaUser.plan)) return json(res, { error: GROWTH_FEATURE_ERROR('Figma export') }, 403);
    const { html, svg, outDir: rawOutDir, viewportWidth: rawWidth, route, title } = await readJsonBody(req, 50_000_000);
    const outDir = rawOutDir ? resolveCloneOutDir(rawOutDir) : '';
    const viewportWidth = Math.min(2560, Math.max(320, parseInt(rawWidth, 10) || 1440));
    const sceneRoute = route || '/';
    const sceneTitle = title || sceneRoute || 'Clonyfy export';
    try {
      let scene;
      if (svg) {
        scene = svgToFigmaScene(String(svg), { name: sceneTitle, route: sceneRoute });
      } else if (html) {
        let prepared = String(html);
        const canReadOut = !!outDir && await canUseCloneOutput(figmaUser, outDir);
        if (canReadOut) {
          prepared = await prepareHtmlForFigmaExport(prepared, outDir);
        }
        scene = await htmlToFigmaScene(prepared, {
          viewportWidth,
          title: sceneTitle,
          route: sceneRoute,
          readAsset: canReadOut ? figmaAssetReader(outDir) : null,
        });
      } else {
        return json(res, { error: 'Provide html or svg' }, 400);
      }
      audit(figmaUser.id, figmaUser.name, 'figma_scene', `outDir=${outDir || ''} route=${sceneRoute}`, ip);
      return respondWithFigmaScene(res, scene, figmaUser);
    } catch (err) {
      const msg = String(err?.message || err || 'Figma scene export failed');
      const oom = /heap|ENOMEM|out of memory|killed|ENOSPC/i.test(msg);
      return json(res, {
        error: oom
          ? 'Figma Desktop export ran out of memory on this host. Try a smaller page or upgrade Backend RAM.'
          : (msg || 'Figma scene export failed'),
      }, 500);
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/figma/scene') {
    const figmaUser = await getSessionUser(req);
    if (!figmaUser) return json(res, { error: 'Not authenticated' }, 401);
    if (!hasGrowthFeatures(figmaUser.plan)) return json(res, { error: GROWTH_FEATURE_ERROR('Figma export') }, 403);
    const outDir = resolveCloneOutDir(url.searchParams.get('outDir') || '');
    if (!outDir) return json(res, { error: 'Invalid output folder' }, 400);
    if (!await canUseCloneOutput(figmaUser, outDir)) return json(res, { error: 'Not found' }, 404);
    const route = url.searchParams.get('route') || '/';
    const viewportWidth = Math.min(1440, Math.max(320, parseInt(url.searchParams.get('width') || '1280', 10) || 1280));
    const deadlineMs = IS_LOW_MEMORY ? 75_000 : (IS_HOSTED ? 100_000 : 180_000);
    try {
      const map = await loadRouteMapWithRematerialize(outDir);
      if (!map) return json(res, { error: 'No pages found' }, 404);
      // Same route resolution as the previews (incl. the landing-page fallback when the
      // site's home page wasn't captured, e.g. /home on lovable.dev).
      const filename = resolveSharedRoute(map, route, '/').filename;
      if (!filename) return json(res, { error: 'Route not found' }, 404);
      const data = await readCloneFile(outDir, capturedPageStorageRel(filename));
      if (!data) return json(res, { error: 'Page file missing — re-run the clone so files are saved to storage.' }, 404);
      const runExport = async () => {
        const html = await prepareHtmlForFigmaExport(data.toString('utf8'), outDir, filename);
        return htmlToFigmaScene(html, {
          viewportWidth,
          title: route,
          route,
          readAsset: figmaAssetReader(outDir),
        });
      };
      const scene = await Promise.race([
        runExport(),
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error(
            'Figma Desktop scene timed out. Try again, or use Download SVG for Figma Web.',
          )), deadlineMs);
        }),
      ]);
      audit(figmaUser.id, figmaUser.name, 'figma_scene', `outDir=${outDir} route=${route}`, ip);
      return respondWithFigmaScene(res, scene, figmaUser);
    } catch (err) {
      const msg = String(err?.message || err || 'Figma scene export failed');
      const oom = /heap|ENOMEM|out of memory|killed|ENOSPC/i.test(msg);
      const timedOut = /timed out/i.test(msg);
      return json(res, {
        error: oom
          ? 'Figma Desktop export ran out of memory. Try Download SVG, or upgrade Backend RAM.'
          : timedOut
            ? msg
            : (msg || 'Figma scene export failed'),
      }, timedOut ? 504 : 500);
    }
  }

  if (req.method === 'GET' && url.pathname === '/api/download-figma') {
    const figmaUser = await getSessionUser(req);
    if (!figmaUser) return json(res, { error: 'Not authenticated' }, 401);
    if (!hasGrowthFeatures(figmaUser.plan)) return json(res, { error: GROWTH_FEATURE_ERROR('Figma export') }, 403);
    const outDir = resolveCloneOutDir(url.searchParams.get('outDir') || '');
    if (!outDir) return json(res, { error: 'Invalid output folder' }, 400);
    if (!await canUseCloneOutput(figmaUser, outDir)) return json(res, { error: 'Not found' }, 404);
    const route = url.searchParams.get('route') || '/';
    const viewportWidth = Math.min(1440, Math.max(320, parseInt(url.searchParams.get('width') || '1280', 10) || 1280));
    const deadlineMs = IS_LOW_MEMORY ? 75_000 : (IS_HOSTED ? 100_000 : 180_000);
    try {
      const map = await loadRouteMapWithRematerialize(outDir);
      if (!map) return json(res, { error: 'No pages found' }, 404);
      // Same route resolution as the previews (incl. the landing-page fallback when the
      // site's home page wasn't captured, e.g. /home on lovable.dev).
      const filename = resolveSharedRoute(map, route, '/').filename;
      if (!filename) return json(res, { error: 'Route not found' }, 404);
      const data = await readCloneFile(outDir, capturedPageStorageRel(filename));
      if (!data) return json(res, { error: 'Page file missing — re-run the clone so files are saved to storage.' }, 404);
      const runExport = async () => {
        const html = await prepareHtmlForFigmaExport(data.toString('utf8'), outDir, filename);
        return htmlToFigmaSvg(html, {
          viewportWidth,
          title: route,
          readAsset: figmaAssetReader(outDir),
        });
      };
      const svg = await Promise.race([
        runExport(),
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error(
            'Figma SVG export timed out. Try Export for Figma Desktop, or a smaller page.',
          )), deadlineMs);
        }),
      ]);
      audit(figmaUser.id, figmaUser.name, 'figma_export', `outDir=${outDir} route=${route}`, ip);
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Content-Disposition': `attachment; filename="${routeToSvgFilename(route)}"`,
        'Cache-Control': 'no-store',
      });
      res.end(svg);
    } catch (err) {
      const msg = String(err?.message || err || 'Figma export failed');
      const oom = /heap|ENOMEM|out of memory|killed|ENOSPC/i.test(msg);
      const timedOut = /timed out/i.test(msg);
      return json(res, {
        error: oom
          ? 'Figma export ran out of memory on this host. Try Export for Figma Desktop, or upgrade Backend RAM.'
          : timedOut
            ? msg
            : (msg || 'Figma export failed'),
      }, timedOut ? 504 : 500);
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/download-figma-zip') {
    const figmaUser = await getSessionUser(req);
    if (!figmaUser) return json(res, { error: 'Not authenticated' }, 401);
    if (!hasGrowthFeatures(figmaUser.plan)) return json(res, { error: GROWTH_FEATURE_ERROR('Figma export') }, 403);
    const outDir = resolveCloneOutDir(url.searchParams.get('outDir') || '');
    if (!outDir) return json(res, { error: 'Invalid output folder' }, 400);
    if (!await canUseCloneOutput(figmaUser, outDir)) return json(res, { error: 'Not found' }, 404);
    const viewportWidth = Math.min(2560, Math.max(320, parseInt(url.searchParams.get('width') || '1440', 10) || 1440));
    try {
      const map = await loadRouteMapWithRematerialize(outDir);
      if (!map) return json(res, { error: 'No pages found' }, 404);
      const allRoutes = Object.keys(map);
      const routeCap = IS_LOW_MEMORY ? 8 : (IS_SERVERLESS ? 12 : 80);
      const routes = allRoutes.slice(0, routeCap);
      const zipName = `${outDir.split(/[\\/]/).pop() || 'clone'}-figma.zip`;
      const zipPath = join(tmpdir(), `clonyfy-figma-${randomUUID()}.zip`);
      const zipResult = await exportCloneToFigmaZip({
        outDir,
        routes,
        rewriteHtml: async (raw, dir) => prepareHtmlForFigmaExport(String(raw), dir),
        readHtml: async (dir, route) => {
          const pageFile = resolveSharedRoute(map, route, '/').filename;
          const pageData = await readCloneFile(dir, capturedPageStorageRel(pageFile));
          if (!pageData) throw new Error(`Missing page file for ${route}`);
          return pageData.toString('utf8');
        },
        readAsset: figmaAssetReader(outDir),
        viewportWidth,
        zipPath,
      });
      const truncated = allRoutes.length > routes.length;
      const skipped = Number(zipResult?.skipped || 0);
      audit(
        figmaUser.id,
        figmaUser.name,
        'figma_export_zip',
        `outDir=${outDir} pages=${zipResult?.pageCount || routes.length} skipped=${skipped} truncated=${truncated ? allRoutes.length - routes.length : 0}`,
        ip,
      );
      if (!existsSync(zipPath)) return json(res, { error: 'Figma ZIP was not created' }, 500);
      const headers = {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${zipName}"`,
        'Content-Length': statSync(zipPath).size,
        'Cache-Control': 'no-store',
        'X-Clonyfy-Figma-Pages': String(zipResult?.pageCount || routes.length),
        'X-Clonyfy-Figma-Skipped': String(skipped),
        'X-Clonyfy-Figma-Truncated': truncated ? String(allRoutes.length - routes.length) : '0',
        'Access-Control-Expose-Headers': 'X-Clonyfy-Figma-Pages, X-Clonyfy-Figma-Skipped, X-Clonyfy-Figma-Truncated, Content-Disposition',
      };
      res.writeHead(200, headers);
      const stream = createReadStream(zipPath);
      stream.pipe(res);
      stream.on('close', () => { try { rmSync(zipPath); } catch {} });
    } catch (err) {
      const msg = String(err?.message || err || 'Figma export failed');
      const oom = /heap|ENOMEM|out of memory|killed|ENOSPC/i.test(msg);
      return json(res, {
        error: oom
          ? 'Figma ZIP export ran out of memory. Export fewer pages (single-page SVG) or upgrade Backend RAM.'
          : (msg || 'Figma export failed'),
      }, 500);
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/github/connect') {
    const ghUser = await getSessionUser(req);
    if (!ghUser) return json(res, { error: 'Not authenticated' }, 401);
    if (!isPaidPlan(ghUser.plan)) return json(res, { error: 'GitHub push requires a paid plan. Upgrade to publish your clones.' }, 403);
    try {
      const { token } = await readJsonBody(req, 50_000);
      if (!token || String(token).length < 20) return json(res, { error: 'GitHub token is required' }, 400);
      const me = await githubAPIRequest('GET', '/user', token);
      const reposResp = await githubAPIRequest('GET', '/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member', token);
      const repos = (reposResp.body || [])
        .filter(r => r?.permissions?.push || r?.permissions?.admin || r?.permissions?.maintain)
        .map(r => ({
          fullName: r.full_name,
          defaultBranch: r.default_branch || 'main',
          private: !!r.private,
          htmlUrl: r.html_url,
          pushedAt: r.pushed_at,
        }));
      return json(res, {
        ok: true,
        user: { login: me.body.login, name: me.body.name || me.body.login, avatarUrl: me.body.avatar_url },
        repos,
      });
    } catch(err) {
      return json(res, { error: friendlyGitHubError(err) }, githubErrorStatus(err));
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/github/branches') {
    const ghUser = await getSessionUser(req);
    if (!ghUser) return json(res, { error: 'Not authenticated' }, 401);
    if (!isPaidPlan(ghUser.plan)) return json(res, { error: 'GitHub push requires a paid plan. Upgrade to publish your clones.' }, 403);
    try {
      const { token, repo } = await readJsonBody(req, 50_000);
      if (!token || String(token).length < 20) return json(res, { error: 'GitHub token is required' }, 400);
      const parsedRepo = parseGitHubRepo(repo);
      if (!parsedRepo) return json(res, { error: 'Enter a GitHub repo as owner/repo or a github.com URL' }, 400);
      const { owner, repo: repoName } = parsedRepo;
      const branches = await githubAPIRequest('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/branches?per_page=100`, token);
      return json(res, {
        ok: true,
        branches: (branches.body || []).map(b => b.name).filter(Boolean),
      });
    } catch(err) {
      return json(res, { error: friendlyGitHubError(err) }, githubErrorStatus(err));
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/github/push') {
    const ghUser = await getSessionUser(req);
    if (!ghUser) return json(res, { error: 'Not authenticated' }, 401);
    if (!isPaidPlan(ghUser.plan)) return json(res, { error: 'GitHub push requires a paid plan. Upgrade to publish your clones.' }, 403);
    try {
      const {
        outDir: rawOutDir,
        token,
        repo,
        branch = 'main',
        targetPath = '',
        commitMessage = '',
        cleanTarget = false,
        createRepo = true,
      } = await readJsonBody(req, 200_000);
      const outDir = resolveCloneOutDir(rawOutDir);
      if (!outDir) return json(res, { error: 'Invalid output folder' }, 400);
      if (!await canUseCloneOutput(ghUser, outDir)) {
        return json(res, { error: 'Clone not found for your account (or output path is invalid). Re-open the capture from Library.' }, 404);
      }
      if (!token || String(token).length < 20) return json(res, { error: 'GitHub token is required' }, 400);
      const parsedRepo = parseGitHubRepo(repo);
      if (!parsedRepo) return json(res, { error: 'Enter a GitHub repo as owner/repo or a github.com URL' }, 400);
      const cleanBranch = String(branch || 'main').trim();
      if (!/^[A-Za-z0-9._/-]+$/.test(cleanBranch) || cleanBranch.includes('..')) return json(res, { error: 'Invalid branch name' }, 400);

      const { owner, repo: repoName } = parsedRepo;
      // Validate / create the GitHub repo BEFORE rematerializing (avoids long wait then "Not Found").
      let repoInfo;
      try {
        repoInfo = createRepo
          ? await ensureGitHubRepo(token, owner, repoName)
          : await githubAPIRequest('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`, token);
      } catch (ghErr) {
        return json(res, { error: friendlyGitHubError(ghErr) }, githubErrorStatus(ghErr));
      }

      let materialized;
      try {
        materialized = await materializeCloneOutput(outDir);
      } catch (matErr) {
        const matMsg = String(matErr?.message || matErr || '');
        console.warn(`[github/push] materialize failed for ${outDir}: ${matMsg}`);
        if (/Output folder not found|could not be loaded|Clone pages could not be loaded|Invalid output folder/i.test(matMsg)) {
          return json(res, { error: 'Clone files are missing from storage. Re-run the clone, then push again.' }, 404);
        }
        return json(res, { error: matMsg || 'Could not load clone files for GitHub push.' }, 404);
      }
      try {
        // Hosted Free: skip Next.js regen (slow/OOM). Push captured HTML + assets instead.
        if (!(IS_HOSTED || IS_LOW_MEMORY || IS_SERVERLESS)) {
          try {
            await regenerateCloneProject(materialized.dir);
          } catch (regenErr) {
            console.warn(`[github/push] regenerateCloneProject failed, pushing captured output: ${regenErr?.message || regenErr}`);
          }
        }
        injectMixpanelIntoClone(materialized.dir, (await getSetting(mixpanelSettingKey(ghUser.id)))?.value || '');
        const prefix = cleanGitPath(targetPath);
        const files = listOutputFiles(materialized.dir).filter((f) => {
          // GitHub rejects some path shapes; skip junk that breaks the whole commit.
          if (!f.rel || /[\x00-\x1f]/.test(f.rel)) return false;
          if (f.rel.includes('.git/') || f.rel === '.git') return false;
          return true;
        });
        if (!files.length) return json(res, { error: 'No files found in output folder. Re-run the clone, then push again.' }, 400);
        // No file-count cap. With git available the whole clone goes up via `git push`
        // (no per-file API calls, >95 MB files via LFS). Without git (serverless), the REST
        // fallback below splits the upload into multiple commits.
        const useGit = await gitAvailable();
        const tooLarge = !useGit && files.find(f => f.size > 95 * 1024 * 1024);
        if (tooLarge) return json(res, { error: `File is too large for the GitHub API: ${tooLarge.rel}` }, 400);

        // GET uses singular /git/ref/... ; PATCH/update must use plural /git/refs/...
        const branchRefSuffix = `heads/${cleanBranch.split('/').map(encodeURIComponent).join('/')}`;
        const getRefPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/git/ref/${branchRefSuffix}`;
        const updateRefPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/git/refs/${branchRefSuffix}`;
        let baseCommitSha = null;
        let baseTreeSha = null;

        // Only bootstrap when GitHub says the repo is empty (409) — never trust size===0.
        let emptyLikely = isGitHubRepoEmpty(repoInfo);
        try {
          await githubAPIRequest('GET', getRefPath, token);
          emptyLikely = false;
        } catch (probeErr) {
          if (isGitHubEmptyRepoError(probeErr)) emptyLikely = true;
          else if (isGitHubRepoEmpty(repoInfo) && Number(probeErr?.statusCode) === 404) emptyLikely = true;
          else emptyLikely = false;
        }
        if (emptyLikely) {
          console.log(`[github/push] bootstrapping empty repo ${owner}/${repoName} branch=${cleanBranch}`);
          await bootstrapEmptyGitHubRepo(token, owner, repoName, cleanBranch);
          try {
            repoInfo = await githubAPIRequest('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`, token);
          } catch {}
        }

        try {
          const ref = await githubAPIRequest('GET', getRefPath, token);
          baseCommitSha = ref.body.object.sha;
        } catch (refErr) {
          const defaultBranch = repoInfo.body?.default_branch || 'main';
          if (defaultBranch === cleanBranch) {
            if (isGitHubEmptyRepoError(refErr)) {
              await bootstrapEmptyGitHubRepo(token, owner, repoName, cleanBranch);
              const ref = await githubAPIRequest('GET', getRefPath, token);
              baseCommitSha = ref.body.object.sha;
            } else {
              throw refErr;
            }
          } else {
            try {
              const defaultRef = await githubAPIRequest(
                'GET',
                `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/git/ref/heads/${encodeURIComponent(defaultBranch)}`,
                token,
              );
              await githubAPIRequest('POST', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/git/refs`, token, {
                ref: `refs/heads/${cleanBranch}`,
                sha: defaultRef.body.object.sha,
              });
              baseCommitSha = defaultRef.body.object.sha;
            } catch (defaultErr) {
              if (isGitHubEmptyRepoError(defaultErr)) {
                await bootstrapEmptyGitHubRepo(token, owner, repoName, cleanBranch);
                const ref = await githubAPIRequest('GET', getRefPath, token).catch(async () => {
                  const dref = await githubAPIRequest(
                    'GET',
                    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/git/ref/heads/${encodeURIComponent(defaultBranch)}`,
                    token,
                  );
                  await githubAPIRequest('POST', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/git/refs`, token, {
                    ref: `refs/heads/${cleanBranch}`,
                    sha: dref.body.object.sha,
                  });
                  return dref;
                });
                baseCommitSha = ref.body.object.sha;
              } else {
                throw defaultErr;
              }
            }
          }
        }

        if (!baseCommitSha) {
          throw new Error('Could not resolve a GitHub branch after initializing the repository.');
        }

        const pushMessage = String(commitMessage || '').trim() || `Import CLONYFY output (${outDir.split(/[\\/]/).pop()})`;
        if (useGit) {
          const totalMb = Math.round(files.reduce((a, f) => a + f.size, 0) / 1048576);
          console.log(`[github/push] ${owner}/${repoName}: git push of ${files.length} files (${totalMb} MB)`);
          const pushed = await pushCloneWithGit({
            files, prefix, owner, repo: repoName, token, branch: cleanBranch,
            baseCommitSha, cleanTarget: !!cleanTarget, message: pushMessage, log: (m) => console.log(m),
          });
          audit(ghUser.id, ghUser.name, 'github_push', `repo=${owner}/${repoName} files=${files.length} via=git commits=${pushed.commits} lfs=${pushed.lfsFiles}`, ip);
          return json(res, {
            ok: true,
            files: files.length,
            commits: pushed.commits,
            lfsFiles: pushed.lfsFiles,
            branch: cleanBranch,
            targetPath: prefix,
            commitUrl: pushed.commitUrl,
            repoUrl: repoInfo.body.html_url,
            emptyRepoBootstrapped: !!emptyLikely,
            createdRepo: !!(createRepo && repoInfo.body?.created_at && Date.now() - Date.parse(repoInfo.body.created_at) < 60_000),
          });
        }

        let baseCommit = await githubAPIRequest(
          'GET',
          `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/git/commits/${baseCommitSha}`,
          token,
        );
        baseTreeSha = baseCommit.body.tree.sha;

        const message = pushMessage;
        // Hosted: smaller batches avoid request-body / timeout failures on large clones (e.g. Shopify).
        // Large Max/full-site clones span many commits intentionally — no total file ceiling.
        const batchSize = IS_HOSTED || IS_LOW_MEMORY ? 250 : 500;
        let commit = null;
        const allNextPaths = new Set();
        const plannedBatches = Math.ceil(files.length / batchSize) || 1;
        if (plannedBatches > 1) {
          console.log(`[github/push] ${owner}/${repoName}: ${files.length} files → ${plannedBatches} commits (batchSize=${batchSize})`);
        }

        for (let offset = 0; offset < files.length; offset += batchSize) {
          const batch = files.slice(offset, offset + batchSize);
          const batchNo = Math.floor(offset / batchSize) + 1;
          const batchCount = Math.ceil(files.length / batchSize);
          console.log(`[github/push] ${owner}/${repoName} uploading batch ${batchNo}/${batchCount} (${batch.length} files)`);

          const { entries, nextPaths } = await githubUploadBlobsLimited(
            batch,
            owner,
            repoName,
            token,
            prefix,
            IS_HOSTED ? 2 : 6,
          );
          for (const p of nextPaths) allNextPaths.add(p);

          const isLast = offset + batchSize >= files.length;
          if (isLast && cleanTarget && baseTreeSha) {
            const tree = await githubAPIRequest('GET', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/git/trees/${baseTreeSha}?recursive=1`, token);
            for (const item of tree.body.tree || []) {
              if (item.type !== 'blob') continue;
              const inTarget = prefix ? item.path === prefix || item.path.startsWith(`${prefix}/`) : true;
              if (inTarget && !allNextPaths.has(item.path)) {
                entries.push({ path: item.path, mode: '100644', type: 'blob', sha: null });
              }
            }
          }

          const newTree = await githubAPIRequest(
            'POST',
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/git/trees`,
            token,
            { base_tree: baseTreeSha, tree: entries },
          );
          const batchMessage = batchCount > 1
            ? `${message} (${batchNo}/${batchCount})`
            : message;
          commit = await githubAPIRequest(
            'POST',
            `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/git/commits`,
            token,
            {
              message: batchMessage,
              tree: newTree.body.sha,
              parents: [baseCommitSha],
            },
          );
          await githubAPIRequest('PATCH', updateRefPath, token, { sha: commit.body.sha, force: false }).catch(async (patchErr) => {
            // If the branch ref is missing, create it; do not use singular /git/ref for PATCH (404).
            if (Number(patchErr?.statusCode) === 404 || /not found/i.test(String(patchErr?.message || ''))) {
              await githubAPIRequest('POST', `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/git/refs`, token, {
                ref: `refs/heads/${cleanBranch}`,
                sha: commit.body.sha,
              });
              return;
            }
            throw patchErr;
          });
          baseCommitSha = commit.body.sha;
          baseTreeSha = newTree.body.sha;
        }

        audit(ghUser.id, ghUser.name, 'github_push', `repo=${owner}/${repoName} files=${files.length}`, ip);
        return json(res, {
          ok: true,
          files: files.length,
          branch: cleanBranch,
          targetPath: prefix,
          commitUrl: commit?.body?.html_url,
          repoUrl: repoInfo.body.html_url,
          emptyRepoBootstrapped: !!emptyLikely,
          createdRepo: !!(createRepo && repoInfo.body?.created_at && Date.now() - Date.parse(repoInfo.body.created_at) < 60_000),
        });
      } finally {
        materialized.cleanup();
      }
    } catch(err) {
      console.error(
        `[github/push] failed: ${err?.message || err}` +
          (err?.githubPath ? ` [${err.githubMethod || ''} ${err.githubPath}]` : '') +
          (err?.statusCode ? ` status=${err.statusCode}` : ''),
      );
      return json(res, { error: friendlyGitHubError(err) }, githubErrorStatus(err));
    }
  }

  if (req.method === 'DELETE' && url.pathname === '/api/output') {
    const deleteUser = await getSessionUser(req);
    if (!deleteUser) return json(res, { error: 'Not authenticated' }, 401);
    const body = await readJsonBody(req);
    const outDir = resolveCloneOutDir(body?.outDir);
    if (!outDir) return json(res, { error: 'Invalid output folder' }, 400);
    if (!await canUseCloneOutput(deleteUser, outDir)) return json(res, { error: 'Not found' }, 404);
    try {
      const clones = await getClonesByUser(deleteUser.id).catch(() => []);
      const clone = (clones || []).find(c => sameCloneOutDir(c.out_dir, outDir))
        || await getCloneByOutDir(outDir).catch(() => null);
      await purgeClone({ outDir, cloneId: clone?.id || null });
      return json(res, { ok: true });
    } catch(err) { return json(res, { error: err.message }, 500); }
  }

  // ── Shares ─────────────────────────────────────────────────────────────────

  if (req.method === 'POST' && url.pathname === '/api/share/create') {
    const shareUser = await getSessionUser(req);
    if (!shareUser) return json(res, { error: 'Not authenticated' }, 401);
    const body = await readJsonBody(req);
    const outDir = resolveCloneOutDir(body?.outDir);
    const route = body?.route;
    const password = body?.password;
    const expiresInDays = body?.expiresInDays;
    if (!outDir) return json(res, { error: 'Invalid output folder' }, 400);
    if (!await canUseCloneOutput(shareUser, outDir)) return json(res, { error: 'Not found' }, 404);
    const quota = await consumeUsageQuota(shareUser, 'share', { outDir, record: false });
    if (!quota.allowed) return json(res, { error: quota.error, usage: { kind: 'share', used: quota.used, limit: quota.limit } }, 429);
    const map = await loadRouteMapAsync(outDir) || await inferRouteMapFromCapturedPages(outDir);
    if (!map) return json(res, { error: 'No clone found' }, 404);
    const shareId = randomUUID().replace(/-/g, '').slice(0, 14);
    let passwordHash = null, salt = null;
    if (password) {
      salt = randomUUID();
      passwordHash = createHash('sha256').update(salt + password + SHARE_PASSWORD_PEPPER).digest('hex');
    }
    const expiresAt = expiresInDays ? Date.now() + Number(expiresInDays) * 86400000 : null;
    try {
      await insertShare({ id: shareId, outDir, route: route || '/', createdAt: new Date().toISOString(), passwordHash, salt, expiresAt });
    } catch (err) {
      // Don't hand out a URL that was never persisted — it would 404 for
      // everyone the user sends it to.
      console.error('[share] insert failed:', err?.message || err);
      return json(res, { error: 'Could not save the share link. Please try again in a moment.' }, 500);
    }
    const recorded = await consumeUsageQuota(shareUser, 'share', { outDir });
    // Share pages are served by this Backend — never the Frontend origin.
    const _appUrl = apiPublicUrl(req);
    return json(res, { shareId, url: `${_appUrl}/share/${shareId}`, usage: { kind: 'share', used: recorded.used, limit: recorded.limit } });
  }

  if ((req.method === 'GET' || req.method === 'POST') && url.pathname.startsWith('/share/')) {
    const shareId = url.pathname.slice(7).split('/')[0].replace(/[^a-z0-9]/gi, '');
    const share = await getShare(shareId);
    if (!share) { res.writeHead(404, {'Content-Type':'text/html'}); res.end('<h2 style="font-family:system-ui;padding:40px">Share link not found or expired.</h2>'); return; }
    if (share.expires_at && Date.now() > share.expires_at) { res.writeHead(410, {'Content-Type':'text/html'}); res.end('<h2 style="font-family:system-ui;padding:40px">This share link has expired.</h2>'); return; }
    if (share.password_hash) {
      let pw = '';
      if (req.method === 'POST') {
        // Read password from POST body (form-encoded or JSON)
        const rawBody = await new Promise((ok, fail) => {
          let b = ''; let sz = 0;
          req.on('data', (c) => { sz += Buffer.byteLength(c); if (sz > 4096) { req.destroy(); } else { b += c; } });
          req.on('end', () => ok(b));
          req.on('error', fail);
        });
        const ct = req.headers['content-type'] || '';
        if (ct.includes('application/x-www-form-urlencoded')) {
          pw = new URLSearchParams(rawBody).get('pw') || '';
        } else {
          try { pw = JSON.parse(rawBody).pw || ''; } catch { /* ignore */ }
        }
      }
      const pwAction = url.pathname + (url.search || '');
      if (!pw) { res.writeHead(200, {'Content-Type':'text/html'}); res.end(sharePasswordFormHtml(shareId, undefined, pwAction)); return; }
      if (!checkRateLimit(`share_pw:${ip}:${shareId}`, 10, 300000)) { res.writeHead(429, {'Content-Type':'text/html'}); res.end(sharePasswordFormHtml(shareId, 'Too many attempts. Try again in 5 minutes.', pwAction)); return; }
      const hash = createHash('sha256').update(share.salt + pw + SHARE_PASSWORD_PEPPER).digest();
      const expected = Buffer.from(String(share.password_hash || ''), 'hex');
      const pwOk = hash.length === expected.length && timingSafeEqual(hash, expected);
      if (!pwOk) { res.writeHead(200, {'Content-Type':'text/html'}); res.end(sharePasswordFormHtml(shareId, 'Wrong password, try again.', pwAction)); return; }
      const requestedRoute = shareRouteFromPath(url.pathname, shareId, url.search) + (url.hash || '');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': shareAccessSetCookie(share),
      });
      res.end(await shareWrapperHtmlForShare(req, share, shareId, requestedRoute) || '<h2 style="font-family:system-ui;padding:40px">This clone no longer exists.</h2>');
      return;
    }
    let requestedRoute = shareRouteFromPath(url.pathname, shareId, url.search) + (url.hash || '');
    if (share.password_hash && !hasShareAccess(req, share)) {
      const pwAction = url.pathname + (url.search || '');
      res.writeHead(200, {'Content-Type':'text/html'});
      res.end(sharePasswordFormHtml(shareId, undefined, pwAction));
      return;
    }
    const wrapper = await shareWrapperHtmlForShare(req, share, shareId, requestedRoute);
    res.writeHead(wrapper ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(wrapper || '<h2 style="font-family:system-ui;padding:40px">This clone no longer exists.</h2>');
    return;
  }

  // ── Admin ──────────────────────────────────────────────────────────────────

  // /admin HTML UI removed — admin APIs below remain.

  if (req.method === 'GET' && url.pathname === '/api/admin/challenge') {
    // Public: what the admin login form must solve before the password is checked.
    if (turnstileEnabled()) return json(res, { provider: 'turnstile', sitekey: turnstileSiteKey() });
    return json(res, { provider: 'pow', ...newPowChallenge() });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/auth') {
    const body = await readJsonBody(req);
    const ua = String(req.headers['user-agent'] || '').slice(0, 160);
    if (!ADMIN_PASSWORD) return json(res, { error: 'Admin login is disabled because ADMIN_PASSWORD is missing on this server. Add it in your hosting environment variables, then redeploy/restart.' }, 503);
    if (!adminSecurityReady()) return json(res, { error: 'Server is starting — try again in a moment.' }, 503);

    // Step 2: the 6-digit code, against the ticket the password step handed out.
    if (body.ticket) {
      if (!checkRateLimit(`admin_code:${ip}`, 10, 300000)) return json(res, { error: 'Too many attempts. Try again in 5 minutes.' }, 429);
      if (!hasLoginTicket(body.ticket)) return json(res, { error: 'Sign-in timed out — start again.', restart: true }, 401);
      const codeOk = await verifyAdminCode(body.code);
      const result = useLoginTicket(body.ticket, codeOk);
      if (result !== 'ok') {
        audit(null, 'admin', 'admin_login_failed', `wrong code · ${ua}`, ip);
        return result === 'retry'
          ? json(res, { error: 'Wrong or expired code.', needsCode: true, ticket: body.ticket }, 401)
          : json(res, { error: 'Too many wrong codes — start again.', restart: true }, 401);
      }
      audit(null, 'admin', 'admin_login', `password + code · ${ua}`, ip);
      return json(res, { token: createAdminToken() });
    }

    // Step 1: CAPTCHA first, so password guessing can't be scripted cheaply.
    if (!checkRateLimit(`admin_login:${ip}`, 5, 300000)) return json(res, { error: 'Too many attempts. Try again in 5 minutes.' }, 429);
    const captchaOk = turnstileEnabled()
      ? await verifyTurnstile(body.turnstileToken, ip)
      : verifyPow(body.pow);
    if (!captchaOk) return json(res, { error: 'Please complete the human check and try again.', captcha: true }, 400);
    const pwBuf = createHash('sha256').update(String(body.password || '')).digest();
    const adminBuf = createHash('sha256').update(ADMIN_PASSWORD).digest();
    const passwordOk = !!body.password && timingSafeEqual(pwBuf, adminBuf);
    const userOk = usernameMatches(body.username);
    if (!passwordOk || !userOk) {
      audit(null, 'admin', 'admin_login_failed', `${!userOk ? 'wrong username' : 'wrong password'} · ${ua}`, ip);
      return json(res, { error: adminUsername() ? 'Wrong username or password.' : 'Wrong password.' }, 401);
    }
    if (twoFactorEnabled()) {
      return json(res, { error: 'Enter the 6-digit code from your authenticator app.', needsCode: true, ticket: issueLoginTicket() }, 401);
    }
    audit(null, 'admin', 'admin_login', `password only · ${ua}`, ip);
    return json(res, { token: createAdminToken() });
  }


  if (req.method === 'POST' && url.pathname === '/api/admin/logout') {
    const t = req.headers['x-admin-token'] || '';
    adminSessions.delete(t);
    _persistAdminSessions();
    // Signed tokens are self-contained, so a sign-out has to be remembered until it expires.
    const payload = readSignedAdminToken(t);
    if (payload) {
      await revokeNonce(payload.nonce, payload.exp);
      audit(null, 'admin', 'admin_logout', '', ip);
    }
    return json(res, { ok: true });
  }

  if (url.pathname.startsWith('/api/admin/security') || url.pathname.startsWith('/api/admin/2fa')) {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    if (req.method === 'GET' && url.pathname === '/api/admin/security') {
      return json(res, {
        twoFactor: twoFactorEnabled(),
        username: adminUsername(),
        captcha: turnstileEnabled() ? 'turnstile' : 'built-in',
        activity: await recentAdminActivity().catch(() => []),
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/security/username') {
      const { username } = await readJsonBody(req);
      if (!(await setAdminUsername(username))) return json(res, { error: 'Use 3–64 letters, numbers, dots, dashes, underscores or @.' }, 400);
      audit(null, 'admin', 'admin_username_set', '', ip);
      return json(res, { ok: true, username: adminUsername() });
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/security/logout-all') {
      await bumpEpoch();
      audit(null, 'admin', 'admin_logout_all', '', ip);
      return json(res, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/admin/2fa/setup') {
      if (twoFactorEnabled()) return json(res, { error: 'Two-step sign-in is already on.' }, 409);
      return json(res, await startTwoFactorSetup());
    }
    if (req.method === 'POST' && (url.pathname === '/api/admin/2fa/enable' || url.pathname === '/api/admin/2fa/disable')) {
      if (!checkRateLimit(`admin_2fa:${ip}`, 10, 300000)) return json(res, { error: 'Too many attempts. Try again in 5 minutes.' }, 429);
      const { code } = await readJsonBody(req);
      const enabling = url.pathname.endsWith('/enable');
      const ok = enabling ? await confirmTwoFactorSetup(code) : await disableTwoFactor(code);
      if (!ok) return json(res, { error: 'Wrong or expired code — check the time on your phone and try again.' }, 400);
      // Tokens issued under the old rule end; this browser gets a fresh one.
      await bumpEpoch();
      audit(null, 'admin', enabling ? 'admin_2fa_on' : 'admin_2fa_off', '', ip);
      return json(res, { ok: true, twoFactor: twoFactorEnabled(), token: createAdminToken() });
    }
    return json(res, { error: 'Not found' }, 404);
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/stats') {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    const { totalUsers, blockedUsers, totalClones, totalErrors, pendingPayments, activePaidUsers, totalRevenue, monthRevenue } = await getAdminStats();
    const activeNow = [...jobs.values()].filter(isActiveJob).length;
    const confirmedPayments = (await getAllPayments().catch(() => [])).filter(p => p.status === 'confirmed');
    const since30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const events30 = Object.fromEntries((await getFunnelCounts(since30).catch(() => [])).map(r => [r.name, r.total]));
    const mrr = activePaidUsers.reduce((s, u) => {
      const p = getPlanPrices(u.plan);
      return s + (u.billing_interval === 'annual' ? p.annual / 12 : p.monthly);
    }, 0);
    return json(res, {
      totalUsers, blockedUsers, totalClones, activeNow, totalRevenue, monthRevenue,
      mrr: Math.round(mrr * 100) / 100,
      arr: Math.round(mrr * 12 * 100) / 100,
      pendingPayments, totalErrors,
      growthUsers: activePaidUsers.filter(u => normalizePlan(u.plan) === 'growth').length,
      starterUsers: activePaidUsers.filter(u => normalizePlan(u.plan) === 'starter').length,
      unlimitedUsers: activePaidUsers.filter(u => normalizePlan(u.plan) === 'unlimited').length,
      annualSubscribers: activePaidUsers.filter(u => u.billing_interval === 'annual').length,
      cancellationsScheduled: activePaidUsers.filter(u => u.cancel_at_period_end === 1 || u.cancel_at_period_end === true).length,
      addonSales: confirmedPayments.filter(p => /^Add-on/i.test(String(p.note || ''))).length,
      downsellSales: confirmedPayments.filter(p => /downsell/i.test(String(p.note || ''))).length,
      purchases30d: events30.purchase_completed || 0,
      churn30d: events30.churn || 0,
      subscriptionsEnded30d: events30.subscription_ended || 0,
    });
  }

  // GET /api/admin/analytics/{overview,event,steps,live,people,person,retention} — lib/analytics.js
  if (await handleAdminAnalytics(req, res, url, { isAdmin, json, pool: getLocalPool(), readJsonBody })) return;

  // GET /api/admin/analytics/funnel — self-hosted funnel counts (admin only).
  if (req.method === 'GET' && url.pathname === '/api/admin/analytics/funnel') {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    const days = Math.min(365, Math.max(1, parseInt(url.searchParams.get('days') || '30', 10) || 30));
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const rows = await getFunnelCounts(since).catch(() => []);
    // The client's funnel, in order. Older event names count toward their new step.
    const order = [
      'landing_view', 'signup_view', 'signup_completed', 'onboarding_started',
      'onboarding_question_1', 'onboarding_question_2', 'onboarding_question_3', 'onboarding_completed',
      'paywall_viewed', 'downsell_viewed', 'purchase_view', 'checkout_started', 'purchase_completed',
    ];
    const LEGACY = { onboarding: 'onboarding_started', paywall_view: 'paywall_viewed' };
    const byName = {};
    for (const r of rows) {
      const key = LEGACY[r.name] || r.name;
      const cur = byName[key] || { total: 0, uniques: 0 };
      byName[key] = { total: cur.total + r.total, uniques: cur.uniques + r.uniques };
    }
    const funnel = order.map(name => ({ name, total: byName[name]?.total || 0, uniques: byName[name]?.uniques || 0 }));
    const retention = ['churn', 'churn_reverted', 'subscription_renewed', 'subscription_ended']
      .map(name => ({ name, total: byName[name]?.total || 0, uniques: byName[name]?.uniques || 0 }));
    return json(res, { days, since, funnel, retention });
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/users') {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    const PAGE_SIZE = 50;
    const search = String(url.searchParams.get('search') || '').trim();
    const planFilter = String(url.searchParams.get('plan') || '').trim();
    const statusFilter = url.searchParams.get('status') || '';
    const page = Math.max(0, parseInt(url.searchParams.get('page') || '0', 10));
    const blockedFilter = statusFilter === 'blocked' ? true : statusFilter === 'active' ? false : null;
    const { users, total } = await getUsersPage({ search, plan: planFilter, blocked: blockedFilter, limit: PAGE_SIZE, offset: page * PAGE_SIZE });
    const clones = await getClonesByUserIds(users.map(u => u.id));
    const blockReasons = await getUserBlockReasons(users.filter(u => u.blocked === 1).map(u => u.id));
    const cloneMap = {};
    for (const c of clones) {
      if (!cloneMap[c.user_id]) cloneMap[c.user_id] = [];
      cloneMap[c.user_id].push(c);
    }
    return json(res, {
      users: users.map(u => {
        const uc = cloneMap[u.id] || [];
        return {
          id: u.id, name: u.name, email: u.email,
          plan: normalizePlan(u.plan), rawPlan: u.plan || 'free', planLabel: getPlanLabel(u.plan), planRenewsAt: u.plan_renews_at || null,
          billingInterval: u.billing_interval || 'monthly',
          blocked: u.blocked === 1, blockedReason: u.blocked_reason || blockReasons[u.id] || '', createdAt: u.created_at,
          cloneCount: uc.length,
          lastCloneAt: uc.length > 0 ? uc[0].started_at : null,
        };
      }),
      total,
      page,
      pageSize: PAGE_SIZE,
    });
  }

  if (req.method === 'PUT' && url.pathname.startsWith('/api/admin/users/')) {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    const userId = url.pathname.slice('/api/admin/users/'.length);
    const body = await readJsonBody(req);
    const user = await getUserById(userId);
    if (!user) return json(res, { error: 'User not found' }, 404);
    const fields = {};
    // Paid access comes only from a settled Whop payment: admins may lower a plan or
    // shorten paid time, never raise or extend it.
    if (body.plan !== undefined) {
      const nextPlan = normalizePlan(body.plan);
      if (planRank(nextPlan) > planRank(user.plan)) {
        return json(res, { error: 'Plans can only be upgraded by a confirmed Whop payment.' }, 403);
      }
      fields.plan = nextPlan;
    }
    if (body.planRenewsAt !== undefined) {
      const next = body.planRenewsAt ? Date.parse(body.planRenewsAt) : null;
      const current = user.plan_renews_at ? Date.parse(user.plan_renews_at) : null;
      if (next !== null && (Number.isNaN(next) || current === null || next > current)) {
        return json(res, { error: 'Paid time can only be extended by a confirmed Whop payment.' }, 403);
      }
      fields.plan_renews_at = body.planRenewsAt;
    }
    if (body.billingInterval !== undefined) fields.billing_interval = body.billingInterval;
    if (body.blocked !== undefined) {
      fields.blocked = body.blocked ? 1 : 0;
      fields.blocked_reason = body.blocked ? String(body.blockedReason || '').trim().slice(0, 500) : null;
      await setUserBlockReason(userId, fields.blocked_reason || '');
    }
    await updateUser(userId, fields);
    if (fields.blocked !== undefined) _invalidateUserSessions(userId);
    if (fields.plan !== undefined || fields.plan_renews_at !== undefined || fields.billing_interval !== undefined) _invalidateUserSessions(userId);
    audit(null, 'admin', 'admin_update_user', `userId=${userId} ${JSON.stringify(fields)}`, ip);
    return json(res, { ok: true });
  }

  if (req.method === 'DELETE' && url.pathname.startsWith('/api/admin/users/')) {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    const userId = url.pathname.slice('/api/admin/users/'.length);
    const user = await getUserById(userId);
    if (!user) return json(res, { error: 'User not found' }, 404);
    await deleteUserSessions(userId);
    _invalidateUserSessions(userId);
    await purgeUserClones(userId);
    await deleteUser(userId);
    audit(null, 'admin', 'admin_delete_user', `userId=${userId} email=${user.email}`, ip);
    return json(res, { ok: true });
  }

  // POST /api/admin/impersonate/:userId — create an impersonation session
  if (req.method === 'POST' && url.pathname.startsWith('/api/admin/impersonate/')) {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    const userId = url.pathname.slice('/api/admin/impersonate/'.length);
    const user = await getUserById(userId);
    if (!user) return json(res, { error: 'User not found' }, 404);
    const token = randomUUID();
    const adminTokenFingerprint = (req.headers['x-admin-token'] || '').slice(0, 8);
    await insertSession({ token, userId: user.id, createdAt: new Date().toISOString(), expiresAt: Date.now() + 2*60*60*1000, impersonatedBy: 'admin' });
    audit(null, 'admin', 'impersonate', `userId=${userId} email=${user.email} adminToken=${adminTokenFingerprint}...`, ip);
    return json(res, { token, user: userPublic(user) });
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/clones') {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    const clones = await getAllClones();
    const userFilter = url.searchParams.get('userId') || '';
    const search = (url.searchParams.get('search') || '').toLowerCase();
    const statusFilter = url.searchParams.get('status') || '';
    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10));
    const pageSize = 50;
    const running = [...jobs.values()]
      .filter(isActiveJob)
      .map(j => ({ id: j.id, user_id: j.userId, user_name: j.userName || 'Anonymous', url: j.url, status: j.status, pages: j.pages, assets: j.assets, started_at: j.startedAt, completed_at: null }));
    const runningIds = new Set(running.map(j => j.id));
    const all = [
      ...running,
      ...clones.filter(c => !runningIds.has(c.id)).map(c => ({ ...c, user_name: c.user_name || 'Deleted' })),
    ]
      .filter(c => !userFilter || c.user_id === userFilter)
      .filter(c => !statusFilter || c.status === statusFilter)
      .filter(c => !search || (c.url || '').toLowerCase().includes(search) || (c.user_name || '').toLowerCase().includes(search));
    const total = all.length;
    const items = all.slice((page - 1) * pageSize, page * pageSize).map(c => ({
      id: c.id, userId: c.user_id, userName: c.user_name, url: c.url,
      status: c.status, pages: c.pages, assets: c.assets,
      startedAt: c.started_at, completedAt: c.completed_at,
    }));
    return json(res, { items, total, page, pageSize });
  }

  if (req.method === 'DELETE' && url.pathname.startsWith('/api/admin/clones/')) {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    const cloneId = url.pathname.slice('/api/admin/clones/'.length);
    const target = (await getAllClones().catch(() => [])).find(c => c.id === cloneId);
    await purgeClone({ outDir: target?.out_dir || null, cloneId });
    return json(res, { ok: true });
  }

  // GET /api/admin/audit?page=&action=
  if (req.method === 'GET' && url.pathname === '/api/admin/audit') {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10));
    const pageSize = 100;
    const items = await getAuditLog(pageSize, (page - 1) * pageSize);
    const total = await getAuditCount().c;
    return json(res, { items, total, page, pageSize });
  }

  // POST /api/admin/announce — broadcast email to users
  if (req.method === 'POST' && url.pathname === '/api/admin/announce') {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    const { title, body: msgBody, sentTo } = await readJsonBody(req);
    if (!title || !msgBody) return json(res, { error: 'Title and body are required' }, 400);
    const validTargets = ['all', 'free', ...ALL_PAID_PLAN_KEYS, 'paid'];
    const target = validTargets.includes(sentTo) ? sentTo : 'all';
    const users = await getAllUsers();
    const targets = users.filter(u => {
      if (target === 'all') return true;
      if (target === 'paid') return isPaidPlan(u.plan);
      return normalizePlan(u.plan) === normalizePlan(target);
    });
    const id = randomUUID();
    await insertAnnouncement({ id, title, body: msgBody, sentTo: target, recipientCount: targets.length, createdAt: new Date().toISOString() });
    audit(null, 'admin', 'announce', `to=${target} recipients=${targets.length} title="${title}"`, ip);
    // Send emails (fire and forget)
    (async () => {
      for (const u of targets) {
        await sendEmail(u.email, title,
          renderEmail('announcement', { SUBJECT: title, NAME: u.name, TITLE: title, BODY: htmlEsc(msgBody).replace(/\n/g, '<br>') })
        ).catch(() => {});
      }
    })();
    return json(res, { ok: true, recipientCount: targets.length });
  }

  // GET /api/admin/announcements
  if (req.method === 'GET' && url.pathname === '/api/admin/announcements') {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    return json(res, await getAllAnnouncements());
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/contacts') {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    const limit = Math.max(1, Math.min(300, parseInt(url.searchParams.get('limit') || '100', 10) || 100));
    return json(res, await getContactSubmissions(limit));
  }

  // ── Payments ───────────────────────────────────────────────────────────────

  if (req.method === 'GET' && url.pathname === '/api/payments/settings') {
    const s = getStripeSettings();
    const stripeReason = stripeUnavailableReason();
    return json(res, {
      btc: s.btc, eth: s.eth, usdt_trc20: s.usdt_trc20,
      paypal_email: s.paypal_email, paypal_me: s.paypal_me,
      stripe_enabled: !!s.stripe_secret_key,
      stripe_ready: !stripeReason,
      stripe_error: stripeReason,
      stripe_publishable_key: s.stripe_publishable_key || '',
      whop_enabled: whopConfigured(),
      google_oauth_enabled: !!getGoogleOAuthSettings(s).google_client_id,
      github_oauth_enabled: !!getGithubOAuthSettings(s).github_client_id,
    });
  }

  // POST /api/track — self-hosted funnel analytics. Never throws into the app.
  if (req.method === 'POST' && url.pathname === '/api/track') {
    if (!checkRateLimit(`track:${ip}`, 120, 60_000)) return json(res, { ok: true });
    // Crawlers, link previews and automation aren't visitors.
    if (isBotUserAgent(req.headers['user-agent'])) return json(res, { ok: true, skipped: 'bot' });
    const body = await readJsonBody(req).catch(() => ({}));
    // Browser funnel events (the client's list). signup_completed, purchase_completed and churn
    // are server-side only (sign-up, Whop webhooks) so they can't be faked or double counted.
    const ALLOWED = new Set([
      'landing_view', 'signup_view', 'onboarding_started', 'onboarding_completed',
      'paywall_viewed', 'checkout_started', 'purchase_view', 'downsell_viewed',
      'onboarding_question_1', 'onboarding_question_2', 'onboarding_question_3',
      'page_view', 'clone_started', 'click',
      // older names, still accepted so history keeps reading
      'onboarding', 'paywall_view',
    ]);
    const name = String(body.event || '').trim();
    if (!ALLOWED.has(name)) return json(res, { ok: false, error: 'unknown event' }, 400);
    const user = await getSessionUser(req).catch(() => null);
    const anonId = String(body.anonId || '').replace(/[^\w-]/g, '').slice(0, 64) || null;
    let props = body.props && typeof body.props === 'object' && !Array.isArray(body.props) ? body.props : null;
    if (props) {
      // Small, flat props only.
      props = Object.fromEntries(Object.entries(props).slice(0, 30)
        .filter(([, v]) => v === null || ['string', 'number', 'boolean'].includes(typeof v))
        .map(([k, v]) => [String(k).slice(0, 40), typeof v === 'string' ? v.slice(0, 200) : v]));
    }
    const path = typeof body.path === 'string' ? body.path.slice(0, 300) : null;
    if (path && path.startsWith('/admin')) return json(res, { ok: true }); // own admin traffic isn't analytics
    const referrer = typeof body.referrer === 'string' ? body.referrer.slice(0, 300) : null;
    await trackServerEvent(name, { user, anonId, props, path, referrer, ip });
    return json(res, { ok: true });
  }

  if (req.method === 'GET' && url.pathname === '/api/public-config') {
    const s = getCachedSettings();
    const google = getGoogleOAuthSettings(s);
    const github = getGithubOAuthSettings(s);
    return json(res, {
      figma_community_plugin_url: String(
        process.env.FIGMA_COMMUNITY_PLUGIN_URL
        || 'https://www.figma.com/community/plugin/1677522506571131225/Clonyfy-Import',
      ).trim(),
      google_oauth_enabled: !!google.google_client_id,
      github_oauth_enabled: !!github.github_client_id,
      affiliate_commission: String(process.env.WHOP_AFFILIATE_COMMISSION || '').trim(),
      email_enabled: !!getMailSettings().smtp_host,
      mixpanel_token: String(process.env.MIXPANEL_TOKEN || '').trim(),
      // The hard paywall's exit offer shows only when its Whop plan can actually be bought.
      downsell_enabled: !!whopDownsellPromoCode() && !!whopPlanId('growth', 'annual') && !whopUnavailableReason(),
      addon_bundle_enabled: !whopUnavailableReason() && ['starter', 'growth'].every((p) => whopAddonBundlePlanId(p, 'monthly') && whopAddonBundlePlanId(p, 'annual')),
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/payments/plans') {
    const limits = Object.fromEntries(Object.keys(PLAN_LIMITS).map(plan => [plan, getEffectivePlanLimits(plan)]));
    return json(res, {
      plans: PLAN_PRICES,
      limits,
      labels: PLAN_LABELS,
      aliases: PLAN_ALIASES,
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/payments/submit') {
    // Manual (crypto/PayPal) payments are discontinued: every purchase goes through Whop.
    return json(res, { error: 'Payments are processed by Whop. Choose a plan on the Billing page.' }, 410);
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/payments') {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    const statusF = url.searchParams.get('status') || '';
    const methodF = url.searchParams.get('method') || '';
    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10));
    const pageSize = 50;
    let payments = await getAllPayments();
    if (statusF) payments = payments.filter(p => p.status === statusF);
    if (methodF) payments = payments.filter(p => p.method === methodF);
    const total = payments.length;
    const items = payments.slice((page - 1) * pageSize, page * pageSize).map(p => ({
      id: p.id, userId: p.user_id, userName: p.user_name, userEmail: p.user_email,
      plan: p.plan, interval: p.interval, amount: p.amount, currency: p.currency,
      method: p.method, txId: p.tx_id, note: p.note,
      promoCode: p.promo_code, discountPercent: p.discount_percent,
      status: p.status, submittedAt: p.submitted_at, processedAt: p.processed_at,
    }));
    return json(res, { items, total, page, pageSize });
  }

  if (req.method === 'PUT' && url.pathname.startsWith('/api/admin/payments/')) {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    const payId = url.pathname.slice('/api/admin/payments/'.length);
    const { status, reason } = await readJsonBody(req);
    if (!['confirmed', 'rejected'].includes(status)) return json(res, { error: 'Invalid status' }, 400);
    const payment = await getPaymentById(payId);
    if (!payment) return json(res, { error: 'Payment not found' }, 404);
    // Confirming by hand would grant a plan without money: Whop confirms its own payments.
    if (status === 'confirmed') {
      return json(res, { error: 'Payments are confirmed automatically when Whop reports the money arrived.' }, 403);
    }
    const processedAt = new Date().toISOString();
    await updatePayment({ id: payId, status, processedAt, reason: String(reason || '').trim().slice(0, 500) });
    if (status === 'confirmed' && payment.user_id) {
      const user = await getUserById(payment.user_id);
      if (user) {
        const interval = payment.interval || 'monthly';
        const renewDate = new Date();
        if (interval === 'annual') renewDate.setFullYear(renewDate.getFullYear() + 1);
        else renewDate.setMonth(renewDate.getMonth() + 1);
        const confirmedPlan = await activatePaidPlanForUser(payment.user_id, { plan: payment.plan, interval, renewsAt: renewDate });
        const s = getCachedSettings();
        const appUrl = s.app_url || `http://localhost:${PORT}`;
        sendEmail(user.email, `Payment confirmed — ${getPlanLabel(confirmedPlan)} plan activated`,
          renderEmail('payment-confirmed', { SUBJECT: `${getPlanLabel(confirmedPlan)} plan activated`, NAME: user.name, PLAN: getPlanLabel(confirmedPlan), AMOUNT: String(payment.amount), INTERVAL: interval, RENEWS_AT: renewDate.toLocaleDateString() })
        ).catch(() => {});
        audit(null, 'admin', 'payment_confirmed', `userId=${user.id} plan=${confirmedPlan} amount=${payment.amount}`, ip);
      }
    }
    if (status === 'rejected' && payment.user_id) {
      const user = await getUserById(payment.user_id);
      if (user) {
        const reasonBlock = reason ? `<p style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:12px 16px;font-size:13px;color:#991b1b;margin:0 0 16px">Reason: ${htmlEsc(reason)}</p>` : '';
        sendEmail(user.email, 'Your payment could not be confirmed',
          renderEmail('payment-rejected', { SUBJECT: 'Payment not confirmed', NAME: user.name, PLAN: getPlanLabel(payment.plan), REASON_BLOCK: reasonBlock })
        ).catch(() => {});
      }
    }
    return json(res, { ok: true });
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/revenue') {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    const payments = await getAllPayments();
    const confirmed = payments.filter(p => p.status === 'confirmed');
    const now3 = new Date();
    const monthStart = new Date(now3.getFullYear(), now3.getMonth(), 1);
    const last6 = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now3.getFullYear(), now3.getMonth() - i, 1);
      const end = new Date(now3.getFullYear(), now3.getMonth() - i + 1, 1);
      const label = d.toLocaleString('en-US', { month: 'short', year: '2-digit' });
      const amount = confirmed.filter(p => { const pd = new Date(p.processed_at); return pd >= d && pd < end; }).reduce((s, p) => s + (p.amount || 0), 0);
      last6.push({ label, amount });
    }
    const byPlan = {}, byMethod = {}, byInterval = {};
    for (const p of confirmed) {
      const planKey = normalizePlan(p.plan);
      byPlan[planKey] = (byPlan[planKey] || 0) + (p.amount || 0);
      byMethod[p.method] = (byMethod[p.method] || 0) + (p.amount || 0);
      byInterval[p.interval || 'monthly'] = (byInterval[p.interval || 'monthly'] || 0) + (p.amount || 0);
    }
    // MRR from active subscriptions
    const users = await getAllUsers();
    const activePaid = users.filter(u => isPaidPlan(u.plan) && u.plan_renews_at && new Date(u.plan_renews_at) > now3);
    const mrr = activePaid.reduce((s, u) => {
      const p = getPlanPrices(u.plan);
      return s + (u.billing_interval === 'annual' ? p.annual / 12 : p.monthly);
    }, 0);
    // Churn: users who downgraded to free in the last 30 days (approximated by renewal_reminder_sent)
    return json(res, {
      totalRevenue: confirmed.reduce((s, p) => s + (p.amount || 0), 0),
      monthRevenue: confirmed.filter(p => new Date(p.processed_at) >= monthStart).reduce((s, p) => s + (p.amount || 0), 0),
      mrr: Math.round(mrr * 100) / 100,
      arr: Math.round(mrr * 12 * 100) / 100,
      activePaidUsers: activePaid.length,
      confirmedCount: confirmed.length,
      pendingCount: payments.filter(p => p.status === 'pending').length,
      rejectedCount: payments.filter(p => p.status === 'rejected').length,
      byPlan, byMethod, byInterval,
      last6months: last6,
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/settings') {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    const raw = getCachedSettings();
    const stripe = getStripeSettings(raw);
    // Internal rows (clone files, admin sign-in state) never leave the server; secrets go out masked.
    const visible = Object.fromEntries(Object.entries(raw).filter(([k]) => !k.includes(':') && !k.startsWith('admin_') && !k.startsWith('analytics_')));
    for (const k of ['smtp_pass', 'stripe_secret_key', 'stripe_webhook_secret', 'google_client_secret', 'github_client_secret']) {
      if (visible[k]) visible[k] = SECRET_MASK;
    }
    const body = {
      ...visible,
      stripe_publishable_key: raw.stripe_publishable_key || stripe.stripe_publishable_key,
      stripe_secret_key_configured: !!stripe.stripe_secret_key,
      stripe_webhook_secret_configured: !!stripe.stripe_webhook_secret,
    };
    for (const plan of ALL_PAID_PLAN_KEYS) {
      for (const interval of ['monthly', 'annual']) {
        const key = STRIPE_PRICE_KEY(plan, interval);
        body[key] = raw[key] || stripe[key] || '';
      }
    }
    return json(res, body);
  }

  if (req.method === 'PUT' && url.pathname === '/api/admin/settings') {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    const body = await readJsonBody(req);
    const current = getCachedSettings();
    const plainKeys = [
      'btc', 'eth', 'usdt_trc20', 'paypal_email', 'paypal_me', 'app_note',
      'smtp_host', 'smtp_port', 'smtp_user', 'smtp_pass', 'smtp_from', 'app_url',
      'support_email',
      'stripe_publishable_key',
      'stripe_price_starter_monthly', 'stripe_price_starter_annual',
      'stripe_price_popular_monthly', 'stripe_price_popular_annual',
      'stripe_price_growth_monthly', 'stripe_price_growth_annual',
      'stripe_price_unlimited_monthly', 'stripe_price_unlimited_annual',
      'stripe_price_pro_monthly', 'stripe_price_pro_annual',
      'stripe_price_enterprise_monthly', 'stripe_price_enterprise_annual',
      // secret fields — only overwrite when a real value is sent (not masked placeholder)
      'stripe_secret_key', 'stripe_webhook_secret',
      'google_client_id', 'google_client_secret',
      'github_client_id', 'github_client_secret',
    ];
    for (const k of plainKeys) {
      if (body[k] !== undefined && !isMaskedSecret(body[k])) {
        const value = String(body[k] || '').trim();
        const stripeError = validateStripeSetting(k, value);
        if (stripeError) return json(res, { error: stripeError }, 400);
        current[k] = value;
      }
    }
    if (body.smtp_secure !== undefined) current.smtp_secure = body.smtp_secure === true || body.smtp_secure === 'true';
    await saveSettings(current);
    await invalidateSettingsCache();
    _mailerTransport = null;
    _stripeInstance = null; // force rebuild with new keys
    return json(res, { ok: true });
  }

  // ── Static pages ───────────────────────────────────────────────────────────
  if (req.method === 'POST' && url.pathname === '/api/admin/stripe/test') {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    const stripe = getStripe();
    const reason = stripeUnavailableReason();
    if (!stripe) return json(res, { ok: false, error: reason || 'Stripe is not configured.' }, 503);
    try {
      const account = await stripe.accounts.retrieve();
      return json(res, {
        ok: true,
        accountId: account.id,
        mode: _stripeKey.startsWith('sk_test_') ? 'test' : 'live',
        chargesEnabled: !!account.charges_enabled,
        payoutsEnabled: !!account.payouts_enabled,
      });
    } catch (err) {
      return json(res, { ok: false, error: err.message }, 502);
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/resend-verification') {
    const user = await getSessionUser(req);
    if (!user) return json(res, { error: 'Not authenticated' }, 401);
    if (user.email_verified === 1 || user.email_verified === true) return json(res, { ok: true, alreadyVerified: true });
    if (!checkRateLimit(`verify:${user.id}`, 3, 3600000)) return json(res, { error: 'Too many verification emails. Try again later.' }, 429);

    const verifyToken = randomUUID().replace(/-/g, '');
    await updateUser(user.id, { verify_token: verifyToken, verify_expiry: Date.now() + 24 * 3600 * 1000 });
    const appUrl = publicAppUrl(req);
    sendEmail(user.email, 'Verify your CLONYFY email',
      renderEmail('verify-email', { SUBJECT: 'Verify your email', NAME: user.name, LINK: `${appUrl}/api/auth/verify-email?token=${verifyToken}` })
    ).catch(() => {});
    return json(res, { ok: true });
  }

  if (req.method === 'GET' && url.pathname === '/api/auth/verify-email') {
    const token = String(url.searchParams.get('token') || '').trim();
    const frontend = frontendPublicUrl(req);
    const redirectTo = (status) => {
      res.writeHead(302, { Location: `${frontend}/dashboard?verify=${encodeURIComponent(status)}` });
      res.end();
    };
    if (!token) return redirectTo('missing');
    const user = await getUserByVerifyToken(token, Date.now());
    if (!user) return redirectTo('expired');
    await updateUser(user.id, { email_verified: 1, verify_token: null, verify_expiry: null });
    audit(user.id, user.name, 'email_verified', null, ip);
    return redirectTo('success');
  }

  // ── Password reset ─────────────────────────────────────────────────────────
  if (req.method === 'POST' && url.pathname === '/api/auth/forgot-password') {
    if (!checkRateLimit(`forgot:${ip}`, 5, 3600000)) return json(res, { error: 'Too many requests' }, 429);
    const { email } = await readJsonBody(req);
    if (!email) return json(res, { ok: true });
    const normalizedEmail = String(email).toLowerCase().trim();
    // Silent rate limit per email — avoids user enumeration via timing
    if (!checkRateLimit(`forgot_email:${normalizedEmail}`, 3, 3600000)) return json(res, { ok: true });
    const user = await getUserByEmail(normalizedEmail);
    if (user) {
      const resetToken = randomUUID().replace(/-/g, '');
      await updateUser(user.id, { reset_token: resetToken, reset_expiry: Date.now() + 3600 * 1000 });
      const s = getCachedSettings();
      const frontendBase = String(process.env.FRONTEND_URL || process.env.PUBLIC_APP_URL || s.app_url || `http://localhost:${PORT}`).replace(/\/$/, '');
      sendEmail(user.email, 'Reset your CLONYFY password',
        renderEmail('reset-password', { SUBJECT: 'Reset your password', NAME: user.name, LINK: `${frontendBase}/reset-password?token=${resetToken}` })
      ).catch(() => {});
    }
    return json(res, { ok: true });
  }

  if (req.method === 'POST' && url.pathname === '/api/auth/reset-password') {
    const { token, password } = await readJsonBody(req);
    if (!token || !password || password.length < 8) return json(res, { error: 'Token and new password (min 8 chars) required' }, 400);
    const user = await getUserByResetToken(token, Date.now());
    if (!user) return json(res, { error: 'Reset link is invalid or expired' }, 400);
    const { hash: newHash, salt: newSalt } = await hashPw(password);
    await updateUser(user.id, { hash: newHash, salt: newSalt, reset_token: null, reset_expiry: null });
    // A reset means the old password may be known: sign out every device and pending login.
    await deleteUserSessions(user.id).catch(() => {});
    _invalidateUserSessions(user.id);
    for (const [id, c] of loginChallenges) if (c.userId === user.id) loginChallenges.delete(id);
    audit(user.id, user.name, 'password_reset', null, ip);
    return json(res, { ok: true });
  }

  // ── Announcements (public, last 3) ─────────────────────────────────────────
  if (req.method === 'GET' && url.pathname === '/api/announcements') {
    const all = await getAllAnnouncements();
    return json(res, all.slice(0, 3).map(a => ({ id: a.id, title: a.title, body: a.body, createdAt: a.created_at })));
  }

  // ── User dashboard & billing ───────────────────────────────────────────────
  if (req.method === 'GET' && url.pathname === '/api/user/dashboard') {
    const user = await getSessionUser(req);
    if (!user) return json(res, { error: 'Not authenticated' }, 401);
    if (user.blocked) return await blockedUserResponse(res, user);
    const userClones = await getClonesByUser(user.id);
    const usage = await getUserUsageSummary(user);
    const totalPages = userClones.reduce((s, c) => s + (c.pages || 0), 0);
    const totalAssets = userClones.reduce((s, c) => s + (c.assets || 0), 0);
    return json(res, {
      user: userPublic(user),
      impersonatedBy: user._impersonatedBy || null,
      usage: {
        ...usage,
        totalClones: userClones.length,
        totalPages,
        totalAssets,
        limitThisMonth: usage.limits.clonesPerMonth,
      },
      recentClones: userClones.slice(0, 10).map(c => ({ id: c.id, url: c.url, status: c.status, pages: c.pages, startedAt: c.started_at })),
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/user/billing') {
    const user = await getSessionUser(req);
    if (!user) return json(res, { error: 'Not authenticated' }, 401);
    if (user.blocked) return await blockedUserResponse(res, user);
    // Whop 'pending' rows only mark a checkout that was opened; hide the ones never paid.
    const payments = (await getPaymentsByUser(user.id))
      .filter((p) => !(p.method === 'whop' && (p.status === 'pending' || p.status === 'abandoned')));
    return json(res, { payments });
  }

  if (req.method === 'PUT' && url.pathname === '/api/user/profile') {
    const user = await getSessionUser(req);
    if (!user) return json(res, { error: 'Not authenticated' }, 401);
    if (user.blocked) return await blockedUserResponse(res, user);
    const { name, password } = await readJsonBody(req);
    const fields = {};
    if (name !== undefined) {
      const trimmed = String(name).trim();
      if (!trimmed) return json(res, { error: 'Name is required' }, 400);
      fields.name = trimmed;
    }
    if (password) {
      if (password.length < 8) return json(res, { error: 'Password must be at least 8 characters' }, 400);
      const { hash: pwHash, salt: pwSalt } = await hashPw(password);
      fields.hash = pwHash;
      fields.salt = pwSalt;
    }
    await updateUser(user.id, fields);
    return json(res, { ok: true });
  }

  if (req.method === 'POST' && url.pathname === '/api/user/cancel-subscription') {
    const user = await getSessionUser(req);
    if (!user) return json(res, { error: 'Not authenticated' }, 401);
    if (!isPaidPlan(user.plan)) return json(res, { error: 'No active subscription to cancel' }, 400);
    if (user.whop_membership_id) {
      try {
        await cancelWhopMembership(user.whop_membership_id, 'at_period_end');
      } catch (err) {
        // Key without membership:cancel (or any Whop error): let the customer cancel on
        // Whop's own page; membership.cancel_at_period_end_changed then syncs it back here.
        let manageUrl = whopManageUrl(null);
        try { manageUrl = whopManageUrl(await retrieveWhopMembership(user.whop_membership_id)); } catch {}
        audit(user.id, user.name, 'cancel_subscription_redirect', `whop error: ${err.message}`, ip);
        return json(res, { ok: false, redirectUrl: manageUrl });
      }
    } else if (user.stripe_subscription_id) {
      const stripe = getStripe();
      if (!stripe) return json(res, { error: stripeUnavailableReason() || 'Stripe is not configured. Contact support.' }, 503);
      try {
        await stripe.subscriptions.update(user.stripe_subscription_id, { cancel_at_period_end: true });
      } catch (err) {
        return json(res, { error: `Stripe cancellation failed: ${err.message}` }, 502);
      }
    }
    if (!user.cancel_at_period_end) {
      void trackServerEvent('churn', {
        user, ip, insertId: `${user.id}-c-${Date.now()}`,
        props: { plan: normalizePlan(user.plan), interval: user.billing_interval || null, source: 'app' },
      });
    }
    await updateUser(user.id, { cancel_at_period_end: 1 });
    audit(user.id, user.name, 'cancel_subscription', user.plan, ip);
    return json(res, { ok: true });
  }

  // DELETE /api/user/account — GDPR account deletion
  if (req.method === 'DELETE' && url.pathname === '/api/user/account') {
    const user = await getSessionUser(req);
    if (!user) return json(res, { error: 'Not authenticated' }, 401);
    const { password } = await readJsonBody(req);
    if (!password) return json(res, { error: 'Password confirmation required' }, 400);
    const ok = await verifyPw(password, user);
    if (!ok) return json(res, { error: 'Wrong password' }, 401);
    const token = user._sessionToken;
    audit(user.id, user.name, 'account_deleted', `email=${user.email}`, ip);
    await deleteUserSessions(user.id);
    await purgeUserClones(user.id);
    await deleteUser(user.id);
    return json(res, { ok: true });
  }

  // GET /api/user/export — GDPR data export
  if (req.method === 'GET' && url.pathname === '/api/user/export') {
    const user = await getSessionUser(req);
    if (!user) return json(res, { error: 'Not authenticated' }, 401);
    if (user.blocked) return await blockedUserResponse(res, user);
    const clones = await getClonesByUser(user.id);
    const payments = await getPaymentsByUser(user.id);
    const exportData = {
      exportedAt: new Date().toISOString(),
      user: {
        id: user.id, name: user.name, email: user.email,
        plan: normalizePlan(user.plan), rawPlan: user.plan, createdAt: user.created_at,
        emailVerified: user.email_verified === 1,
      },
      clones: clones.map(c => ({ id: c.id, url: c.url, status: c.status, pages: c.pages, startedAt: c.started_at, completedAt: c.completed_at })),
      payments: payments.map(p => ({ id: p.id, plan: p.plan, amount: p.amount, currency: p.currency, method: p.method, interval: p.interval, status: p.status, txId: p.tx_id, submittedAt: p.submitted_at, processedAt: p.processed_at })),
    };
    audit(user.id, user.name, 'data_export', null, ip);
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Disposition': `attachment; filename="clonyfy-data-${user.id}.json"`,
    });
    res.end(JSON.stringify(exportData, null, 2));
    return;
  }

  // ── Promo codes ────────────────────────────────────────────────────────────
  if (req.method === 'POST' && url.pathname === '/api/payments/validate-promo') {
    const { code, plan } = await readJsonBody(req);
    if (!code) return json(res, { error: 'Code required' }, 400);
    const found = await getPromoCode(String(code).toUpperCase().trim());
    if (!found ||
        (found.valid_until && new Date(found.valid_until) <= new Date()) ||
        (found.max_uses && found.used_count >= found.max_uses) ||
        (found.plans && found.plans !== '[]' && plan && !safeJsonParse(found.plans).includes(plan))) {
      return json(res, { error: 'Invalid or expired promo code' }, 404);
    }
    return json(res, { valid: true, code: found.code, discountPercent: found.discount_percent || 0, description: found.description || '' });
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/promo-codes') {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    const promoCodes = await getAllPromoCodes();
    return json(res, promoCodes.map(c => ({ ...c, plans: safeJsonParse(c.plans || '[]') })));
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/promo-codes') {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    const body = await readJsonBody(req);
    const code = String(body.code || '').toUpperCase().trim().replace(/[^A-Z0-9_-]/g, '');
    if (!code || code.length < 3) return json(res, { error: 'Code must be at least 3 characters' }, 400);
    const discountPercent = Math.min(100, Math.max(0, parseInt(body.discountPercent, 10) || 0));
    if (await getPromoCode(code)) return json(res, { error: 'Code already exists' }, 409);
    await insertPromoCode({
      code, discountPercent,
      description: String(body.description || '').trim().slice(0, 200),
      maxUses: body.maxUses ? parseInt(body.maxUses, 10) : null,
      plans: JSON.stringify(Array.isArray(body.plans) ? [...new Set(body.plans.map(normalizePlan).filter(isPaidPlan))] : []),
      validUntil: body.validUntil || null,
      createdAt: new Date().toISOString(),
    });
    return json(res, { ok: true, code });
  }

  if (req.method === 'DELETE' && url.pathname.startsWith('/api/admin/promo-codes/')) {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    await deletePromoCode(decodeURIComponent(url.pathname.slice('/api/admin/promo-codes/'.length)));
    return json(res, { ok: true });
  }

  // ── Error log ──────────────────────────────────────────────────────────────
  if (req.method === 'GET' && url.pathname === '/api/admin/errors') {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    const search = (url.searchParams.get('search') || '').toLowerCase();
    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10));
    const pageSize = 50;
    let errors = await getAllErrors();
    if (search) errors = errors.filter(e => e.url.toLowerCase().includes(search) || (e.user_name || '').toLowerCase().includes(search) || (e.error_summary || '').toLowerCase().includes(search));
    const total = errors.length;
    const items = errors.slice((page - 1) * pageSize, page * pageSize).map(e => ({
      id: e.id, userId: e.user_id, userName: e.user_name, url: e.url,
      errorSummary: e.error_summary, logs: JSON.parse(e.logs || '[]'),
      startedAt: e.started_at, failedAt: e.failed_at,
    }));
    return json(res, { items, total, page, pageSize });
  }

  if (req.method === 'DELETE' && url.pathname.startsWith('/api/admin/errors/') && url.pathname !== '/api/admin/errors/') {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    await deleteError(url.pathname.slice('/api/admin/errors/'.length));
    return json(res, { ok: true });
  }

  if (req.method === 'DELETE' && url.pathname === '/api/admin/errors') {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    await clearErrors();
    return json(res, { ok: true });
  }

  // ── Google OAuth ──────────────────────────────────────────────────────────────

  if (req.method === 'GET' && url.pathname === '/api/auth/google') {
    const s = getGoogleOAuthSettings();
    if (!s.google_client_id) {
      res.writeHead(302, { Location: `${frontendPublicUrl(req)}/login?oauth_error=not_configured&provider=google` });
      res.end();
      return;
    }
    const state = randomUUID().replace(/-/g, '');
    _oauthStates.set(state, { exp: Date.now() + 10 * 60 * 1000, affiliate: cleanWhopAffiliateCode(url.searchParams.get('a')) }); // 10 min
    const apiUrl = apiPublicUrl(req);
    const redirectUri = `${apiUrl}/api/auth/google/callback`;
    const params = new URLSearchParams({
      client_id: s.google_client_id,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      access_type: 'online',
      prompt: 'select_account',
    });
    res.writeHead(302, { Location: `https://accounts.google.com/o/oauth2/v2/auth?${params}` });
    res.end();
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/auth/google/callback') {
    const s = getGoogleOAuthSettings();
    const apiUrl = apiPublicUrl(req);
    const frontend = frontendPublicUrl(req);
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const errParam = url.searchParams.get('error');
    if (errParam || !code || !state) { res.writeHead(302, { Location: `${frontend}/login?oauth_error=cancelled&provider=google` }); res.end(); return; }
    const oauthState = _oauthStates.get(state);
    if (!oauthState || Date.now() > oauthState.exp) { res.writeHead(302, { Location: `${frontend}/login?oauth_error=invalid_state&provider=google` }); res.end(); return; }
    _oauthStates.delete(state);
    try {
      const redirectUri = `${apiUrl}/api/auth/google/callback`;
      // Exchange code for tokens
      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ code, client_id: s.google_client_id, client_secret: s.google_client_secret || '', redirect_uri: redirectUri, grant_type: 'authorization_code' }),
      });
      if (!tokenRes.ok) throw new Error('token exchange failed');
      const { access_token } = await tokenRes.json();

      // Get user info
      const userInfoRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${access_token}` },
      });
      if (!userInfoRes.ok) throw new Error('userinfo failed');
      const gUser = await userInfoRes.json();
      const googleId = gUser.sub;
      const googleEmail = (gUser.email || '').toLowerCase().trim();
      const googleName = gUser.name || googleEmail.split('@')[0];
      if (!googleEmail || gUser.email_verified !== true) {
        res.writeHead(302, { Location: `${frontend}/login?oauth_error=email_unverified&provider=google` });
        res.end();
        return;
      }

      // Find or create user
      let dbUser = await getUserByGoogleId(googleId);
      if (!dbUser && googleEmail) dbUser = await getUserByEmail(googleEmail);
      if (dbUser) {
        // Link google_id if not already linked
        if (!dbUser.google_id) await updateUser(dbUser.id, { google_id: googleId, email_verified: 1 });
      } else {
        // New user via Google
        const newId = randomUUID();
        await insertOAuthUser({ id: newId, name: googleName, email: googleEmail, googleId, createdAt: new Date().toISOString() });
        dbUser = await getUserById(newId);
        audit(newId, googleName, 'register_google', null, ip);
        void trackServerEvent('signup_completed', { user: dbUser, ip, insertId: `${newId}-signup`, props: { method: 'google' } });
        mixpanelProfile(dbUser);
      }

      await rememberSignupAffiliate(dbUser, oauthState.affiliate);

      if (dbUser.blocked) {
        const reason = encodeURIComponent(await userBlockedReason(dbUser));
        res.writeHead(302, { Location: `${frontend}/login?oauth_error=blocked&provider=google&ban_reason=${reason}` });
        res.end();
        return;
      }

      const sessionToken = randomUUID();
      await insertSession({ token: sessionToken, userId: dbUser.id, createdAt: new Date().toISOString(), expiresAt: Date.now() + 30*24*60*60*1000, impersonatedBy: null });
      audit(dbUser.id, dbUser.name, 'login_google', null, ip);

      res.writeHead(302, { Location: `${frontend}/dashboard?oauth_token=${sessionToken}` });
      res.end();
    } catch (err) {
      console.error('[Google OAuth]', err.message);
      res.writeHead(302, { Location: `${frontend}/login?oauth_error=server_error&provider=google` });
      res.end();
    }
    return;
  }

  // ── GitHub OAuth ──────────────────────────────────────────────────────────────

  if (req.method === 'GET' && url.pathname === '/api/auth/github') {
    const s = getGithubOAuthSettings();
    if (!s.github_client_id) {
      res.writeHead(302, { Location: `${frontendPublicUrl(req)}/login?oauth_error=not_configured&provider=github` });
      res.end();
      return;
    }
    const state = randomUUID().replace(/-/g, '');
    _oauthStates.set(state, { exp: Date.now() + 10 * 60 * 1000, affiliate: cleanWhopAffiliateCode(url.searchParams.get('a')) });
    const apiUrl = apiPublicUrl(req);
    const redirectUri = `${apiUrl}/api/auth/github/callback`;
    const params = new URLSearchParams({
      client_id: s.github_client_id,
      redirect_uri: redirectUri,
      scope: 'read:user user:email',
      state,
      allow_signup: 'true',
    });
    res.writeHead(302, { Location: `https://github.com/login/oauth/authorize?${params}` });
    res.end();
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/auth/github/callback') {
    const s = getGithubOAuthSettings();
    const apiUrl = apiPublicUrl(req);
    const frontend = frontendPublicUrl(req);
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const errParam = url.searchParams.get('error');
    if (errParam || !code || !state) {
      res.writeHead(302, { Location: `${frontend}/login?oauth_error=cancelled&provider=github` });
      res.end();
      return;
    }
    const oauthState = _oauthStates.get(state);
    if (!oauthState || Date.now() > oauthState.exp) {
      res.writeHead(302, { Location: `${frontend}/login?oauth_error=invalid_state&provider=github` });
      res.end();
      return;
    }
    _oauthStates.delete(state);
    try {
      const redirectUri = `${apiUrl}/api/auth/github/callback`;
      const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'Clonyfy',
        },
        body: JSON.stringify({
          client_id: s.github_client_id,
          client_secret: s.github_client_secret || '',
          code,
          redirect_uri: redirectUri,
        }),
      });
      if (!tokenRes.ok) throw new Error('token exchange failed');
      const tokenBody = await tokenRes.json();
      if (tokenBody.error || !tokenBody.access_token) {
        throw new Error(tokenBody.error_description || tokenBody.error || 'no access_token');
      }
      const accessToken = tokenBody.access_token;

      const userRes = await fetch('https://api.github.com/user', {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'Clonyfy',
        },
      });
      if (!userRes.ok) throw new Error('userinfo failed');
      const ghUser = await userRes.json();
      const githubId = String(ghUser.id || '');
      if (!githubId) throw new Error('missing github id');

      let githubEmail = String(ghUser.email || '').toLowerCase().trim();
      let emailVerified = !!githubEmail;
      if (!githubEmail) {
        const emailsRes = await fetch('https://api.github.com/user/emails', {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'Clonyfy',
          },
        });
        if (emailsRes.ok) {
          const emails = await emailsRes.json();
          const list = Array.isArray(emails) ? emails : [];
          const primary = list.find((e) => e?.primary && e?.verified && e?.email)
            || list.find((e) => e?.verified && e?.email)
            || list.find((e) => e?.email);
          if (primary?.email) {
            githubEmail = String(primary.email).toLowerCase().trim();
            emailVerified = !!primary.verified;
          }
        }
      }
      if (!githubEmail) {
        res.writeHead(302, { Location: `${frontend}/login?oauth_error=email_missing&provider=github` });
        res.end();
        return;
      }
      if (!emailVerified) {
        res.writeHead(302, { Location: `${frontend}/login?oauth_error=email_unverified&provider=github` });
        res.end();
        return;
      }

      const githubName = ghUser.name || ghUser.login || githubEmail.split('@')[0];

      let dbUser = await getUserByGithubId(githubId);
      if (!dbUser && githubEmail) dbUser = await getUserByEmail(githubEmail);
      if (dbUser) {
        const patch = { email_verified: 1 };
        if (!dbUser.github_id) patch.github_id = githubId;
        await updateUser(dbUser.id, patch);
      } else {
        const newId = randomUUID();
        await insertOAuthUser({
          id: newId,
          name: githubName,
          email: githubEmail,
          githubId,
          createdAt: new Date().toISOString(),
        });
        dbUser = await getUserById(newId);
        audit(newId, githubName, 'register_github', null, ip);
        void trackServerEvent('signup_completed', { user: dbUser, ip, insertId: `${newId}-signup`, props: { method: 'github' } });
        mixpanelProfile(dbUser);
      }

      await rememberSignupAffiliate(dbUser, oauthState.affiliate);

      if (dbUser.blocked) {
        const reason = encodeURIComponent(await userBlockedReason(dbUser));
        res.writeHead(302, { Location: `${frontend}/login?oauth_error=blocked&provider=github&ban_reason=${reason}` });
        res.end();
        return;
      }

      const sessionToken = randomUUID();
      await insertSession({
        token: sessionToken,
        userId: dbUser.id,
        createdAt: new Date().toISOString(),
        expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
        impersonatedBy: null,
      });
      audit(dbUser.id, dbUser.name, 'login_github', null, ip);

      res.writeHead(302, { Location: `${frontend}/dashboard?oauth_token=${sessionToken}` });
      res.end();
    } catch (err) {
      console.error('[GitHub OAuth]', err.message);
      res.writeHead(302, { Location: `${frontend}/login?oauth_error=server_error&provider=github` });
      res.end();
    }
    return;
  }

  // ── Stripe ────────────────────────────────────────────────────────────────────

  // POST /api/payments/stripe/checkout — create a Stripe Checkout session
  // ── Whop payments ──────────────────────────────────────────────────────────
  // POST /api/payments/whop/checkout — hosted Whop checkout for a paid plan
  // GET/PUT /api/affiliate — the signed-in user's own Whop affiliate link.
  if (url.pathname === '/api/affiliate' && (req.method === 'GET' || req.method === 'PUT')) {
    const user = await getSessionUser(req);
    if (!user) return json(res, { error: 'Not authenticated' }, 401);
    const view = (u) => {
      const username = u.whop_username || '';
      return {
        username,
        link: username ? `${publicAppUrl(req)}/?a=${encodeURIComponent(username)}` : '',
        commission: String(process.env.WHOP_AFFILIATE_COMMISSION || '').trim(),
        whopUrl: 'https://whop.com',
      };
    };
    if (req.method === 'GET') return json(res, view(user));
    if (!checkRateLimit(`affiliate_save:${user.id}`, 10, 600000)) return json(res, { error: 'Too many attempts. Try again in a few minutes.' }, 429);
    const body = await readJsonBody(req).catch(() => ({}));
    const raw = String(body.username || '').trim();
    if (!raw) {
      await updateUser(user.id, { whop_username: null });
      _invalidateUserSessions(user.id);
      return json(res, view({ ...user, whop_username: '' }));
    }
    const wanted = cleanWhopAffiliateCode(raw.replace(/^https?:\/\/(www\.)?whop\.com\/(@)?/i, '').replace(/\/.*$/, ''));
    if (!wanted) return json(res, { error: 'Enter your Whop username (letters, numbers, dots, dashes or underscores).' }, 400);
    let whopUser;
    try {
      whopUser = await lookupWhopUser(wanted);
    } catch (err) {
      return json(res, { error: `Could not reach Whop to check that username: ${err.message}` }, 502);
    }
    if (!whopUser) return json(res, { error: `No Whop account is called "${wanted}". Check the username on your Whop profile.`, code: 'whop_user_not_found' }, 400);
    await updateUser(user.id, { whop_username: whopUser.username });
    _invalidateUserSessions(user.id);
    audit(user.id, user.name, 'affiliate_username_set', whopUser.username, ip);
    return json(res, { ...view({ ...user, whop_username: whopUser.username }), whopName: whopUser.name });
  }

  /** In-app page to return to after paying (no open redirects): /start… or /dashboard… only. */
  const postPaymentUrl = (appUrl, rawReturnPath, fallbackPath) => {
    const rp = String(rawReturnPath || '');
    const safe = rp.length <= 400 && /^\/(start|dashboard)(\/[\w\-/]*)?(\?[\w.%=&\-/]*)?$/.test(rp);
    if (!safe) return `${appUrl}${fallbackPath}`;
    return `${appUrl}${rp}${rp.includes('?') ? '&' : '?'}whop=success`;
  };

  if (req.method === 'POST' && url.pathname === '/api/payments/whop/checkout') {
    const user = await getSessionUser(req);
    if (!user) return json(res, { error: 'Sign in first.' }, 401);
    // Each call creates a checkout on Whop; cap it so a loop can't flood the Whop account.
    if (!checkRateLimit(`whop_checkout:${user.id}`, 20, 600000)) return json(res, { error: 'Too many checkout attempts. Wait a few minutes and try again.' }, 429);
    const body = await readJsonBody(req).catch(() => ({}));
    const plan = normalizePlan(body.plan);
    if (!isPaidPlan(plan)) return json(res, { error: 'Invalid plan.' }, 400);
    const downsell = body.offer === 'downsell';
    const bi = downsell || body.interval === 'annual' || body.interval === 'yearly' ? 'annual' : 'monthly';
    // +15 clones paid together with the plan (one payment). Pro is unlimited: never bundled.
    const withAddon = !!body.addon && !downsell && plan !== 'unlimited';
    if (downsell) {
      if (plan !== 'growth') return json(res, { error: 'This offer is for the Growth plan.' }, 400);
      if (!whopDownsellPromoCode()) return json(res, { error: 'This offer isn’t available right now.', code: 'downsell_unavailable' }, 503);
      const pastPayments = await getPaymentsByUser(user.id).catch(() => []);
      if (pastPayments.some((p) => p.status === 'confirmed' && /downsell/i.test(String(p.note || '')))) {
        return json(res, { error: 'This offer has already been used on your account.', code: 'downsell_used' }, 409);
      }
    }
    if (withAddon && !whopAddonBundlePlanId(plan, bi)) {
      return json(res, { error: 'The clone add-on isn’t available right now. Remove it to continue.', code: 'addon_unavailable' }, 503);
    }
    if (isPaidPlan(user.plan)) {
      const current = normalizePlan(user.plan);
      if (plan === current) return json(res, { error: `You already have the ${getPlanLabel(current)} plan.`, code: 'already_on_plan' }, 409);
      if (planRank(plan) < planRank(current)) {
        return json(res, { error: `You're on ${getPlanLabel(current)}. You can only upgrade to a higher plan.`, code: 'downgrade_not_allowed' }, 409);
      }
    }
    const reason = whopUnavailableReason(plan, bi);
    if (reason) return json(res, { error: reason }, 503);
    const appUrl = publicAppUrl(req);
    // Whop affiliate attribution: a fresh `?a=` from the browser wins (last click),
    // otherwise the one saved at sign-up while it's inside Whop's 30-day window.
    const linkedCode = cleanWhopAffiliateCode(body.affiliate);
    const savedFresh = user.whop_affiliate_code
      && Date.now() - Date.parse(user.whop_affiliate_at || 0) < WHOP_AFFILIATE_WINDOW_MS;
    let affiliateCode = linkedCode || (savedFresh ? cleanWhopAffiliateCode(user.whop_affiliate_code) : '');
    // Affiliates don't earn commission on their own purchases.
    if (affiliateCode && affiliateCode.toLowerCase() === String(user.whop_username || '').toLowerCase()) affiliateCode = '';
    let checkout;
    try {
      checkout = await createWhopCheckout({
        planId: withAddon ? whopAddonBundlePlanId(plan, bi) : whopPlanId(plan, bi),
        metadata: {
          userId: user.id, plan, interval: bi, email: user.email,
          ...(withAddon ? { addon: 'clones15' } : {}), ...(downsell ? { offer: 'downsell' } : {}),
        },
        redirectUrl: postPaymentUrl(appUrl, body.returnPath, '/dashboard/billing?whop=success'),
        affiliateCode,
      });
    } catch (err) {
      return json(res, { error: `Whop checkout failed: ${err.message}` }, 502);
    }
    // Remember a link code only once Whop has accepted it as a real affiliate.
    if (linkedCode && checkout.affiliateCode === linkedCode && linkedCode !== user.whop_affiliate_code) {
      await updateUser(user.id, { whop_affiliate_code: linkedCode, whop_affiliate_at: new Date().toISOString() }).catch(() => {});
      _invalidateUserSessions(user.id);
    }
    // Pending row keyed by the checkout id: the webhook uses it to find who paid.
    await insertPayment({
      id: randomUUID(), userId: user.id, userName: user.name, userEmail: user.email,
      plan,
      amount: (downsell ? DOWNSELL_FIRST_YEAR : PLAN_PRICES[plan]?.[bi] || 0) + (withAddon ? ADDON_PRICE : 0),
      currency: 'USD', method: 'whop', txId: checkout.id,
      note: downsell ? 'Downsell checkout started (Growth, 50% first year)'
        : withAddon ? `Whop checkout started + add-on (+${ADDON_CLONE_CREDITS} clones)` : 'Whop checkout started',
      promoCode: downsell ? whopDownsellPromoCode() : null, discountPercent: downsell ? 50 : 0,
      interval: bi, status: 'pending', submittedAt: new Date().toISOString(),
    }).catch((err) => console.error('[whop checkout] pending payment insert failed:', err.message));
    audit(user.id, user.name, 'whop_checkout_created', `plan=${plan} interval=${bi}${withAddon ? ' addon=clones15' : ''}${downsell ? ' offer=downsell' : ''} checkout=${checkout.id}${checkout.affiliateCode ? ` affiliate=${checkout.affiliateCode}` : ''}`, ip);
    const promoUrl = downsell ? `${checkout.url}${checkout.url.includes('?') ? '&' : '?'}promoCode=${encodeURIComponent(whopDownsellPromoCode())}` : checkout.url;
    return json(res, { url: promoUrl, checkoutId: checkout.id, ...(downsell ? { promoCode: whopDownsellPromoCode() } : {}) });
  }

  // POST /api/payments/whop/addon — one-time "Extra Website Clones" add-on (+15 for $20).
  if (req.method === 'POST' && url.pathname === '/api/payments/whop/addon') {
    const user = await getSessionUser(req);
    if (!user) return json(res, { error: 'Sign in first.' }, 401);
    if (!checkRateLimit(`whop_checkout:${user.id}`, 20, 600000)) return json(res, { error: 'Too many checkout attempts. Wait a few minutes and try again.' }, 429);
    const planId = whopAddonPlanId();
    const reason = whopUnavailableReason();
    if (reason) return json(res, { error: reason }, 503);
    if (!planId) return json(res, { error: 'The clone add-on isn’t available right now.', code: 'addon_unavailable' }, 503);
    // Pro is unlimited: extra clones would be money for nothing.
    if (normalizePlan(user.plan) === 'unlimited') {
      return json(res, { error: 'Your Pro plan already includes unlimited website clones.', code: 'addon_not_needed' }, 400);
    }
    const body = await readJsonBody(req).catch(() => ({}));
    const appUrl = publicAppUrl(req);
    const linkedCode = cleanWhopAffiliateCode(body.affiliate);
    const savedFresh = user.whop_affiliate_code
      && Date.now() - Date.parse(user.whop_affiliate_at || 0) < WHOP_AFFILIATE_WINDOW_MS;
    let affiliateCode = linkedCode || (savedFresh ? cleanWhopAffiliateCode(user.whop_affiliate_code) : '');
    if (affiliateCode && affiliateCode.toLowerCase() === String(user.whop_username || '').toLowerCase()) affiliateCode = '';
    let checkout;
    try {
      checkout = await createWhopCheckout({
        planId,
        metadata: { userId: user.id, kind: 'addon_clones15', email: user.email },
        redirectUrl: `${appUrl}/dashboard?addon=success`,
        affiliateCode,
      });
    } catch (err) {
      return json(res, { error: `Whop checkout failed: ${err.message}` }, 502);
    }
    await insertPayment({
      id: randomUUID(), userId: user.id, userName: user.name, userEmail: user.email,
      plan: normalizePlan(user.plan), amount: 20, currency: 'USD', method: 'whop',
      txId: checkout.id, note: `Add-on checkout started (+${ADDON_CLONE_CREDITS} clones)`, promoCode: null, discountPercent: 0,
      interval: 'one_time', status: 'pending', submittedAt: new Date().toISOString(),
    }).catch((err) => console.error('[whop addon] pending payment insert failed:', err.message));
    audit(user.id, user.name, 'whop_addon_checkout_created', `checkout=${checkout.id}`, ip);
    return json(res, { url: checkout.url, checkoutId: checkout.id });
  }

  // POST /api/payments/whop/downsell — exit-intent offer: Growth, first year 50% off.
  if (req.method === 'POST' && url.pathname === '/api/payments/whop/downsell') {
    const user = await getSessionUser(req);
    if (!user) return json(res, { error: 'Sign in first.' }, 401);
    if (!checkRateLimit(`whop_checkout:${user.id}`, 20, 600000)) return json(res, { error: 'Too many checkout attempts. Wait a few minutes and try again.' }, 429);
    const planId = whopDownsellPlanId();
    const reason = whopUnavailableReason();
    if (reason) return json(res, { error: reason }, 503);
    if (!planId) return json(res, { error: 'This offer isn’t available right now.', code: 'downsell_unavailable' }, 503);
    // The downsell grants Growth — pointless for someone already on Growth or Pro.
    if (isPaidPlan(user.plan) && planRank(user.plan) >= planRank('growth')) {
      return json(res, { error: `You're already on ${getPlanLabel(normalizePlan(user.plan))}.`, code: 'already_on_plan' }, 409);
    }
    // One exit offer per account: a second first-year discount is never sold.
    const pastPayments = await getPaymentsByUser(user.id).catch(() => []);
    if (pastPayments.some((p) => p.status === 'confirmed' && /downsell/i.test(String(p.note || '')))) {
      return json(res, { error: 'This offer has already been used on your account.', code: 'downsell_used' }, 409);
    }
    const body = await readJsonBody(req).catch(() => ({}));
    const appUrl = publicAppUrl(req);
    const linkedCode = cleanWhopAffiliateCode(body.affiliate);
    const savedFresh = user.whop_affiliate_code
      && Date.now() - Date.parse(user.whop_affiliate_at || 0) < WHOP_AFFILIATE_WINDOW_MS;
    let affiliateCode = linkedCode || (savedFresh ? cleanWhopAffiliateCode(user.whop_affiliate_code) : '');
    if (affiliateCode && affiliateCode.toLowerCase() === String(user.whop_username || '').toLowerCase()) affiliateCode = '';
    let checkout;
    try {
      checkout = await createWhopCheckout({
        planId,
        metadata: { userId: user.id, plan: 'growth', interval: 'annual', offer: 'downsell', email: user.email },
        redirectUrl: postPaymentUrl(appUrl, body.returnPath, '/dashboard/billing?whop=success'),
        affiliateCode,
      });
    } catch (err) {
      return json(res, { error: `Whop checkout failed: ${err.message}` }, 502);
    }
    await insertPayment({
      id: randomUUID(), userId: user.id, userName: user.name, userEmail: user.email,
      plan: 'growth', amount: DOWNSELL_FIRST_YEAR, currency: 'USD', method: 'whop',
      txId: checkout.id, note: 'Downsell checkout started (Growth, 50% first year)', promoCode: null, discountPercent: 50,
      interval: 'annual', status: 'pending', submittedAt: new Date().toISOString(),
    }).catch((err) => console.error('[whop downsell] pending payment insert failed:', err.message));
    audit(user.id, user.name, 'whop_downsell_checkout_created', `checkout=${checkout.id}`, ip);
    return json(res, { url: checkout.url, checkoutId: checkout.id });
  }

  // POST /api/payments/whop/sync — activate right after returning from checkout,
  // without waiting for the webhook (which still arrives and is idempotent).
  if (req.method === 'POST' && url.pathname === '/api/payments/whop/sync') {
    const user = await getSessionUser(req);
    if (!user) return json(res, { error: 'Not authenticated' }, 401);
    if (whopUnavailableReason()) return json(res, { error: whopUnavailableReason() }, 503);
    try {
      const pending = (await getPaymentsByUser(user.id))
        .filter((p) => p.method === 'whop' && (p.status === 'pending' || p.status === 'abandoned') && String(p.tx_id || '').startsWith('ch_'));
      if (!pending.length) return json(res, { ok: true, user: userPublic(user) });
      // Same gate as the webhook: only a settled Whop payment for this checkout counts.
      const payments = await listRecentWhopPayments();
      for (const p of pending) {
        const paid = payments.find((x) => x.checkout_configuration_id === p.tx_id && x.status === 'paid' && x.substatus === 'succeeded');
        if (paid) {
          await handleWhopEvent({ type: 'payment.succeeded', data: await retrieveWhopPayment(paid.id) });
          break;
        }
      }
      return json(res, { ok: true, user: userPublic(await getUserById(user.id)) });
    } catch (err) {
      return json(res, { error: `Whop sync failed: ${err.message}` }, 502);
    }
  }

  // POST /api/payments/whop/portal — Whop's own page for card/plan/cancel management
  if (req.method === 'POST' && url.pathname === '/api/payments/whop/portal') {
    const user = await getSessionUser(req);
    if (!user) return json(res, { error: 'Not authenticated' }, 401);
    if (!user.whop_membership_id) return json(res, { error: 'No Whop subscription found' }, 400);
    try {
      return json(res, { url: whopManageUrl(await retrieveWhopMembership(user.whop_membership_id)) });
    } catch {
      return json(res, { url: whopManageUrl(null) });
    }
  }

  // POST /api/whop/webhook — Whop events (Standard Webhooks signature, raw body)
  if (req.method === 'POST' && url.pathname === '/api/whop/webhook') {
    const rawBody = await readRawBody(req);
    let verified;
    try {
      verified = verifyWhopWebhook(rawBody, req.headers);
    } catch (err) {
      const status = /not configured/.test(err.message) ? 503 : 400;
      try { await insertError({ id: randomUUID(), userId: null, userName: 'whop-webhook', url: '/api/whop/webhook', errorSummary: 'Webhook rejected: ' + err.message, logs: '[]', startedAt: new Date().toISOString(), failedAt: new Date().toISOString() }); await pruneErrors(); } catch {}
      res.writeHead(status); res.end(err.message); return;
    }
    const { id: deliveryId, event } = verified;
    if (!(await claimWebhookEvent('whop', deliveryId))) { res.writeHead(200); res.end('duplicate'); return; }
    try {
      await handleWhopEvent(event);
    } catch (err) {
      console.error('[Whop webhook handler]', err.message);
      await releaseWebhookEvent('whop', deliveryId).catch(() => {});
      try { await insertError({ id: randomUUID(), userId: null, userName: 'whop-webhook', url: '/api/whop/webhook', errorSummary: `Webhook handler error (${event?.type}): ` + err.message, logs: '[]', startedAt: new Date().toISOString(), failedAt: new Date().toISOString() }); await pruneErrors(); } catch {}
      // 500 so Whop retries; an acked event is never resent.
      res.writeHead(500); res.end('handler error'); return;
    }
    res.writeHead(200); res.end('ok'); return;
  }

  if (req.method === 'POST' && url.pathname === '/api/payments/stripe/checkout') {
    const user = await getSessionUser(req);
    if (!user) return json(res, { error: 'Sign in first.' }, 401);
    const stripe = getStripe();
    if (!stripe) return json(res, { error: stripeUnavailableReason() || 'Stripe is not configured. Contact support.' }, 503);
    const checkoutBody = await readJsonBody(req);
    const plan = normalizePlan(checkoutBody.plan);
    const { interval, promoCode } = checkoutBody;
    if (!isPaidPlan(plan)) return json(res, { error: 'Invalid plan.' }, 400);
    const bi = interval === 'annual' ? 'annual' : 'monthly';
    let priceId = '';
    try {
      priceId = await ensureStripePrice(stripe, plan, bi);
    } catch (err) {
      return json(res, { error: `Stripe price setup failed: ${err.message}` }, 502);
    }
    const appUrl = publicAppUrl(req);

    let session;
    try {
      // Ensure Stripe customer exists
      let customerId = user.stripe_customer_id;
      if (!customerId) {
        const customer = await stripe.customers.create({ email: user.email, name: user.name, metadata: { userId: user.id } });
        customerId = customer.id;
        await updateUser(user.id, { stripe_customer_id: customerId });
      }

      // Validate promo code via Stripe if provided
      let discounts = undefined;
      if (promoCode) {
        try {
          const codes = await stripe.promotionCodes.list({ code: promoCode, active: true, limit: 1 });
          if (codes.data.length > 0) discounts = [{ promotion_code: codes.data[0].id }];
        } catch {}
      }

      session = await stripe.checkout.sessions.create({
        customer: customerId,
        client_reference_id: user.id,
        mode: 'subscription',
        line_items: [{ price: priceId, quantity: 1 }],
        allow_promotion_codes: !discounts,
        ...(discounts ? { discounts } : {}),
        metadata: { userId: user.id, plan, interval: bi },
        subscription_data: { metadata: { userId: user.id, plan, interval: bi } },
        success_url: `${appUrl}/dashboard?stripe=success&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${appUrl}/dashboard?stripe=cancelled`,
      });
    } catch (err) {
      return json(res, { error: `Stripe checkout failed: ${err.message}` }, 502);
    }
    audit(user.id, user.name, 'stripe_checkout_created', `plan=${plan} interval=${bi}`, ip);
    return json(res, { url: session.url });
  }

  // POST /api/payments/stripe/sync — immediately unlock paid access after Checkout
  if (req.method === 'POST' && url.pathname === '/api/payments/stripe/sync') {
    const user = await getSessionUser(req);
    if (!user) return json(res, { error: 'Not authenticated' }, 401);
    const stripe = getStripe();
    if (!stripe) return json(res, { error: stripeUnavailableReason() || 'Stripe not configured' }, 503);
    const { sessionId } = await readJsonBody(req).catch(() => ({}));
    try {
      let sub = null;
      let customerId = user.stripe_customer_id || '';
      if (sessionId) {
        const session = await stripe.checkout.sessions.retrieve(String(sessionId));
        if (session.client_reference_id !== user.id && session.metadata?.userId !== user.id) {
          return json(res, { error: 'Checkout session does not belong to this account.' }, 403);
        }
        if (session.customer && session.customer !== user.stripe_customer_id) {
          customerId = session.customer;
          await updateUser(user.id, { stripe_customer_id: customerId });
        }
        if (session.subscription) sub = await stripe.subscriptions.retrieve(session.subscription);
      }
      if (!sub && customerId) {
        const subs = await stripe.subscriptions.list({ customer: customerId, status: 'active', limit: 5 });
        sub = subs.data.find(s => s.metadata?.userId === user.id) || subs.data[0] || null;
      }
      if (!sub || !['active', 'trialing'].includes(sub.status)) {
        return json(res, { error: 'No active Stripe subscription found yet. Please wait a moment and refresh.' }, 404);
      }
      const plan = stripeSubscriptionPlan(sub, user.plan);
      if (!isPaidPlan(plan)) return json(res, { error: 'Could not identify the paid plan for this subscription.' }, 409);
      const periodEnd = stripePeriodEnd(sub);
      const renewsAt = periodEnd ? new Date(periodEnd * 1000) : null;
      const interval = sub.metadata?.interval || user.billing_interval || 'monthly';
      await activatePaidPlanForUser(user.id, {
        plan,
        interval,
        renewsAt,
        stripeSubscriptionId: sub.id,
        cancelAtPeriodEnd: sub.cancel_at_period_end ? 1 : 0,
      });
      audit(user.id, user.name, 'stripe_subscription_synced', `plan=${plan} subscription=${sub.id}`, ip);
      return json(res, { ok: true, user: userPublic(await getUserById(user.id)) });
    } catch (err) {
      return json(res, { error: `Stripe sync failed: ${err.message}` }, 502);
    }
  }

  // POST /api/payments/stripe/portal — billing portal for self-service
  if (req.method === 'POST' && url.pathname === '/api/payments/stripe/portal') {
    const user = await getSessionUser(req);
    if (!user) return json(res, { error: 'Not authenticated' }, 401);
    const stripe = getStripe();
    if (!stripe) return json(res, { error: stripeUnavailableReason() || 'Stripe not configured' }, 503);
    if (!user.stripe_customer_id) return json(res, { error: 'No Stripe subscription found' }, 400);
    const appUrl = publicAppUrl(req);
    try {
      const portal = await stripe.billingPortal.sessions.create({
        customer: user.stripe_customer_id,
        return_url: `${appUrl}/dashboard`,
      });
      return json(res, { url: portal.url });
    } catch (err) {
      return json(res, { error: `Stripe portal failed: ${err.message}` }, 502);
    }
  }

  // POST /api/stripe/webhook — Stripe event handler (requires raw body)
  if (req.method === 'POST' && url.pathname === '/api/stripe/webhook') {
    const stripe = getStripe();
    if (!stripe) { res.writeHead(503); res.end(stripeUnavailableReason() || 'Stripe not configured'); return; }
    const rawBody = await readRawBody(req);
    const sig = req.headers['stripe-signature'] || '';
    const s = getStripeSettings();
    if (!s.stripe_webhook_secret) { res.writeHead(503); res.end('Stripe webhook secret not configured'); return; }
    let event;
    try {
      event = stripe.webhooks.constructEvent(rawBody, sig, s.stripe_webhook_secret || '');
    } catch (err) {
      console.error('[Stripe webhook] signature verification failed:', err.message);
      try { await insertError({ id: randomUUID(), userId: null, userName: 'stripe-webhook', url: '/api/stripe/webhook', errorSummary: 'Signature verification failed: ' + err.message, logs: '[]', startedAt: new Date().toISOString(), failedAt: new Date().toISOString() }); await pruneErrors(); } catch {}
      res.writeHead(400); res.end('Invalid signature');
      return;
    }

    const appUrl = publicAppUrl(req);

    try {
      if (event.type === 'checkout.session.completed') {
        const session = event.data.object;
        if (session.payment_status === 'paid' && session.subscription) {
          const sub = await stripe.subscriptions.retrieve(session.subscription);
          const userId = sub.metadata?.userId || session.metadata?.userId;
          const plan = normalizePlan(sub.metadata?.plan || session.metadata?.plan);
          const bi = sub.metadata?.interval || session.metadata?.interval || 'monthly';
          if (userId && plan) {
            const periodEnd = stripePeriodEnd(sub);
            const renewsAt = periodEnd ? new Date(periodEnd * 1000) : new Date(Date.now() + (bi === 'annual' ? 365 : 31) * 24 * 60 * 60 * 1000);
            await activatePaidPlanForUser(userId, { plan, interval: bi, renewsAt, stripeSubscriptionId: sub.id, cancelAtPeriodEnd: sub.cancel_at_period_end ? 1 : 0 });
            const u = await getUserById(userId);
            if (u) {
              await insertPayment({ id: randomUUID(), userId, userName: u.name, userEmail: u.email, plan, amount: (session.amount_total || 0) / 100, currency: (session.currency || 'usd').toUpperCase(), method: 'stripe', txId: session.payment_intent || session.id, note: '', promoCode: null, discountPercent: 0, interval: bi, status: 'confirmed', submittedAt: new Date().toISOString() });
              sendEmail(u.email, `Payment confirmed — ${plan} plan activated`,
                renderEmail('payment-confirmed', { SUBJECT: `${getPlanLabel(plan)} plan activated`, NAME: u.name, PLAN: getPlanLabel(plan), AMOUNT: String((session.amount_total || 0) / 100), INTERVAL: bi, RENEWS_AT: renewsAt.toLocaleDateString() })
              ).catch(() => {});
              audit(userId, u.name, 'stripe_payment_confirmed', `plan=${plan} amount=${(session.amount_total||0)/100}`, null);
            }
          }
        }
      }

      if (event.type === 'customer.subscription.updated') {
        const sub = event.data.object;
        const customerUser = sub.customer ? await getUserByStripeCustomerId(sub.customer) : null;
        const userId = sub.metadata?.userId || customerUser?.id;
        if (userId && sub.status === 'active') {
          const plan = stripeSubscriptionPlan(sub, customerUser?.plan);
          const bi = sub.metadata?.interval || customerUser?.billing_interval || 'monthly';
          const periodEnd = stripePeriodEnd(sub);
          const renewsAt = periodEnd ? new Date(periodEnd * 1000) : null;
          if (isPaidPlan(plan)) await activatePaidPlanForUser(userId, { plan, interval: bi, renewsAt, stripeSubscriptionId: sub.id, cancelAtPeriodEnd: sub.cancel_at_period_end ? 1 : 0 });
        }
      }

      if (event.type === 'invoice.payment_succeeded') {
        const inv = event.data.object;
        const customerId = inv.customer;
        const u = customerId ? await getUserByStripeCustomerId(customerId) : null;
        const subscriptionId = inv.subscription || inv.parent?.subscription_details?.subscription || null;
        if (u && subscriptionId) {
          const sub = await stripe.subscriptions.retrieve(subscriptionId);
          const plan = stripeSubscriptionPlan(sub, u.plan);
          const bi = sub.metadata?.interval || u.billing_interval || 'monthly';
          const periodEnd = stripePeriodEnd(sub);
          const renewsAt = periodEnd ? new Date(periodEnd * 1000) : null;
          await activatePaidPlanForUser(u.id, { plan, interval: bi, renewsAt, stripeSubscriptionId: sub.id, cancelAtPeriodEnd: sub.cancel_at_period_end ? 1 : 0 });
        }
      }

      if (event.type === 'customer.subscription.deleted') {
        const sub = event.data.object;
        const customerUser = sub.customer ? await getUserByStripeCustomerId(sub.customer) : null;
        const userId = sub.metadata?.userId || customerUser?.id;
        if (userId) {
          await updateUser(userId, { plan: 'free', plan_renews_at: null, stripe_subscription_id: null, cancel_at_period_end: 0, renewal_reminder_sent: 0, usage_alert_sent: 0 });
          _invalidateUserSessions(userId);
          const u = await getUserById(userId);
          if (u) {
            sendEmail(u.email, 'Your account has been downgraded to Free',
              renderEmail('downgraded', { SUBJECT: 'Account downgraded to Free', NAME: u.name })
            ).catch(() => {});
            audit(userId, u.name, 'stripe_subscription_deleted', null, null);
          }
        }
      }

      if (event.type === 'invoice.upcoming') {
        const inv = event.data.object;
        const customerId = inv.customer;
        const u = customerId ? await getUserByStripeCustomerId(customerId) : null;
        if (u && isPaidPlan(u.plan) && !u.renewal_reminder_sent) {
          const renewsAt = inv.period_end ? new Date(inv.period_end * 1000) : null;
          await updateUser(u.id, { renewal_reminder_sent: 1 });
          sendEmail(u.email, `Your CLONYFY ${getPlanLabel(u.plan)} plan renews soon`,
            renderEmail('renewal-reminder', {
              SUBJECT: `Your ${getPlanLabel(u.plan)} plan renews soon`,
              NAME: u.name, PLAN: getPlanLabel(u.plan),
              EXPIRED_AT: renewsAt ? renewsAt.toLocaleDateString() : 'soon',
            })
          ).catch(() => {});
          audit(u.id, u.name, 'stripe_renewal_reminder', `invoice=${inv.id}`, null);
        }
      }

      if (event.type === 'invoice.payment_failed') {
        const inv = event.data.object;
        const customerId = inv.customer;
        const u = customerId ? await getUserByStripeCustomerId(customerId) : null;
        if (u) {
          // Record failed payment so it appears in billing history
          await insertPayment({
            id: randomUUID(), userId: u.id, userName: u.name, userEmail: u.email,
            plan: normalizePlan(u.plan), amount: (inv.amount_due || 0) / 100,
            currency: (inv.currency || 'usd').toUpperCase(),
            method: 'stripe', txId: inv.payment_intent || inv.id,
            note: 'Payment failed', promoCode: null, discountPercent: 0,
            interval: u.billing_interval || 'monthly', status: 'failed',
            submittedAt: new Date().toISOString(),
          }).catch(() => {});
          let portalUrl = appUrl + '/dashboard';
          try {
            const portal = await stripe.billingPortal.sessions.create({ customer: customerId, return_url: appUrl + '/dashboard' });
            portalUrl = portal.url;
          } catch {}
          sendEmail(u.email, 'Payment failed — action required',
            renderEmail('payment-failed', { SUBJECT: 'Payment failed', NAME: u.name, PLAN: getPlanLabel(u.plan), PORTAL_URL: portalUrl })
          ).catch(() => {});
          audit(u.id, u.name, 'stripe_payment_failed', `invoice=${inv.id}`, null);
        }
      }
    } catch (err) {
      console.error('[Stripe webhook handler]', err.message);
      try { await insertError({ id: randomUUID(), userId: null, userName: 'stripe-webhook', url: '/api/stripe/webhook', errorSummary: 'Webhook handler error: ' + err.message, logs: '[]', startedAt: new Date().toISOString(), failedAt: new Date().toISOString() }); await pruneErrors(); } catch {}
      // 500 so Stripe RETRIES the event. Returning 200 here meant a transient
      // DB failure during checkout.session.completed left a paying customer
      // without their plan, permanently — Stripe never resends acked events.
      res.writeHead(500); res.end('handler error');
      return;
    }

    res.writeHead(200); res.end('ok');
    return;
  }

  // robots.txt
  if (req.method === 'GET' && url.pathname === '/robots.txt') {
    const host = publicAppUrl(req);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`User-agent: *\nDisallow: /api/\nDisallow: /admin\nDisallow: /dashboard\nDisallow: /share/\nSitemap: ${host}/sitemap.xml\n`);
    return;
  }

  // sitemap.xml
  if (req.method === 'GET' && url.pathname === '/sitemap.xml') {
    const host = publicAppUrl(req);
    const now = new Date().toISOString().split('T')[0];
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    const urls = [
      { loc: `${host}/`,           changefreq: 'weekly',  priority: '1.0' },
      { loc: `${host}/fr`,         changefreq: 'weekly',  priority: '0.8' },
      { loc: `${host}/register`,   changefreq: 'monthly', priority: '0.6' },
      { loc: `${host}/affiliates`, changefreq: 'monthly', priority: '0.5' },
      { loc: `${host}/login`,      changefreq: 'monthly', priority: '0.4' },
      { loc: `${host}/privacy`,    changefreq: 'monthly', priority: '0.3' },
      { loc: `${host}/terms`,      changefreq: 'monthly', priority: '0.3' },
    ];
    const urlset = urls.map(u => `<url><loc>${u.loc}</loc><lastmod>${now}</lastmod><changefreq>${u.changefreq}</changefreq><priority>${u.priority}</priority></url>`).join('');
    res.end(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urlset}</urlset>`);
    return;
  }

  // ── Deploy to Netlify ────────────────────────────────────────────────────────
  if (req.method === 'POST' && url.pathname === '/api/deploy/netlify') {
    const deployUser = await getSessionUser(req);
    if (!deployUser) return json(res, { error: 'Not authenticated' }, 401);
    if (!isPaidPlan(deployUser.plan)) return json(res, { error: 'Deploy requires a paid plan. Upgrade to deploy your clones.' }, 403);
    let body; try { body = await readJsonBody(req); } catch { return json(res, { error: 'Bad request' }, 400); }
    const { outDir: rawOutDir, netlifyToken } = body;
    if (!netlifyToken) return json(res, { error: 'Netlify personal access token is required' }, 400);
    const outDir = resolveCloneOutDir(rawOutDir);
    if (!outDir) return json(res, { error: 'Invalid output folder' }, 400);
    if (!await canUseCloneOutput(deployUser, outDir)) return json(res, { error: 'Not found' }, 404);

    const deployTmp = join(OUTPUT_DIR, `__deploy_${randomUUID().slice(0,8)}`);
    const zipPath = deployTmp + '.zip';
    let materialized = null;
    try {
      materialized = await materializeCloneOutput(outDir);
      injectMixpanelIntoClone(materialized.dir, (await getSetting(mixpanelSettingKey(deployUser.id)))?.value || '');
      mkdirSync(deployTmp, { recursive: true });
      const routeMapPath = join(materialized.dir, 'route-map.json');
      const capturedPagesDir = join(materialized.dir, 'captured-pages');
      const assetsDir = join(materialized.dir, 'public', '_assets');

      if (existsSync(routeMapPath) && existsSync(capturedPagesDir)) {
        const routeMap = JSON.parse(readFileSync(routeMapPath, 'utf8'));
        for (const [route, filename] of Object.entries(routeMap)) {
          let cleanFilename;
          try { cleanFilename = normalizeCloneRelPath(join('captured-pages', String(filename)), ['captured-pages']).slice('captured-pages/'.length); }
          catch { continue; }
          const srcPath = join(capturedPagesDir, cleanFilename);
          if (!existsSync(srcPath)) continue;
          const destPath = join(deployTmp, routeToStaticPath(route));
          if (!isInsideDir(deployTmp, destPath)) continue;
          mkdirSync(dirname(destPath), { recursive: true });
          copyFileSync(srcPath, destPath);
        }
      } else if (existsSync(capturedPagesDir)) {
        for (const f of readdirSync(capturedPagesDir)) {
          if (f.endsWith('.html')) copyFileSync(join(capturedPagesDir, f), join(deployTmp, f));
        }
      }

      if (existsSync(assetsDir)) {
        const destAssets = join(deployTmp, '_assets');
        mkdirSync(destAssets, { recursive: true });
        for (const f of readdirSync(assetsDir)) copyFileSync(join(assetsDir, f), join(destAssets, f));
      }

      // Use the same cross-platform pure-JS zipper as /api/download-zip so the
      // deploy artifact is a real PKZIP on every host.
      await createCrossPlatformZip(deployTmp, zipPath);

      const zipData = readFileSync(zipPath);

      const siteResp = await netlifyAPIRequest('POST', '/api/v1/sites', netlifyToken, JSON.stringify({}), 'application/json');
      if (siteResp.status >= 400) return json(res, { error: siteResp.body.message || `Netlify: ${siteResp.status}` }, 502);
      const siteId = siteResp.body.id;
      const subdomain = siteResp.body.subdomain;

      const deployResp = await netlifyAPIRequest('POST', `/api/v1/sites/${siteId}/deploys`, netlifyToken, zipData, 'application/zip');
      if (deployResp.status >= 400) return json(res, { error: deployResp.body.message || `Deploy failed: ${deployResp.status}` }, 502);

      const siteUrl = deployResp.body.deploy_ssl_url || deployResp.body.url || `https://${subdomain}.netlify.app`;
      return json(res, { ok: true, url: siteUrl, siteId });
    } catch(err) {
      return json(res, { error: err.message }, 500);
    } finally {
      if (materialized) materialized.cleanup();
      try { rmSync(deployTmp, { recursive: true, force: true }); } catch {}
      try { rmSync(zipPath); } catch {}
    }
  }

  // ── Support contact ────────────────────────────────────────────────────────
  if (req.method === 'POST' && url.pathname === '/api/support/contact') {
    if (!checkRateLimit(`support:${ip}`, 3, 3600000)) return json(res, { error: 'Too many requests. Try again later.' }, 429);
    const body = await readJsonBody(req);
    const cleanName = String(body.name || '').trim().slice(0, 80);
    const cleanLastName = String(body.lastName || body.lastname || '').trim().slice(0, 80);
    const cleanPhone = String(body.phone || '').trim().slice(0, 60);
    const cleanEmail = String(body.email || body.mail || '').trim().slice(0, 120);
    const cleanMessage = String(body.message || '').trim().slice(0, 2000);
    if (!cleanName || !cleanLastName || !cleanPhone || !cleanEmail || !cleanMessage) {
      return json(res, { error: 'Name, lastname, phone, mail, and message are required.' }, 400);
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) return json(res, { error: 'Invalid email.' }, 400);

    await insertContactSubmission({
      id: randomUUID(),
      name: cleanName,
      lastName: cleanLastName,
      phone: cleanPhone,
      email: cleanEmail,
      message: cleanMessage,
      ip,
      userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
      createdAt: new Date().toISOString(),
    });

    const s = getCachedSettings();
    const supportEmail = s.support_email || s.smtp_from || '';
    if (supportEmail) {
      const fullName = `${cleanName} ${cleanLastName}`.trim();
      const subject = `Contact form: ${fullName}`;
      const body = renderEmail('support-contact', {
        SUBJECT: subject,
        FROM_NAME: fullName,
        FROM_EMAIL: cleanEmail,
        MESSAGE: `Phone: ${htmlEsc(cleanPhone)}<br><br>${htmlEsc(cleanMessage).replace(/\n/g, '<br>')}`,
      });
      sendEmail(supportEmail, subject, body).catch(() => {});
    }
    audit(null, `${cleanName} ${cleanLastName}`.trim(), 'support_contact', `email=${cleanEmail}`, ip);
    return json(res, { ok: true });
  }

  // admin security check
  if (req.method === 'GET' && url.pathname === '/api/admin/security') {
    if (!isAdmin(req)) return json(res, { error: 'Unauthorized' }, 401);
    return json(res, {
      adminPasswordSet: !!ADMIN_PASSWORD,
      smtpConfigured: !!getMailSettings().smtp_host,
      stripeConfigured: !!(getStripeSettings().stripe_secret_key),
      stripeError: stripeUnavailableReason(),
      appUrlConfigured: !!(getCachedSettings().app_url),
    });
  }

  // Preview-asset fallback: when a cloned page references an absolute path
  // (e.g. /figma/abc.svg, /assets/img/foo.png, /video.mp4, /api/foo.php)
  // that we didn't capture, transparently redirect to the original site so
  // the preview still shows the asset. Uses Referer to find which clone is
  // being viewed. Handles GET, HEAD, and POST (cloned JS often POSTs to APIs).
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'POST') {
    try {
      const refOutDir = await previewOutDirFromReferer(req);
      if (refOutDir) {
        // Quiet telemetry beacons the cloned site fires (Cloudflare RUM,
        // analytics) — return 204 so the console isn't flooded with 404s.
        if (/^\/(cdn-cgi\/|__cf|gtm|gtag|gtag-rum|googletagmanager|hotjar|segment\.io|amplitude|mixpanel|fathom|plausible|posthog)/i.test(url.pathname)) {
          res.writeHead(204);
          res.end();
          return;
        }
        const manifestData = await readCloneFile(refOutDir, 'manifest.json').catch(() => null);
        if (manifestData) {
          const manifest = safeJsonParse(manifestData.toString('utf8'), null);
          const targetOrigin = String(manifest?.targetOrigin || '').replace(/\/$/, '');
          if (targetOrigin && /^https?:\/\//.test(targetOrigin)) {
            const redirectTo = targetOrigin + url.pathname + (url.search || '');
            // 307/308 preserve method+body (302 may downgrade POST→GET).
            const status = (req.method === 'POST') ? 307 : 302;
            res.writeHead(status, { Location: redirectTo, 'Cache-Control': 'public, max-age=300' });
            res.end();
            return;
          }
        }
      }
    } catch {}
  }

  return json(res, { error: 'Not found' }, 404);
}

let _initialized = false;
async function ensureInit() {
  if (_initialized) return;
  _initialized = true;

  try {
    await ensureLocalSchema();
    await ensureAnalyticsSchema(getLocalPool()).catch((err) => console.error('[analytics] schema:', err.message));
    await loadAdminSecurity(getLocalPool()).catch((err) => console.error('[admin] security state:', err.message));
    const users = await getAllUsers();
    console.log(`[DB] Local PostgreSQL connected (${users.length} users).`);
  } catch (dbErr) {
    console.error(`[FATAL] Local PostgreSQL is unreachable: ${dbErr?.message || dbErr}`);
    throw dbErr;
  }

  await initSettings();
  runDunning().catch(() => {});
  setInterval(runDunning, 3600000);
}

async function handler(req, res) {
  try {
    await ensureInit();
    return await handleRequest(req, res);
  } catch (err) {
    // Client-input errors thrown by body readers should be 4xx, not 500 —
    // a malformed JSON body or oversized payload is the caller's fault and
    // shouldn't look like a server outage in logs or to the UI.
    const msg = err?.message || '';
    if (!res.headersSent && msg === 'bad json') return json(res, { error: 'Invalid JSON in request body' }, 400);
    if (!res.headersSent && (msg === 'request too large' || msg === 'too large')) return json(res, { error: 'Request body too large' }, 413);
    console.error('[REQUEST ERROR]', msg || err, err?.stack || '');
    if (!res.headersSent) {
      return json(res, { error: 'Internal server error' }, 500);
    }
    try { res.end(); } catch {}
  }
}

process.on('warning', (w) => {
  if (w?.name === 'MaxListenersExceededWarning') return;
  console.warn(`[process] ${w?.name || 'Warning'}: ${w?.message || w}`);
});

ensureInit().then(() => {
  // On Vercel the platform invokes `export default handler` — do not bind a port.
  if (IS_VERCEL) {
    console.log(`[clonyfy] Vercel serverless ready (hosted=${IS_HOSTED} lowMemory=${IS_LOW_MEMORY} concurrency=${CLONE_CONCURRENCY} deadlineMs=${CLONE_DEADLINE_MS} output=${OUTPUT_DIR})`);
    return;
  }
  // Bind all interfaces so Render/proxy health checks can reach the process.
  createServer(handler).listen(PORT, '0.0.0.0', () => {
    const publicUrl = DEFAULT_APP_URL || `http://localhost:${PORT}`;
    console.log(`\nCLONYFY API listening on 0.0.0.0:${PORT}`);
    console.log(`Public URL: ${publicUrl}`);
    console.log(`Frontend CORS: ${process.env.FRONTEND_URL || process.env.PUBLIC_APP_URL || '(not set)'}`);
    console.log(
      `Hosted=${IS_HOSTED} serverless=${IS_SERVERLESS} lowMemory=${IS_LOW_MEMORY} cloneConcurrency=${CLONE_CONCURRENCY} deadlineMs=${CLONE_DEADLINE_MS}\n`,
    );
    // Same origin for the app and the API, and no separate preview host: every preview
    // then runs WITHOUT the cloned site's JavaScript (carousels, menus, animations,
    // WebGL backgrounds stay frozen and buttons say "not cloned yet").
    try {
      const apiOrigin = new URL(publicUrl).origin;
      const appOrigin = frontendAppOrigin();
      if (!previewOriginUrl() && appOrigin && appOrigin === apiOrigin) {
        console.warn(
          '[WARN] PREVIEW_ORIGIN is not set and the app shares its origin with the API, so clone previews '
          + "run without the original site's JavaScript. Point a subdomain (e.g. preview.clonyfy.com) at this "
          + 'server and set PREVIEW_ORIGIN=https://preview.clonyfy.com (see nginx/default.conf).',
        );
      }
    } catch {}
  });
});

export default handler;
