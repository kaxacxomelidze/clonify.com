import PQueue from 'p-queue';
import { CLONYFY_USER_AGENT } from './userAgent.js';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { extname, join } from 'path';
import mime from 'mime-types';
import { capturePage, extractCssUrls } from './capture.js';
import { logger } from './logger.js';
import { safeFetch } from './ssrfGuard.js';
import { normalizePageUrl, trailingSlashVariant } from './pageUrls.js';
import {
  dominantLocalePrefix,
  isLocaleOnlyPath,
  isLocalePrefixedPath,
  pathSegments,
  shouldSkipLocaleVariant,
  startLocalePrefix,
} from './localePaths.js';
import {
  IS_FAST_CLONE,
  IS_SERVERLESS,
  resetServerlessAssetBudget,
  reserveServerlessAssetBytes,
  SERVERLESS_ASSET_BUDGET_BYTES,
} from './serverlessBudget.js';
import type { ArtifactWrittenEvent, AssetEntry, ClonerOptions, PageRecord } from './types.js';
import { isThinSpaShell } from './captureQuality.js';
import { BotProtectionError, noteBotProtection, noteRefusal } from './botProtection.js';
import { AliasHostRegistry } from './siteAliases.js';
import { findGeoPinCookies, type PinCookie } from './geoPin.js';

export { isLocaleOnlyPath, isLocalePrefixedPath, shouldSkipLocaleVariant } from './localePaths.js';
export { isFastCloneProfile, isServerlessRuntime } from './serverlessBudget.js';
export {
  isThinSpaShell,
  pathnamesMatch,
  pathnameOfUrl,
  shouldReplaceCapturedHtml,
  normalizePathname,
} from './captureQuality.js';

type ChromiumLauncher = typeof import('playwright-core').chromium;

const NON_PAGE_EXTS = new Set([
  '.7z','.aac','.avi','.avif','.bin','.bmp','.css','.csv','.doc','.docx',
  '.eot','.exe','.gif','.gz','.ico','.jpeg','.jpg','.js','.json','.map',
  '.mjs','.mov','.mp3','.mp4','.ogg','.ogv','.otf','.pdf','.png','.ppt',
  '.pptx','.rar','.rss','.svg','.tar','.tgz','.ttf','.txt','.wav','.webm',
  '.webp','.woff','.woff2','.xls','.xlsx','.xml','.zip',
  '.atom','.ics','.vcf','.dmg','.apk','.epub',
]);
const NAV_DELAY_MS = IS_FAST_CLONE ? 50 : 250;
/** Entry pages tried (in order) when the start URL itself can't be captured. */
const FALLBACK_LANDING_PATHS = ['/home', '/index', '/en', '/en-us', '/main', '/welcome', '/product', '/features', '/about', '/pricing'];
/**
 * When the start page is behind bot protection, only these stand-ins for the home page
 * are tried (lovable.dev: "/" is blocked, "/home" is not → cloned on the server, as before).
 * If none of them open either (zillow.com), the site is cloned with the Clonyfy Helper —
 * never by quietly substituting an unrelated page (pricing, a mortgage form…).
 */
const PROTECTED_HOME_FALLBACK_PATHS = ['/home', '/index', '/en', '/en-us', '/main', '/welcome'];
const PAGE_CAPTURE_TIMEOUT = IS_FAST_CLONE ? 60_000 : 150_000;
/** Scale Max / full-site: give non-home pages more time before static salvage. */
const FULL_SITE_PAGE_CAPTURE_TIMEOUT = Math.max(
  PAGE_CAPTURE_TIMEOUT,
  parseInt(process.env.CLONYFY_FULL_SITE_PAGE_TIMEOUT_MS || '210000', 10) || 210_000,
);
// Server-side fetches identify as Clonyfy; the capture browser keeps its own user agent.
const USER_AGENT = CLONYFY_USER_AGENT;
const STATIC_ASSET_LIMIT = IS_FAST_CLONE ? 260 : 400;
const STATIC_ASSET_TIMEOUT = IS_FAST_CLONE ? 10_000 : 10_000;
const STATIC_PAGE_TIMEOUT = IS_FAST_CLONE ? 15_000 : 15_000;
const STATIC_ASSET_MAX_BYTES = (IS_FAST_CLONE ? 8 : 50) * 1024 * 1024;
const STATIC_ASSET_CONCURRENCY = IS_FAST_CLONE ? 6 : 12;
const STATIC_PAGE_ASSET_TIMEOUT = IS_FAST_CLONE ? 18_000 : 60_000;
export function shouldUseStaticFirstServerless(
  env: NodeJS.ProcessEnv = process.env,
  serverless = IS_SERVERLESS,
): boolean {
  if (!serverless) return false;
  if (env.CLONYFY_BROWSER_FIRST === '1') return false;
  // Browser-first by default for better SPA support. Crawler auto-falls-back to
  // static if Chromium fails to launch. Force static via CLONYFY_STATIC_FIRST=1.
  return env.CLONYFY_STATIC_FIRST === '1';
}

const STATIC_FIRST_SERVERLESS = shouldUseStaticFirstServerless();

export function shouldUseBundledChromium(
  playwrightPath: string,
  platform: NodeJS.Platform = process.platform,
  serverless = IS_SERVERLESS,
): boolean {
  return serverless || (platform === 'linux' && !existsSync(playwrightPath));
}

export function systemBrowserChannel(
  playwrightPath: string,
  platform: NodeJS.Platform = process.platform,
  serverless = IS_SERVERLESS,
): 'msedge' | 'chrome' | undefined {
  if (serverless || existsSync(playwrightPath)) return undefined;
  if (platform === 'win32') return 'msedge';
  if (platform === 'darwin') return 'chrome';
  return undefined;
}

export async function getChromiumLaunchOptions(chromium: ChromiumLauncher) {
  const playwrightPath = IS_SERVERLESS ? '' : chromium.executablePath();
  const useBundledChromium = shouldUseBundledChromium(playwrightPath);
  const channel = systemBrowserChannel(playwrightPath);
  let sparticuzChromium: typeof import('@sparticuz/chromium').default | null = null;
  let executablePath: string | undefined;
  if (useBundledChromium) {
    try {
      sparticuzChromium = (await import('@sparticuz/chromium')).default;
      executablePath = await sparticuzChromium.executablePath();
    } catch (err) {
      logger.warn(`  [BROWSER] Bundled Chromium unavailable: ${(err as Error).message}`);
      executablePath = undefined;
    }
  }

  if (useBundledChromium) {
    logger.debug(`  [BROWSER] Using bundled Chromium: ${executablePath}`);
  } else if (channel) {
    logger.debug(`  [BROWSER] Playwright Chromium missing; using system ${channel}`);
  }

  return {
    executablePath,
    channel,
    args: [
      ...(sparticuzChromium ? sparticuzChromium.args : []),
      '--no-sandbox',
      '--disable-setuid-sandbox',
    ],
  };
}

function hashUrl(url: string): string {
  return createHash('sha1').update(url).digest('hex').slice(0, 16);
}

export const SITEMAP_SEED_CAP = IS_SERVERLESS ? 20 : 80;
/** Scale Max: seed far more sitemap URLs into the remaining page budget. */
export const FULL_SITE_SITEMAP_SEED_CAP = Math.max(
  SITEMAP_SEED_CAP,
  parseInt(process.env.CLONYFY_FULL_SITE_SITEMAP_CAP || (IS_SERVERLESS ? '40' : '2000'), 10)
    || (IS_SERVERLESS ? 40 : 2000),
);
export const START_URL_CAPTURE_TIMEOUT = IS_SERVERLESS
  ? (IS_FAST_CLONE ? 90_000 : 150_000)
  : 300_000;

/** Sitemap seed ceiling for this crawl (full-site raises the hard cap). */
export function sitemapSeedCap(fullSite = false, remainingBudget = Infinity): number {
  if (fullSite) {
    const base = FULL_SITE_SITEMAP_SEED_CAP;
    if (!Number.isFinite(remainingBudget)) return base;
    return Math.max(0, Math.min(base, Math.floor(remainingBudget)));
  }
  // Non-full-site: seed up to remaining page budget (priority still demotes /legal/*).
  if (!Number.isFinite(remainingBudget)) return SITEMAP_SEED_CAP;
  return Math.max(0, Math.floor(remainingBudget));
}

/** Whether a failed Playwright capture should fall back to static HTML. */
export function shouldStaticSalvageOnFailure(
  isStartUrl: boolean,
  fullSite = false,
  serverless = IS_SERVERLESS,
  fastClone = IS_FAST_CLONE,
): boolean {
  // Start URL + hosted/fast profiles always salvage. Full-site salvages every page
  // so Max mode does not silently drop timed-out inner routes.
  return isStartUrl || fullSite || serverless || fastClone;
}

const LOW_PRIORITY_PATH_RE = /^\/(legal|privacy|terms|cookie|gdpr|compliance|policy|policies|disclaimer|imprint|sitemap)(\/|$)/i;

export function isProbablyHtmlDocument(text: string, contentType?: string | null): boolean {
  if (contentType && /text\/html|application\/xhtml\+xml/i.test(contentType)) return true;
  const trimmed = text.trimStart().slice(0, 512).toLowerCase();
  return trimmed.startsWith('<!doctype html')
    || trimmed.startsWith('<html')
    || (trimmed.includes('<head') && trimmed.includes('<body'));
}

export function prioritizeSitemapUrls(
  urls: string[],
  startUrl: string,
  cap = SITEMAP_SEED_CAP,
  fullSite = false,
): string[] {
  const startNorm = normalizePageUrl(startUrl);
  const scored = new Map<string, number>();

  for (const raw of urls) {
    const clean = normalizePageUrl(raw, startUrl);
    if (!clean) continue;
    // Never seed locale market roots / translated trees for a default-language clone.
    // Max / full-site keeps every locale listed in the sitemap.
    if (shouldSkipLocaleVariant(clean, startUrl, fullSite)) continue;

    let score = 0;
    try {
      const path = new URL(clean).pathname || '/';
      const depth = path.split('/').filter(Boolean).length;
      score -= depth * 10;
      if (startNorm && clean === startNorm) score += 1_000;
      if (LOW_PRIORITY_PATH_RE.test(path)) score -= 500;
      if (!fullSite && (isLocaleOnlyPath(path) || isLocalePrefixedPath(path))) score -= 800;
      if (/\.(html?|php|aspx?)$/i.test(path)) score -= 5;
    } catch {
      // Keep neutral score for malformed URLs that still normalized.
    }

    scored.set(clean, Math.max(scored.get(clean) ?? -Infinity, score));
  }

  return [...scored.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, cap)
    .map(([url]) => url);
}

export async function fetchSitemap(origin: string): Promise<string[]> {
  const candidates = new Set([
    `${origin}/sitemap.xml`,
    `${origin}/sitemap_index.xml`,
    `${origin}/sitemap.txt`,
  ]);
  const found: string[] = [];
  const fetchedSitemaps = new Set<string>();

  try {
    const robots = await safeFetch(`${origin}/robots.txt`, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(IS_SERVERLESS ? 2_000 : 5_000),
    });
    if (robots.ok) {
      const text = await robots.text();
      for (const match of text.matchAll(/^sitemap:\s*(\S+)/gim)) {
        candidates.add(match[1].trim());
      }
    }
  } catch {
    // robots sitemap hints are optional.
  }

  async function parseSitemapText(url: string, text: string) {
    if (url.endsWith('.txt')) {
      text.split('\n')
        .map((line) => line.trim())
        .filter((line) => normalizePageUrl(line))
        .forEach((line) => found.push(line));
      return;
    }

    if (/<sitemapindex/i.test(text)) {
      const nestedUrls = [...text.matchAll(/<sitemap>\s*<loc>\s*(https?:\/\/[^<]+)\s*<\/loc>/gi)]
        .map((m) => m[1].trim());
      for (const nestedUrl of nestedUrls.slice(0, IS_SERVERLESS ? 20 : 80)) {
        if (fetchedSitemaps.has(nestedUrl)) continue;
        fetchedSitemaps.add(nestedUrl);
        try {
          const res = await safeFetch(nestedUrl, {
            headers: { 'User-Agent': USER_AGENT },
            signal: AbortSignal.timeout(IS_SERVERLESS ? 3_000 : 8_000),
          });
          if (!res.ok) continue;
          const nestedType = res.headers.get('content-type');
          const nestedText = await res.text();
          if (isProbablyHtmlDocument(nestedText, nestedType)) continue;
          await parseSitemapText(nestedUrl, nestedText);
        } catch {
          // Skip unreachable child sitemap.
        }
      }
      return;
    }

    const locs = [...text.matchAll(/<loc>\s*(https?:\/\/[^<]+)\s*<\/loc>/gi)]
      .map((m) => m[1].trim())
      .filter((loc) => normalizePageUrl(loc));
    found.push(...locs);
  }

  for (const url of candidates) {
    if (fetchedSitemaps.has(url)) continue;
    fetchedSitemaps.add(url);
    try {
      const res = await safeFetch(url, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(IS_SERVERLESS ? 3_000 : 8_000),
      });
      if (!res.ok) continue;
      const contentType = res.headers.get('content-type');
      const text = await res.text();
      if (isProbablyHtmlDocument(text, contentType)) {
        logger.debug(`  [SITEMAP] Ignoring HTML document at ${url}`);
        continue;
      }
      await parseSitemapText(url, text);
      if (found.length > 0) {
        logger.info(`  Found ${found.length} URLs in sitemap: ${url}`);
        break;
      }
    } catch {
      // No sitemap at this location.
    }
  }
  return [...new Set(found)];
}

export function routeForUrl(url: string): string {
  try {
    const pathname = new URL(url).pathname || '/';
    return pathname === '/index.html' ? '/' : pathname;
  } catch {
    return '/';
  }
}

function looksLikePageHref(value: string): boolean {
  const clean = value.trim();
  if (!clean || clean.startsWith('#')) return false;
  if (/^(https?:)?\/\//i.test(clean)) return true;
  if (clean.startsWith('/')) return true;
  if (/^[a-z0-9._~/-]+(?:[?#][^\s]*)?$/i.test(clean)) return true;
  return false;
}

function linkEnqueuePriority(url: string, fromNav = false, siteLocale: string | null = null): number {
  // Primary header/nav links must outrank sitemap filler and footer noise.
  let score = fromNav ? 200 : 10;
  try {
    const path = new URL(url).pathname || '/';
    // The site's own locale tree (e.g. /en-de/… for a visitor in Germany) is not
    // a foreign-language copy: rank it like any other page.
    const ownLocale = !!siteLocale && (pathSegments(path)[0] || '').toLowerCase() === siteLocale;
    if (LOW_PRIORITY_PATH_RE.test(path)) score -= 120;
    // A locale root (`/en-de`) is the home page again — keep it last either way.
    if (isLocaleOnlyPath(path)) score -= 500;
    if (!ownLocale && isLocalePrefixedPath(path)) score -= 400;
    const depth = path.split('/').filter(Boolean).length;
    score -= depth * 3;
  } catch {}
  return score;
}

const WP_MACHINE_PATH = /^\/(?:(?:[^?#]*\/)?feed(?:\/(?:rss2?|atom|rdf))?\/?$|wp-json(?:\/|$)|wp-admin(?:\/|$)|wp-login\.php$|xmlrpc\.php$|wp-cron\.php$|oembed(?:\/|$))/i;

function shouldSkipPageUrl(url: string, startUrl?: string, fullSite = false): boolean {
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname;
    const ext = extname(pathname).toLowerCase();
    if (ext && NON_PAGE_EXTS.has(ext)) return true;
    if (/^\/cdn-cgi\//i.test(pathname)) return true;
    // Machine endpoints (security.txt, apple-app-site-association, Shopify's /.well-known/ucp):
    // never pages, yet stores link them and they used up a page slot.
    if (/^\/\.well-known\//i.test(pathname)) return true;
    // WordPress machine endpoints linked from every <head>: RSS/Atom feeds, the REST API,
    // oEmbed, XML-RPC and the admin/login screens (mealy.fr's page list was half feeds).
    if (WP_MACHINE_PATH.test(pathname)) return true;
    if (startUrl && shouldSkipLocaleVariant(url, startUrl, fullSite)) return true;
    return false;
  } catch {
    return true;
  }
}

const MAX_BROWSER_RELAUNCHES = 5;
const BROWSER_GONE_RE = /Target page, context or browser has been closed|Browser has been closed|browser has disconnected|Target closed/i;
/**
 * Captured pages are stored by pathname (route-map keys), so `/?cur=GEL` would just
 * overwrite `/`. Crawling query variants of an already-queued path only burns the page
 * budget — and currency/sort/filter switchers turn it into an endless crawler trap.
 */
const MAX_URLS_PER_PATH = Math.max(1, parseInt(process.env.CLONYFY_MAX_URLS_PER_PATH || process.env.CLONYFY_MAX_QUERY_VARIANTS_PER_PATH || '1', 10) || 1);

export function createQueryVariantLimiter(limit = MAX_URLS_PER_PATH) {
  const counts = new Map<string, number>();
  return {
    allow(url: string): boolean {
      try {
        const u = new URL(url);
        const key = `${u.origin}${u.pathname.replace(/\/$/, '') || '/'}`;
        const n = counts.get(key) || 0;
        if (n >= limit) return false;
        counts.set(key, n + 1);
        return true;
      } catch {
        return false;
      }
    },
  };
}

function visitedPageVariants(url: string): string[] {
  try {
    const parsed = new URL(url);
    const base = `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}`;
    return base.endsWith('.html')
      ? [url, base.replace(/\.html$/i, '')]
      : [url, `${base}.html`];
  } catch {
    return [url];
  }
}

function extractLinksFromHtml(html: string, pageUrl: string, origin: string): string[] {
  const found = new Set<string>();
  const attrRe = /\b(?:href|to|routerlink|data-href|data-url|data-link|data-route|data-page)=["']([^"']+)["']/gi;
  let match: RegExpExecArray | null;

  while ((match = attrRe.exec(html)) !== null) {
    if (!looksLikePageHref(match[1])) continue;
    const href = normalizePageUrl(match[1], pageUrl);
    if (href && new URL(href).origin === origin) found.add(href);
  }

  const linkRe = /<link\b[^>]*\bhref=["']([^"']+)["'][^>]*>/gi;
  while ((match = linkRe.exec(html)) !== null) {
    if (!looksLikePageHref(match[1])) continue;
    const href = normalizePageUrl(match[1], pageUrl);
    if (href && new URL(href).origin === origin) found.add(href);
  }

  const metaRe = /<meta\b[^>]*>/gi;
  while ((match = metaRe.exec(html)) !== null) {
    const tag = match[0];
    if (!/\b(?:property|name)=["'](?:og:url|twitter:url|canonical)["']/i.test(tag)) continue;
    const content = tag.match(/\bcontent=["']([^"']+)["']/i)?.[1];
    if (!content || !looksLikePageHref(content)) continue;
    const href = normalizePageUrl(content, pageUrl);
    if (href && new URL(href).origin === origin) found.add(href);
  }

  return [...found];
}

function pushSrcsetUrls(value: string | null | undefined, out: Set<string>): void {
  if (!value) return;
  for (const part of value.split(/,\s+|(?<=\s[\d.]+[wxh]),/)) { // commas inside URLs stay
    const candidate = part.trim().split(/\s+/)[0];
    if (candidate) out.add(candidate);
  }
}

function extractStaticAssetUrls(html: string): string[] {
  const found = new Set<string>();
  const attrRe = /\b(?:src|href|poster|data-src|data-lazy-src|data-original|data-bg|data-background|data-image|data-bg-image|data-lazy-background)=["']([^"']+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(html)) !== null) {
    const value = match[1].trim();
    if (value && !normalizePageUrl(value)) found.add(value);
  }

  const srcsetRe = /\b(?:srcset|data-srcset|data-lazy-srcset)=["']([^"']+)["']/gi;
  while ((match = srcsetRe.exec(html)) !== null) pushSrcsetUrls(match[1], found);

  for (const cssUrl of extractCssUrls(html)) found.add(cssUrl);
  return [...found];
}

async function saveStaticAsset(rawUrl: string, pageUrl: string, assetsDir: string): Promise<AssetEntry | null> {
  if (/^(data|blob|javascript|mailto|tel):/i.test(rawUrl)) return null;

  let absUrl: string;
  try {
    absUrl = new URL(rawUrl, pageUrl).href;
  } catch {
    return null;
  }

  try {
    const res = await safeFetch(absUrl, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(STATIC_ASSET_TIMEOUT),
    });
    if (!res.ok) return null;
    const contentType = res.headers.get('content-type') ?? '';
    if (/text\/html|application\/xhtml\+xml/i.test(contentType)) return null;

    const len = Number(res.headers.get('content-length') || 0);
    if (len > STATIC_ASSET_MAX_BYTES) return null;

    const body = Buffer.from(await res.arrayBuffer());
    if (body.length > STATIC_ASSET_MAX_BYTES) return null;

    const cleanUrl = absUrl.split('?')[0].split('#')[0];
    const extFromPath = extname(new URL(cleanUrl).pathname).toLowerCase();
    const extFromMime = mime.extension(contentType);
    const ext = extFromPath || (extFromMime ? `.${extFromMime}` : '.bin');
    const filename = `${hashUrl(absUrl)}${ext}`;
    const localPath = join(assetsDir, filename);
    const webPath = `/_assets/${filename}`;
    mkdirSync(assetsDir, { recursive: true });
    if (!existsSync(localPath)) {
      const isPriority = contentType.includes('text/css')
        || contentType.includes('font')
        || /\.(css|woff2?|ttf|otf|eot)(\?|$)/i.test(ext);
      if (!reserveServerlessAssetBytes(body.length, { priority: isPriority })) {
        logger.warn(`  [ASSET BUDGET] Skipping ${absUrl.split('/').pop()} — serverless asset budget (${Math.round(SERVERLESS_ASSET_BUDGET_BYTES / 1024 / 1024)} MB) reached`);
        return null;
      }
      writeFileSync(localPath, body);
    }

    return { originalUrl: absUrl, localPath: webPath };
  } catch {
    return null;
  }
}

async function runLimited<T>(
  items: T[],
  concurrency: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (index < items.length) {
      const item = items[index++];
      await task(item);
    }
  });
  await Promise.allSettled(workers);
}

async function collectStaticAssets(
  html: string,
  url: string,
  assetsDir: string,
  maxAssets = STATIC_ASSET_LIMIT,
  maxDurationMs = STATIC_PAGE_ASSET_TIMEOUT,
): Promise<AssetEntry[]> {
  const assets = new Map<string, AssetEntry>();
  const startedAt = Date.now();
  const seenAssetUrls = new Set<string>();
  const cssAssetUrls: Array<{ rawUrl: string; baseUrl: string }> = [];

  const hasTime = () => Date.now() - startedAt < maxDurationMs;
  const remainingSlots = () => Math.max(0, maxAssets - seenAssetUrls.size);
  const saveAndTrack = async (rawAssetUrl: string, baseUrl: string) => {
    if (!hasTime() || remainingSlots() <= 0) return;
    let key = rawAssetUrl;
    try { key = new URL(rawAssetUrl, baseUrl).href; } catch {}
    if (seenAssetUrls.has(key)) return;
    seenAssetUrls.add(key);

    const saved = await saveStaticAsset(rawAssetUrl, baseUrl, assetsDir);
    if (!saved) return;
    assets.set(saved.originalUrl, saved);

    if (/\.css(?:$|[?#])/i.test(saved.originalUrl) && hasTime() && remainingSlots() > 0) {
      try {
        const cssRes = await safeFetch(saved.originalUrl, {
          headers: { 'User-Agent': USER_AGENT },
          signal: AbortSignal.timeout(STATIC_ASSET_TIMEOUT),
        });
        if (cssRes.ok) {
          const cssText = await cssRes.text();
          cssAssetUrls.push(...extractCssUrls(cssText).map((rawUrl) => ({ rawUrl, baseUrl: saved.originalUrl })));
        }
      } catch {
        // CSS dependency capture is best-effort.
      }
    }
  };

  const assetUrls = extractStaticAssetUrls(html).slice(0, maxAssets);
  await runLimited(assetUrls, STATIC_ASSET_CONCURRENCY, (rawAssetUrl) => saveAndTrack(rawAssetUrl, url));

  if (hasTime() && cssAssetUrls.length > 0 && remainingSlots() > 0) {
    await runLimited(
      cssAssetUrls.slice(0, remainingSlots()),
      STATIC_ASSET_CONCURRENCY,
      (cssAssetUrl) => saveAndTrack(cssAssetUrl.rawUrl, cssAssetUrl.baseUrl),
    );
  }

  if (!hasTime()) {
    logger.info(`  [FALLBACK] Asset capture hit ${(maxDurationMs / 1000).toFixed(0)}s budget; continuing with ${assets.size} asset(s)`);
  }

  return [...assets.values()];
}

async function fetchStaticPage(
  url: string,
  origin: string,
  assetsDir: string,
  options: { captureAssets?: boolean; maxAssets?: number; maxAssetDurationMs?: number } = {},
): Promise<{ record: PageRecord; links: string[] }> {
  let res: Response | null = null;
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= (IS_SERVERLESS ? 3 : 1); attempt++) {
    try {
      res = await safeFetch(url, {
        headers: {
          'User-Agent': USER_AGENT,
          'Accept': 'text/html,application/xhtml+xml',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: AbortSignal.timeout(STATIC_PAGE_TIMEOUT),
      });
      break;
    } catch (err) {
      lastErr = err;
      if (attempt < (IS_SERVERLESS ? 3 : 1)) {
        await new Promise((resolve) => setTimeout(resolve, 350 * attempt));
      }
    }
  }
  if (!res) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr || 'Static page fetch failed'));
  if (res.status === 429) {
    // Rate-limited — back off and retry once before giving up.
    const retryAfter = Number(res.headers.get('retry-after') || '0');
    const waitMs = retryAfter > 0 ? Math.min(retryAfter * 1000, 15_000) : 5_000;
    logger.warn(`  [429] ${url} — backing off ${waitMs}ms then retrying`);
    await new Promise((r) => setTimeout(r, waitMs));
    const retry = await safeFetch(url, {
      headers: { 'User-Agent': USER_AGENT, 'Accept': 'text/html,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9' },
      signal: AbortSignal.timeout(STATIC_PAGE_TIMEOUT),
    });
    if (!retry.ok) throw new Error(`HTTP ${retry.status}`);
    res = retry;
  } else if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const contentType = res.headers.get('content-type') || '';
  if (contentType && !/(text\/html|application\/xhtml\+xml)/i.test(contentType)) {
    throw new Error(`Not an HTML page (${contentType})`);
  }
  const html = await res.text();
  // Promote common lazy attrs so static harvest can find real image URLs.
  const promotedHtml = html
    .replace(/\sdata-src=(["'])([^"']+)\1/gi, (m, q, url) => ` src=${q}${url}${q}${m}`)
    .replace(/\sdata-srcset=(["'])([^"']+)\1/gi, (m, q, url) => ` srcset=${q}${url}${q}${m}`)
    .replace(/\sdata-lazy-src=(["'])([^"']+)\1/gi, (m, q, url) => ` src=${q}${url}${q}${m}`);
  const links = extractLinksFromHtml(promotedHtml, url, origin);
  const assets = options.captureAssets === false
    ? []
    : await collectStaticAssets(promotedHtml, url, assetsDir, options.maxAssets, options.maxAssetDurationMs);

  return {
    record: {
      url,
      route: routeForUrl(url),
      html: promotedHtml,
      assets,
      network: [],
      failedAssets: [],
    },
    links,
  };
}

/** The user's picked pages (normalized, start URL included), or null for a normal crawl. */
export function selectedPageSet(opts: Pick<ClonerOptions, 'url' | 'pages'>): Set<string> | null {
  if (!opts.pages?.length) return null;
  const set = new Set<string>();
  for (const raw of [opts.url, ...opts.pages]) {
    const clean = normalizePageUrl(raw);
    if (clean) set.add(clean);
  }
  return set.size ? set : null;
}

async function crawlStatic(
  opts: ClonerOptions,
  origin: string,
  assetsDir: string,
  visited: Set<string>,
  records: PageRecord[],
  onPage: (record: PageRecord) => void,
  reason: string,
): Promise<PageRecord[]> {
  logger.warn(`  [FALLBACK] Using static HTML crawler (${reason})`);

  const staticQueue: Array<{ url: string; depth: number }> = [];
  const queryVariants = createQueryVariantLimiter();
  // Locale tree the site serves its own pages under (see dominantLocalePrefix).
  let localeStartUrl = opts.url;
  const selected = selectedPageSet(opts);
  const enqueueStatic = (url: string, currentDepth: number) => {
    const clean = normalizePageUrl(url);
    if (!clean) return;
    try { if (new URL(clean).origin !== origin) return; } catch { return; }
    if (selected) {
      if (!selected.has(clean)) return;
    } else if (shouldSkipPageUrl(clean, localeStartUrl, !!opts.fullSite)) return;
    if (visitedPageVariants(clean).some((variant) => visited.has(variant))) return;
    if (visited.size >= opts.maxPages) return;
    if (!queryVariants.allow(clean)) return;
    visited.add(clean);
    staticQueue.push({ url: clean, depth: currentDepth });
  };

  enqueueStatic(opts.url, 0);
  if (selected) {
    for (const url of selected) enqueueStatic(url, 1);
  } else {
    logger.info('  Checking sitemap...');
    const remaining = Math.max(0, opts.maxPages - visited.size);
    const sitemapUrls = prioritizeSitemapUrls(
      await fetchSitemap(origin),
      opts.url,
      sitemapSeedCap(!!opts.fullSite, remaining),
      !!opts.fullSite,
    );
    for (const url of sitemapUrls.slice(0, remaining)) enqueueStatic(url, 1);
  }

  for (let index = 0; index < staticQueue.length && records.length < opts.maxPages; index++) {
    const item = staticQueue[index];
    logger.info(`  [${records.length + 1}/${opts.maxPages}] ${item.url}`);
    try {
      logger.info(`  [FALLBACK] Static HTML fetch for ${item.url}`);
      const { record, links } = await fetchStaticPage(item.url, origin, assetsDir, { captureAssets: false });
      if (isThinSpaShell(record.html) && item.url !== opts.url) {
        logger.warn(`  [FALLBACK SKIP] ${item.url}: static HTML is a thin SPA shell`);
      } else {
        records.push(record);
        if (index === 0 && !opts.fullSite && !startLocalePrefix(opts.url)) {
          const own = dominantLocalePrefix(links, origin);
          if (own) {
            localeStartUrl = new URL(`/${own}`, origin).href;
            logger.info(`  Site links live under /${own}/ — crawling that locale as the site's own pages`);
          }
        }
        if (item.depth < opts.depth) {
          for (const link of links) enqueueStatic(link, item.depth + 1);
        }
      }
    } catch (fallbackErr) {
      logger.warn(`  [SKIP] ${item.url}: ${(fallbackErr as Error).message}`);
    }
  }

  if (records.length > 0) {
    logger.info(`  [FALLBACK] Capturing assets for ${records.length} static page(s)...`);
    await runLimited(records, Math.min(4, STATIC_ASSET_CONCURRENCY), async (record) => {
      record.assets = await collectStaticAssets(record.html, record.url, assetsDir, STATIC_ASSET_LIMIT, STATIC_PAGE_ASSET_TIMEOUT);
      await Promise.resolve(onPage(record));
    });
  }

  return records;
}

export interface CrawlHooks {
  onArtifactWritten?: (event: ArtifactWrittenEvent) => Promise<void>;
  /** Alias hosts of the site (sibling hosts redirecting to it); see siteAliases.ts. */
  aliasHosts?: AliasHostRegistry;
}

export async function crawl(
  opts: ClonerOptions,
  assetsDir: string,
  onPage: (record: PageRecord) => void | Promise<void>,
  hooks: CrawlHooks = {},
): Promise<PageRecord[]> {
  resetServerlessAssetBudget();
  const origin = new URL(opts.url).origin;
  const visited = new Set<string>();
  const queue = new PQueue({ concurrency: opts.concurrency });
  const records: PageRecord[] = [];
  const queryVariants = createQueryVariantLimiter();
  const crashRetried = new Set<string>();
  // Picked pages: capture exactly these, never follow links or the sitemap.
  const selected = selectedPageSet(opts);

  if (opts.fullSite) {
    logger.info(
      `  Full-site crawl: sitemap seed cap=${sitemapSeedCap(true, opts.maxPages)}`
      + `, page timeout=${Math.round(FULL_SITE_PAGE_CAPTURE_TIMEOUT / 1000)}s`
      + `, static salvage=all failures`,
    );
  }

  if (STATIC_FIRST_SERVERLESS) {
    return crawlStatic(opts, origin, assetsDir, visited, records, onPage, 'serverless static-first mode');
  }

  const { chromium } = await import('playwright-core');
  const launchOptions = await getChromiumLaunchOptions(chromium);

  let browser: Awaited<ReturnType<ChromiumLauncher['launch']>>;
  try {
    browser = await chromium.launch({
      headless: true,
      ...launchOptions,
    });
  } catch (err) {
    return crawlStatic(opts, origin, assetsDir, visited, records, onPage, `browser launch failed: ${(err as Error).message.split('\n')[0]}`);
  }

  // Chromium can crash (OOM, renderer abort) mid-crawl. Without a relaunch every
  // remaining page fails with "Target page, context or browser has been closed".
  let relaunches = 0;
  let relaunching: Promise<void> | null = null;
  const ensureBrowser = async () => {
    if (browser.isConnected()) return;
    if (!relaunching) {
      relaunching = (async () => {
        if (relaunches >= MAX_BROWSER_RELAUNCHES) {
          throw new Error('browser crashed too many times');
        }
        relaunches += 1;
        logger.warn(`  Browser disconnected — relaunching (${relaunches}/${MAX_BROWSER_RELAUNCHES})`);
        await browser.close().catch(() => {});
        browser = await chromium.launch({ headless: true, ...launchOptions });
      })().finally(() => { relaunching = null; });
    }
    await relaunching;
  };

  // Clone the version of the site the user asked for, not the clone server's region.
  const geoPin: PinCookie[] = await findGeoPinCookies(opts.url, (msg) => logger.info(msg)).catch(() => []);
  const pinContext = async (ctx: { addCookies: (cookies: PinCookie[]) => Promise<void> }) => {
    if (geoPin.length) await ctx.addCookies(geoPin).catch(() => {});
  };

  const startNorm = normalizePageUrl(opts.url);
  // Geo-localized sites (seen from a server abroad) put their own menu under a locale
  // prefix (/en-de/pricing). Once the start page shows that, crawl the prefix as the site.
  let siteLocale: string | null = startLocalePrefix(opts.url);
  let localeStartUrl = opts.url;
  let sitemapUrls: string[] = [];
  let startUrlFinished = false;
  let sitemapFetchDone = false;
  let sitemapEnqueued = false;

  // Pages that were attempted but produced nothing don't use up the page budget —
  // otherwise one blocked/failed home page leaves a 1-page clone with zero pages.
  let failedAttempts = 0;
  const budgetUsed = () => visited.size - failedAttempts;

  // When the start URL can't be captured, try other entry pages of the same site
  // (e.g. /home) one after another until one succeeds. Capped so a site that refuses
  // every page isn't hammered.
  const MAX_FALLBACK_ATTEMPTS = 6;
  let fallbackQueue: string[] | null = null;
  let fallbackAttempts = 0;
  // The page the user asked for is behind bot protection: try its home-page stand-ins
  // (PROTECTED_HOME_FALLBACK_PATHS) on the server first; if those are blocked too, the
  // clone goes to the Clonyfy Helper. Unrelated pages are never substituted.
  let startProtected = false;
  // A fallback entry page stands in for the start URL, so it gets the start URL's time.
  const landingUrls = new Set<string>();
  const pumpFallback = () => {
    if (!fallbackQueue || records.length > 0 || budgetUsed() >= opts.maxPages) return;
    while (fallbackQueue.length && fallbackAttempts < MAX_FALLBACK_ATTEMPTS) {
      const next = fallbackQueue.shift()!;
      const before = visited.size;
      enqueue(next, 1, true);
      if (visited.size > before) {
        fallbackAttempts++;
        const norm = normalizePageUrl(next);
        if (norm) landingUrls.add(norm);
        logger.info(`  [FALLBACK PAGE] Start URL not captured — trying ${next}`);
        return;
      }
    }
  };
  const sitemapFallbacks = () => [...sitemapUrls]
    .filter((u) => { try { return new URL(u).origin === origin; } catch { return false; } })
    .sort((a, b) => new URL(a).pathname.split('/').filter(Boolean).length - new URL(b).pathname.split('/').filter(Boolean).length
      || a.length - b.length);
  let sitemapFallbacksAdded = false;
  /** Named entry pages start right away; sitemap pages join whenever the sitemap arrives. */
  const startFallbacks = () => {
    if (records.length > 0) return;
    if (!fallbackQueue) {
      fallbackQueue = (startProtected ? PROTECTED_HOME_FALLBACK_PATHS : FALLBACK_LANDING_PATHS).map((p) => new URL(p, origin).href);
    }
    if (sitemapFetchDone && !sitemapFallbacksAdded && !startProtected) {
      sitemapFallbacksAdded = true;
      fallbackQueue = [...new Set([...fallbackQueue, ...sitemapFallbacks()])];
    }
    pumpFallback();
  };

  const maybeEnqueueSitemap = () => {
    if (sitemapEnqueued || !startUrlFinished || !sitemapFetchDone) return;
    // Protected start page, no stand-in captured yet: sitemap pages must not become the clone.
    if (startProtected && records.length === 0) { startFallbacks(); return; }
    if (records.length === 0) startFallbacks();
    sitemapEnqueued = true;
    const remaining = Math.max(0, opts.maxPages - budgetUsed());
    if (remaining <= 0) {
      logger.info('  Sitemap seeding skipped — page budget already filled by discovered links');
      return;
    }
    const seedCap = sitemapSeedCap(!!opts.fullSite, remaining);
    const prioritized = prioritizeSitemapUrls(sitemapUrls, opts.url, seedCap, !!opts.fullSite);
    if (prioritized.length > 0) {
      logger.info(
        `  Seeding ${prioritized.length} sitemap URL(s) into remaining budget (${remaining}`
        + `${opts.fullSite ? ', full-site' : ''})`,
      );
      for (const url of prioritized) enqueue(url, 1, false);
    }
  };

  // Pages linked as `/dir/` are keyed without the slash but must be opened with it:
  // relative asset URLs resolve against the directory (see CaptureHooks.navUrl).
  const rateLimitRetries = new Map<string, number>();
  let rateLimitUntil = 0;
  const slashUrls = new Map<string, string>();
  const rememberSlashUrl = (raw: string, clean: string) => {
    if (slashUrls.has(clean)) return;
    const slashed = trailingSlashVariant(raw, clean);
    if (slashed) slashUrls.set(clean, slashed);
  };
  // Links turned away while the page budget was full. A page that then fails (a login
  // redirect, a timeout) gives its slot back; the next waiting link takes it, so a
  // 40-page clone captures 40 pages instead of 40 minus every page that failed.
  const backlog: Array<{ url: string; depth: number; fromNav: boolean; priority: number }> = [];
  const backlogSeen = new Set<string>();
  const refillFromBacklog = () => {
    backlog.sort((a, b) => b.priority - a.priority);
    while (backlog.length && budgetUsed() < opts.maxPages && records.length < opts.maxPages) {
      const next = backlog.shift()!;
      enqueue(next.url, next.depth, next.fromNav);
    }
  };

  const enqueue = (url: string, currentDepth: number, fromNav = false) => {
    const clean = normalizePageUrl(url);
    if (!clean) return;
    rememberSlashUrl(url, clean);
    try { if (new URL(clean).origin !== origin) return; } catch { return; }
    if (selected) {
      if (!selected.has(clean)) return;
    } else if (shouldSkipPageUrl(clean, localeStartUrl, !!opts.fullSite)) return;
    if (visitedPageVariants(clean).some((variant) => visited.has(variant))) return;
    if (budgetUsed() >= opts.maxPages) {
      if (currentDepth <= opts.depth && !backlogSeen.has(clean) && backlog.length < 5000) {
        backlogSeen.add(clean);
        backlog.push({ url: clean, depth: currentDepth, fromNav, priority: linkEnqueuePriority(clean, fromNav, siteLocale) });
      }
      return;
    }
    if (!queryVariants.allow(clean)) return;
    visited.add(clean);

    const priority = linkEnqueuePriority(clean, fromNav, siteLocale);
    let retryingAfterCrash = false;
    const task = async () => {
      retryingAfterCrash = false;
      const recordsBefore = records.length;
      if (records.length >= opts.maxPages) return;
      while (Date.now() < rateLimitUntil) {
        await new Promise((r) => setTimeout(r, Math.min(1_000, rateLimitUntil - Date.now())));
      }

      // Guard: skip URLs whose path extension is a known non-page type.
      // normalizePageUrl should catch these, but some URLs (sitemap entries,
      // JS-driven navigations) can arrive with encoded or unusual paths.
      const urlPathExt = extname(new URL(clean).pathname).toLowerCase();
      if (urlPathExt && NON_PAGE_EXTS.has(urlPathExt)) {
        logger.debug(`  [SKIP] ${clean}: non-page extension (${urlPathExt})`);
        return;
      }

      await new Promise((r) => setTimeout(r, NAV_DELAY_MS));

      let context: Awaited<ReturnType<typeof browser.newContext>> | null = null;
      try {
        await ensureBrowser();
        context = await browser.newContext({
          viewport: { width: 1440, height: 900 },
          ignoreHTTPSErrors: true,
          serviceWorkers: 'block',
          extraHTTPHeaders: {
            'Accept-Language': 'en-US,en;q=0.9',
          },
        });
        await pinContext(context);

        // Abort any navigation that triggers a file download — catches redirect
        // chains that resolve to PDFs or binaries not detectable by URL alone.
        context.on('download', (download) => {
          logger.debug(`  [SKIP] ${clean}: triggered a download (${download.suggestedFilename()})`);
          download.cancel().catch(() => {});
        });

        await context.addInitScript(() => {
          const collectNav = (value: unknown) => {
            try {
              if (typeof value !== 'string' && !(value instanceof URL)) return;
              const href = new URL(String(value), window.location.href).href;
              const key = '__clonyfyNavs';
              const store = window as unknown as Record<string, string[]>;
              const current = (store[key] ||= []);
              current.push(href);
              window.dispatchEvent(new CustomEvent('__cloner_nav__', { detail: href }));
            } catch {
              // Ignore invalid SPA route targets.
            }
          };
          const push = (window as Window).history.pushState.bind(history);
          const replace = (window as Window).history.replaceState.bind(history);
          (window as Window).history.pushState = function (...args) {
            push(...args);
            collectNav(args[2]);
          };
          (window as Window).history.replaceState = function (...args) {
            replace(...args);
            collectNav(args[2]);
          };
          window.addEventListener('popstate', () => collectNav(window.location.href));
        });

        logger.info(`  [${records.length + 1}/${opts.maxPages}] ${clean}`);
        const isStartUrl = !!startNorm && clean === startNorm;
        const captureTimeout = isStartUrl || landingUrls.has(clean)
          ? START_URL_CAPTURE_TIMEOUT
          : (opts.fullSite ? FULL_SITE_PAGE_CAPTURE_TIMEOUT : PAGE_CAPTURE_TIMEOUT);
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        const followLinks = (links: string[], navLinks: string[]) => {
          if (startNorm && clean === startNorm && !siteLocale && !opts.fullSite) {
            const own = dominantLocalePrefix(navLinks.length >= 3 ? navLinks : links, origin);
            if (own) {
              siteLocale = own;
              localeStartUrl = new URL(`/${own}`, origin).href;
              logger.info(`  Site links live under /${own}/ — crawling that locale as the site's own pages`);
            }
          }
          if (currentDepth < opts.depth) {
            const navSet = new Set(navLinks);
            for (const link of navLinks) enqueue(link, currentDepth + 1, true);
            for (const link of new Set(links)) {
              if (!navSet.has(link)) enqueue(link, currentDepth + 1, false);
            }
          }
        };
        // The capture sizes its optional steps (animations, menus) to the time it has left.
        const capturePromise = capturePage(context, clean, assetsDir, {
          ...hooks,
          // Its links start their own captures as soon as this page has loaded.
          ...(currentDepth < opts.depth ? { onEarlyLinks: followLinks } : {}),
          ...(slashUrls.has(clean) ? { navUrl: slashUrls.get(clean) } : {}),
          deadline: Date.now() + captureTimeout,
          ...(hooks.aliasHosts ? { siteLinkResolver: (link: string) => hooks.aliasHosts!.toSiteUrl(link) } : {}),
        });
        const timeoutPromise = new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            context?.close().catch(() => {});
            reject(new Error(`Page capture timed out after ${captureTimeout / 1000}s`));
          }, captureTimeout);
        });
        let result: Awaited<typeof capturePromise>;
        try {
          result = await Promise.race([capturePromise, timeoutPromise]);
        } finally {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          if (timedOut) {
            await Promise.race([
              capturePromise.catch(() => undefined),
              new Promise((resolve) => setTimeout(resolve, 2_000)),
            ]);
          }
        }

        const { record, links, navLinks = [] } = result;
        records.push(record);
        await Promise.resolve(onPage(record));
        followLinks(links, navLinks);
      } catch (err) {
        const errMsg = (err as Error).message || String(err);
        // A Chromium crash takes every in-flight page with it; give those pages one
        // more go on the relaunched browser instead of dropping them.
        if (BROWSER_GONE_RE.test(errMsg) && !crashRetried.has(clean)) {
          crashRetried.add(clean);
          retryingAfterCrash = true;
          logger.warn(`  [RETRY] ${clean}: browser crashed mid-capture — retrying`);
          queue.add(task, { priority });
          return;
        }
        // Rate-limited (wordpress.org answered 429 to 18 of 20 pages): slow the whole
        // crawl down and try the page again instead of dropping it.
        if (/^HTTP (?:429|503)\b/.test(errMsg) && (rateLimitRetries.get(clean) || 0) < 3) {
          const n = (rateLimitRetries.get(clean) || 0) + 1;
          rateLimitRetries.set(clean, n);
          rateLimitUntil = Math.max(rateLimitUntil, Date.now() + 4_000 * n * n);
          retryingAfterCrash = true;
          logger.warn(`  [RATE LIMIT] ${clean}: ${errMsg} — pausing the crawl, retry ${n}/3`);
          queue.add(task, { priority });
          return;
        }
        logger.warn(`  [SKIP] ${clean}: ${errMsg}`);
        // Start URL must not silently vanish — always try a static HTML salvage.
        // Full-site / Max mode salvages every failed page so coverage stays high.
        const isStartUrl = !!startNorm && clean === startNorm;
        // Remember a bot-protection block so the final error can explain it, but keep
        // the original fallback + retry path: a challenge on one attempt doesn't mean
        // every attempt is refused.
        if (err instanceof BotProtectionError) {
          noteBotProtection(clean, err.vendor);
          if (isStartUrl) startProtected = true;
        } else {
          const refused = /^HTTP (\d{3})$/.exec(errMsg);
          if (refused) noteRefusal(clean, Number(refused[1]));
        }
        // Behind bot protection a plain fetch only yields an unrendered shell — the page is
        // cloned properly through the Clonyfy Helper instead (in the user's own browser).
        if (shouldStaticSalvageOnFailure(isStartUrl, !!opts.fullSite) && !(err instanceof BotProtectionError)) {
          try {
            logger.info(`  [FALLBACK] Static HTML fetch for ${clean}`);
            const { record, links } = await fetchStaticPage(clean, origin, assetsDir);
            // Empty SPA shells stay blank forever once preview kills site JS — prefer skip.
            if (!isStartUrl && isThinSpaShell(record.html)) {
              logger.warn(`  [FALLBACK SKIP] ${clean}: static HTML is a thin SPA shell`);
            } else {
              records.push(record);
              await Promise.resolve(onPage(record));
              if (currentDepth < opts.depth) {
                for (const link of links) enqueue(link, currentDepth + 1);
              }
            }
          } catch (fallbackErr) {
            logger.warn(`  [FALLBACK FAIL] ${clean}: ${(fallbackErr as Error).message}`);
            if (isStartUrl) {
              // One more Playwright retry for the homepage only.
              try {
                logger.info(`  [RETRY] Playwright capture for start URL ${clean}`);
                await context?.close().catch(() => {});
                context = null;
                await new Promise((r) => setTimeout(r, 800));
                context = await browser.newContext({
                  viewport: { width: 1440, height: 900 },
                  ignoreHTTPSErrors: true,
                  serviceWorkers: 'block',
                  extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
                });
                await pinContext(context);
                const retry = await capturePage(context, clean, assetsDir, {
                  ...hooks,
                  ...(slashUrls.has(clean) ? { navUrl: slashUrls.get(clean) } : {}),
                  ...(hooks.aliasHosts ? { siteLinkResolver: (link: string) => hooks.aliasHosts!.toSiteUrl(link) } : {}),
                });
                records.push(retry.record);
                await Promise.resolve(onPage(retry.record));
              } catch (retryErr) {
                logger.warn(`  [RETRY FAIL] ${clean}: ${(retryErr as Error).message}`);
              }
            }
          }
        }
      } finally {
        if (!retryingAfterCrash && records.length === recordsBefore) {
          failedAttempts++;
          refillFromBacklog();
        }
        if (startNorm && clean === startNorm && !retryingAfterCrash) {
          startUrlFinished = true;
          if (records.length === 0) startFallbacks();
          maybeEnqueueSitemap();
        }
        if (!retryingAfterCrash && records.length === 0) pumpFallback();
        await context?.close().catch(() => {});
      }
    };
    queue.add(task, { priority });
  };

  enqueue(opts.url, 0);
  if (selected) {
    logger.info(`  Selected pages: ${selected.size} (links and sitemap are not followed)`);
    for (const url of selected) enqueue(url, 1, true);
  } else {
    logger.info('  Checking sitemap...');
  }
  const sitemapReady = (selected ? Promise.resolve([] as string[]) : fetchSitemap(origin)).then((urls) => {
    sitemapUrls = urls;
  }).catch(() => {
    sitemapUrls = [];
  }).then(() => {
    sitemapFetchDone = true;
    if (fallbackQueue) startFallbacks();
    maybeEnqueueSitemap();
  });

  try {
    await queue.onIdle();
    // Nothing captured yet and the sitemap is still loading: its pages are the
    // remaining fallbacks, so wait for it instead of ending with zero pages.
    if (records.length === 0 && !sitemapFetchDone) {
      await Promise.race([sitemapReady, new Promise((r) => setTimeout(r, 20_000))]);
      await queue.onIdle();
    }
  } finally {
    await browser.close();
  }

  return records;
}
