import { createHash } from 'crypto';
import { CLONYFY_USER_AGENT } from './userAgent.js';
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'fs';
import { join, extname, basename } from 'path';
import mime from 'mime-types';
import type { BrowserContext, Page, Route } from 'playwright-core';
import type { ArtifactWrittenEvent, AssetEntry, NetworkEntry, PageRecord } from './types.js';
import { logger } from './logger.js';
import { isPublicUrl, safeFetch } from './ssrfGuard.js';
import { normalizePageUrl, trailingSlashVariant } from './pageUrls.js';
import {
  IS_FAST_CLONE,
  reserveServerlessAssetBytes,
  SERVERLESS_ASSET_BUDGET_BYTES,
} from './serverlessBudget.js';
import {
  ensurePlaceholderAsset,
  PLACEHOLDER_IMAGE_BODY,
} from './fallbackAssets.js';
import {
  CAROUSEL_SKIP_SELECTOR,
  domAssetUrlScore,
  normalizeAllMotionStacksInDocument,
} from './carouselFix.js';
import { injectInteractionsScript, recordNavInteractions } from './interactionRecorder.js';
import { captureCanvasFrames, canvasImageHtml } from './canvasFrames.js';
import { BotProtectionError, detectBotProtection } from './botProtection.js';
import { applyDeferredDomEdits, type DeferredDomEdits } from './deferredDom.js';
import { injectScrollTimeline, recordScrollTimeline, type ScrollTimelineData } from './scrollTimeline.js';
import {
  isFrameworkErrorHtml,
  isFrameworkErrorPageInDocument,
  isThinSpaShell,
  pathnameOfUrl,
  restoreSelfRemovingScripts,
  pathnamesMatch,
} from './captureQuality.js';

/** Hover / expand nav menus so product links (e.g. /payments) appear in the DOM. */
async function revealNavDropdownLinks(page: Page): Promise<void> {
  try {
    // Fast clones: fewer hovers, shorter timeouts — still enough for large mega-menus.
    const maxTriggers = IS_FAST_CLONE ? 18 : 28;
    const hoverTimeout = IS_FAST_CLONE ? 900 : 1200;
    const pauseMs = IS_FAST_CLONE ? 70 : 100;
    const triggers = page.locator(
      'nav button, header button, [role="navigation"] button, [aria-haspopup="true"], [aria-expanded="false"], [data-menu], [class*="dropdown"] button, [class*="nav-item"] button, [class*="Nav"] button, header a[href="#"], nav a[href="#"]',
    );
    const navT0 = Date.now();
    const count = Math.min(await triggers.count(), maxTriggers);
    // Pin each trigger before clicking anything: the selector matches on
    // aria-expanded="false", so once a click opens one, `nth(i)` points at another
    // element or at nothing — and every locator call then waited 30s for it.
    await triggers.evaluateAll((els, max) => {
      els.slice(0, max).forEach((el, n) => el.setAttribute('data-clonyfy-navrev', String(n)));
    }, count).catch(() => {});
    // `[aria-expanded="false"]` also matches a search form's submit button (nuts.com's
    // "Search" → /search): never click what navigates, and abort any navigation anyway.
    // A dialog left open covers the page and freezes its menus: they then record anchored
    // to the button instead of the bar (menus opened as 91px strips).
    const closeOpenDialogs = async () => {
      for (let n = 0; n < 3; n++) {
        const open = await page.evaluate(() => [...document.querySelectorAll('[role="dialog"],[role="alertdialog"],[aria-modal="true"],dialog[open]')]
          .some((d) => { const r = d.getBoundingClientRect(); const cs = getComputedStyle(d); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; }))
          .catch(() => false);
        if (!open) return;
        await page.keyboard.press('Escape').catch(() => {});
        await page.waitForTimeout(pauseMs + 150);
      }
    };
    await markCoveringLayers(page, 'base');
    await withNavigationBlocked(page, async () => {
    for (let i = 0; i < count; i++) {
      const trigT0 = Date.now();
      try {
        const el = page.locator(`[data-clonyfy-navrev="${i}"]`).first();
        if (!(await el.isVisible({ timeout: 200 }).catch(() => false))) continue;
        // Nav menus only: the site's header / navigation. Controls in the page body
        // (cards, story tabs, pickers) open dialogs and panels, not menus.
        const kind = await el.evaluate((node) => {
          let navNamed = false;
          for (let p: Element | null = node; p && p !== document.body && !navNamed; p = p.parentElement) {
            navNamed = /(?:^|[\s_-])(?:nav|navbar|navigation|menu|menubar|header|topbar|masthead)(?=[\s_-]|$)/i.test(typeof p.className === 'string' ? p.className : '');
          }
          return {
            chrome: !!node.closest('header, nav, [role="banner"], [role="navigation"], [role="menubar"]')
              || navNamed
              || node.getBoundingClientRect().top + window.scrollY < 160,
            dialog: !!node.closest('[aria-haspopup="dialog"]'),
          };
        }).catch(() => ({ chrome: false, dialog: true }));
        if (!kind.chrome || kind.dialog) continue;
        await el.hover({ timeout: hoverTimeout });
        await page.waitForTimeout(pauseMs);
        // Some menus need a click (not only hover) to mount links.
        const expanded = await el.getAttribute('aria-expanded', { timeout: 1000 }).catch(() => null);
        if (expanded === 'false' && await el.evaluate(isSafeClickTarget).catch(() => false)) {
          // The toggle's own look at rest (burger lines): restored at the end, since a
          // close click during the site's open tween can leave it stuck half-way (✕).
          await el.evaluate((node) => {
            (window as any).__clonyfyToggleRest = [node, ...Array.from(node.querySelectorAll('*')).slice(0, 200)]
              .map((n) => [n, n.getAttribute('style'), n.getAttribute('class')]);
          }).catch(() => {});
          await el.click({ timeout: hoverTimeout, force: true }).catch(() => {});
          // Let the open animation finish before closing (interrupting it can wedge it).
          await page.waitForTimeout(Math.max(pauseMs, IS_FAST_CLONE ? 450 : 650));
          // The links are mounted now; close the menu again so the snapshot shows the
          // page at rest (an open menu brings its full-screen backdrop with it).
          if (await el.getAttribute('aria-expanded', { timeout: 1000 }).catch(() => null) === 'true') {
            await el.click({ timeout: hoverTimeout, force: true }).catch(() => {});
            await page.waitForTimeout(Math.max(pauseMs, IS_FAST_CLONE ? 450 : 650));
          }
          await closeOpenDialogs();
          // Overlays that never flip aria-expanded (Webflow's nav) stay open otherwise.
          await closeNewCoveringLayers(page, el);
          await page.waitForTimeout(250);
          await el.evaluate((node) => {
            const rest = (window as any).__clonyfyToggleRest as Array<[Element, string | null, string | null]> | undefined;
            delete (window as any).__clonyfyToggleRest;
            if (!rest || node.getAttribute('aria-expanded') === 'true') return;
            for (const [n, st, cl] of rest) {
              if (!n.isConnected) continue;
              if (n.getAttribute('style') !== st) { if (st === null) n.removeAttribute('style'); else n.setAttribute('style', st); }
              if (n.getAttribute('class') !== cl) { if (cl === null) n.removeAttribute('class'); else n.setAttribute('class', cl); }
            }
          }).catch(() => {});
        }
      } catch {
        // Ignore individual hover failures.
      }
      if (Date.now() - trigT0 > 4000) logger.debug(`  [NAV REVEAL] trigger ${i} took ${Date.now() - trigT0}ms`);
    }
    });
    await page.evaluate(() => document.querySelectorAll('[data-clonyfy-navrev]').forEach((e) => e.removeAttribute('data-clonyfy-navrev'))).catch(() => {});
    logger.debug(`  [NAV REVEAL] ${count} trigger(s) in ${Date.now() - navT0}ms`);
    await clearCoveringMarks(page);
    // Leave no hover menu open: park the pointer on the page edge and close popups.
    const vp = page.viewportSize();
    if (vp) await page.mouse.move(vp.width - 2, Math.round(vp.height * 0.6)).catch(() => {});
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(IS_FAST_CLONE ? 250 : 400);
  } catch (err) {
    logger.debug(`  [NAV REVEAL WARN] ${(err as Error).message}`);
  }
}

const ASSET_EXTS = new Set([
  '.css', '.js', '.mjs', '.png', '.jpg', '.jpeg', '.gif', '.svg',
  '.webp', '.ico', '.woff', '.woff2', '.ttf', '.eot', '.otf', '.avif',
  '.mp4', '.webm', '.ogg', '.mp3', '.wav', '.pdf', '.json',
  // Files WebGL / animation runtimes fetch() themselves (Three.js models and textures,
  // Spline scenes, Rive, Lottie, wasm decoders). Not saved before, so 3D heroes stayed
  // empty in the preview: the original CDN refuses the preview origin (CORS).
  '.glb', '.gltf', '.bin', '.hdr', '.exr', '.ktx', '.ktx2', '.basis', '.drc', '.wasm',
  '.splinecode', '.riv', '.lottie', '.usdz', '.fbx', '.obj', '.mtl', '.m4a', '.aac',
]);

const SKIP_ASSET_PATTERNS = [
  /^data:/,
  /^blob:/,
  /^javascript:/,
  /^mailto:/,
  /\.(map)$/i,
  /\/sockjs-node\//,
  /hot-update/,
  /webpack-hmr/,
];

// Requests from these CDNs never need to be fetched/saved - they're map tiles,
// analytics pings, or other noise that prevents networkidle from settling.
const ABORT_PATTERNS = [
  // Map tiles (all tile CDNs)
  /\/\/[abc]\.\w+\.tile\./,
  /tile\.openstreetmap\.org/,
  /maps\.googleapis\.com\/maps\/vt/,
  /api\.mapbox\.com\/styles.*\/tiles/,
  /maps\.gstatic\.com/,
  /cdn\.jsdelivr\.net\/npm\/leaflet.*marker/,
  // Map embed iframes - aborting here prevents the embed JS from even loading,
  // which eliminates the ERR_FAILED tile-fetch console error flood.
  /openstreetmap\.org\/export\/embed/,
  /maps\.google\.com\/maps\?/,
  /google\.com\/maps\/embed/,
  /bing\.com\/maps\/embed/,
  /yandex\.\w+\/map-widget/,
  /2gis\.com\/widget/,
  // Analytics beacons - tracking pings that keep networkidle from settling (NOT the JS files)
  /google-analytics\.com\/[rj]?\/?(collect|r\/collect)/,
  /analytics\.google\.com\/g\/collect/,
  /\bgtm\.js\?id=/,
  /pagead\/viewthroughconversion/,
  /\/bat\.bing\.com\//,
  /clarity\.ms\/collect/,
  /doubleclick\.net\/pagead/,
  /\/tr\?id=[^&]+&ev=/,              // Meta/Facebook pixel events
  /hotjar\.com\/api\/trigger/,
  /cdn\.segment\.com\/analytics\.js\/v1\/[^/]+\/analytics\.min\.js/, // Segment (large, rarely needed)
  /\/log\?format=json&hasfast=true/, // YouTube-specific internal ping
  /\/generate_204/,                  // Chrome connectivity check
  /\/pagead\/lvz/,                   // Google Ads viewability ping
  /\/ccm\/collect/,                  // Google consent
  /\/api\/stats\/(qoe|ads|atr)/,     // YouTube stats pings
  /\/api\/jnn\//,                    // YouTube Jnn telemetry
  /\/youtubei\/v1\/(log|stats)/,     // YouTube internal logging
  // Live chat widgets - these poll aggressively and prevent networkidle
  /intercom\.io\/messenger\//,
  /widget\.intercom\.io/,
  /js\.driftt\.com/,
  /widget\.drift\.com/,
  /js\.hs-scripts\.com/,            // HubSpot embed
  /js-[a-z0-9]+\.hs-scripts\.com/,
  /api\.hubspot\.com\/conversations/,
  /js-[a-z0-9]+\.hsforms\.net\/forms\//, // HubSpot forms runtime
  /forms-[a-z0-9]+\.hsforms\.com\//,     // HubSpot forms API/counters
  /static\.hsappstatic\.net\/ui-forms-embed-components-app\//,
  /hubspotv2\.[^/]+\.webflow\.services\/static\//,
  /cdn\.livechatinc\.com/,
  /lc\.chat\//,
  /static\.zdassets\.com/,          // Zendesk widget
  /ekr\.zdassets\.com/,
  /widget\.freshworks\.com/,
  /wchat\.freshchat\.com/,
  // Cookie consent banners that make long-polling requests
  /consent\.cookiebot\.com\/uc\.js/,
  /cdn\.cookielaw\.org\/scripttemplates/,
  // Third-party payment widgets (embedded Stripe.js) make persistent keep-alive requests
  /js\.stripe\.com\/v3/,
  /m\.stripe\.network/,
  /r\.stripe\.com/,
  // Social embeds - Twitter, Facebook, Instagram, LinkedIn, TikTok
  /platform\.twitter\.com\/widgets/,
  /syndication\.twitter\.com/,
  /connect\.facebook\.net\/[^/]+\/sdk/,
  /www\.facebook\.com\/plugins\//,
  /www\.instagram\.com\/embed/,
  /badges\.linkedin\.com/,
  /www\.tiktok\.com\/embed/,
  // Comments - Disqus makes many polling requests
  /disqus\.com\/embed\//,
  /disquscdn\.com\/next\/embed/,
  // CAPTCHA - these phone home with challenge tokens
  /www\.google\.com\/recaptcha\/api/,
  /www\.gstatic\.com\/recaptcha/,
  /challenges\.cloudflare\.com\/turnstile/,
  // Additional chat widgets
  /embed\.tawk\.to/,               // Tawk.to live chat
  /client\.crisp\.chat/,           // Crisp chat
  /widget\.tidio\.co/,             // Tidio
  /app\.chatra\.io/,               // Chatra
  // Error reporting beacons
  /sentry\.io\/api\/[0-9]+\/envelope/,
  /ingest\.sentry\.io/,
  /browser\.sentry-cdn\.com/,
];

const SCRIPT_STUB_PATTERNS = [
  /js\.hs-scripts\.com/,
  /js-[a-z0-9]+\.hs-scripts\.com/,
  /js-[a-z0-9]+\.hsforms\.net\/forms\//,
  /hubspotv2\.[^/]+\.webflow\.services\/static\//,
];

const HUBSPOT_FORM_STUB = `
window.hbspt = window.hbspt || {};
window.hbspt.forms = window.hbspt.forms || {};
window.hbspt.forms.create = window.hbspt.forms.create || function () {};
`;

/** Fast budgets on hosted clones; full desktop profile only on local deep clones.
 *  Do NOT treat IS_FAST as "Vercel-only" — Render also uses IS_FAST_CLONE. */
const IS_FAST = IS_FAST_CLONE;
const NAVIGATION_TIMEOUT = IS_FAST ? 18_000 : 30_000;
const ROUTE_FETCH_TIMEOUT = IS_FAST ? 8_000 : 15_000;
/** Request types loaded natively by the browser and copied from the response event. */
const NATIVE_LOAD_TYPES = new Set(['image', 'font', 'media', 'script']);

/** Re-navigate if interaction recording / clicks drifted away from the requested page. */
async function restoreRequestedUrl(page: Page, pageUrl: string, reason: string, navUrl = pageUrl): Promise<boolean> {
  const wanted = pathnameOfUrl(pageUrl);
  let current = '';
  try { current = pathnameOfUrl(page.url()); } catch { current = ''; }
  if (pathnamesMatch(wanted, current)) return true;
  logger.warn(`  [ROUTE DRIFT] ${reason}: expected ${wanted}, got ${current || '(unknown)'} — restoring ${pageUrl}`);
  // Wait for the document, not for every tracker: a slow third-party frame can hold the
  // load event past the timeout (nuts.com), which used to drop the whole page capture
  // to the plain-HTML fallback. One retry covers a transient network stall.
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await page.goto(navUrl, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT });
      await page.waitForLoadState('load', { timeout: IS_FAST ? 8_000 : 15_000 }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: IS_FAST ? 4_000 : 10_000 }).catch(() => {});
      return pathnamesMatch(wanted, pathnameOfUrl(page.url()));
    } catch (err) {
      logger.warn(`  [ROUTE DRIFT] restore attempt ${attempt} failed: ${(err as Error).message}`);
    }
  }
  return false;
}

type FixedOffsetRule = { target: string; prop: 'padding-top' | 'margin-top' };

/**
 * Sites keep their header fixed on small screens and push the content below it with a
 * line of JS (nuts.com: `main.style.paddingTop = <header height>` under its lg
 * breakpoint). The capture runs at desktop width, where that never happens, so on a
 * phone or tablet the clone's first section slid under the header. Look at the page
 * once at phone width and note which element the site pads for the fixed bar; the
 * preview then pads it by the bar's live height at any width where a bar is fixed.
 */
export async function probeFixedHeaderOffsets(page: Page): Promise<FixedOffsetRule[] | null> {
  const desktop = page.viewportSize();
  if (!desktop || desktop.width < 700) return null;
  try {
    await page.evaluate(() => {
      // Page-structure elements a site would pad: html/body, top-level wrappers, main.
      const set = new Set<Element>([document.documentElement, document.body]);
      document.querySelectorAll('body > *, body > * > *, body > * > * > *, main, [role="main"]').forEach((el) => set.add(el));
      document.querySelectorAll('main, [role="main"]').forEach((m) => {
        for (let p = m.parentElement; p; p = p.parentElement) set.add(p);
      });
      (window as unknown as { __clonyfyOffsetProbe?: Array<[Element, string | null]> }).__clonyfyOffsetProbe = [...set]
        .filter((el) => !/^(SCRIPT|STYLE|LINK|META|NOSCRIPT|TEMPLATE)$/.test(el.tagName))
        .map((el) => [el, el.getAttribute('style')]);
    });
    await page.setViewportSize({ width: 390, height: Math.max(700, desktop.height) });
    await page.waitForTimeout(IS_FAST ? 600 : 1000);
    return await page.evaluate((): FixedOffsetRule[] => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      let bar = 0;
      for (const el of Array.from(document.body.querySelectorAll('*'))) {
        const cs = window.getComputedStyle(el);
        if (cs.position !== 'fixed' || cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.05) continue;
        const r = el.getBoundingClientRect();
        if (Math.abs(r.top) > 1 || r.width < vw * 0.9 || r.height < 20 || r.height > vh * 0.5) continue;
        bar = Math.max(bar, r.bottom);
      }
      if (bar <= 0) return [];
      const selectorFor = (el: Element): string => {
        if (el === document.documentElement) return 'html';
        if (el === document.body) return 'body';
        const unique = (id: string) => document.querySelectorAll(`#${CSS.escape(id)}`).length === 1;
        const parts: string[] = [];
        for (let cur: Element | null = el; cur && cur !== document.body; cur = cur.parentElement) {
          if (cur.id && unique(cur.id)) { parts.unshift(`#${CSS.escape(cur.id)}`); return parts.join(' > '); }
          let n = 1;
          for (let s = cur.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === cur.tagName) n++;
          parts.unshift(`${cur.tagName.toLowerCase()}:nth-of-type(${n})`);
        }
        return ['body', ...parts].join(' > ');
      };
      const before = (window as unknown as { __clonyfyOffsetProbe?: Array<[Element, string | null]> }).__clonyfyOffsetProbe || [];
      const scratch = document.createElement('div');
      const rules: FixedOffsetRule[] = [];
      for (const [el, was] of before) {
        if (!el.isConnected || el.getAttribute('style') === was) continue;
        scratch.setAttribute('style', was || '');
        for (const prop of ['padding-top', 'margin-top'] as const) {
          const now = (el as HTMLElement).style.getPropertyValue(prop).trim();
          const m = /^(\d+(?:\.\d+)?)px$/.exec(now);
          if (!m || scratch.style.getPropertyValue(prop).trim() === now) continue;
          const px = parseFloat(m[1]);
          const top = el.getBoundingClientRect().top + window.scrollY;
          // The site set exactly what clears the fixed bar.
          if (Math.abs(px - bar) <= 3 || Math.abs(px - (bar - top)) <= 3) rules.push({ target: selectorFor(el), prop });
        }
      }
      return rules.filter((r) => { try { return document.querySelectorAll(r.target).length === 1; } catch { return false; } });
    });
  } catch (err) {
    logger.debug(`  [FIXED OFFSET PROBE WARN] ${(err as Error).message}`);
    return null;
  } finally {
    await page.setViewportSize(desktop).catch(() => {});
  }
}

/** Store the probe's rules in the page (read by the preview runtime). */
function injectFixedHeaderOffsets(html: string, rules: FixedOffsetRule[]): string {
  const json = JSON.stringify({ rules }).replace(/</g, '\\u003c');
  const tag = `<script type="application/json" id="__clonyfy_fixed_offsets__" data-clonyfy-fixed-offsets>${json}</script>`;
  const idx = html.toLowerCase().lastIndexOf('</body>');
  return idx === -1 ? html + tag : html.slice(0, idx) + tag + html.slice(idx);
}

/**
 * In-page check (self-contained): clicking `el` must not leave the page. Real links,
 * elements inside or wrapping one (carousel slides are product cards), and form submit
 * buttons (a header search form's "Search") all navigate.
 */
/**
 * Full-screen interface layers (menu overlays, drawers, modals, backdrops) currently
 * open over the page. Marks each one with `data-clonyfy-cover` = `tag` the first time
 * it is seen, and returns how many visible layers carry no baseline mark — i.e. were
 * opened after `markCoveringLayers(page, 'base')` ran.
 */
async function markCoveringLayers(page: Page, tag: 'base' | 'new'): Promise<number> {
  return page.evaluate((mark: string) => {
    const vw = window.innerWidth, vh = window.innerHeight;
    const HINT = /(?:^|[\s_-])(?:nav|menu|overlay|modal|drawer|dialog|backdrop|popup|pop-?over|off-?canvas|lightbox|sidebar|panel)(?=[\s_-]|$)/i;
    let fresh = 0;
    for (const el of Array.from(document.body.querySelectorAll<HTMLElement>('*'))) {
      const r = el.getBoundingClientRect();
      if (r.width < vw * 0.5 || r.height < vh * 0.5) continue;
      const ix = Math.max(0, Math.min(vw, r.right) - Math.max(0, r.left));
      const iy = Math.max(0, Math.min(vh, r.bottom) - Math.max(0, r.top));
      if (ix * iy < vw * vh * 0.6) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.05) continue;
      const cls = typeof el.className === 'string' ? el.className : '';
      const ui = el.matches('[role="dialog"],[role="alertdialog"],[aria-modal="true"],dialog[open],[role="menu"]')
        || cs.position === 'fixed' || HINT.test(cls) || HINT.test(el.id || '');
      if (!ui) continue;
      // Slides of a carousel replace each other by design; that is not a layer left open.
      if (el.closest('[class*="splide"],[class*="swiper"],[class*="slick"],[class*="carousel"],[class*="slider"],[class*="slideshow"]')) continue;
      if (el.hasAttribute('data-clonyfy-cover')) {
        if (el.getAttribute('data-clonyfy-cover') !== 'base') fresh++;
        continue;
      }
      el.setAttribute('data-clonyfy-cover', mark);
      if (mark !== 'base') fresh++;
    }
    return fresh;
  }, tag).catch(() => 0);
}

/**
 * After a capture click, put the page back at rest: a menu / drawer / modal the click
 * opened (Webflow's nav never flips aria-expanded, so attribute checks miss it) would
 * otherwise cover the page in the snapshot and in every canvas frame captured later.
 * Tries Escape, then the same toggle again. Returns true when the page is clear.
 */
async function closeNewCoveringLayers(page: Page, toggle?: ReturnType<Page['locator']> | null): Promise<boolean> {
  if (!(await markCoveringLayers(page, 'new'))) return true;
  const vp = page.viewportSize();
  if (vp) await page.mouse.move(vp.width - 2, Math.round(vp.height * 0.6)).catch(() => {});
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(700);
  if (!(await markCoveringLayers(page, 'new'))) return true;
  if (toggle) {
    await toggle.click({ timeout: 1500, force: true, noWaitAfter: true }).catch(() => {});
    await page.waitForTimeout(900);
    if (!(await markCoveringLayers(page, 'new'))) return true;
  }
  logger.debug('  [REST] a layer opened by a capture click stayed open');
  return false;
}

/** Clears the marks `markCoveringLayers` left in the page. */
async function clearCoveringMarks(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.querySelectorAll('[data-clonyfy-cover]').forEach((el) => el.removeAttribute('data-clonyfy-cover'));
  }).catch(() => {});
}

type RootTheme = { el: 'html' | 'body'; attrs: Record<string, string | null>; classes: string[] }[];

/** Theme state of <html>/<body>: theme-ish attributes, theme-ish classes, color-scheme. */
function readRootTheme(): RootTheme {
  const ATTR = /^(?:data-)?(?:[\w-]*theme[\w-]*|[\w-]*color-?mode|[\w-]*colou?r-?scheme|mode|data-mode|data-bs-theme)$/i;
  const CLS = /^(?:dark|light|dark-mode|light-mode|darkmode|lightmode|theme-[\w-]+|[\w-]+-theme|is-dark|is-light|night|day)$/i;
  return (['html', 'body'] as const).map((name) => {
    const el = name === 'html' ? document.documentElement : document.body;
    const attrs: Record<string, string | null> = {};
    if (el) {
      for (const a of Array.from(el.attributes)) if (ATTR.test(a.name)) attrs[a.name] = a.value;
      attrs['style:color-scheme'] = el.style.getPropertyValue('color-scheme') || null;
    }
    const classes = el ? Array.from(el.classList).filter((c) => CLS.test(c)) : [];
    return { el: name, attrs, classes };
  });
}

/** Puts back the theme state read by readRootTheme; returns how many things changed. */
function restoreRootTheme(saved: { el: 'html' | 'body'; attrs: Record<string, string | null>; classes: string[] }[]): number {
  const ATTR = /^(?:data-)?(?:[\w-]*theme[\w-]*|[\w-]*color-?mode|[\w-]*colou?r-?scheme|mode|data-mode|data-bs-theme)$/i;
  const CLS = /^(?:dark|light|dark-mode|light-mode|darkmode|lightmode|theme-[\w-]+|[\w-]+-theme|is-dark|is-light|night|day)$/i;
  let changed = 0;
  for (const s of saved) {
    const el = s.el === 'html' ? document.documentElement : document.body;
    if (!el) continue;
    for (const a of Array.from(el.attributes)) {
      if (ATTR.test(a.name) && !(a.name in s.attrs)) { el.removeAttribute(a.name); changed++; }
    }
    for (const [name, value] of Object.entries(s.attrs)) {
      if (name === 'style:color-scheme') {
        if ((el.style.getPropertyValue('color-scheme') || null) !== value) {
          if (value) el.style.setProperty('color-scheme', value); else el.style.removeProperty('color-scheme');
          changed++;
        }
      } else if (value !== null && el.getAttribute(name) !== value) { el.setAttribute(name, value); changed++; }
    }
    for (const c of Array.from(el.classList)) if (CLS.test(c) && !s.classes.includes(c)) { el.classList.remove(c); changed++; }
    for (const c of s.classes) if (!el.classList.contains(c)) { el.classList.add(c); changed++; }
  }
  return changed;
}

/** A control that opens the site's menu / drawer / popup rather than changing content. */
function isMenuToggle(el: Element): boolean {
  if (el.closest('[aria-haspopup]:not([aria-haspopup="false"]),.w-nav-button,[class*="hamburger" i],[class*="burger" i],[class*="menu-button" i],[class*="menu-toggle" i],[class*="nav-toggle" i]')) return true;
  const label = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`;
  return /\b(?:menu|navigation|open nav)\b/i.test(label);
}

function isSafeClickTarget(el: Element): boolean {
  const realLink = (a: Element | null) => {
    if (!a) return false;
    const href = (a.getAttribute('href') || '').trim();
    return !!href && !href.startsWith('#') && !/^javascript:/i.test(href);
  };
  if (realLink(el.closest('a[href]'))) return false;
  if (Array.from(el.querySelectorAll('a[href]')).some(realLink)) return false;
  // Theme switches: clicking one saved the clone in the other theme (qlyra.co, dark site →
  // light snapshot with white nav text), and the choice persisted to every later page.
  const themeCtl = el.closest('button, [role="button"], [role="switch"], a, label, input') || el;
  const themeIds = `${themeCtl.id || ''} ${typeof (themeCtl as HTMLElement).className === 'string' ? (themeCtl as HTMLElement).className : ''}`;
  const themeLabel = `${themeCtl.getAttribute('aria-label') || ''} ${themeCtl.getAttribute('title') || ''} ${(themeCtl.textContent || '').trim().slice(0, 40)}`;
  if (/(?:theme|mode|scheme)[\s_-]*(?:toggle|switch|switcher|picker|selector|btn|button)|(?:toggle|switch)[\s_-]*(?:theme|mode|dark|light)|dark[\s_-]?mode|light[\s_-]?mode|night[\s_-]?mode|colou?r[\s_-]?scheme/i.test(themeIds)
    || /\b(?:theme|dark mode|light mode|night mode|dark theme|light theme|colou?r (?:mode|scheme)|appearance)\b/i.test(themeLabel)) return false;
  // Opens a modal dialog over the page (e.g. bento cards): a dialog left open
  // covers the page and freezes its menus for the rest of the capture.
  if (el.closest('[aria-haspopup="dialog"]')) return false;
  const control = el.closest('button, input') as HTMLButtonElement | HTMLInputElement | null;
  if (control) {
    const type = (control.getAttribute('type') || '').toLowerCase();
    if (type === 'submit' || type === 'image') return false;
    if (!type && control.tagName === 'BUTTON' && (control as HTMLButtonElement).form) return false;
  }
  // Store actions change the shop's state (a real cart), not the page.
  const label = `${el.textContent || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('name') || ''}`;
  if (/\badd[\s_-]*to[\s_-]*(?:cart|bag|basket)\b|\bbuy[\s_-]*(?:it[\s_-]*)?now\b|\bcheck[\s_-]*out\b|\bpre-?order\b/i.test(label)) return false;
  if (el.closest('form[action*="/cart"], [data-add-to-cart], [data-product-form]')) return false;
  return true;
}

/**
 * Run `fn` with main-frame navigations away from this page aborted, so a stray click
 * cannot swap the page being captured. Every other request still goes through the
 * capture's own handler (private-address block, local assets, script stubs).
 */
async function withNavigationBlocked<T>(page: Page, fn: () => Promise<T>): Promise<T> {
  const startUrl = page.url();
  const samePage = (url: string) => {
    try {
      const a = new URL(url);
      const b = new URL(startUrl);
      return a.origin === b.origin && a.pathname === b.pathname && a.search === b.search;
    } catch { return url === startUrl; }
  };
  const handler = async (route: Route) => {
    const req = route.request();
    if (req.isNavigationRequest() && req.frame() === page.mainFrame() && !samePage(req.url()) && !req.url().startsWith('about:')) {
      logger.debug(`  [NAV BLOCKED] ${req.url()}`);
      await route.abort('aborted').catch(() => {});
      return;
    }
    await route.fallback().catch(() => {});
  };
  await page.route('**/*', handler);
  try {
    return await fn();
  } finally {
    await page.unroute('**/*', handler).catch(() => {});
  }
}

// Server-side asset fetches identify as Clonyfy; the capture browser keeps its own user agent.
const USER_AGENT = CLONYFY_USER_AGENT;
const MAX_ASSET_BYTES = (IS_FAST ? 8 : 50) * 1024 * 1024; // Align with hosted persist cap so heroes survive.
const MAX_CSS_BYTES = (IS_FAST ? 5 : 25) * 1024 * 1024;
const SERVERLESS_DOM_ASSET_CAP = 800; // Save As: harvest more images on hosted.
const SHOPIFY_DOM_ASSET_CAP = 1200;
// Upper bound on CSS we scan for url()/image-set()/@import references. The old
// 500KB limit silently skipped ref-extraction for big bundles (Tailwind/CMS CSS
// routinely exceeds it), so fonts and background images they referenced never
// downloaded. 4MB covers virtually all real stylesheets while bounding regex cost.
const CSS_REF_SCAN_MAX_BYTES = 4 * 1024 * 1024;

function isShopifyLikeHost(hostname: string): boolean {
  const h = String(hostname || '').toLowerCase();
  return (
    h === 'shopify.com'
    || h === 'www.shopify.com'
    || h.endsWith('.shopify.com')
    || h.endsWith('.myshopify.com')
    || h === 'cdn.shopify.com'
    || h.includes('shopifycdn')
    || h.endsWith('.shopifycloud.com')
  );
}

/** Deeper lazy/scroll/media harvest for homepages and top-level marketing routes. */
function pageNeedsDeepMediaCapture(pageUrl: string): boolean {
  try {
    const u = new URL(pageUrl);
    if (isShopifyLikeHost(u.hostname)) return true;
    const path = (u.pathname || '/').replace(/\/+$/, '') || '/';
    // Homepages and top-level marketing routes need deep harvest on hosted clones.
    if (path === '/') return true;
    if (path.split('/').filter(Boolean).length <= 1) return true;
    return false;
  } catch {
    return false;
  }
}

function hashUrl(url: string): string {
  return createHash('sha1').update(url).digest('hex').slice(0, 16);
}

function assetFetchHeaders(pageUrl: string): Record<string, string> {
  let origin = '';
  try { origin = new URL(pageUrl).origin; } catch { /* ignore */ }
  return {
    'User-Agent': USER_AGENT,
    'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
    ...(origin ? { Referer: `${origin}/`, Origin: origin } : {}),
    'Accept-Language': 'en-US,en;q=0.9',
  };
}

function decodeHtmlUrl(value: string): string {
  return String(value || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

/**
 * Prefer a display-quality Shopify CDN URL without requesting the multi‑MB original.
 * Only rewrite when resize params already exist — bare brochure assets keep their path.
 */
function preferLargestSrcsetCandidate(url: string): string {
  try {
    const u = new URL(url);
    if (!/cdn\.shopify\.com$/i.test(u.hostname)
      && !/shopifycdn|shopifycloud|myshopify/i.test(u.hostname)
      && !/\.shopify\.com$/i.test(u.hostname)) {
      return url;
    }
    if (!u.searchParams.has('width') && !u.searchParams.has('height')) {
      return url;
    }
    const widthRaw = u.searchParams.get('width');
    const width = widthRaw ? Number(widthRaw) : NaN;
    u.searchParams.delete('height');
    u.searchParams.delete('crop');
    // Keep a bounded width so clones stay under the hosted media cap.
    if (!Number.isFinite(width) || width < 1200 || width > 2000) {
      u.searchParams.set('width', '1600');
    }
    if (!u.searchParams.has('quality')) u.searchParams.set('quality', '80');
    return u.href;
  } catch {
    return url;
  }
}

// One start tag; quoted values may hold `>` (Tailwind `[&>svg]:size-4`).
const START_TAG_RE = /<[a-zA-Z][\w:-]*(?:\s+[^\s"'>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>/g;
// Whole class tokens only: `lg:invisible` or `[&.is-open]:translate-y-0` are deliberate states.
const REVEAL_TOKEN_RE = /^(?:opacity-0|invisible|translate-y-(?:\d+|full)|delay-\d+)$/;

/**
 * Remove "hidden until JS" utility classes (scroll-reveal starts) from every tag except
 * interface layers capture marked `data-clonyfy-ui-hidden` — those stay hidden until
 * the visitor opens them, exactly as on the live site.
 */
export function stripRevealClasses(html: string): string {
  return String(html || '').replace(START_TAG_RE, (tag) => {
    if (/\sdata-clonyfy-ui-hidden\b/i.test(tag)) return tag;
    return tag.replace(/\bclass=(["'])([^"']*)\1/gi, (_m, q, cls) => {
      const next = String(cls).split(/\s+/).filter((t) => t && !REVEAL_TOKEN_RE.test(t)).join(' ');
      return `class=${q}${next}${q}`;
    });
  });
}

/**
 * Interface layers the site keeps hidden until the visitor opens them: menu and
 * search backdrops, dropdown panels, drawers, modals, tooltips. When this runs the page
 * is at rest (scrolled to the top, menus closed), so hidden now means hidden on the live
 * site too. Forcing them visible stacks translucent backdrops over the whole page
 * (nuts.com: grey screen with the Help dropdown stuck open). Mark them so every
 * reveal pass — here, the Save As bake and the preview patch — keeps their original
 * classes and state. Only layers hidden by their own style count: a child of a
 * not-yet-revealed section inherits `visibility:hidden` and must still be revealed.
 *
 * Runs in the page (self-contained). Called before the visibility pass and again right
 * before serialization when the nav recorder reloaded the page and the marks were lost.
 */
/**
 * Stop waiting on an in-page pass after `ms`. Its loop keeps a wall-clock budget, but a
 * page whose timers are starved (relume.ai/publish: heavy app JS) left one pass hanging
 * for 110s, so the whole page hit the 150s capture timeout and was dropped.
 */
async function capInPage<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const cap = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); });
  try {
    return await Promise.race([work, cap]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Marks (confirm=false) or confirms (confirm=true) first-viewport layers hidden at rest. */
function markRestHiddenAboveFold(confirm: boolean): number {
  const ATTR = 'data-clonyfy-rest-hidden';
  const SKIP = '[data-clonyfy-st],[data-clonyfy-sr],[data-clonyfy-anim],[data-aos],[data-framer-appear-id],[data-clonyfy-ui-hidden]';
  const vh = Math.max(1, window.innerHeight);
  const hiddenNow = (el: Element): boolean => {
    const cs = getComputedStyle(el);
    if (cs.display === 'none') return false;
    const parent = el.parentElement;
    const parentHidden = !!parent && (getComputedStyle(parent).visibility === 'hidden' || parseFloat(getComputedStyle(parent).opacity) <= 0.01);
    if (parentHidden) return false; // only the root of a hidden subtree
    return cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0.01;
  };
  const aboveFold = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    const top = r.top + window.scrollY;
    return r.width >= vh * 0.3 && r.height >= vh * 0.3 && top < vh * 0.5 && top > -vh;
  };
  let n = 0;
  if (!confirm) {
    if (window.scrollY > 4) return 0;
    document.querySelectorAll('body *').forEach((el) => {
      if (el.closest(SKIP)) return;
      if (!aboveFold(el) || !hiddenNow(el)) return;
      // A hidden box holding the page's only headline is an intro that has not run yet.
      if (el.querySelector('h1') && !Array.from(document.querySelectorAll('h1')).some((h) => !el.contains(h))) return;
      el.setAttribute(ATTR, '0');
      n++;
    });
    return n;
  }
  document.querySelectorAll(`[${ATTR}]`).forEach((el) => {
    if (hiddenNow(el) || getComputedStyle(el).visibility === 'hidden' || parseFloat(getComputedStyle(el).opacity) <= 0.01) {
      el.setAttribute(ATTR, '1');
      n++;
    } else {
      el.removeAttribute(ATTR);
    }
  });
  return n;
}

async function markHiddenUiLayers({ carouselSkip, settleMs }: { carouselSkip: string; settleMs: number }): Promise<number> {
  if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));
  const UI_HINT = /(?:^|[\s_-])(?:drop-?down|mega-?menu|sub-?menu|fly-?out|pop-?over|pop-?up|modal|drawer|backdrop|overlay|tooltip|off-?canvas|lightbox|dialog|search-results?)(?=[\s_-]|$)/i;
  const UI_ROLES = '[role="dialog"],[role="alertdialog"],[aria-modal="true"],[role="menu"],[role="listbox"],[role="tooltip"],dialog';
  const CHROME = 'header,nav,[role="banner"],[role="navigation"]';
  // Elements a recorded animation drives (and regions swapped from snapshots) keep
  // their own replay. A menu that merely sits in a timeline section (nuts.com's
  // whole header is one) is still a menu.
  const ANIMATED = '[data-clonyfy-sr],[data-clonyfy-anim],[data-aos],[data-framer-appear-id]';
  const TRACKED = '[data-clonyfy-st],[data-clonyfy-sa]';
  // Closed state of each marked layer, re-applied right before serialization.
  const w = window as unknown as { __clonyfyUiHidden?: Array<[Element, string | null, string | null]> };
  const closedState = (w.__clonyfyUiHidden = w.__clonyfyUiHidden || []);
  const collapsed = new Set<string>();
  const check = (el: HTMLElement) => {
    if (el.closest('[data-clonyfy-ui-hidden]') || el.closest(ANIMATED) || el.matches(TRACKED) || el.closest(carouselSkip)) return;
    const cs = window.getComputedStyle(el);
    if (cs.display === 'none') return;
    const parent = el.parentElement || ((el.getRootNode() as ShadowRoot).host as Element | undefined) || null;
    const parentHidden = !!parent && window.getComputedStyle(parent).visibility === 'hidden';
    const ownHidden = (cs.visibility === 'hidden' && !parentHidden) || parseFloat(cs.opacity) <= 0.01;
    if (!ownHidden) return;
    const hint = `${typeof el.className === 'string' ? el.className : ''} ${el.id || ''}`;
    const isLayer = el.matches(UI_ROLES)
      || (!!el.id && collapsed.has(el.id))
      || cs.position === 'fixed'
      || (cs.position === 'absolute' && (UI_HINT.test(hint) || !!el.closest(CHROME)));
    if (!isLayer) return;
    el.setAttribute('data-clonyfy-ui-hidden', '1');
    closedState.push([el, el.getAttribute('class'), el.getAttribute('style')]);
  };
  // Widgets render their modals inside shadow roots (Shopify's Shop sign-in / lead
  // capture popup and its backdrop); those are serialized too, so look inside.
  const visit = (root: Document | ShadowRoot) => {
    root.querySelectorAll('[aria-expanded="false"][aria-controls]').forEach((t) => {
      for (const id of String(t.getAttribute('aria-controls') || '').split(/\s+/)) if (id) collapsed.add(id);
    });
    root.querySelectorAll(root === document ? 'body *' : '*').forEach((node) => {
      check(node as HTMLElement);
      if ((node as Element).shadowRoot) visit((node as Element).shadowRoot as ShadowRoot);
    });
  };
  visit(document);
  return closedState.length;
}

/**
 * Animated graphics (product demos, bento cards) keep alternate states stacked in one
 * box — "Order summary" under "Thank you!", a price pill that flies across — and fade
 * between them. A capture taken mid-loop catches some of them half-faded; the Save As
 * reveal then forced every one to opacity 1, so the clone showed all states on top of
 * each other (see-through cards, stray labels) — something the real site never shows.
 *
 * 1. Finish in-flight CSS fades so nothing stays frozen half-transparent.
 * 2. In each stack of overlapping same-size siblings where one is faded, keep the
 *    most visible one and mark the others as hidden states.
 * 3. Inside a visible animated graphic, a fully transparent piece is a transient
 *    (pill, burst, cursor) waiting for its moment, not content to reveal.
 */
async function settleStateLayers({ carouselSkip }: { carouselSkip: string }): Promise<number> {
  try {
    for (const anim of document.getAnimations()) {
      const ctor = anim.constructor?.name || '';
      if (ctor !== 'CSSTransition' && ctor !== 'CSSAnimation') continue;
      const timing = anim.effect?.getComputedTiming?.();
      if (!timing || !Number.isFinite(Number(timing.endTime))) continue;
      try { anim.finish(); } catch { /* ignore */ }
    }
  } catch { /* getAnimations unsupported */ }
  await new Promise((r) => requestAnimationFrame(() => r(null)));

  const SKIP = '[data-clonyfy-ui-hidden],[data-clonyfy-stack-hidden],[data-clonyfy-st],[data-clonyfy-sr],[data-aos],[data-framer-appear-id],nav,header,footer,[role="navigation"],[role="dialog"]';
  const GRAPHIC = /(?:^|[\s_-])[\w-]*(?:graphic|illustration|lottie|animation|demo|mockup)(?:[\s_-]|$)/i;
  let marked = 0;
  const hide = (el: HTMLElement) => {
    if (el.hasAttribute('data-clonyfy-state-hidden')) return;
    el.setAttribute('data-clonyfy-state-hidden', '1');
    // Not !important: a recorded animation track attached later may still drive it.
    el.style.setProperty('opacity', '0');
    el.style.setProperty('visibility', 'hidden');
    marked++;
  };
  const isLayeredScene = (layers: HTMLElement[]): boolean => {
    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    const big = layers.filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width >= vw * 0.6 && r.height >= vh * 0.5;
    });
    if (big.length < 2) return false;
    const sets = layers.map((el) => new Set(String(el.getAttribute('class') || '').split(/\s+/).filter((t) => t && !t.startsWith('clonyfy-'))));
    return ![...sets[0]].some((t) => sets.every((set) => set.has(t)));
  };
  const opacityOf = (el: Element, cs: CSSStyleDeclaration) => (cs.visibility === 'hidden' ? 0 : parseFloat(cs.opacity) || 0);
  const skipped = (el: Element) => !!el.closest(SKIP) || !!el.closest(carouselSkip);

  // (2) Stacks of alternate states.
  const parents = new Set<Element>();
  document.querySelectorAll('body *').forEach((n) => { if (n.childElementCount >= 2) parents.add(n); });
  for (const parent of parents) {
    if (skipped(parent)) continue;
    const kids = Array.from(parent.children).filter((c) => !/^(?:SCRIPT|STYLE|TEMPLATE|LINK)$/.test(c.tagName)) as HTMLElement[];
    if (kids.length < 2 || kids.length > 12) continue;
    const info = kids.map((el) => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return { el, r, op: opacityOf(el, cs), shown: cs.display !== 'none' && r.width >= 8 && r.height >= 8 };
    }).filter((k) => k.shown);
    const used = new Set<HTMLElement>();
    for (const a of info) {
      if (used.has(a.el)) continue;
      const group = [a];
      for (const b of info) {
        if (b === a || used.has(b.el)) continue;
        const ix = Math.max(0, Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left));
        const iy = Math.max(0, Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top));
        const areaA = a.r.width * a.r.height; const areaB = b.r.width * b.r.height;
        const small = Math.min(areaA, areaB); const big = Math.max(areaA, areaB);
        if (ix * iy >= small * 0.6 && big <= small * 2.2) group.push(b);
      }
      if (group.length < 2) continue;
      group.forEach((g) => used.add(g.el));
      // A full-screen scene of distinct layers (background, 3D canvas, headline) is one
      // composition, not alternate states — hiding all but one blanked the hero.
      if (isLayeredScene(group.map((g) => g.el))) continue;
      // Only stacks that are actually switching states (one member not fully shown).
      if (group.every((g) => g.op >= 0.99)) continue;
      const winner = group.reduce((best, g) => (g.op > best.op ? g : best), group[0]);
      if (winner.op < 0.05) continue; // nothing painted yet: leave to the reveal pass
      // A text block under a bare decoration is unrevealed content, not an alternate state.
      const hasText = (el: HTMLElement) => (el.textContent || '').replace(/\s+/g, '').length > 0;
      const winnerText = hasText(winner.el);
      for (const g of group) if (g !== winner && (winnerText || !hasText(g.el))) hide(g.el);
      if (winner.op < 0.99) winner.el.style.setProperty('opacity', '1', 'important');
    }
  }

  // (2b) Crossfades: the site's script set `opacity: 0` on one child and `opacity: 1` on
  // its sibling — a two-state control (e.g. a story button: "Read the story" text
  // vs the "+" icon). That's a state, not an entrance stuck at its start; the reveal
  // passes forced both sides on ("+Re" on every row).
  const inlineOpacity = (el: HTMLElement) => {
    const v = el.style.getPropertyValue('opacity');
    return v === '' ? null : parseFloat(v);
  };
  for (const parent of parents) {
    if (skipped(parent)) continue;
    const kids = Array.from(parent.children) as HTMLElement[];
    if (kids.length < 2 || kids.length > 6) continue;
    const ops = kids.map(inlineOpacity);
    const onRects = kids.filter((_, i) => ops[i] !== null && ops[i]! >= 0.99).map((el) => el.getBoundingClientRect());
    if (!onRects.length) continue;
    // Both sides share one spot; side-by-side siblings (a staggered list mid-reveal) don't.
    const overlapsOn = (r: DOMRect) => onRects.some((q) => (
      Math.min(r.right, q.right) - Math.max(r.left, q.left) > 1 && Math.min(r.bottom, q.bottom) - Math.max(r.top, q.top) > 1
    ));
    const off = kids.filter((el, i) => ops[i] !== null && ops[i]! <= 0.01
      && getComputedStyle(el).display !== 'none' && overlapsOn(el.getBoundingClientRect()));
    if (!off.length) continue;
    // Mark both sides (not hide): the reveal passes leave them alone, and a replayed
    // click that swaps their inline opacities still drives the crossfade.
    kids.forEach((el, i) => { if (ops[i] !== null) el.setAttribute('data-clonyfy-crossfade', ''); });
    marked += off.length;
  }

  // (3) Transient pieces inside visible animated graphics.
  document.querySelectorAll('body *').forEach((node) => {
    const el = node as HTMLElement;
    if (el.hasAttribute('data-clonyfy-state-hidden') || skipped(el)) return;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || opacityOf(el, cs) > 0.01) return;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return;
    // The graphic's own lazy/fade-in wrapper is content to reveal, not a transient.
    if (GRAPHIC.test(String(el.className || '')) && !String(el.className || '').includes('__')) return;
    let host: Element | null = el.parentElement;
    for (let i = 0; host && i < 10; i++, host = host.parentElement) {
      if (!GRAPHIC.test(typeof host.className === 'string' ? host.className : '')) continue;
      const hcs = getComputedStyle(host);
      if (hcs.visibility !== 'hidden' && parseFloat(hcs.opacity) > 0.05) { hide(el); }
      return;
    }
  });
  return marked;
}

/**
 * Save As–level bake: keep text and media visible without site JS.
 * Mirrors browser "Webpage, Complete" — freeze what was painted, don't re-hide it.
 */
export function bakeStaticMediaVisibility(html: string): string {
  let out = String(html || '');
  if (!out || /id=["']clonyfy-static-media-bake["']/.test(out)) return out;

  // Prefer eager loading so preview does not wait for IO that never fires.
  out = out.replace(/\sloading=(["'])lazy\1/gi, ' loading="eager"');

  // Strip common "hidden until JS" utility classes from the static snapshot — except on
  // interface layers capture marked as hidden by design (menus, backdrops, modals).
  out = stripRevealClasses(out);

  // `UI` = not inside an interface layer that stays hidden until opened.
  const UI = ':not([data-clonyfy-ui-hidden]):not([data-clonyfy-ui-hidden] *):not([data-clonyfy-state-hidden]):not([data-clonyfy-state-hidden] *):not([data-clonyfy-crossfade]):not([data-clonyfy-crossfade] *):not([data-clonyfy-rest-hidden="1"]):not([data-clonyfy-rest-hidden="1"] *)';
  const bakeCss = `<style id="clonyfy-static-media-bake">
html,body,#__next,#root{opacity:1!important;visibility:visible!important}
html.js,html.no-js,body.preload,body.loading,body.no-js{opacity:1!important;visibility:visible!important}
[data-clonyfy-stack-hidden],[data-clonyfy-stack-hidden] *{display:none!important;visibility:hidden!important;opacity:0!important;pointer-events:none!important}
[data-clonyfy-state-hidden]:not([data-clonyfy-sa]):not([data-clonyfy-st]):not([data-clonyfy-anim]){visibility:hidden!important;opacity:0!important;pointer-events:none!important}
.opacity-0${UI},[class*="opacity-0"]:not([aria-hidden="true"]):not([data-clonyfy-stack-hidden])${UI}{opacity:1!important;visibility:visible!important}
.invisible:not([aria-hidden="true"]):not([data-clonyfy-stack-hidden])${UI}{visibility:visible!important}
[style*="opacity:0"]:not([aria-hidden="true"]):not([data-clonyfy-stack-hidden])${UI},[style*="opacity: 0"]:not([aria-hidden="true"]):not([data-clonyfy-stack-hidden])${UI}{opacity:1!important;visibility:visible!important}
[style*="visibility:hidden"]:not([aria-hidden="true"]):not([data-clonyfy-stack-hidden])${UI},[style*="visibility: hidden"]:not([aria-hidden="true"]):not([data-clonyfy-stack-hidden])${UI}{visibility:visible!important}
[data-aos]:not([aria-hidden="true"]):not([data-clonyfy-stack-hidden]),[data-framer-appear-id]:not([aria-hidden="true"]):not([data-clonyfy-stack-hidden]){opacity:1!important;visibility:visible!important}
[data-aos]:not([aria-hidden="true"]):not([data-clonyfy-stack-hidden]):not([style*="opacity: 1"][style*="rotate"]):not([style*="opacity:1"][style*="rotate"]):not([style*="opacity: 1"][style*="skew"]):not([style*="opacity:1"][style*="skew"]),[data-framer-appear-id]:not([aria-hidden="true"]):not([data-clonyfy-stack-hidden]):not([style*="opacity: 1"][style*="rotate"]):not([style*="opacity:1"][style*="rotate"]):not([style*="opacity: 1"][style*="skew"]):not([style*="opacity:1"][style*="skew"]){transform:none!important}
img${UI},picture${UI},video${UI},source${UI}{opacity:1!important;visibility:visible!important}
img[hidden],picture[hidden],video[hidden]{display:revert!important}
</style>`;

  if (/<head[^>]*>/i.test(out)) {
    out = out.replace(/<head[^>]*>/i, (m) => `${m}${bakeCss}`);
  } else if (/<html[^>]*>/i.test(out)) {
    out = out.replace(/<html[^>]*>/i, (m) => `${m}<head>${bakeCss}</head>`);
  } else {
    out = bakeCss + out;
  }
  return out;
}

/** Brochure assets live in React Router JSON as plain URL strings — not always as <img>/<video> yet. */
function extractShopifyBrochureAssetUrls(html: string): string[] {
  const text = String(html || '').replace(/\\u0026/g, '&').replace(/&amp;/gi, '&');
  const re = /https:\/\/cdn\.shopify\.com\/b\/shopify-brochure2-assets\/[a-f0-9]+\.(?:png|jpe?g|webp|avif|svg|gif|mp4|webm|mov)(?:\?[^"'\\\s]*)?/gi;
  return [...new Set([...text.matchAll(re)].map((m) => m[0]))];
}

function isShopifyBrochureImageUrl(url: string): boolean {
  return /cdn\.shopify\.com\/b\/shopify-brochure2-assets\/[a-f0-9]+\.(?:png|jpe?g|webp|avif|svg|gif)(?:\?|$)/i.test(url);
}

function isShopifyBrochureVideoUrl(url: string): boolean {
  return /cdn\.shopify\.com\/b\/shopify-brochure2-assets\/[a-f0-9]+\.(?:mp4|webm|mov)(?:\?|$)/i.test(url);
}

/** Map video URL → following poster/image URL in brochure payload order. */
function shopifyVideoPosterMap(html: string): Map<string, string> {
  const text = String(html || '').replace(/\\u0026/g, '&').replace(/&amp;/gi, '&');
  const tokens = [...text.matchAll(/https:\/\/cdn\.shopify\.com\/b\/shopify-brochure2-assets\/[a-f0-9]+\.(?:png|jpe?g|webp|avif|svg|gif|mp4|webm|mov)(?:\?[^"'\\\s]*)?/gi)].map((m) => m[0]);
  const map = new Map<string, string>();
  for (let i = 0; i < tokens.length; i++) {
    if (!isShopifyBrochureVideoUrl(tokens[i])) continue;
    for (let j = i + 1; j < Math.min(i + 6, tokens.length); j++) {
      if (isShopifyBrochureImageUrl(tokens[j]) && /\.(?:png|jpe?g|webp|avif)(?:\?|$)/i.test(tokens[j])) {
        map.set(tokens[i], tokens[j]);
        // Also key by basename hash so source.src variants match.
        const hash = tokens[i].match(/\/([a-f0-9]+)\.(?:mp4|webm|mov)/i)?.[1];
        if (hash) map.set(hash, tokens[j]);
        break;
      }
    }
  }
  return map;
}

function shouldSkipAsset(url: string): boolean {
  return SKIP_ASSET_PATTERNS.some((p) => p.test(url));
}

function shouldReportConsoleError(text: string): boolean {
  // Browser "failed to load resource" console lines are usually source-site
  // broken images/beacons. They are handled through asset fallback/rewriting and
  // should not make the clone health panel look broken.
  return !/^Failed to load resource:/i.test(text);
}

function shouldReportPageError(message: string): boolean {
  // Several source sites ship noisy third-party/template scripts that throw this
  // while the rendered DOM is still usable. Keep it in debug logs, but don't
  // count it as a clone script issue.
  const clean = message.trim();
  return !/^Invalid or unexpected token$/i.test(clean)
    && !/^__name is not defined$/i.test(clean);
}

function isImageLikeRequest(url: string, resourceType: string): boolean {
  if (resourceType === 'image') return true;
  try {
    const ext = extname(new URL(url.split('?')[0]).pathname).toLowerCase();
    return ['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.ico', '.avif'].includes(ext);
  } catch {
    return false;
  }
}

// Matches an image-set()/-webkit-image-set() call, capturing its inner args.
// Tolerates one level of nested parens so url(...) and type(...) inside don't
// truncate the match.
const IMAGE_SET_RE = /(-webkit-)?image-set\(((?:[^()]|\([^()]*\))*)\)/gi;

// Extract url() references from CSS text
export function extractCssUrls(css: string): string[] {
  const urls: string[] = [];
  const re = /url\(\s*(['"]?)([^'")\s]+)\1\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css)) !== null) {
    const u = m[2];
    if (!shouldSkipAsset(u)) urls.push(u);
  }
  // @import "url" and @import url(...)
  const importRe = /@import\s+(?:url\(\s*)?['"]([^'"]+)['"]/g;
  while ((m = importRe.exec(css)) !== null) {
    if (!shouldSkipAsset(m[1])) urls.push(m[1]);
  }
  // image-set() bare-string candidates: image-set('a.webp' 1x, 'b.webp' 2x).
  // The url() forms inside image-set are already captured by the url() pass
  // above; this picks up the string-only syntax that pass misses. Skip strings
  // that are type() hints (e.g. 'image/avif').
  while ((m = IMAGE_SET_RE.exec(css)) !== null) {
    const inner = m[2];
    const strRe = /(['"])([^'"]+)\1/g;
    let sm: RegExpExecArray | null;
    while ((sm = strRe.exec(inner)) !== null) {
      const u = sm[2];
      if (u.includes('/') && !u.startsWith('image/') && !shouldSkipAsset(u)) urls.push(u);
    }
  }
  return [...new Set(urls)];
}

// Rewrite url() references in CSS text
/** Shopify cart endpoints (cart.js, cart.json, cart/add.js …) — never a page or asset. */
const SHOPIFY_CART_PATH = /^\/cart(?:\.js|\.json|\/(?:add|change|update|clear)\.js(?:on)?)$/;
function isShopifyCartUrl(url: string): boolean {
  try { return SHOPIFY_CART_PATH.test(new URL(url).pathname); } catch { return false; }
}
const EMPTY_SHOPIFY_CART = JSON.stringify({ token: '', note: null, attributes: {}, item_count: 0, items: [], total_price: 0, original_total_price: 0, total_discount: 0, total_weight: 0, items_subtotal_price: 0, cart_level_discount_applications: [], requires_shipping: false, currency: '', sections: {} });
/** Real cart calls allowed per store per clone; the rest are answered locally. */
const SHOPIFY_CART_ORIGIN_BUDGET = 40;
const shopifyCartCalls = new Map<string, number>();
const shopifyCartLimited = new Set<string>();

function mapAssetUrl(url: string, assetMap: Map<string, string>, baseUrl?: string): string | null {
  const clean = url.split('?')[0].split('#')[0];
  const direct = assetMap.get(url) ?? assetMap.get(clean);
  if (direct) return direct;

  if (baseUrl) {
    try {
      const abs = new URL(url, baseUrl).href;
      return assetMap.get(abs) ?? assetMap.get(abs.split('?')[0].split('#')[0]) ?? null;
    } catch { /* leave unparseable CSS values unchanged */ }
  }

  return null;
}

export function rewriteCssUrls(css: string, assetMap: Map<string, string>, baseUrl?: string): string {
  return css.replace(/url\(\s*(['"]?)([^'")\s]+)\1\s*\)/g, (match, quote, url) => {
    const mapped = mapAssetUrl(url, assetMap, baseUrl);
    return mapped ? `url(${quote}${mapped}${quote})` : match;
  }).replace(/@import\s+(?:url\(\s*)?(?:(['"])([^'")]+)\1|([^'")\s;]+))\s*\)?/g, (match, _quote, quotedUrl, bareUrl) => {
    const url = quotedUrl || bareUrl;
    const mapped = mapAssetUrl(url, assetMap, baseUrl);
    return mapped ? match.replace(url, mapped) : match;
  }).replace(IMAGE_SET_RE, (match, prefix, inner) => {
    // Rewrite bare-string image-set URLs. url() forms inside were already
    // localized by the url() pass above (mapAssetUrl returns null for an
    // already-local path, so they pass through unchanged here).
    const newInner = inner.replace(/(['"])([^'"]+)\1/g, (m: string, q: string, url: string) => {
      if (!url.includes('/') || url.startsWith('image/')) return m;
      const mapped = mapAssetUrl(url, assetMap, baseUrl);
      return mapped ? `${q}${mapped}${q}` : m;
    });
    return `${prefix || ''}image-set(${newInner})`;
  });
}

export interface CaptureHooks {
  onArtifactWritten?: (event: ArtifactWrittenEvent) => Promise<void>;
  /** When the crawler gives up on this page (ms timestamp); optional steps fit inside it. */
  deadline?: number;
  /**
   * The address to open when it differs from the page's key only by a trailing slash
   * (`/choicy/` vs `/choicy`). Relative asset URLs resolve against the directory, and
   * servers that answer both forms without a redirect broke every CSS/image on `/choicy`.
   */
  navUrl?: string;
  /**
   * Maps a link on another host of the same site to the site's own URL when that host
   * is an alias (shop.nuts.com/x → 301 nuts.com/x); null for any other host.
   */
  siteLinkResolver?: (link: string) => Promise<string | null>;
  /** Called once the page has loaded with the links found so far, before the long capture. */
  onEarlyLinks?: (links: string[], navLinks: string[]) => void;
}

const CONTAINER_TAGS = 'div|ul|ol|span|nav|section|select|tbody|dl|aside';
const EMPTY_CONTAINER_RE = new RegExp(`<(${CONTAINER_TAGS})\\b([^>]*)>\\s*</\\1\\s*>`, 'gi');
const INLINE_SCRIPT_RE = /<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi;

function cssAttrValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Selectors for elements that are empty in the server HTML and referenced (by id or
 * data-* attribute name) from an inline script — i.e. filled in client-side.
 */
export function findScriptBuiltContainers(serverHtml: string): string[] {
  if (!serverHtml) return [];
  let scripts = '';
  for (const m of serverHtml.matchAll(INLINE_SCRIPT_RE)) scripts += `${m[1]}\n`;
  if (!scripts) return [];
  const out = new Set<string>();
  for (const m of serverHtml.matchAll(EMPTY_CONTAINER_RE)) {
    const attrs = m[2] || '';
    const id = attrs.match(/\bid\s*=\s*["']([^"']+)["']/i)?.[1];
    if (id && scripts.includes(id)) {
      out.add(`[id="${cssAttrValue(id)}"]`);
      continue;
    }
    for (const d of attrs.matchAll(/\b(data-[a-z0-9_-]+)(?:\s*=\s*["']([^"']*)["'])?/gi)) {
      const name = d[1];
      if (!scripts.includes(name)) continue;
      out.add(d[2] != null ? `${m[1]}[${name}="${cssAttrValue(d[2])}"]` : `${m[1]}[${name}]`);
      break;
    }
    if (out.size >= 50) break;
  }
  return [...out];
}

export async function capturePage(
  context: BrowserContext,
  pageUrl: string,
  assetsDir: string,
  hooks: CaptureHooks = {},
): Promise<{ record: PageRecord; links: string[]; navLinks: string[] }> {
  ensurePlaceholderAsset(assetsDir);
  // Time left before the crawler abandons this page. Optional recordings (scroll
  // animations, nav menus) take what fits and keep partial results, so a slow site
  // never loses the whole page to one slow step.
  const deadline = hooks.deadline ?? Date.now() + 150_000;
  const navUrl = hooks.navUrl || pageUrl;
  const stepBudget = (want: number, reserve: number) => Math.max(0, Math.min(want, deadline - Date.now() - reserve));
  const deepMedia = pageNeedsDeepMediaCapture(pageUrl);
  // Marketing/deep pages need deeper scroll even on hosted fast clones.
  const fastScroll = IS_FAST && !deepMedia;
  const domAssetCap = deepMedia
    ? (IS_FAST ? SHOPIFY_DOM_ASSET_CAP : 900)
    : (IS_FAST ? SERVERLESS_DOM_ASSET_CAP : Infinity);
  const maxAssetBytes = deepMedia && IS_FAST
    ? Math.max(MAX_ASSET_BYTES, 8 * 1024 * 1024)
    : MAX_ASSET_BYTES;
  const page = await context.newPage();
  // Debug aid: reproduce slow hosted capture machines locally (e.g. CLONYFY_CPU_THROTTLE=4).
  const cpuThrottle = Number(process.env.CLONYFY_CPU_THROTTLE || 0);
  if (cpuThrottle > 1) {
    await context.newCDPSession(page)
      .then((cdp) => cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuThrottle }))
      .catch(() => {});
  }
  await page.setExtraHTTPHeaders({
    'Accept-Language': 'en-US,en;q=0.9',
  });
  await page.addInitScript(() => {
    const win = window as Window & { __name?: <T>(value: T) => T };
    win.__name ||= (value) => value;
  });
  // Shopify (and many brochure sites) gate images behind IntersectionObserver.
  // Force every observation to report intersecting so lazy loaders populate src
  // before we snapshot HTML.
  await page.addInitScript(() => {
    try {
      const IO = window.IntersectionObserver;
      if (!IO) return;
      window.IntersectionObserver = class ForcedIntersectingObserver {
        readonly root: Element | Document | null = null;
        readonly rootMargin: string = '0px';
        readonly thresholds: ReadonlyArray<number> = [0];
        private readonly cb: IntersectionObserverCallback;
        constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
          this.cb = callback;
          this.root = (options?.root as Element | Document | null) ?? null;
          this.rootMargin = options?.rootMargin || '0px';
          this.thresholds = options?.threshold == null
            ? [0]
            : Array.isArray(options.threshold) ? options.threshold : [options.threshold];
        }
        observe(target: Element) {
          const rect = target.getBoundingClientRect();
          const entry = {
            time: performance.now(),
            target,
            isIntersecting: true,
            intersectionRatio: 1,
            boundingClientRect: rect,
            intersectionRect: rect,
            rootBounds: null,
          } as IntersectionObserverEntry;
          queueMicrotask(() => {
            try { this.cb([entry], this as unknown as IntersectionObserver); } catch { /* ignore site handler errors */ }
          });
        }
        unobserve() {}
        disconnect() {}
        takeRecords(): IntersectionObserverEntry[] { return []; }
      } as unknown as typeof IntersectionObserver;
    } catch { /* ignore */ }
  });

  const networkLog: NetworkEntry[] = [];
  const assetMap = new Map<string, string>(); // original URL -> /_assets/filename
  const pendingAssets: Array<() => Promise<void>> = [];
  const processedCssRefs = new Set<string>();
  const consoleErrors: string[] = [];
  // Track CSS local paths -> original text so we can rewrite url() refs after all assets are known
  const cssFilesForRewrite = new Map<string, { localPath: string; cssText: string; sourceUrl: string }>();

  const failedAssets = new Set<string>();
  const failedAssetReasons: Record<string, string> = {};
  const markFailed = (url: string, reason: string) => {
    if (!url) return;
    failedAssets.add(url);
    if (!failedAssetReasons[url]) failedAssetReasons[url] = reason;
  };
  let assetsIntercepted = 0;
  let assetsSaved = 0;
  let assetsSkipped = 0;
  let networkRequests = 0;

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      logger.debug(`  [CONSOLE ERROR] ${text}`);
      if (shouldReportConsoleError(text)) {
        consoleErrors.push(text);
      }
    }
  });

  // URLs whose JSON responses caused a pageerror - stub them as {} on second pass
  const cmsJsonStubs = new Set<string>();

  page.on('pageerror', (err) => {
    const text = `PageError: ${err.message}`;
    if (shouldReportPageError(err.message)) {
      consoleErrors.push(text);
      logger.debug(`  [PAGE ERROR] ${err.message}`);
    } else {
      logger.debug(`  [PAGE ERROR IGNORED] ${err.message}`);
    }
    // "Invalid or unexpected token" almost always comes from eval()/template-literal
    // processing of a JSON API response that contains backticks or unescaped chars.
    // Track the most-recently-seen JSON XHR URLs so we can stub them if needed.
    if (/invalid or unexpected token/i.test(err.message)) {
      for (const entry of networkLog) {
        if (entry.contentType.includes('application/json') && entry.method !== 'CONSOLE_ERROR') {
          cmsJsonStubs.add(entry.url);
        }
      }
    }
  });

  async function notifyArtifactWritten(relPath: string, absPath: string) {
    if (!hooks.onArtifactWritten) return;
    try {
      await hooks.onArtifactWritten({ relPath, absPath, kind: 'asset' });
    } catch (err) {
      logger.warn(`  [OFFLOAD] ${relPath}: ${(err as Error).message}`);
    }
  }

  async function saveAsset(url: string, body: Buffer, contentType: string, forceCss = false): Promise<string | null> {
    if (shouldSkipAsset(url)) return null;
    const maxBytes = (forceCss || contentType.includes('text/css')) ? MAX_CSS_BYTES : maxAssetBytes;
    if (body.length > maxBytes) {
      logger.debug(`  [ASSET SKIP] ${url} - too large (${(body.length / 1024 / 1024).toFixed(1)}MB > ${(maxBytes / 1024 / 1024).toFixed(0)}MB)`);
      markFailed(url, 'too_large');
      return null;
    }
    try {
      const cleanUrl = url.split('?')[0].split('#')[0];
      const extFromPath = extname(new URL(cleanUrl).pathname).toLowerCase();
      const extFromMime = mime.extension(contentType);
      const ext = forceCss ? '.css' : (extFromPath || (extFromMime ? `.${extFromMime}` : '.bin'));
      // Content-hash filenames: identical bytes from different CDN URLs share one file
      // and do not double-count against the serverless asset budget.
      const contentHash = createHash('sha1').update(body).digest('hex').slice(0, 16);
      const filename = `${contentHash}${ext}`;
      const localPath = join(assetsDir, filename);
      const webPath = `/_assets/${filename}`;
      mkdirSync(assetsDir, { recursive: true });

      const isCss = forceCss || ext === '.css' || contentType.includes('text/css');
      const isFont = contentType.includes('font') || /\.(woff2?|ttf|otf|eot)(\?|$)/i.test(ext);
      const isImage = contentType.startsWith('image/')
        || /\.(avif|bmp|gif|ico|jpe?g|png|svg|webp)(\?|$)/i.test(ext);
      const needsWrite = !existsSync(localPath);
      // Prioritize CSS, fonts, and images so soft budget does not drop visible media.
      // Existing content-hash file: map URL without reserving more budget.
      if (needsWrite && !reserveServerlessAssetBytes(body.length, { priority: isCss || isFont || isImage })) {
        logger.warn(`  [ASSET BUDGET] Skipping ${url.split('/').pop()} — serverless asset budget (${Math.round(SERVERLESS_ASSET_BUDGET_BYTES / 1024 / 1024)} MB) reached`);
        markFailed(url, 'budget');
        return null;
      }

      if (isCss) {
        const cssText = body.toString('utf8');
        if (needsWrite) {
          writeFileSync(localPath, body);
          assetsSaved++;
          logger.debug(`  [CSS]   ${webPath}  <-  ${url}  (${(body.length / 1024).toFixed(1)}KB, will rewrite urls)`);
          await notifyArtifactWritten(`public/_assets/${filename}`, localPath);
        }
        cssFilesForRewrite.set(webPath, { localPath, cssText, sourceUrl: url });
      } else {
        if (needsWrite) {
          writeFileSync(localPath, body);
          assetsSaved++;
          logger.debug(`  [ASSET] ${webPath}  <-  ${url}  (${(body.length / 1024).toFixed(1)}KB, ${contentType.split(';')[0]})`);
          await notifyArtifactWritten(`public/_assets/${filename}`, localPath);
        }
      }

      assetMap.set(url, webPath);
      assetMap.set(cleanUrl, webPath);
      try {
        const u = new URL(url);
        assetMap.set(u.pathname, webPath);
        // Register Shopify CDN URL without width/height so all srcset variants map.
        if (/cdn\.shopify\.com$/i.test(u.hostname) || /shopifycdn|shopifycloud|myshopify/i.test(u.hostname)) {
          const bare = new URL(u.href);
          bare.searchParams.delete('width');
          bare.searchParams.delete('height');
          bare.searchParams.delete('crop');
          bare.searchParams.delete('quality');
          assetMap.set(bare.href, webPath);
          assetMap.set(bare.pathname, webPath);
        }
      } catch { /* ignore */ }
      return webPath;
    } catch (err) {
      logger.warn(`  [ASSET FAIL] ${url}: ${(err as Error).message}`);
      markFailed(url, 'error');
      return null;
    }
  }

  function enqueueCssReferences(cssText: string, sourceUrl: string): void {
    if (processedCssRefs.has(sourceUrl)) return;
    processedCssRefs.add(sourceUrl);

    const cssUrls = extractCssUrls(cssText);
    if (cssUrls.length > 0) {
      logger.debug(`  [CSS REFS] ${cssUrls.length} url() references in ${sourceUrl}`);
    }

    for (const cssUrl of cssUrls) {
      pendingAssets.push(async () => {
        try {
          const absUrl = new URL(cssUrl, sourceUrl).href;
          if (assetMap.has(absUrl)) return;
          const r = await safeFetch(absUrl, { headers: assetFetchHeaders(pageUrl), signal: AbortSignal.timeout(10_000) });
          if (!r.ok) {
            logger.debug(`  [CSS REF FAIL] ${absUrl} -> HTTP ${r.status}`);
            markFailed(absUrl, `http_status:${r.status}`);
            return;
          }

          const contentType = r.headers.get('content-type') ?? '';
          const pathExt = extname(new URL(absUrl.split('?')[0]).pathname).toLowerCase();
          const isCssRef = contentType.includes('text/css') || pathExt === '.css';
          const maxBytes = isCssRef ? MAX_CSS_BYTES : maxAssetBytes;
          const len = Number(r.headers.get('content-length') || 0);
          if (len > maxBytes) {
            logger.debug(`  [CSS REF SKIP] ${absUrl} - too large (${(len / 1024 / 1024).toFixed(1)}MB > ${(maxBytes / 1024 / 1024).toFixed(0)}MB)`);
            markFailed(absUrl, 'too_large');
            return;
          }

          const subBuf = Buffer.from(await r.arrayBuffer());
          const saved = await saveAsset(absUrl, subBuf, contentType, isCssRef);
          if (!saved) {
            logger.debug(`  [CSS REF SKIP] ${absUrl}`);
            if (!failedAssets.has(absUrl)) markFailed(absUrl, 'error');
            return;
          }

          if (isCssRef && subBuf.length < CSS_REF_SCAN_MAX_BYTES) {
            enqueueCssReferences(subBuf.toString('utf8'), absUrl);
          }
        } catch (err) {
          // Transient CSS url() fetch failures — leave absolute URL for browser.
          logger.debug(`  [CSS REF ERR] ${cssUrl}: ${(err as Error).message}`);
        }
      });
    }
  }

  // Intercept all network traffic
  await page.route('**/*', async (route) => {
    const req = route.request();
    const resourceType = req.resourceType();
    const url = req.url();
    networkRequests++;

    // Subresources, redirects and crawled links can point at internal hosts
    // even when the clone target itself is public.
    if (!(await isPublicUrl(url))) {
      logger.debug(`  [BLOCKED private address] ${url}`);
      await route.abort('blockedbyclient');
      return;
    }

    if (shouldSkipAsset(url)) {
      assetsSkipped++;
      await route.continue();
      return;
    }

    // Shell/canvas/video replacements write img.src="/_assets/…". On a live
    // origin that path 404s (e.g. remakeit.io/_assets/shell_*.png), which
    // crashes Next/React hydration into __next_error__. Serve from disk first.
    try {
      const assetUrl = new URL(url);
      if (assetUrl.pathname.startsWith('/_assets/')) {
        const name = basename(decodeURIComponent(assetUrl.pathname));
        if (name && name !== '_assets' && !name.includes('..')) {
          const localPath = join(assetsDir, name);
          if (existsSync(localPath)) {
            const ext = extname(name).toLowerCase();
            const contentType = (mime.lookup(ext) as string)
              || (ext === '.png' ? 'image/png'
                : ext === '.svg' ? 'image/svg+xml'
                : 'application/octet-stream');
            await route.fulfill({
              status: 200,
              contentType,
              body: readFileSync(localPath),
            });
            return;
          }
        }
      }
    } catch { /* fall through to normal fetch */ }

    if (resourceType === 'script' && SCRIPT_STUB_PATTERNS.some((p) => p.test(url))) {
      logger.debug(`  [SCRIPT STUB] ${url}`);
      await route.fulfill({
        status: 200,
        contentType: 'application/javascript; charset=utf-8',
        body: HUBSPOT_FORM_STUB,
      });
      return;
    }

    if (ABORT_PATTERNS.some((p) => p.test(url))) {
      logger.debug(`  [ABORT] ${url}`);
      await route.abort();
      return;
    }

    // Shopify cart API: themes poll cart.js/cart.json, and when one answer is unusable they
    // retry in a loop. With several capture tabs that storm got the store to rate-limit us
    // (resilia.shop: 1000+ cart calls → HTTP 429 → Cloudflare blocked every later page).
    // After the store refuses once, or past a per-origin budget, answer cart calls here.
    if (isShopifyCartUrl(url)) {
      const origin = (() => { try { return new URL(url).origin; } catch { return url; } })();
      const seen = (shopifyCartCalls.get(origin) || 0) + 1;
      shopifyCartCalls.set(origin, seen);
      if (shopifyCartLimited.has(origin) || seen > SHOPIFY_CART_ORIGIN_BUDGET) {
        await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: EMPTY_SHOPIFY_CART }).catch(() => {});
        return;
      }
    }

    // Stub JSON API responses that previously caused a pageerror SyntaxError
    if (cmsJsonStubs.has(url)) {
      logger.debug(`  [CMS STUB] ${url} -> {} (caused pageerror on prior load)`);
      await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: '{}' });
      return;
    }

    // Images, fonts, media and scripts are saved exactly as received, so the browser
    // loads them natively (fully parallel) and the response listener below copies the
    // bytes. Funnelling them through route.fetch() queues them: sites that fire 100+
    // requests at once (framer.com) stalled for 15–20s per file and timed out.
    if (NATIVE_LOAD_TYPES.has(resourceType)) {
      await route.continue().catch(() => {});
      return;
    }

    let response;
    try {
      response = await route.fetch({ timeout: ROUTE_FETCH_TIMEOUT });
    } catch (err) {
      // Our side-channel fetch can stall on some CDNs (e.g. framerusercontent.com)
      // while the browser loads the same URL fine. Aborting here turned the MAIN
      // document into Chromium's error page, which was then saved as the clone.
      // Let the browser load it natively instead (that file just isn't saved here).
      logger.debug(`  [FETCH FAIL] ${url}: ${(err as Error).message} — continuing natively`);
      await route.continue().catch(() => route.abort().catch(() => {}));
      return;
    }
    // Keep the main document's server HTML as soon as we have it: page.goto() can time
    // out waiting for "load" on heavy pages (raycast.com, walmart.com), and the HTML
    // read from goto's response was then lost — dropping the interactive preview.
    if (resourceType === 'document' && req.isNavigationRequest() && req.frame() === page.mainFrame()
      && response.status() >= 200 && response.status() < 300) {
      try { mainDocumentHtml = await response.text(); } catch { /* body unavailable */ }
    }
    // route.fetch follows redirects itself; reject ones that landed inside.
    if (!(await isPublicUrl(response.url()))) {
      logger.debug(`  [BLOCKED private redirect] ${url} -> ${response.url()}`);
      await route.abort('blockedbyclient');
      return;
    }

    const status = response.status();
    const contentType = response.headers()['content-type'] ?? '';
    let _pathExt = '';
    try { _pathExt = extname(new URL(url.split('?')[0]).pathname).toLowerCase(); } catch { /* ignore */ }
    const isStylesheetRequest = resourceType === 'stylesheet';
    // Always treat Playwright image/media/font types as assets — many CDNs omit
    // file extensions or return octet-stream (e.g. /_next/image, signed URLs).
    const isAsset = isStylesheetRequest
      || resourceType === 'image'
      || resourceType === 'media'
      || resourceType === 'font'
      || ASSET_EXTS.has(_pathExt)
      || contentType.startsWith('image/')
      || contentType.startsWith('font/')
      || contentType.startsWith('video/')
      || contentType.startsWith('audio/')
      || contentType.startsWith('model/')
      || contentType.includes('application/wasm')
      || contentType.startsWith('text/css')
      || contentType.includes('javascript');
    const isJson = contentType.includes('application/json');
    const isText = contentType.startsWith('text/');
    // Check path extension precisely - url.includes('.css') would match /api/file?name=style.css
    const isCss = isStylesheetRequest || contentType.includes('text/css') || _pathExt === '.css';
    const loggedContentType = isCss && !contentType.includes('text/css')
      ? 'text/css; charset=utf-8'
      : contentType;

    if (status >= 400 && isImageLikeRequest(url, resourceType)) {
      // Real HTTP errors only — keep absolute URL in HTML (do not markFailed) so
      // preview can still hotlink if the CDN serves the browser but blocked our fetch.
      logger.debug(`  [IMAGE FALLBACK] ${url} -> HTTP ${status}, substituting placeholder for browser`);
      await route.fulfill({ status: 200, contentType: 'image/svg+xml', body: PLACEHOLDER_IMAGE_BODY });
      return;
    }

    let body: string | null = null;
    if ((isJson || isText) && resourceType !== 'document') {
      try { body = (await response.text()).slice(0, 500_000); } catch { /* ignore */ }
    }

    if (resourceType === 'script') {
      const badScriptType = contentType.includes('text/html')
        || contentType.includes('application/json')
        || contentType.includes('text/xml')
        || contentType.includes('application/xml');
      const looksLikeHtml = typeof body === 'string' && /^\s*</.test(body);
      if (badScriptType || looksLikeHtml) {
        logger.debug(`  [JS STUB] ${url} -> ${contentType || 'unknown content type'}, substituting empty script`);
        await route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body: '/* stubbed invalid script response */' });
        return;
      }
    }

    if (resourceType !== 'document') {
      networkLog.push({
        method: req.method(),
        url,
        postData: req.postData(),
        status,
        contentType: loggedContentType,
        body,
      });
      logger.debug(`  [NET] ${req.method()} ${status} ${loggedContentType.split(';')[0].padEnd(30)} ${url}`);
    }

    // Script resource returning an error -> substitute empty JS to prevent syntax errors
    if ((contentType.includes('javascript') || resourceType === 'script') && status >= 400) {
      logger.debug(`  [JS STUB] ${url} -> HTTP ${status}, substituting empty script`);
      await route.fulfill({ status: 200, contentType: 'application/javascript; charset=utf-8', body: '/* stub */' });
      return;
    }

    // XHR/fetch returning text/html with 4xx/5xx is always an error page (not the intended data).
    // Stub as {} so the site's JS doesn't crash trying to eval/parse HTML.
    if ((resourceType === 'xhr' || resourceType === 'fetch') && contentType.includes('text/html') && status >= 400) {
      // Shopify's cart API: a bare {} makes themes print `cart.item_count` as "undefined"
      // in the header badge (nuts.com under rate limiting). Answer with an empty cart.
      const shopifyCart = isShopifyCartUrl(url);
      if (shopifyCart && status === 429) {
        try { shopifyCartLimited.add(new URL(url).origin); } catch { /* ignore */ }
      }
      const body = shopifyCart ? EMPTY_SHOPIFY_CART : '{}';
      logger.debug(`  [XHR STUB] ${url} -> HTTP ${status} text/html, substituting ${shopifyCart ? 'an empty Shopify cart' : '{}'}`);
      await route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body });
      return;
    }

    // Persist successful asset bodies (include 206 partial — some CDNs use it).
    if (isAsset && status >= 200 && status < 300) {
      assetsIntercepted++;
      try {
        const maxBytes = isCss ? MAX_CSS_BYTES : maxAssetBytes;
        const len = Number(response.headers()['content-length'] || 0);
        if (len > maxBytes) {
          logger.debug(`  [ASSET SKIP] ${url} - too large (${(len / 1024 / 1024).toFixed(1)}MB > ${(maxBytes / 1024 / 1024).toFixed(0)}MB)`);
          await route.fulfill({ response });
          return;
        }
        const buf = await response.body();
        if (buf.length > maxBytes) {
          logger.debug(`  [ASSET SKIP] ${url} - too large (${(buf.length / 1024 / 1024).toFixed(1)}MB > ${(maxBytes / 1024 / 1024).toFixed(0)}MB)`);
          await route.fulfill({ response });
          return;
        }
        const effectiveType = contentType
          || (resourceType === 'image' ? 'image/png'
            : resourceType === 'font' ? 'font/woff2'
            : resourceType === 'media' ? 'application/octet-stream'
            : 'application/octet-stream');
        const webPath = await saveAsset(url, buf, effectiveType, isCss);

        if (webPath && isCss && buf.length < CSS_REF_SCAN_MAX_BYTES) {
          enqueueCssReferences(buf.toString('utf8'), url);
        }

      } catch (err) {
        logger.debug(`  [BODY ERR] ${url}: ${(err as Error).message}`);
      }
    }

    await route.fulfill({ response });
  });

  // Main document HTML as served (set by the route handler; see serverHtml below).
  let mainDocumentHtml = '';

  // Copy natively loaded assets (see NATIVE_LOAD_TYPES in the route handler).
  const pendingNativeSaves = new Set<Promise<void>>();
  page.on('response', (response) => {
    const req = response.request();
    const resourceType = req.resourceType();
    if (!NATIVE_LOAD_TYPES.has(resourceType)) return;
    const url = response.url();
    const status = response.status();
    if (status < 200 || status >= 300 || shouldSkipAsset(url)) return;
    // Stubs and files we served ourselves are not the site's assets.
    if (SCRIPT_STUB_PATTERNS.some((p) => p.test(url)) || ABORT_PATTERNS.some((p) => p.test(url))) return;
    try { if (new URL(url).pathname.startsWith('/_assets/')) return; } catch { return; }
    const job: Promise<void> = (async () => {
      const contentType = response.headers()['content-type'] ?? '';
      if (resourceType === 'script' && /text\/html|application\/json|xml/.test(contentType)) return;
      const len = Number(response.headers()['content-length'] || 0);
      if (len > maxAssetBytes) {
        logger.debug(`  [ASSET SKIP] ${url} - too large (${(len / 1024 / 1024).toFixed(1)}MB)`);
        return;
      }
      const buf = await response.body();
      assetsIntercepted++;
      const effectiveType = contentType
        || (resourceType === 'image' ? 'image/png'
          : resourceType === 'font' ? 'font/woff2'
          : resourceType === 'script' ? 'application/javascript'
          : 'application/octet-stream');
      await saveAsset(url, buf, effectiveType, false);
      networkLog.push({ method: req.method(), url, postData: req.postData(), status, contentType, body: null });
    })().catch((err) => {
      logger.debug(`  [BODY ERR] ${url}: ${(err as Error).message}`);
    });
    pendingNativeSaves.add(job);
    void job.finally(() => pendingNativeSaves.delete(job));
  });

  try { // outer try - ensures page.close() always runs
  logger.debug(`  [NAV] -> ${pageUrl}`);
  let serverHtml = '';
  try {
    // Document first, then a bounded wait for `load`: endless media streams and WebGL
    // scenes never fire it, and waiting the whole navigation timeout cost 30s a page and
    // skipped the status / bot / route checks below.
    const mainResponse = await page.goto(navUrl, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT });
    const loadFired = await page.waitForLoadState('load', { timeout: IS_FAST ? 8_000 : 12_000 })
      .then(() => true, () => false);
    try { serverHtml = (await mainResponse?.text()) || ''; } catch { /* body unavailable */ }
    const status = mainResponse?.status();
    if (status && mainResponse) {
      const vendor = detectBotProtection(status, await mainResponse.allHeaders().catch(() => ({})), serverHtml);
      if (vendor) throw new BotProtectionError(vendor, status);
    }
    if (status && status >= 400) {
      throw new Error(`HTTP ${status}`);
    }
    logger.debug(`  [NAV] ${loadFired ? 'load fired' : 'load still pending, continuing'} for ${pageUrl}`);
    // Soft client redirects (marketing → home) must not be frozen under the requested route.
    if (!(await restoreRequestedUrl(page, pageUrl, 'after initial navigation', navUrl))) {
      throw new Error(`Navigated away from ${pathnameOfUrl(pageUrl)} (landed on ${pathnameOfUrl(page.url())})`);
    }
    // Wait for networkidle - aborted beacon patterns above help this settle quickly
    // A page that never fired `load` keeps its network busy too — don't wait it out twice.
    await page.waitForLoadState('networkidle', {
      timeout: !loadFired ? 3_000 : deepMedia ? (IS_FAST ? 10_000 : 15_000) : (IS_FAST ? 5_000 : 15_000),
    }).catch(() => {});
    logger.debug(`  [NAV] networkidle settled for ${pageUrl}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const isNonFatal = msg.includes('ERR_ABORTED') || msg.includes('net::ERR') || msg.toLowerCase().includes('timeout');
    if (!isNonFatal) throw err;
    logger.debug(`  [NAV WARN] ${msg}`);
  }
  // Links on this page (also handed to the crawler early: see hooks.onEarlyLinks).
  const collectPageLinks = async (): Promise<{ links: string[]; navLinks: string[] }> => {
    const origin = new URL(pageUrl).origin;
    const linkData = await page.evaluate((origin: string) => {
      const found = new Set<string>();
      const navFound = new Set<string>();
      // Links on other hosts: some are the same site under an alias host (see siteAliases).
      const foreign = new Set<string>();
      const foreignNav = new Set<string>();
      const push = (value: string | null | undefined, nav = false) => {
        if (!value) return;
        try {
          const href = new URL(value, window.location.href).href;
          if (href.startsWith(origin)) {
            found.add(href);
            if (nav) navFound.add(href);
          } else if (/^https?:/i.test(href) && foreign.size < 400) {
            foreign.add(href);
            if (nav) foreignNav.add(href);
          }
        } catch {
          // Ignore invalid route-like values.
        }
      };

      // Primary chrome only — do NOT include footer (country/locale pickers flood the crawl).
      const primaryNavSelectors = [
        'header nav a[href]',
        'header [role="navigation"] a[href]',
        'nav[aria-label] a[href]',
        '[role="navigation"] a[href]',
        'header a[href]',
        '[data-js-target="nav"] a[href]',
        '[class*="GlobalNav"] a[href]',
        '[class*="global-nav"] a[href]',
        '[class*="PrimaryNav"] a[href]',
        '[class*="primary-nav"] a[href]',
        '[class*="SiteHeader"] a[href]',
        '[class*="site-header"] a[href]',
        '[class*="MegaMenu"] a[href]',
        '[class*="mega-menu"] a[href]',
        '[class*="Dropdown"] a[href]',
        '[class*="dropdown-menu"] a[href]',
      ].join(',');
      document.querySelectorAll(primaryNavSelectors).forEach((a) => {
        const el = a as HTMLAnchorElement;
        // Skip language/region switchers inside the header.
        if (el.closest('[aria-label*="anguage" i], [aria-label*="ocale" i], [aria-label*="ountr" i], [aria-label*="egion" i], [data-testid*="locale" i], [data-testid*="language" i], [class*="Locale" i], [class*="locale-picker" i], [class*="Language" i], [class*="Country" i], [class*="region-picker" i]')) {
          push(el.href, false);
          return;
        }
        push(el.href, true);
      });

      document.querySelectorAll('a[href]').forEach((a) => push((a as HTMLAnchorElement).href));
      document.querySelectorAll('[href],[to],[routerlink],[data-href],[data-url],[data-link],[data-route],[data-page]').forEach((el) => {
        for (const attr of ['href', 'to', 'routerlink', 'data-href', 'data-url', 'data-link', 'data-route', 'data-page']) {
          const val = el.getAttribute(attr);
          if (val?.startsWith('/') || val?.startsWith(origin)) push(val);
        }
      });

      // hreflang alternates are other-locale copies of this page — keep as low-priority links only.
      document.querySelectorAll('link[rel][href]').forEach((el) => {
        const rel = (el.getAttribute('rel') ?? '').toLowerCase();
        if (rel.includes('alternate') && el.hasAttribute('hreflang')) {
          push(el.getAttribute('href'), false);
          return;
        }
        if (/(canonical|next|prev)/.test(rel)) push(el.getAttribute('href'));
      });

      document.querySelectorAll('meta[property="og:url"],meta[name="twitter:url"]').forEach((el) => {
        push(el.getAttribute('content'));
      });

      const spaNavs = (window as Window & { __clonyfyNavs?: string[] }).__clonyfyNavs ?? [];
      spaNavs.forEach((href) => push(href));

      return { links: [...found], navLinks: [...navFound], foreign: [...foreign], foreignNav: [...foreignNav] };
    }, origin).catch((err) => {
      logger.debug(`  [LINKS WARN] ${(err as Error).message}`);
      return { links: [] as string[], navLinks: [] as string[], foreign: [] as string[], foreignNav: [] as string[] };
    });
    // Relative links resolve against the address actually opened (`/choicy/`), and a
    // directory link keeps its slash so the crawler opens it the same way (navUrl).
    const keepSlash = (link: string) => {
      const clean = normalizePageUrl(link, navUrl);
      if (!clean) return null;
      let abs = link;
      try { abs = new URL(link, navUrl).href; } catch { /* keep raw */ }
      return trailingSlashVariant(abs, clean) || clean;
    };
    const links = linkData.links
      .map(keepSlash)
      .filter((link): link is string => !!link && new URL(link).origin === origin);
    const navLinks = linkData.navLinks
      .map(keepSlash)
      .filter((link): link is string => !!link && new URL(link).origin === origin);
    // The same site under an alias host (nuts.com links its menus to shop.nuts.com, which
    // redirects to nuts.com): crawl those pages as the site's own.
    if (hooks.siteLinkResolver && linkData.foreign.length) {
      const foreignNav = new Set(linkData.foreignNav);
      for (const link of linkData.foreign) {
        const resolved = await hooks.siteLinkResolver(link).catch(() => null);
        const clean = resolved ? normalizePageUrl(resolved, pageUrl) : null;
        if (!clean || new URL(clean).origin !== origin) continue;
        links.push(clean);
        if (foreignNav.has(link)) navLinks.push(clean);
      }
    }
    return { links, navLinks };
  };

  // goto() timed out (or gave no body): use the HTML captured from the main document.
  if (!serverHtml && mainDocumentHtml) serverHtml = mainDocumentHtml;

  // Other pages needn't wait for this one: hand its links to the crawler as soon as
  // the page has loaded (other pages started ~2 minutes late, after the whole capture).
  if (hooks.onEarlyLinks) {
    const early = await collectPageLinks().catch(() => null);
    if (early && (early.links.length || early.navLinks.length)) {
      try { hooks.onEarlyLinks(early.links, early.navLinks); } catch { /* crawler side */ }
    }
  }


  // Wait for web fonts so the HTML snapshot reflects the real rendered state
  // document.fonts.ready never settles while a font request hangs (slow CDNs): cap it,
  // or the whole page sits here until the crawler's timeout throws everything away.
  const navDoneAt = Date.now();
  await Promise.race([
    page.evaluate(() => document.fonts.ready.then(() => true)).catch(() => false),
    page.waitForTimeout(8_000),
  ]);
  logger.debug(`  [STAGE] fonts ready/skip after ${Date.now() - navDoneAt}ms`);
  // The page's theme as loaded (dark/light lives on <html>/<body>): capture clicks or
  // scroll scripts may switch it, and the snapshot must keep the theme visitors see.
  const loadedTheme = await page.evaluate(readRootTheme).catch(() => null);

  // Layers in the first viewport that are still hidden once the page has loaded are
  // hidden on purpose (inactive slider decks, the next scene of a layered hero, a
  // "weed" overlay that only fades in on an interaction) — not scroll reveals waiting
  // for the viewport, which they have been in since load. Note them now; the Save As
  // reveal keeps the ones still hidden at the end of capture (ciaokombucha.com's hero
  // froze with its hidden grass + slider layers forced visible).
  await page.evaluate(markRestHiddenAboveFold, false).catch(() => {});

  // Reference picture of the live page (top viewport, before any capture freezes):
  // used after capture to pick the preview mode that actually looks closer.
  let liveScreenshot: Buffer | null = null;
  try {
    await page.waitForTimeout(1500);
    liveScreenshot = await page.screenshot({ type: 'png', timeout: 10_000 });
  } catch { /* optional */ }

  // Scroll to trigger lazy-loaded images and content.
  // Re-check scrollHeight each step - some sites (infinite scroll, lazy sections) grow the page as you scroll.
  // Shopify brochure sections mount per-section IO — use deeper scroll even on hosted.
  await capInPage(page.evaluate(async (fast: boolean) => {
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const step = Math.max(Math.floor(window.innerHeight * 0.7), 320);
    const started = Date.now();
    const maxSteps = fast ? 22 : 60;
    const maxMs = fast ? 5_000 : 20_000;
    let y = 0;
    let steps = 0;
    while (y < document.body.scrollHeight && steps < maxSteps && Date.now() - started < maxMs) {
      window.scrollTo(0, y);
      await delay(fast ? 65 : 90);
      y += step;
      steps++;
    }
    window.scrollTo(0, document.body.scrollHeight);
    await delay(fast ? 80 : 150);
    // Second pass upward helps sticky/reveal sections that only mount once.
    y = document.body.scrollHeight;
    while (y > 0 && steps < maxSteps + 12 && Date.now() - started < maxMs) {
      y -= step;
      window.scrollTo(0, Math.max(0, y));
      await delay(fast ? 40 : 60);
      steps++;
    }
    window.scrollTo(0, 0);
  }, fastScroll).catch((err) => {
    logger.debug(`  [SCROLL WARN] ${(err as Error).message}`);
  }), 35000);
  logger.debug(`  [STAGE] lazy scroll done ${Date.now() - navDoneAt}ms after load`);
  let lapAt = Date.now();
  const lap = (label: string) => { logger.debug(`  [LAP] ${label} ${Date.now() - lapAt}ms`); lapAt = Date.now(); };

  lap('lazy-scroll-to-sections');
  // Section-aware pass: mount lazy sections that continuous scroll can miss.
  await capInPage(page.evaluate(async (fast: boolean) => {
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const blocks = Array.from(document.querySelectorAll(
      'main section, main > div, [data-section], [data-testid*="section"], article',
    )).slice(0, fast ? 24 : 48);
    const started = Date.now();
    // Blocks whose middle is already near the last stop were on screen with it: skip
    // them instead of paying a scroll + pause each (nested `main > div` lists are long).
    let lastMid = -1e9;
    const vh = window.innerHeight;
    for (const el of blocks) {
      if (Date.now() - started > (fast ? 4_000 : 8_000)) break;
      const r = (el as HTMLElement).getBoundingClientRect();
      const mid = r.top + window.scrollY + r.height / 2;
      if (r.height < vh && Math.abs(mid - lastMid) < vh * 0.35) continue;
      try {
        (el as HTMLElement).scrollIntoView({ block: 'center', inline: 'nearest' });
      } catch { /* ignore */ }
      lastMid = mid;
      await delay(fast ? 50 : 90);
    }
    window.scrollTo(0, 0);
    await delay(fast ? 40 : 80);
  }, fastScroll).catch((err) => {
    logger.debug(`  [SECTION SCROLL WARN] ${(err as Error).message}`);
  }), 15000);

  // Force below-fold lazy nodes into view so custom loaders populate src/srcset.
  await capInPage(page.evaluate(async (budget: { maxNodes: number; pauseMs: number }) => {
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const nodes = Array.from(document.querySelectorAll(
      'img[loading="lazy"],img[data-src],img[data-srcset],source[data-srcset],source[srcset],picture,video[poster],video[data-src],[data-bg],[data-background],[data-bg-image],[data-lazy-background],[style*="background"]',
    )).slice(0, budget.maxNodes);
    const started = Date.now();
    const vh = window.innerHeight;
    let lastMid = -1e9;
    for (const el of nodes) {
      if (Date.now() - started > 10_000) break;
      // Already loaded, or close to the last node scrolled to (it was on screen then):
      // nothing for a lazy loader to do.
      if (el instanceof HTMLImageElement && el.complete && el.naturalWidth > 0
        && !el.hasAttribute('data-src') && !el.hasAttribute('data-srcset')) continue;
      const r = (el as HTMLElement).getBoundingClientRect();
      const mid = r.top + window.scrollY + r.height / 2;
      if (Math.abs(mid - lastMid) < vh * 0.3) continue;
      try {
        (el as HTMLElement).scrollIntoView({ block: 'center', inline: 'nearest' });
      } catch { /* ignore */ }
      lastMid = mid;
      await delay(budget.pauseMs);
    }
    window.scrollTo(0, 0);
  }, {
    maxNodes: deepMedia ? (IS_FAST ? 100 : 200) : (IS_FAST ? 80 : 140),
    pauseMs: deepMedia ? (IS_FAST ? 40 : 50) : (IS_FAST ? 25 : 35),
  }).catch((err) => {
    logger.debug(`  [SCROLLINTOVIEW WARN] ${(err as Error).message}`);
  }), 20000);

  // Wait for lazy images to finish loading
  try {
    await page.waitForFunction(() => {
      const imgs = Array.from(document.querySelectorAll('img[loading="lazy"], img[data-src], img[data-srcset], img[srcset]'));
      return imgs.every((img) => (img as HTMLImageElement).complete);
    }, undefined, { timeout: deepMedia ? (IS_FAST ? 4_000 : 5_000) : (IS_FAST ? 2_000 : 2_000) });
  } catch { /* timeout is fine */ }

  lap('section+force-lazy+img-wait');
  // Some sites keep images/videos only in lazy data-* attributes until custom JS runs.
  // Collect those URLs explicitly so the clone includes assets that never fired a request.
  const collectDomAssetUrls = () => page.evaluate(() => {
    const urls: string[] = [];
    const push = (value: string | null) => {
      if (!value) return;
      let v = value.trim();
      if (!v || v.startsWith('#')) return;
      // Shopify data-widths is often JSON like [180,360,540] — not a URL list.
      if (/^\s*\[/.test(v) && !/^https?:/i.test(v)) return;
      v = v.replace(/&amp;/gi, '&').replace(/&quot;/gi, '"');
      urls.push(v);
    };
    const pushSrcset = (value: string | null) => {
      if (!value) return;
      const trimmed = value.trim();
      if (/^\s*\[/.test(trimmed) && !/https?:/i.test(trimmed)) return;
      // Candidates end at ", " or after a w/x descriptor — commas inside URLs
      // (Cloudflare /cdn-cgi/image/width=640,f=auto/…) are part of the URL.
      for (const part of trimmed.split(/,\s+|(?<=\s[\d.]+[wxh]),/)) {
        const url = part.trim().split(/\s+/)[0];
        push(url);
      }
    };

    document.querySelectorAll('img,source,video,embed,object,picture').forEach((el) => {
      for (const attr of [
        'src', 'poster', 'data-src', 'data-lazy-src', 'data-original', 'data-url',
        'data-video', 'data-poster', 'data-master', 'data-bg', 'data-background',
        'data-image', 'data-bg-image', 'data-lazy-background',
      ]) {
        push(el.getAttribute(attr));
      }
      // Never treat data-widths as srcset (Shopify widths JSON).
      for (const attr of ['srcset', 'data-srcset', 'data-lazy-srcset', 'imagesrcset']) {
        pushSrcset(el.getAttribute(attr));
      }
      pushSrcset(el.getAttribute('srcSet'));
    });

    document.querySelectorAll('[style*="background"]').forEach((el) => {
      const style = el.getAttribute('style') || '';
      for (const match of style.matchAll(/url\(\s*(['"]?)([^'")\s]+)\1\s*\)/gi)) {
        push(match[2]);
      }
    });

    // Class-driven backgrounds (computed) — critical for Shopify brochure cards.
    try {
      const nodes = Array.from(document.querySelectorAll('section,article,div,li,figure,a,header,main'));
      let scanned = 0;
      for (const el of nodes) {
        if (scanned++ > 400) break;
        const bg = window.getComputedStyle(el).backgroundImage;
        if (!bg || bg === 'none') continue;
        for (const match of bg.matchAll(/url\(\s*(['"]?)([^'")\s]+)\1\s*\)/gi)) {
          push(match[2]);
        }
      }
    } catch { /* ignore */ }

    document.querySelectorAll('link[href]').forEach((el) => {
      const rel = (el.getAttribute('rel') ?? '').toLowerCase();
      if (/(stylesheet|preload|modulepreload|icon|apple-touch-icon|manifest)/.test(rel)) {
        push(el.getAttribute('href'));
        pushSrcset(el.getAttribute('imagesrcset') || el.getAttribute('imageSrcSet'));
      }
    });

    document.querySelectorAll('script[src]').forEach((el) => push(el.getAttribute('src')));

    return [...new Set(urls)];
  }).catch((err) => {
    logger.debug(`  [DOM ASSETS WARN] ${(err as Error).message}`);
    return [] as string[];
  });

  let domAssetUrls = await collectDomAssetUrls();
  // Media the site's own JS loads only on interaction (click-to-play tours, step videos,
  // panoramas, 3D models) never hits the network during capture, so it was never saved —
  // and the preview's fallback to the original server fails when that server sends
  // Cross-Origin-Resource-Policy: same-origin. Pull same-origin media paths out of the
  // page's scripts (inline + same-origin files) so the clone holds them.
  const scriptMediaUrls = await page.evaluate(async () => {
    const MEDIA = /(["'`])((?:https?:\/\/[^"'`\s/]+)?(?:\.{0,2}\/)?(?:[\w@~%+.-]+\/){0,8}[\w@~%+.-]+\.(?:mp4|webm|m4v|mov|mp3|m4a|wav|ogg|jpe?g|png|webp|avif|gif|glb|gltf|hdr|ktx2|splinecode|riv|lottie))(?:\?[^"'`\s]*)?\1/gi;
    const texts: string[] = [];
    document.querySelectorAll('script:not([src])').forEach((s) => {
      const t = s.textContent || '';
      if (t.length < 3_000_000) texts.push(t);
    });
    const srcs = [...document.querySelectorAll('script[src]')]
      .map((s) => { try { return new URL(s.getAttribute('src') || '', location.href); } catch { return null; } })
      .filter((u): u is URL => !!u && u.origin === location.origin)
      .slice(0, 8);
    await Promise.all(srcs.map(async (u) => {
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 5000);
        const r = await fetch(u.href, { signal: ctl.signal, credentials: 'same-origin' });
        clearTimeout(timer);
        if (!r.ok) return;
        const t = await r.text();
        if (t.length < 3_000_000) texts.push(t);
      } catch { /* ignore */ }
    }));
    const out = new Set<string>();
    for (const t of texts) {
      for (const m of t.matchAll(MEDIA)) {
        const raw = m[2];
        if (raw.includes('${') || raw.startsWith('//')) continue;
        try {
          const u = new URL(raw, location.href);
          // Other hosts only when written out in full (filtered to known asset hosts below).
          if (u.origin !== location.origin && !/^https:\/\//i.test(raw)) continue;
          out.add(u.href.split('#')[0]);
        } catch { /* ignore */ }
        if (out.size >= 80) return [...out];
      }
    }
    return [...out];
  }).catch((err) => {
    logger.debug(`  [SCRIPT MEDIA WARN] ${(err as Error).message}`);
    return [] as string[];
  });
  // Cross-origin script media: only from hosts this page already loads files from (its CDN),
  // never arbitrary third parties named in analytics/ad bundles.
  const knownAssetHosts = new Set<string>();
  try { knownAssetHosts.add(new URL(pageUrl).host); } catch { /* ignore */ }
  for (const key of assetMap.keys()) {
    try { knownAssetHosts.add(new URL(key).host); } catch { /* relative key */ }
  }
  for (const key of domAssetUrls) {
    try { knownAssetHosts.add(new URL(key, pageUrl).host); } catch { /* ignore */ }
  }
  const newScriptMedia = scriptMediaUrls.filter((u) => {
    if (assetMap.has(u) || domAssetUrls.includes(u)) return false;
    try { return knownAssetHosts.has(new URL(u).host); } catch { return false; }
  });
  if (newScriptMedia.length) {
    logger.debug(`  [SCRIPT MEDIA] ${newScriptMedia.length} media file(s) referenced only from the page's scripts`);
  }
  // Shopify brochure media is often only referenced inside React Router JSON payloads.
  // Pull those CDN URLs from the raw HTML so we download posters/images even when
  // <img>/<video> tags are not in the DOM yet.
  let videoPosterBySrc = new Map<string, string>();
  if (deepMedia) {
    try {
      const rawHtml = await page.content();
      videoPosterBySrc = shopifyVideoPosterMap(rawHtml);
      const brochureUrls = extractShopifyBrochureAssetUrls(rawHtml)
        .filter((u) => isShopifyBrochureImageUrl(u)); // prefer stills; videos freeze to posters later
      if (brochureUrls.length) {
        logger.debug(`  [SHOPIFY BROCHURE] ${brochureUrls.length} image URLs extracted from page payload`);
        domAssetUrls = [...domAssetUrls, ...brochureUrls];
      }
    } catch (err) {
      logger.debug(`  [SHOPIFY BROCHURE WARN] ${(err as Error).message}`);
    }
  }
  // Normalize Shopify CDN resize variants → one canonical URL each.
  domAssetUrls = [...new Set(
    domAssetUrls
      .map((u) => decodeHtmlUrl(u))
      .map((u) => {
        try { return preferLargestSrcsetCandidate(new URL(u, pageUrl).href); }
        catch { return u; }
      }),
  )];

  if (domAssetUrls.length > 0) {
    logger.debug(`  [DOM ASSETS] ${domAssetUrls.length} lazy/data asset refs found${deepMedia ? ' (deep media pass)' : ''}`);
  }

  const domAssetUrlsToFetch = Number.isFinite(domAssetCap)
    ? [...domAssetUrls].sort((a, b) => domAssetUrlScore(b) - domAssetUrlScore(a)).slice(0, domAssetCap as number)
    : domAssetUrls;
  // Script-only media stays outside the DOM cap: a click-driven page has nothing else.
  for (const u of newScriptMedia) if (!domAssetUrlsToFetch.includes(u)) domAssetUrlsToFetch.push(u);
  for (const u of domAssetUrlsToFetch) {
    if (!assetMap.has(u) && !shouldSkipAsset(u) && !ABORT_PATTERNS.some((p) => p.test(u))) {
      pendingAssets.push(async () => {
        try {
          const absUrl = preferLargestSrcsetCandidate(new URL(decodeHtmlUrl(u), pageUrl).href);
          if (assetMap.has(absUrl)) return;
          try {
            const pathOnly = new URL(absUrl).pathname;
            if (assetMap.has(pathOnly)) return;
          } catch { /* ignore */ }
          const r = await safeFetch(absUrl, {
            headers: assetFetchHeaders(pageUrl),
            signal: AbortSignal.timeout(IS_FAST ? 8_000 : 15_000),
          });
          if (r.ok) {
            const contentType = r.headers.get('content-type') ?? '';
            if (contentType.includes('text/html')) {
              logger.debug(`  [DOM ASSET SKIP] ${absUrl} - document response`);
              return;
            }
            const len = Number(r.headers.get('content-length') || 0);
            if (len > maxAssetBytes) {
              logger.debug(`  [DOM ASSET SKIP] ${absUrl} - too large (${(len / 1024 / 1024).toFixed(1)}MB > ${(maxAssetBytes / 1024 / 1024).toFixed(0)}MB)`);
              markFailed(absUrl, 'too_large');
              return;
            }
            const buf = Buffer.from(await r.arrayBuffer());
            if (buf.length > maxAssetBytes) {
              logger.debug(`  [DOM ASSET SKIP] ${absUrl} - body too large`);
              markFailed(absUrl, 'too_large');
              return;
            }
            await saveAsset(absUrl, buf, contentType);
          } else if (r.status >= 400 && r.status < 500) {
            logger.debug(`  [DOM ASSET MISSING] ${absUrl} -> HTTP ${r.status}`);
            markFailed(absUrl, `http_status:${r.status}`);
          } else {
            logger.debug(`  [DOM ASSET SKIP] ${absUrl} -> HTTP ${r.status}`);
            // Transient 5xx — do not markFailed; leave absolute URL in HTML.
          }
        } catch (err) {
          // Timeouts/network blips: do NOT markFailed (would blank every image).
          logger.debug(`  [DOM ASSET ERR] ${u}: ${(err as Error).message}`);
        }
      });
    }
  }

  // Extract inline <style> CSS urls so we can also download those assets
  const inlineStyleUrls = await page.evaluate(() => {
    const urls: string[] = [];
    document.querySelectorAll('style').forEach((el) => {
      const matches = el.textContent?.matchAll(/url\(['"]?([^'")\s]+)['"]?\)/g) ?? [];
      for (const m of matches) urls.push(m[1]);
    });
    document.querySelectorAll('[style]').forEach((el) => {
      const style = el.getAttribute('style') ?? '';
      const matches = style.matchAll(/url\(['"]?([^'")\s]+)['"]?\)/g);
      for (const m of matches) urls.push(m[1]);
    });
    return urls;
  }).catch((err) => {
    logger.debug(`  [INLINE CSS WARN] ${(err as Error).message}`);
    return [] as string[];
  });

  if (inlineStyleUrls.length > 0) {
    logger.debug(`  [INLINE CSS] ${inlineStyleUrls.length} url() refs in inline styles`);
  }

  const inlineStyleUrlsToFetch = IS_FAST
    ? inlineStyleUrls.slice(0, deepMedia ? 160 : 90)
    : inlineStyleUrls;
  for (const u of inlineStyleUrlsToFetch) {
    if (!assetMap.has(u) && !shouldSkipAsset(u) && !ABORT_PATTERNS.some((p) => p.test(u))) {
      pendingAssets.push(async () => {
        try {
          const absUrl = preferLargestSrcsetCandidate(new URL(decodeHtmlUrl(u), pageUrl).href);
          if (assetMap.has(absUrl)) return;
          const r = await safeFetch(absUrl, {
            headers: assetFetchHeaders(pageUrl),
            signal: AbortSignal.timeout(IS_FAST ? 8_000 : 15_000),
          });
          if (r.ok) {
            const contentType = r.headers.get('content-type') ?? '';
            if (contentType.includes('text/html')) {
              logger.debug(`  [INLINE CSS SKIP] ${absUrl} - document response`);
              return;
            }
            const len = Number(r.headers.get('content-length') || 0);
            if (len > maxAssetBytes) {
              logger.debug(`  [INLINE CSS SKIP] ${absUrl} - too large (${(len / 1024 / 1024).toFixed(1)}MB > ${(maxAssetBytes / 1024 / 1024).toFixed(0)}MB)`);
              return;
            }
            const buf = Buffer.from(await r.arrayBuffer());
            await saveAsset(absUrl, buf, contentType);
          } else {
            logger.debug(`  [INLINE CSS MISSING] ${absUrl} -> skipped`);
          }
        } catch (err) {
          logger.debug(`  [INLINE CSS ERR] ${u}: ${(err as Error).message}`);
        }
      });
    }
  }

  lap('dom-assets+inline-css');
  // Fetch pending CSS-referenced assets in batches to avoid OOM from too many parallel fetches
  const PENDING_BATCH = IS_FAST ? 4 : 10;
  let failedPending = 0;
  let pendingIndex = 0;
  while (pendingIndex < pendingAssets.length) {
    const batch = pendingAssets.slice(pendingIndex, pendingIndex + PENDING_BATCH);
    pendingIndex += batch.length;
    const settled = await Promise.allSettled(batch.map((fn) => fn()));
    failedPending += settled.filter((r) => r.status === 'rejected').length;
  }
  if (failedPending > 0) {
    logger.debug(`  [PENDING] ${failedPending}/${pendingAssets.length} pending asset fetches failed`);
  }

  // Post-process: rewrite url() references in all captured CSS files now that assetMap is complete
  let cssRewritten = 0;
  let cssUrlsReplaced = 0;
  for (const [, { localPath, cssText, sourceUrl }] of cssFilesForRewrite) {
    try {
      const rewritten = rewriteCssUrls(cssText, assetMap, sourceUrl);
      if (rewritten !== cssText) {
        writeFileSync(localPath, rewritten, 'utf8');
        cssRewritten++;
        const origMatches = (cssText.match(/url\(/g) ?? []).length;
        const newMatches = (rewritten.match(/url\(\/_assets\//g) ?? []).length;
        cssUrlsReplaced += newMatches;
        logger.debug(`  [CSS REWRITE] ${sourceUrl}: ${newMatches}/${origMatches} url() refs rewritten`);
        const assetName = localPath.split(/[/\\]/).pop();
        if (assetName) {
          await notifyArtifactWritten(`public/_assets/${assetName}`, localPath);
        }
      }
    } catch (err) {
      logger.debug(`  [CSS REWRITE ERR] ${sourceUrl}: ${(err as Error).message}`);
    }
  }

  lap('css-assets');
  // -- Interaction pass: click tabs/accordions/carousels to surface content ----
  // Never follow real links here — that would freeze the wrong page under this route.
  // Broad carousel selectors match slides too (Swiper's `swiper-slide-next` is a product
  // card on nuts.com), and `[aria-controls]` matches form submit buttons: each click is
  // checked, and navigations are aborted for the whole pass.
  try {
    await withNavigationBlocked(page, async () => {
    const interactiveSelectors = [
      '[role="tab"]',
      '[data-toggle]',
      '[data-tab]',
      '[data-panel]',
      'details > summary',
      '.tab, .tabs__item, .tab-link, .nav-tab',
      '[aria-controls]',
    ];
    const carouselSelectors = [
      'button[aria-label*="next" i]',
      'button[name="next"]',
      '[class*="slideshow"] button[class*="next"]',
      '[class*="carousel"] [class*="next"]',
      '[data-slider-next]',
      '.slider-button--next',
    ];
    const clickTargets = await page.evaluate((selectors: string[]) => {
      const MAX = 10;
      const seen = new Set<string>();
      const results: Array<{ selector: string; idx: number; text: string }> = [];
      for (const sel of selectors) {
        if (results.length >= MAX) break;
        const els = [...document.querySelectorAll<HTMLElement>(sel)].slice(0, 4);
        els.forEach((el, idx) => {
          // Skip real navigations — those dump another page into this route's snapshot.
          if (el.closest('a[href]:not([href^="#"]):not([href=""])')) return;
          if (el.tagName === 'A') {
            const href = el.getAttribute('href') || '';
            if (href && !href.startsWith('#') && !href.toLowerCase().startsWith('javascript:')) return;
          }
          const key = sel + '__' + idx;
          if (seen.has(key) || el.hasAttribute('data-clonyfy-ct')) return;
          seen.add(key);
          // Pinned: a selector like [aria-expanded="false"] stops matching once a click
          // opens it, and nth() then waited 30s for an element that wasn't there.
          el.setAttribute('data-clonyfy-ct', String(results.length));
          results.push({ selector: sel, idx, text: el.textContent?.trim().slice(0, 30) ?? '' });
        });
      }
      return results.slice(0, MAX);
    }, interactiveSelectors);

    // The first match per selector that is a real control (not a slide, link or submit).
    const carouselButtons: Array<ReturnType<Page['locator']>> = [];
    for (const sel of carouselSelectors) {
      const all = page.locator(sel);
      const n = Math.min(await all.count().catch(() => 0), 6);
      for (let k = 0; k < n; k++) {
        if (await all.nth(k).evaluate(isSafeClickTarget).catch(() => false)) {
          carouselButtons.push(all.nth(k));
          break;
        }
      }
    }
    const carouselClicks = IS_FAST ? 3 : 8;
    const nextClicks = new Map<ReturnType<Page['locator']>, number>();
    for (let i = 0; i < carouselClicks; i++) {
      for (const btn of carouselButtons) {
        try {
          await btn.click({ timeout: 1500, force: true, noWaitAfter: true });
          nextClicks.set(btn, (nextClicks.get(btn) || 0) + 1);
          await page.waitForTimeout(IS_FAST ? 200 : 400);
        } catch { /* best-effort */ }
      }
    }
    // The "next" clicks only load the other slides' media: step each slider back with its
    // own "previous" control, or the snapshot froze slide 8 (another flavour / scene than
    // the page shows on load — ciaokombucha.com's hero).
    for (const [btn, count] of nextClicks) {
      const prevHandle = await btn.evaluateHandle((next: Element) => {
        const PREV = 'button[aria-label*="prev" i],button[name="previous"],button[name="prev"],[data-slider-prev],.slider-button--prev,[class*="prev"]:not([class*="preview"])';
        let scope: Element | null = next.parentElement;
        for (let depth = 0; scope && depth < 5; depth++, scope = scope.parentElement) {
          const found = Array.from(scope.querySelectorAll(PREV)).find((el) => el !== next && !el.contains(next) && !next.contains(el));
          if (found) return found;
        }
        return null;
      }).catch(() => null);
      const prev = prevHandle?.asElement();
      if (!prev) continue;
      for (let i = 0; i < count; i++) {
        try {
          await prev.click({ timeout: 1500, force: true, noWaitAfter: true });
          await page.waitForTimeout(IS_FAST ? 200 : 400);
        } catch { break; }
      }
      await prevHandle?.dispose().catch(() => {});
    }

    if (clickTargets.length > 0) {
      logger.debug(`  [INTERACT] Clicking ${clickTargets.length} interactive element(s) to surface API calls`);
      // These clicks only surface API calls: the page must end in its own resting state.
      // Clicking through a tab group / accordion leaves the *last* item selected
      // (an accordion froze on its last item instead of the first) — mark the
      // items open at rest and select them again afterwards.
      const ACTIVE_ATTRS = ['aria-expanded', 'aria-selected', 'aria-pressed'];
      await page.evaluate((attrs: string[]) => {
        document.querySelectorAll('[aria-controls],[role="tab"]').forEach((el) => {
          if (attrs.some((a) => el.getAttribute(a) === 'true')) el.setAttribute('data-clonyfy-rest-active', '');
        });
      }, ACTIVE_ATTRS).catch(() => {});
      await markCoveringLayers(page, 'base');
      for (const [ct] of clickTargets.entries()) {
        try {
          const el = page.locator(`[data-clonyfy-ct="${ct}"]`).first();
          if (!(await el.count().catch(() => 0))) continue;
          if (!(await el.evaluate(isSafeClickTarget).catch(() => false))) continue;
          // Menu / popup toggles surface no API calls, and the layer they open would
          // be frozen over the page (a Webflow nav overlay covered a 3D hero).
          if (await el.evaluate(isMenuToggle).catch(() => true)) continue;
          await el.click({ timeout: 2000, force: true, noWaitAfter: true });
          await page.waitForTimeout(300);
          await closeNewCoveringLayers(page, el);
        } catch { /* click may fail on hidden/stale element */ }
      }
      await clearCoveringMarks(page);
      const restIdle = page.locator('[data-clonyfy-rest-active]');
      const restCount = Math.min(await restIdle.count().catch(() => 0), 12);
      for (let k = 0; k < restCount; k++) {
        const el = restIdle.nth(k);
        const lost = await el.evaluate((node, attrs: string[]) => !attrs.some((a) => node.getAttribute(a) === 'true'), ACTIVE_ATTRS).catch(() => false);
        if (!lost) continue;
        await el.click({ timeout: 2000, force: true, noWaitAfter: true }).catch(() => {});
        await page.waitForTimeout(300);
      }
      await page.evaluate(() => {
        document.querySelectorAll('[data-clonyfy-rest-active]').forEach((el) => el.removeAttribute('data-clonyfy-rest-active'));
      }).catch(() => {});
    }
    if (clickTargets.length > 0) {
      await page.evaluate(() => document.querySelectorAll('[data-clonyfy-ct]').forEach((el) => el.removeAttribute('data-clonyfy-ct'))).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: IS_FAST ? 2_000 : 6_000 }).catch(() => {});
    }
    });
  } catch { /* interaction pass is best-effort */ }

  if (!(await restoreRequestedUrl(page, pageUrl, 'after interaction pass', navUrl))) {
    throw new Error(`Interaction pass navigated away from ${pathnameOfUrl(pageUrl)}`);
  }

  lap('interaction-pass');
  // Final networkidle wait after scroll + interaction
  await page.waitForLoadState('networkidle', { timeout: IS_FAST ? 2_000 : 8_000 }).catch(() => {});

  // Collect lazy image URLs again after carousel/tab interaction.
  const moreDomAssets = await collectDomAssetUrls();
  if (moreDomAssets.length) {
    const normalizedMore = [...new Set(
      moreDomAssets
        .map((u) => decodeHtmlUrl(u))
        .map((u) => {
          try { return preferLargestSrcsetCandidate(new URL(u, pageUrl).href); }
          catch { return u; }
        }),
    )];
    domAssetUrls = [...new Set([...domAssetUrls, ...normalizedMore])];
    const extraToFetch = IS_FAST
      ? normalizedMore.sort((a, b) => domAssetUrlScore(b) - domAssetUrlScore(a)).slice(0, deepMedia ? 160 : 80)
      : normalizedMore;
    const postInteractAssets: Array<() => Promise<void>> = [];
    for (const u of extraToFetch) {
      if (!assetMap.has(u) && !shouldSkipAsset(u) && !ABORT_PATTERNS.some((p) => p.test(u))) {
        postInteractAssets.push(async () => {
          try {
            const absUrl = preferLargestSrcsetCandidate(new URL(decodeHtmlUrl(u), pageUrl).href);
            if (assetMap.has(absUrl)) return;
            try {
              if (assetMap.has(new URL(absUrl).pathname)) return;
            } catch { /* ignore */ }
            const r = await safeFetch(absUrl, {
              headers: assetFetchHeaders(pageUrl),
              signal: AbortSignal.timeout(IS_FAST ? 8_000 : 15_000),
            });
            if (r.ok) {
              const contentType = r.headers.get('content-type') ?? '';
              if (contentType.includes('text/html')) return;
              const len = Number(r.headers.get('content-length') || 0);
              if (len > maxAssetBytes) {
                markFailed(absUrl, 'too_large');
                return;
              }
              const buf = Buffer.from(await r.arrayBuffer());
              await saveAsset(absUrl, buf, contentType);
            } else if (r.status >= 400 && r.status < 500) {
              markFailed(absUrl, `http_status:${r.status}`);
            }
          } catch (err) {
            // Best-effort — do not markFailed on timeout (keeps absolute URL usable).
            logger.debug(`  [DOM ASSET ERR] ${(err as Error).message}`);
          }
        });
      }
    }
    for (let i = 0; i < postInteractAssets.length; i += PENDING_BATCH) {
      await Promise.all(postInteractAssets.slice(i, i + PENDING_BATCH).map((fn) => fn()));
    }
  }

  // Two-pass: if a pageerror caused by CMS JSON was detected on the first load,
  // reload the page now that those URLs are stubbed as {} so the JS doesn't crash
  // and the HTML snapshot reflects a clean render.
  // Allow one CMS JSON stub reload on start/marketing pages even on fast clones.
  if ((!IS_FAST || deepMedia) && cmsJsonStubs.size > 0) {
    logger.debug(`  [TWO-PASS] ${cmsJsonStubs.size} CMS JSON stub(s) detected; reloading for clean snapshot`);
    try {
      await page.goto(navUrl, { waitUntil: 'load', timeout: NAVIGATION_TIMEOUT });
      await page.waitForLoadState('networkidle', { timeout: 12_000 }).catch(() => {});
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.debug(`  [TWO-PASS WARN] ${msg}`);
    }
  }

  lap('networkidle+more-assets+cms');
  // Promote lazy-load attributes to real src/srcset BEFORE snapshotting.
  // Save As level: always prefer data-src / data-srcset when present so images
  // land in the frozen HTML even if IntersectionObserver never swapped them.
  await page.evaluate(() => {
    const isPlaceholder = (src: string | null): boolean => {
      if (!src) return true;
      const s = src.trim();
      if (!s) return true;
      if (s.startsWith('data:')) return true;
      return /(?:^|[/_-])(?:placeholder|blank|spacer|lazy|loading|transparent|pixel|1x1|grey|gray)\b/i.test(s);
    };
    const firstAttr = (el: Element, names: string[]): string | null => {
      for (const n of names) {
        const v = el.getAttribute(n);
        if (v && v.trim() && !v.trim().startsWith('#')) return v.trim();
      }
      return null;
    };
    document.querySelectorAll('img,source').forEach((el) => {
      const isLowRes = (src: string | null): boolean => {
        if (!src) return true;
        return /[?&]width=(?:1[0-9]|[2-9]\d)(?:&|$)/i.test(src) || /_((?:small|thumb|icon|tiny))[\W]/i.test(src);
      };
      const realSrc = firstAttr(el, ['data-src', 'data-lazy-src', 'data-original', 'data-url', 'data-master']);
      const currentSrc = el.getAttribute('src');
      if (realSrc && (isPlaceholder(currentSrc) || isLowRes(currentSrc) || !currentSrc)) {
        el.setAttribute('src', realSrc);
      }
      const realSrcset = firstAttr(el, ['data-srcset', 'data-lazy-srcset']);
      if (realSrcset && !/^\s*\[/.test(realSrcset)) {
        if (!el.getAttribute('srcset') || isPlaceholder(currentSrc) || isLowRes(currentSrc)) {
          el.setAttribute('srcset', realSrcset);
        }
      }
      if (el.getAttribute('loading') === 'lazy') el.setAttribute('loading', 'eager');
    });
    document.querySelectorAll('[data-bg],[data-background],[data-bg-image],[data-image],[data-lazy-background]').forEach((el) => {
      const bg = firstAttr(el, ['data-bg', 'data-background', 'data-bg-image', 'data-image', 'data-lazy-background']);
      const style = el.getAttribute('style') || '';
      if (bg && !/background(-image)?\s*:/i.test(style)) {
        el.setAttribute('style', `${style}${style && !style.trim().endsWith(';') ? ';' : ''}background-image:url("${bg}")`);
      }
    });
  }).catch((err) => {
    logger.debug(`  [LAZY PROMOTE WARN] ${(err as Error).message}`);
  });

  // Wait for decoded images after scroll — critical for Next.js fill images whose
  // parents collapse when src is still a blur placeholder.
  try {
    await page.waitForFunction(() => {
      const imgs = Array.from(document.querySelectorAll('img'));
      return imgs.every((img) => {
        const el = img as HTMLImageElement;
        const src = el.getAttribute('src');
        if (!src && !el.getAttribute('srcset')) return true;
        if (src?.startsWith('data:')) return true;
        return el.complete && el.naturalWidth > 0;
      });
    }, undefined, { timeout: deepMedia ? (IS_FAST ? 8_000 : 12_000) : (IS_FAST ? 4_000 : 10_000) });
  } catch { /* partial load is still better than an empty snapshot */ }

  lap('pre-scroll-timeline');
  // Record scroll-linked animation (pinned stories, parallax, progress CSS vars,
  // reveal-on-scroll classes) before anything below freezes the page's state.
  let scrollTimeline: ScrollTimelineData | null = null;
  try {
    // The recorder stops at its budget and returns what it has; the race is only a safety net.
    const budget = stepBudget(IS_FAST ? 25_000 : 50_000, 75_000);
    const startedAt = Date.now();
    if (budget >= 8_000) {
      scrollTimeline = await Promise.race([
        recordScrollTimeline(page, { fast: IS_FAST, budgetMs: budget }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), budget + 15_000)),
      ]);
    }
    const stTimes = await page.evaluate(() => (window as any).__clonyfyStTimes || null).catch(() => null);
    if (stTimes) logger.debug(`  [SCROLL TIMELINE] phases ${JSON.stringify(stTimes)}`);
    logger.debug(scrollTimeline
      ? `  [SCROLL TIMELINE] ${scrollTimeline.tracks.length} track(s), ${scrollTimeline.regions?.length || 0} region(s), ${scrollTimeline.anchors.length} anchor(s) in ${Date.now() - startedAt}ms`
      : `  [SCROLL TIMELINE] none recorded (budget ${budget}ms, took ${Date.now() - startedAt}ms)`);
  } catch (err) {
    logger.debug(`  [SCROLL TIMELINE WARN] ${(err as Error).message}`);
  }

  lap('scroll-timeline');
  // Rasterize canvas/WebGL visuals into image frames so the clone keeps them — and
  // their motion — without site JS. The swap is deferred to the serialized HTML:
  // replacing a framework-owned <canvas> live crashes React on its next update.
  {
    try {
      const canvasIds = await page.evaluate((limit: number) => {
        const ids: string[] = [];
        for (const node of Array.from(document.querySelectorAll('canvas'))) {
          if (ids.length >= limit) break;
          const el = node as HTMLCanvasElement;
          const rect = el.getBoundingClientRect();
          if (rect.width < 80 || rect.height < 40 || !el.width || !el.height) continue;
          const cs = window.getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.05) continue;
          const id = `clonyfy-canvas-${ids.length}-${Date.now()}`;
          el.setAttribute('data-clonyfy-canvas-id', id);
          ids.push(id);
        }
        return ids;
      }, IS_FAST ? 4 : 10);

      // One shared budget: relume.ai/publish has 10 canvases at ~20s each, which ran the
      // page past its capture timeout and dropped it. Every canvas still gets a frame.
      const canvasTotalMs = IS_FAST ? 20_000 : 45_000;
      const canvasStarted = Date.now();
      for (const [ci, canvasId] of canvasIds.entries()) {
        try {
          const left = canvasTotalMs - (Date.now() - canvasStarted);
          const share = Math.max(1_500, Math.floor(left / Math.max(1, canvasIds.length - ci)));
          const { frames, frameMs, ext } = await captureCanvasFrames(page, canvasId, {
            maxFrames: left > 3_000 ? (IS_FAST ? 10 : 24) : 1,
            intervalMs: 90,
            maxBytes: Math.min(maxAssetBytes * 4, 6_000_000),
            budgetMs: Math.min(stepBudget(IS_FAST ? 10_000 : 20_000, 60_000), share),
          });
          if (!frames.length) continue;
          const webPaths: string[] = [];
          for (const buf of frames) {
            if (buf.length > maxAssetBytes) continue;
            const filename = `canvas_${createHash('sha1').update(buf).digest('hex').slice(0, 16)}.${ext}`;
            const localPath = join(assetsDir, filename);
            const webPath = `/_assets/${filename}`;
            if (!existsSync(localPath)) {
              if (!reserveServerlessAssetBytes(buf.length, { priority: webPaths.length === 0 })) break;
              writeFileSync(localPath, buf);
              assetsSaved++;
              await notifyArtifactWritten(`public/_assets/${filename}`, localPath);
            }
            assetMap.set(webPath, webPath);
            webPaths.push(webPath);
          }
          if (!webPaths.length) continue;
          const imgHtml = await canvasImageHtml(page, canvasId, webPaths, frameMs);
          if (!imgHtml) continue;
          // Swap deferred to the serialized HTML (replacing a framework-owned canvas live crashes React).
          await page.evaluate(({ canvasId, imgHtml }) => {
            const canvas = document.querySelector(`canvas[data-clonyfy-canvas-id="${canvasId}"]`);
            if (!canvas) return;
            const w = window as unknown as { __clonyfyDeferred?: Record<string, { mode: string; html: string }> };
            w.__clonyfyDeferred = w.__clonyfyDeferred || {};
            w.__clonyfyDeferred[canvasId] = { mode: 'replace', html: imgHtml };
            canvas.setAttribute('data-clonyfy-defer', canvasId);
          }, { canvasId, imgHtml });
          logger.debug(`  [CANVAS CAPTURE] ${canvasId}: ${webPaths.length} frame(s)${frameMs ? ` @ ${frameMs}ms` : ''}`);
        } catch (err) {
          logger.debug(`  [CANVAS CAPTURE WARN] ${(err as Error).message}`);
        }
      }
    } catch (err) {
      logger.debug(`  [CANVAS SCAN WARN] ${(err as Error).message}`);
    }
  }

  lap('canvas');
  // Freeze Next.js <Image> fill layouts for static HTML. Without hydration the
  // absolute-positioned img can collapse when parent dimensions are unset.
  await page.evaluate(() => {
    const pickSrcFromSrcset = (srcset: string | null, fallback?: string | null): string | null => {
      if (!srcset) return fallback || null;
      const parts = srcset.split(/,\s+|(?<=\s[\d.]+[wxh]),/).map((p) => p.trim()).filter(Boolean);
      const pick =
        parts.find((p) => /\b1920w\b/.test(p))
        || parts.find((p) => /\b1080w\b/.test(p))
        || parts.find((p) => /\b828w\b/.test(p))
        || parts[parts.length - 1];
      return pick ? pick.split(/\s+/)[0] : (fallback || null);
    };
    document.querySelectorAll('img[data-nimg="fill"],img[data-nimg="responsive"]').forEach((img) => {
      let el: HTMLElement | null = img.parentElement;
      for (let depth = 0; depth < 4 && el; depth++) {
        const cs = window.getComputedStyle(el);
        if (cs.position === 'static') el.style.position = 'relative';
        if (!el.style.width && cs.width && cs.width !== '0px') el.style.width = cs.width;
        if (!el.style.height && cs.height && cs.height !== '0px') el.style.height = cs.height;
        if (el.style.position !== 'static' && el.style.width && el.style.height) break;
        el = el.parentElement;
      }
      const srcset = img.getAttribute('srcset');
      const picked = pickSrcFromSrcset(srcset, img.getAttribute('src'));
      if (picked) img.setAttribute('src', picked);
      img.removeAttribute('data-nimg');
    });
  }).catch((err) => {
    logger.debug(`  [NIMG FREEZE WARN] ${(err as Error).message}`);
  });

  // Framer Motion / scroll-reveal sites ship elements at opacity:0 and only animate
  // them in via JS. In a static snapshot (and especially on serverless where scroll
  // is fast) those elements stay invisible. Freeze the post-scroll visible state.
  lap('pre-nav-reveal');
  await revealNavDropdownLinks(page);

  lap('nav-reveal');
  // Shopify brochure sections use Tailwind opacity-0 + delay-500/duration-1000.
  // Give transitions time to finish, hydrate media, freeze videos to posters, then reveal.
  // Never let this enrichment fail the whole page capture (OOM/timeout → 0 pages).
  if (deepMedia) {
    try {
    await page.waitForTimeout(IS_FAST ? 1800 : 2600).catch(() => {});
    // Wait until key marketing sections have some media or timeout.
    await page.waitForFunction(() => {
      const needles = [
        /Your brand has entered the chat/i,
        /Sell more in more places/i,
        /Sell face to face/i,
      ];
      let foundMedia = 0;
      for (const re of needles) {
        const el = [...document.querySelectorAll('h1,h2,h3,h4,p,span')].find((n) => re.test(n.textContent || ''));
        if (!el) continue;
        const root = el.closest('section') || el.closest('[class*="section"]') || el.parentElement?.parentElement;
        if (root && root.querySelector('img,video,picture,source,canvas')) foundMedia++;
      }
      const videos = document.querySelectorAll('video').length;
      const imgs = document.querySelectorAll('img[src*="cdn.shopify"], img[src*="brochure"]').length;
      return foundMedia >= 1 || videos >= 1 || imgs >= 8;
    }, undefined, { timeout: IS_FAST ? 6_000 : 10_000 }).catch(() => {});

    // Refresh poster map + download stills referenced by hydrated DOM (not guessed fills).
    try {
      const hydratedHtml = await page.content();
      const more = shopifyVideoPosterMap(hydratedHtml);
      for (const [k, v] of more) videoPosterBySrc.set(k, v);
      const moreImages = extractShopifyBrochureAssetUrls(hydratedHtml).filter((u) => isShopifyBrochureImageUrl(u));
      const brochurePending: Array<() => Promise<void>> = [];
      for (const u of moreImages.slice(0, IS_FAST ? 120 : 250)) {
        if (assetMap.has(u) || shouldSkipAsset(u)) continue;
        brochurePending.push(async () => {
          try {
            const absUrl = preferLargestSrcsetCandidate(new URL(decodeHtmlUrl(u), pageUrl).href);
            if (assetMap.has(absUrl)) return;
            const r = await safeFetch(absUrl, {
              headers: assetFetchHeaders(pageUrl),
              signal: AbortSignal.timeout(IS_FAST ? 8_000 : 15_000),
            });
            if (!r.ok) return;
            const buf = Buffer.from(await r.arrayBuffer());
            if (buf.length > maxAssetBytes) return;
            await saveAsset(absUrl, buf, r.headers.get('content-type') || 'image/png');
          } catch { /* best-effort */ }
        });
      }
      const batch = IS_FAST ? 4 : 10;
      for (let i = 0; i < brochurePending.length; i += batch) {
        await Promise.all(brochurePending.slice(i, i + batch).map((fn) => fn()));
      }
      if (brochurePending.length) {
        logger.debug(`  [SHOPIFY BROCHURE] downloaded ${brochurePending.length} still assets after hydrate`);
      }
    } catch (err) {
      logger.debug(`  [SHOPIFY BROCHURE HYDRATE WARN] ${(err as Error).message}`);
    }

    // Scroll key marketing sections into view so React can mount the real media.
    await page.evaluate(async () => {
      const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const needles = [
        /Your brand has entered the chat/i,
        /Sell more in more places/i,
        /Sell face to face/i,
        /Put your products where shoppers/i,
        /Shop app/i,
        /multichannel/i,
      ];
      for (const re of needles) {
        const el = [...document.querySelectorAll('h1,h2,h3,h4,p,span,a')].find((n) => re.test(n.textContent || ''));
        if (!el) continue;
        try {
          (el as HTMLElement).scrollIntoView({ block: 'center', inline: 'nearest' });
        } catch { /* ignore */ }
        await delay(350);
      }
      window.scrollTo(0, 0);
    }).catch(() => {});
    await page.waitForTimeout(IS_FAST ? 900 : 1500).catch(() => {});

    // Freeze ONLY real videos: prefer site poster attr, else matched poster by source URL,
    // else screenshot the live video frame. Never invent/guess section images.
    const posterEntries = [...videoPosterBySrc.entries()];
    await page.evaluate((posters: Array<[string, string]>) => {
      const posterMap = new Map(posters);
      const resolvePoster = (video: HTMLVideoElement): string => {
        const direct = (video.getAttribute('poster') || '').trim();
        if (direct && !direct.startsWith('data:')) return direct;
        const candidates = [
          video.getAttribute('src') || '',
          video.currentSrc || '',
          ...Array.from(video.querySelectorAll('source')).map((s) => s.getAttribute('src') || ''),
        ].filter(Boolean);
        for (const src of candidates) {
          if (posterMap.has(src)) return posterMap.get(src) || '';
          const hash = src.match(/\/([a-f0-9]+)\.(?:mp4|webm|mov)/i)?.[1];
          if (hash && posterMap.has(hash)) return posterMap.get(hash) || '';
        }
        return '';
      };

      document.querySelectorAll('video').forEach((node, index) => {
        const video = node as HTMLVideoElement;
        const poster = resolvePoster(video);
        if (!poster) {
          video.setAttribute('data-clonyfy-needs-frame', String(index));
          return;
        }
        const img = document.createElement('img');
        img.src = poster;
        img.alt = video.getAttribute('aria-label') || video.getAttribute('title') || '';
        img.loading = 'eager';
        img.decoding = 'sync';
        const cs = window.getComputedStyle(video);
        // Keep the site's own CSS hooks (e.g. `.hero-bg{position:absolute;inset:0}`) —
        // without them a background video's poster lands in normal flow and pushes content down.
        if (video.className) img.className = String(video.className);
        if (video.id) img.id = video.id;
        const layered = cs.position === 'absolute' || cs.position === 'fixed';
        img.style.cssText = [
          'display:block',
          'width:100%',
          'height:100%',
          'max-width:100%',
          'object-fit:cover',
          cs.objectPosition ? `object-position:${cs.objectPosition}` : '',
          layered ? `position:${cs.position}` : '',
          layered ? `top:${cs.top};right:${cs.right};bottom:${cs.bottom};left:${cs.left}` : '',
          layered && cs.zIndex !== 'auto' ? `z-index:${cs.zIndex}` : '',
          cs.borderRadius && cs.borderRadius !== '0px' ? `border-radius:${cs.borderRadius}` : '',
        ].filter(Boolean).join(';');
        img.setAttribute('data-clonyfy-video-poster', '1');
        // Deferred to the snapshot — a live swap crashes framework-owned trees.
        const deferId = `clonyfy-video-${index}-${Date.now()}`;
        const w = window as unknown as { __clonyfyDeferred?: Record<string, { mode: string; html: string }> };
        w.__clonyfyDeferred = w.__clonyfyDeferred || {};
        w.__clonyfyDeferred[deferId] = { mode: 'replace', html: img.outerHTML };
        video.setAttribute('data-clonyfy-defer', deferId);
      });
    }, posterEntries).catch((err) => {
      logger.debug(`  [SHOPIFY VIDEO POSTER WARN] ${(err as Error).message}`);
    });

    // Screenshot remaining live videos (actual frame from the real site — not a random asset).
    try {
      const needFrame = page.locator('video[data-clonyfy-needs-frame]');
      const frameCount = Math.min(await needFrame.count(), IS_FAST ? 6 : 12);
      for (let i = 0; i < frameCount; i++) {
        const loc = needFrame.nth(i);
        try {
          await loc.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
          const frame = (await capInPage(loc.evaluate(async (v) => {
            const video = v as HTMLVideoElement;
            video.muted = true;
            video.playsInline = true;
            video.setAttribute('playsinline', '');
            try {
              if (video.readyState < 2) {
                await new Promise<void>((resolve) => {
                  const done = () => resolve();
                  video.addEventListener('loadeddata', done, { once: true });
                  setTimeout(done, 1200);
                });
              }
              video.currentTime = Math.min(0.35, Number.isFinite(video.duration) ? video.duration * 0.08 : 0.35);
              await new Promise<void>((resolve) => {
                const done = () => resolve();
                video.addEventListener('seeked', done, { once: true });
                setTimeout(done, 800);
              });
            } catch { /* ignore */ }
            // play() stays pending forever on a stalled stream (hubspot.com's hero videos
            // held the page 4 minutes, past the capture timeout).
            try { await Promise.race([video.play(), new Promise((r) => setTimeout(r, 1500))]); } catch { /* ignore autoplay block */ }
            await new Promise((r) => setTimeout(r, 180));
            try { video.pause(); } catch { /* ignore */ }
            // The frame itself, when the video is same-origin / CORS-readable.
            let dataUrl = '';
            try {
              if (video.videoWidth > 0 && video.videoHeight > 0) {
                const scale = Math.min(1, 1920 / video.videoWidth);
                const c = document.createElement('canvas');
                c.width = Math.round(video.videoWidth * scale);
                c.height = Math.round(video.videoHeight * scale);
                c.getContext('2d')?.drawImage(video, 0, 0, c.width, c.height);
                dataUrl = c.toDataURL('image/jpeg', 0.86);
              }
            } catch { dataUrl = ''; /* tainted canvas */ }
            // A screenshot of the element's box only shows the video when that box sits
            // inside the viewport: apple.com's carousel videos are wider than the screen,
            // and the shot came back as the page header plus a white strip, frozen into
            // the hero tiles.
            const r = video.getBoundingClientRect();
            const inView = r.width >= 8 && r.height >= 8 && r.left >= -2 && r.top >= -2
              && r.right <= window.innerWidth + 2 && r.bottom <= window.innerHeight + 2;
            return { dataUrl, inView };
          }).catch(() => ({ dataUrl: '', inView: false })), 8_000)) || { dataUrl: '', inView: false };
          let buf: Buffer | null = null;
          if (frame.dataUrl.startsWith('data:image/') && frame.dataUrl.length > 2000) {
            buf = Buffer.from(frame.dataUrl.slice(frame.dataUrl.indexOf(',') + 1), 'base64');
          } else if (frame.inView) {
            buf = await loc.screenshot({ type: 'png', timeout: 4000 });
          } else {
            logger.debug(`  [VIDEO FRAME] video ${i}: not readable and outside the viewport — left as video`);
            continue;
          }
          if (!buf || buf.length < 800) continue;
          if (buf.length > maxAssetBytes) continue;
          const filename = `video_frame_${hashUrl(`${pageUrl}#video-${i}`)}.${buf[0] === 0xff && buf[1] === 0xd8 ? 'jpg' : 'png'}`;
          const localPath = join(assetsDir, filename);
          const webPath = `/_assets/${filename}`;
          if (!existsSync(localPath)) {
            if (!reserveServerlessAssetBytes(buf.length)) continue;
            writeFileSync(localPath, buf);
            assetsSaved++;
            await notifyArtifactWritten(`public/_assets/${filename}`, localPath);
          }
          assetMap.set(webPath, webPath);
          await loc.evaluate((v, path) => {
            const video = v as HTMLVideoElement;
            const img = document.createElement('img');
            img.src = path;
            img.alt = video.getAttribute('aria-label') || video.getAttribute('title') || '';
            img.loading = 'eager';
            img.setAttribute('data-clonyfy-video-frame', '1');
            const cs = window.getComputedStyle(video);
            if (video.className) img.className = String(video.className);
            if (video.id) img.id = video.id;
            const layered = cs.position === 'absolute' || cs.position === 'fixed';
            img.style.cssText = [
              'display:block',
              'width:100%',
              'height:100%',
              'max-width:100%',
              'object-fit:cover',
              cs.objectPosition ? `object-position:${cs.objectPosition}` : '',
              layered ? `position:${cs.position}` : '',
              layered ? `top:${cs.top};right:${cs.right};bottom:${cs.bottom};left:${cs.left}` : '',
              layered && cs.zIndex !== 'auto' ? `z-index:${cs.zIndex}` : '',
              cs.borderRadius && cs.borderRadius !== '0px' ? `border-radius:${cs.borderRadius}` : '',
            ].filter(Boolean).join(';');
            const deferId = `clonyfy-video-frame-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            const w = window as unknown as { __clonyfyDeferred?: Record<string, { mode: string; html: string }> };
            w.__clonyfyDeferred = w.__clonyfyDeferred || {};
            w.__clonyfyDeferred[deferId] = { mode: 'replace', html: img.outerHTML };
            video.setAttribute('data-clonyfy-defer', deferId);
          }, webPath);
        } catch (err) {
          logger.debug(`  [SHOPIFY VIDEO FRAME WARN] ${(err as Error).message}`);
        }
      }
    } catch (err) {
      logger.debug(`  [SHOPIFY VIDEO FRAME SCAN WARN] ${(err as Error).message}`);
    }

    await page.waitForFunction(() => {
      const imgs = Array.from(document.querySelectorAll(
        'img[data-clonyfy-video-poster], img[data-clonyfy-video-frame], section img[src*="cdn.shopify"], main img[src*="cdn.shopify"]',
      ));
      if (!imgs.length) return true;
      const ready = imgs.filter((img) => {
        const el = img as HTMLImageElement;
        return el.complete && el.naturalWidth > 0;
      }).length;
      return ready >= Math.min(imgs.length, Math.max(2, Math.floor(imgs.length * 0.4)));
    }, undefined, { timeout: IS_FAST ? 5_000 : 8_000 }).catch(() => {});
    } catch (deepErr) {
      logger.warn(`  [SHOPIFY DEEP MEDIA WARN] ${(deepErr as Error).message} — continuing with base snapshot`);
    }
  }

  await page.evaluate(markHiddenUiLayers, { carouselSkip: CAROUSEL_SKIP_SELECTOR, settleMs: fastScroll ? 500 : 1500 })
    .catch((err) => logger.debug(`  [UI LAYER MARK WARN] ${(err as Error).message}`));
  await page.evaluate(markRestHiddenAboveFold, true)
    .then((n) => { if (n) logger.debug(`  [REST HIDDEN] ${n} first-viewport layer(s) hidden at rest kept hidden`); })
    .catch(() => {});
  await page.evaluate(settleStateLayers, { carouselSkip: CAROUSEL_SKIP_SELECTOR })
    .then((n) => { if (n) logger.debug(`  [STATE LAYERS] ${n} alternate/transient layer(s) kept hidden`); })
    .catch((err) => logger.debug(`  [STATE LAYER WARN] ${(err as Error).message}`));
  await page.evaluate(async ({ carouselSkip }: { fast: boolean; carouselSkip: string }) => {

    const isZeroOpacity = (value: string | null | undefined): boolean => {
      if (!value) return false;
      const n = parseFloat(value);
      return Number.isFinite(n) && n <= 0.01;
    };
    const hasSize = (el: Element) => {
      const rect = el.getBoundingClientRect();
      return rect.width >= 2 && rect.height >= 2;
    };

    const shouldResetTransform = (transform: string): boolean => {
      if (!transform || transform === 'none') return false;
      if (/translateY\([^)]*-?\d{2,}/.test(transform)) return true;
      if (/translate3d\([^)]*,\s*-?\d{2,}/.test(transform)) return true;
      return false;
    };

    // Save As level: only skip layers carousel normalize already marked inactive.
    // Do NOT guess "stacked rotator" from short opacity-0 text — that hid real headlines.
    // Elements the site's CSS reveals only on :hover/:focus (card overlays, tooltips,
    // "Read story" labels) are hidden on purpose — forcing them visible stacks them on
    // top of the content. Collect those rules' selectors with the pseudo-class removed.
    const interactionRevealSelectors: string[] = [];
    {
      const PSEUDO = /:(?:hover|focus-within|focus-visible|focus|active)\b/;
      const collect = (rules: CSSRuleList | undefined, depth: number) => {
        if (!rules || depth > 4) return;
        for (const rule of Array.from(rules)) {
          if (interactionRevealSelectors.length > 2000) return;
          const nested = (rule as CSSGroupingRule).cssRules;
          if (nested && !(rule instanceof CSSStyleRule)) { collect(nested, depth + 1); continue; }
          if (!(rule instanceof CSSStyleRule)) continue;
          if (!PSEUDO.test(rule.selectorText)) continue;
          const s = rule.style;
          if (!s.opacity && !s.visibility && !s.transform && !s.display && !s.clipPath && !s.maxHeight) continue;
          for (const part of rule.selectorText.split(',')) {
            // Only "hover A reveals B" (`.card:hover .label`); a self-hover rule like
            // `a:hover{opacity:.8}` would otherwise mark every link as hover-only.
            if (!/:(?:hover|focus-within|focus-visible|focus|active)\b[^\s>+~]*[\s>+~]+\S/.test(part)) continue;
            const base = part.replace(/:(?:hover|focus-within|focus-visible|focus|active)\b/g, '').trim();
            if (base) interactionRevealSelectors.push(base);
          }
        }
      };
      for (const sheet of Array.from(document.styleSheets)) {
        try { collect(sheet.cssRules, 0); } catch { /* cross-origin sheet */ }
      }
    }
    // Validate once, then match against a few combined selector lists (fast per element).
    const revealGroups: string[] = [];
    {
      const valid = Array.from(new Set(interactionRevealSelectors)).filter((sel) => {
        try { document.createDocumentFragment().querySelector(sel); return true; } catch { return false; }
      });
      for (let i = 0; i < valid.length; i += 150) revealGroups.push(valid.slice(i, i + 150).join(','));
    }
    const isInteractionReveal = (el: Element): boolean => {
      for (const group of revealGroups) {
        try { if (el.matches(group)) return true; } catch { /* ignore */ }
      }
      return false;
    };

    const isInactiveLayer = (el: HTMLElement): boolean => {
      if (el.getAttribute('aria-hidden') === 'true') return true;
      if (el.closest('[aria-hidden="true"]')) return true;
      if (el.closest('[data-clonyfy-ui-hidden]')) return true;
      if (el.closest('[data-clonyfy-state-hidden]')) return true;
      if (el.closest('[data-clonyfy-crossfade]')) return true;
      if (el.closest('[data-clonyfy-rest-hidden="1"]')) return true;
      if (isInteractionReveal(el)) return true;
      return false;
    };

    // Inside scroll-timeline sections the hidden state is the animation's start, not a
    // capture glitch. Remember the original style/class so the preview runtime can undo
    // this freeze there and let the recorded timeline drive visibility again.
    const timelineState = new Map<Element, [string | null, string | null]>();
    document.querySelectorAll('[data-clonyfy-st], [data-clonyfy-st] *, [data-clonyfy-sr], [data-clonyfy-sr] *').forEach((el) => {
      timelineState.set(el, [el.getAttribute('style'), el.getAttribute('class')]);
    });

    // All sites: strip reveal-animation utilities so static HTML keeps text/images.
    document.querySelectorAll('[class*="opacity-0"],[class*="translate-y-"],.invisible').forEach((node) => {
      const el = node as HTMLElement;
      if (el.closest(carouselSkip)) return;
      if (isInactiveLayer(el)) return;
      el.classList.remove('opacity-0', 'invisible');
      for (const c of Array.from(el.classList)) {
        if (/^translate-y-(?:\d+|full)$/.test(c) || /^delay-\d+$/.test(c)) el.classList.remove(c);
      }
      el.style.setProperty('opacity', '1', 'important');
      el.style.setProperty('visibility', 'visible', 'important');
      el.style.setProperty('transform', 'none', 'important');
    });

    document.querySelectorAll('img[loading="lazy"],source[loading="lazy"]').forEach((node) => {
      const el = node as HTMLImageElement;
      try { el.loading = 'eager'; } catch { /* ignore */ }
    });

    // Reveal media + parents hidden only via opacity/visibility (not display:none breakpoints).
    document.querySelectorAll('img,picture,video').forEach((node) => {
      const el = node as HTMLElement;
      if (el.closest(carouselSkip)) return;
      if (isInactiveLayer(el)) return;
      const cs = window.getComputedStyle(el);
      if (cs.opacity === '0' || parseFloat(cs.opacity) < 0.05) {
        el.style.setProperty('opacity', '1', 'important');
      }
      if (cs.visibility === 'hidden') {
        el.style.setProperty('visibility', 'visible', 'important');
      }
      let parent = el.parentElement;
      for (let i = 0; parent && i < 6; i++, parent = parent.parentElement) {
        if (parent.closest(carouselSkip)) break;
        if (isInactiveLayer(parent)) break;
        const pcs = window.getComputedStyle(parent);
        if (pcs.opacity === '0' || parseFloat(pcs.opacity) < 0.05) {
          parent.style.setProperty('opacity', '1', 'important');
        }
        if (pcs.visibility === 'hidden') {
          parent.style.setProperty('visibility', 'visible', 'important');
        }
      }
    });

    // Save As: reveal any sized node that is opacity/visibility-hidden (text OR media).
    document.querySelectorAll('*').forEach((node) => {
      const el = node as HTMLElement;
      if (el.closest(carouselSkip)) return;
      if (isInactiveLayer(el)) return;
      const cls = String(el.className || '');
      const style = el.style;
      const cs = window.getComputedStyle(el);
      if (!hasSize(el)) return;

      // Preserve continuous marquees/tickers; still force opacity so content isn't blank.
      const animName = String(cs.animationName || '');
      const hasCssAnim = !!animName && animName !== 'none';
      const hasMotionClass = /\b(marquee|ticker|ken-burns|kenburns)\b/i.test(cls);

      if (/\bopacity-0\b/.test(cls) || /\binvisible\b/.test(cls)) {
        el.classList.remove('opacity-0', 'invisible');
        style.setProperty('opacity', '1', 'important');
        style.setProperty('visibility', 'visible', 'important');
      }

      if (isZeroOpacity(style.opacity) || parseFloat(cs.opacity) <= 0.01) {
        style.setProperty('opacity', '1', 'important');
      }
      if (style.visibility === 'hidden' || cs.visibility === 'hidden') {
        style.setProperty('visibility', 'visible', 'important');
      }

      if (!hasCssAnim && !hasMotionClass) {
        const transform = style.transform || cs.transform;
        if (shouldResetTransform(transform)) style.transform = 'none';
      }

      if (el.hasAttribute('data-aos')) {
        // Keep data-aos for the preview animation runtime; do not freeze transform.
        el.classList.add('aos-animate');
      }
    });

    for (const [el, [style, cls]] of timelineState) {
      if (el.getAttribute('style') === style && el.getAttribute('class') === cls) continue;
      el.setAttribute('data-clonyfy-prev-style', style ?? '');
      el.setAttribute('data-clonyfy-prev-class', cls ?? '');
    }
  }, { fast: fastScroll, carouselSkip: CAROUSEL_SKIP_SELECTOR }).catch((err) => {
    logger.debug(`  [VISIBILITY FREEZE WARN] ${(err as Error).message}`);
  });

  lap('deepmedia+videos+layers+reveal');
  // Visual freeze: screenshot empty JS graphic shells (Lottie/bento/animation hosts
  // with size but no <img>) and replace with a still — Save As cannot run those players.
  try {
    const shellIds = await page.evaluate((limit: number) => {
      const ids: string[] = [];
      const skip = 'nav,header,footer,[role="navigation"],script,style,noscript';
      const nodes = Array.from(document.querySelectorAll('div,section,figure,span,aside'));
      for (const node of nodes) {
        if (ids.length >= limit) break;
        const el = node as HTMLElement;
        if (el.closest(skip)) continue;
        if (el.getAttribute('aria-hidden') === 'true') continue;
        if (el.querySelector('img,picture,video,canvas,iframe,svg')) continue;
        const text = (el.innerText || '').replace(/\s+/g, ' ').trim();
        if (text.length > 40) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 140 || rect.height < 120) continue;
        if (rect.width > 2400 || rect.height > 1800) continue;
        const cs = window.getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) < 0.05) continue;
        const cls = String(el.className || '');
        // Full-bleed decorative borders/overlays screenshot sibling titles/buttons into the PNG.
        if (/(?:^|[\s_-])(?:border|overlay|frame|mask|outline)(?:[\s_-]|$)|__border\b/i.test(cls)) continue;
        if (
          cs.pointerEvents === 'none'
          && (cs.position === 'absolute' || cs.position === 'fixed')
          && el.parentElement
          && Array.from(el.parentElement.children).some((sib) => {
            if (sib === el) return false;
            const t = (sib.textContent || '').replace(/\s+/g, ' ').trim();
            return t.length > 8 || !!sib.querySelector('h1,h2,h3,h4,button,svg,[aria-haspopup]');
          })
        ) continue;
        const looksGraphic = /lottie|graphic|animation|bento|hero.?media|visual|illustration|rive|spline|canvas|globe|scene/i.test(cls)
          || /lottie|graphic|animation/i.test(el.id || '');
        // Large empty painted boxes also count (background-only heroes).
        // Only image backgrounds: a box painted by CSS alone (gradient / colour) renders
        // the same from the saved CSS, while its screenshot bakes in whatever overlaps
        // it — rotated colour bands came out as a slice of the page header
        // (ciaokombucha /fabrication).
        const hasBg = /url\(/i.test(cs.backgroundImage);
        if (!looksGraphic && !(hasBg && rect.height >= 180 && text.length < 8)) continue;
        // Prefer leaf-ish shells: not wrapping the whole page.
        if (el.querySelectorAll('div').length > 12) continue;
        const id = `clonyfy-shell-${ids.length}-${Date.now()}`;
        el.setAttribute('data-clonyfy-shell-id', id);
        ids.push(id);
      }
      return ids;
    }, IS_FAST ? 4 : 8);

    // Nothing hovered in the stills: a resting pointer would bake a hover state in.
    if (shellIds.length) {
      await page.mouse.move(-10, -10).catch(() => {});
      await page.waitForTimeout(500);
    }
    for (const shellId of shellIds) {
      try {
        const loc = page.locator(`[data-clonyfy-shell-id="${shellId}"]`).first();
        if (!(await loc.count())) continue;
        // Bounding-box screenshots include overlapping sibling chrome — hide it first.
        await page.evaluate((id: string) => {
          const el = document.querySelector(`[data-clonyfy-shell-id="${id}"]`) as HTMLElement | null;
          if (!el) return;
          const shellRect = el.getBoundingClientRect();
          const nodes = Array.from(document.body.querySelectorAll('h1,h2,h3,h4,h5,h6,button,a,p,span,div,svg,label'));
          for (const node of nodes) {
            const other = node as HTMLElement;
            if (other === el || el.contains(other) || other.contains(el)) continue;
            if (other.closest('[data-clonyfy-shell-mask]')) continue;
            const r = other.getBoundingClientRect();
            if (r.width < 8 || r.height < 8) continue;
            const ix = Math.max(0, Math.min(shellRect.right, r.right) - Math.max(shellRect.left, r.left));
            const iy = Math.max(0, Math.min(shellRect.bottom, r.bottom) - Math.max(shellRect.top, r.top));
            const inter = ix * iy;
            if (inter <= 0) continue;
            const otherArea = Math.max(1, r.width * r.height);
            if (inter / otherArea < 0.35) continue;
            const text = (other.innerText || other.textContent || '').replace(/\s+/g, ' ').trim();
            const looksChrome = /^H[1-6]$/i.test(other.tagName)
              || /button|svg|a/i.test(other.tagName)
              || !!other.querySelector('h1,h2,h3,h4,button,svg,[aria-haspopup]')
              || (text.length >= 4 && text.length <= 120);
            if (!looksChrome) continue;
            other.setAttribute('data-clonyfy-shell-mask', '1');
            other.setAttribute('data-clonyfy-shell-mask-prev', other.style.cssText || '');
            other.style.setProperty('visibility', 'hidden', 'important');
            other.style.setProperty('opacity', '0', 'important');
          }
        }, shellId);

        const buf = await loc.screenshot({ type: 'png', timeout: 4000 });

        await page.evaluate(() => {
          document.querySelectorAll('[data-clonyfy-shell-mask="1"]').forEach((node) => {
            const el = node as HTMLElement;
            const prev = el.getAttribute('data-clonyfy-shell-mask-prev');
            el.style.cssText = prev || '';
            el.removeAttribute('data-clonyfy-shell-mask');
            el.removeAttribute('data-clonyfy-shell-mask-prev');
          });
        });

        if (!buf || buf.length < 800) continue;
        if (buf.length > maxAssetBytes) continue;
        if (!reserveServerlessAssetBytes(buf.length, { priority: true })) continue;
        const filename = `shell_${createHash('sha1').update(buf).digest('hex').slice(0, 16)}.png`;
        const localPath = join(assetsDir, filename);
        const webPath = `/_assets/${filename}`;
        if (!existsSync(localPath)) {
          writeFileSync(localPath, buf);
          assetsSaved++;
          await notifyArtifactWritten(`public/_assets/${filename}`, localPath);
        }
        assetMap.set(webPath, webPath);
        await page.evaluate(({ shellId, webPath }) => {
          const el = document.querySelector(`[data-clonyfy-shell-id="${shellId}"]`) as HTMLElement | null;
          if (!el) return;
          const rect = el.getBoundingClientRect();
          const img = document.createElement('img');
          img.src = webPath;
          img.alt = '';
          img.setAttribute('data-clonyfy-shell-capture', '1');
          img.style.cssText = `display:block;width:100%;height:auto;max-width:100%;object-fit:cover;`;
          if (rect.height > 0) img.style.minHeight = `${Math.round(rect.height)}px`;
          const w = window as unknown as { __clonyfyDeferred?: Record<string, { mode: string; html: string }> };
          w.__clonyfyDeferred = w.__clonyfyDeferred || {};
          w.__clonyfyDeferred[shellId] = { mode: 'children', html: img.outerHTML };
          el.setAttribute('data-clonyfy-defer', shellId);
        }, { shellId, webPath });
        logger.debug(`  [SHELL CAPTURE] ${shellId} -> ${webPath} (${(buf.length / 1024).toFixed(1)}KB)`);
      } catch (err) {
        await page.evaluate(() => {
          document.querySelectorAll('[data-clonyfy-shell-mask="1"]').forEach((node) => {
            const el = node as HTMLElement;
            const prev = el.getAttribute('data-clonyfy-shell-mask-prev');
            el.style.cssText = prev || '';
            el.removeAttribute('data-clonyfy-shell-mask');
            el.removeAttribute('data-clonyfy-shell-mask-prev');
          });
        }).catch(() => {});
        logger.debug(`  [SHELL CAPTURE WARN] ${shellId}: ${(err as Error).message}`);
      }
    }
  } catch (err) {
    logger.debug(`  [SHELL SCAN WARN] ${(err as Error).message}`);
  }

  await page.evaluate(normalizeAllMotionStacksInDocument).catch((err) => {
    logger.debug(`  [CAROUSEL NORMALIZE WARN] ${(err as Error).message}`);
  });

  lap('shell-screens+motion');
  // Record how nav menus open so the clone can replay them without site JS.
  // The recorder stops hovering at its budget and still returns the menus it recorded;
  // the race only guards against a hung page (it must outlast the recorder's own wrap-up).
  const ixBudget = stepBudget(IS_FAST ? 12_000 : 28_000, 30_000);
  const interactionsScript = ixBudget < 4_000 ? '' : await Promise.race([
    recordNavInteractions(page, pageUrl, ixBudget),
    new Promise<string>((resolve) => setTimeout(() => resolve(''), ixBudget + 30_000)),
  ]).catch(() => '');

  if (!(await restoreRequestedUrl(page, pageUrl, 'after nav interaction recording', navUrl))) {
    throw new Error(`Nav recording navigated away from ${pathnameOfUrl(pageUrl)}`);
  }

  // Containers that the server sent empty and an inline script fills (widgets, pickers,
  // menus) must be saved empty again: the site's script still runs in the preview and
  // would otherwise build them a second time next to the captured copy.
  const scriptBuilt = findScriptBuiltContainers(serverHtml);
  if (scriptBuilt.length) {
    const reset = await page.evaluate((selectors: string[]) => {
      let n = 0;
      for (const sel of selectors) {
        let nodes: Element[] = [];
        try { nodes = Array.from(document.querySelectorAll(sel)); } catch { continue; }
        const w = window as unknown as { __clonyfyDeferred?: Record<string, { mode: string; html: string }> };
        w.__clonyfyDeferred = w.__clonyfyDeferred || {};
        for (const el of nodes) {
          if (!el.childNodes.length) continue;
          // Emptied in the snapshot only — the live tree may still be framework-owned.
          const deferId = `clonyfy-script-built-${n}-${Date.now()}`;
          w.__clonyfyDeferred[deferId] = { mode: 'children', html: '' };
          el.setAttribute('data-clonyfy-defer', deferId);
          el.setAttribute('data-clonyfy-script-built', '1');
          n++;
        }
      }
      return n;
    }, scriptBuilt).catch(() => 0);
    if (reset) logger.debug(`  [SCRIPT-BUILT] reset ${reset} container(s) the page's own JS rebuilds`);
  }

  lap('nav-recorder+scriptbuilt');
  // Natively loaded assets still being copied must land before the HTML is rewritten.
  await Promise.race([
    Promise.allSettled([...pendingNativeSaves]),
    new Promise((resolve) => setTimeout(resolve, 20_000)),
  ]);
  // The nav recorder hovers every menu trigger; hover menus driven by the site's own
  // timers can be left open afterwards (nuts.com Help dropdown + its backdrop). Save
  // every interface layer in the closed state it had at rest.
  // (Before shadow roots are copied into templates below, so their marks are kept.)
  // The recorder reloads the page when a CTA click navigated: the marks are gone then, so
  // mark the freshly loaded page (menus closed after a load) instead.
  // A reload during the capture (route restore, recorder) can land on a bot check
  // instead of the site. Never save that as the page — fail it like a blocked first load.
  const challenge = await page.evaluate(() => {
    if (/^\s*(Just a moment|Attention Required|Access denied)\b/i.test(document.title || '')) return document.title.trim();
    if (document.querySelector('#challenge-form, #challenge-running, script[src*="/cdn-cgi/challenge-platform/"]')) return 'challenge';
    return '';
  }).catch(() => '');
  if (challenge) {
    const vendor = /cloudflare|cdn-cgi|Just a moment|Attention Required/i.test(`${challenge} ${await page.content().catch(() => '')}`.slice(0, 200_000)) ? 'Cloudflare' : 'bot protection';
    throw new BotProtectionError(vendor, 403);
  }
  const uiMarked = await page.evaluate(() => !!(window as unknown as { __clonyfyUiHidden?: unknown }).__clonyfyUiHidden).catch(() => true);
  if (!uiMarked) {
    await page.evaluate(markHiddenUiLayers, { carouselSkip: CAROUSEL_SKIP_SELECTOR, settleMs: 0 })
      .catch((err) => logger.debug(`  [UI LAYER MARK WARN] ${(err as Error).message}`));
  }
  await page.evaluate(() => {
    const list = (window as unknown as { __clonyfyUiHidden?: Array<[Element, string | null, string | null]> }).__clonyfyUiHidden;
    for (const [el, cls, style] of list || []) {
      if (!el.isConnected) continue;
      if (cls == null) el.removeAttribute('class'); else el.setAttribute('class', cls);
      if (style == null) el.removeAttribute('style'); else el.setAttribute('style', style);
      el.setAttribute('data-clonyfy-ui-hidden', '1');
    }
  }).catch(() => {});

  // CSS-in-JS libraries (styled-components, emotion…) insert rules straight into the
  // browser's style engine; their <style> tags stay empty in the HTML, so the snapshot
  // lost every style (zillow.com rendered as a bare list). Write the live rules into the
  // tags — and JS-created stylesheets into a new one — right before serializing. The
  // capture is finished with this page, so changing its style tags here is harmless.
  await page.evaluate(() => {
    const rulesOf = (sheet: CSSStyleSheet) => {
      try { return Array.from(sheet.cssRules, (r) => r.cssText).join('\n'); } catch { return null; }
    };
    for (const el of Array.from(document.querySelectorAll('style'))) {
      const rules = el.sheet ? rulesOf(el.sheet as CSSStyleSheet) : null;
      if (rules == null || rules.length <= (el.textContent || '').trim().length) continue;
      el.textContent = rules;
      el.setAttribute('data-clonyfy-cssom', '');
    }
    const adopted = (document.adoptedStyleSheets || []).map(rulesOf).filter(Boolean).join('\n');
    if (adopted) {
      const tag = document.createElement('style');
      tag.setAttribute('data-clonyfy-adopted', '');
      tag.textContent = adopted;
      (document.head || document.documentElement).appendChild(tag);
    }
    // Shadow DOM (web components, micro-frontends) is not part of the serialized HTML:
    // copy each open shadow root in as declarative shadow DOM, which the browser turns
    // back into the same shadow root when the clone loads.
    const copyShadow = (root: ShadowRoot, depth: number): string => {
      const holder = document.createElement('div');
      root.childNodes.forEach((n) => holder.appendChild(n.cloneNode(true)));
      const liveStyles = Array.from(root.querySelectorAll('style'));
      const copyStyles = Array.from(holder.querySelectorAll('style'));
      if (liveStyles.length === copyStyles.length) {
        liveStyles.forEach((el, i) => {
          const rules = el.sheet ? rulesOf(el.sheet as CSSStyleSheet) : null;
          if (rules != null && rules.length > (el.textContent || '').trim().length) copyStyles[i]!.textContent = rules;
        });
      }
      if (depth < 12) {
        const liveEls = Array.from(root.querySelectorAll('*'));
        const copyEls = Array.from(holder.querySelectorAll('*'));
        if (liveEls.length === copyEls.length) {
          liveEls.forEach((el, i) => {
            if (!el.shadowRoot) return;
            const tpl = document.createElement('template');
            tpl.setAttribute('shadowrootmode', 'open');
            tpl.innerHTML = copyShadow(el.shadowRoot, depth + 1);
            copyEls[i]!.prepend(tpl);
          });
        }
      }
      // JS-created stylesheets last, so the element lists above line up.
      const rootAdopted = (root.adoptedStyleSheets || []).map(rulesOf).filter(Boolean).join('\n');
      if (rootAdopted) {
        const tag = document.createElement('style');
        tag.textContent = rootAdopted;
        holder.appendChild(tag);
      }
      return holder.innerHTML;
    };
    for (const host of Array.from(document.querySelectorAll('*'))) {
      if (!host.shadowRoot || host.querySelector(':scope > template[shadowrootmode]')) continue;
      const tpl = document.createElement('template');
      tpl.setAttribute('shadowrootmode', 'open');
      tpl.innerHTML = copyShadow(host.shadowRoot, 0);
      host.prepend(tpl);
    }
  }).catch((err) => logger.debug(`  [CSSOM BAKE WARN] ${(err as Error).message}`));
  // Script-built DOM may put block elements inside <p> (SplitText / Splitting.js wrap
  // each line of a paragraph in a <div>). The DOM allows it, but the HTML parser closes
  // the <p> at the first such tag: the saved page showed an empty paragraph and its
  // lines unstyled outside it (ciaokombucha /fabrication). Re-tag those blocks as spans.
  await page.evaluate(() => {
    const SAFE = /^(DIV|SECTION|ARTICLE|ASIDE|HEADER|FOOTER|NAV|MAIN|FIGURE|FIGCAPTION|ADDRESS|HGROUP)$/;
    const BREAKS = 'address,article,aside,blockquote,details,dialog,div,dl,fieldset,figcaption,figure,footer,form,h1,h2,h3,h4,h5,h6,header,hgroup,hr,main,menu,nav,ol,p,pre,section,table,ul';
    let fixed = 0;
    for (const p of Array.from(document.querySelectorAll('p'))) {
      const inner = Array.from(p.querySelectorAll(BREAKS));
      if (!inner.length) continue;
      if (inner.every((el) => SAFE.test(el.tagName))) {
        // Deepest first so replaced parents carry already-fixed children.
        for (const el of inner.reverse()) {
          const span = document.createElement('span');
          for (const a of Array.from(el.attributes)) span.setAttribute(a.name, a.value);
          span.setAttribute('data-clonyfy-tag', el.tagName.toLowerCase());
          while (el.firstChild) span.appendChild(el.firstChild);
          el.replaceWith(span);
          fixed++;
        }
      } else {
        // Lists / tables / headings keep their own tag; the paragraph becomes a div.
        const div = document.createElement('div');
        for (const a of Array.from(p.attributes)) div.setAttribute(a.name, a.value);
        div.setAttribute('data-clonyfy-tag', 'p');
        while (p.firstChild) div.appendChild(p.firstChild);
        p.replaceWith(div);
        fixed++;
      }
    }
    if (fixed && !document.getElementById('clonyfy-p-nesting')) {
      // Zero specificity: the site's own class rules still decide display / margins.
      const style = document.createElement('style');
      style.id = 'clonyfy-p-nesting';
      style.textContent = ':where(span[data-clonyfy-tag]){display:block}:where(div[data-clonyfy-tag="p"]){margin-block:1em}';
      document.head.prepend(style);
    }
  }).catch((err) => logger.debug(`  [P NESTING WARN] ${(err as Error).message}`));
  if (loadedTheme) {
    const restored = await page.evaluate(restoreRootTheme, loadedTheme).catch(() => 0);
    if (restored) logger.debug(`  [THEME] restored ${restored} theme attribute(s) changed during capture`);
  }
  let html = await page.content();
  const deferredEdits = await page.evaluate(
    () => (window as unknown as { __clonyfyDeferred?: DeferredDomEdits }).__clonyfyDeferred || {},
  ).catch(() => ({} as DeferredDomEdits));
  try {
    html = applyDeferredDomEdits(html, deferredEdits);
  } catch (err) {
    logger.debug(`  [DEFERRED DOM WARN] ${(err as Error).message}`);
  }

  lap('asset-wait+marks+css-in-js+content');
  // Shopify/Remix/Next sometimes paint an Application Error / __next_error__
  // boundary mid-capture when stubbed XHR/JS races hydration, or when in-page
  // /_assets replacements 404 against the live origin. Prefer a reload snapshot.
  let finalHtml = html;
  try {
    const isAppError = await page.evaluate(isFrameworkErrorPageInDocument);
    if (isAppError) {
      logger.warn(`  [APP ERROR] ${pageUrl} looks like a framework error boundary; reloading and re-snapshotting`);
      await page.goto(navUrl, { waitUntil: 'domcontentloaded', timeout: IS_FAST ? 20_000 : 45_000 }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: IS_FAST ? 4_000 : 12_000 }).catch(() => {});
      await page.waitForTimeout(IS_FAST ? 800 : 2000);
      const retryHtml = await page.content();
      const stillError = await page.evaluate(isFrameworkErrorPageInDocument).catch(() => true);
      if (!stillError) {
        finalHtml = retryHtml;
      } else if (serverHtml && !isFrameworkErrorHtml(serverHtml)) {
        // Client JS keeps crashing (e.g. React removeChild during hydration) — the
        // server-rendered HTML still holds the real content, so keep that instead.
        logger.warn(`  [APP ERROR] ${pageUrl} still crashing after reload; using server-rendered HTML`);
        finalHtml = serverHtml;
      } else {
        throw new Error(`Page ${pathnameOfUrl(pageUrl)} only renders a framework error page`);
      }
    }
  } catch (err) {
    if ((err as Error)?.message?.includes('only renders a framework error page')) throw err;
    /* otherwise best-effort */
  }

  // Reject empty SPA shells — better to fail/retry than store a blank /apps page.
  if (isThinSpaShell(finalHtml)) {
    logger.warn(`  [SHELL] ${pageUrl} looks like an unhydrated SPA shell; waiting and re-snapshotting`);
    await page.waitForTimeout(IS_FAST ? 1_000 : 2_500);
    await page.waitForLoadState('networkidle', { timeout: IS_FAST ? 3_000 : 8_000 }).catch(() => {});
    await restoreRequestedUrl(page, pageUrl, 'before shell re-snapshot', navUrl);
    const retryShell = await page.content();
    if (!isThinSpaShell(retryShell)) {
      finalHtml = retryShell;
    } else {
      if (process.env.CLONYFY_SHELL_DEBUG_DIR) {
        try {
          mkdirSync(process.env.CLONYFY_SHELL_DEBUG_DIR, { recursive: true });
          writeFileSync(join(process.env.CLONYFY_SHELL_DEBUG_DIR, `${pathnameOfUrl(pageUrl).replace(/[^\w-]+/g, '_') || 'root'}.html`), retryShell);
        } catch { /* debug only */ }
      }
      // A bot-check interstitial is not an empty page: say who blocked it, so the user is
      // told the truth and offered the Helper (resilia.shop pages were "thin SPA shells").
      const head = retryShell.slice(0, 200_000);
      if (/cdn-cgi\/challenge-platform|_cf_chl_opt|cf-browser-verification|<title>\s*(?:Just a moment|Attention Required)/i.test(head)) {
        throw new BotProtectionError('Cloudflare', 403);
      }
      const otherVendor = detectBotProtection(403, {}, head);
      if (otherVendor) throw new BotProtectionError(otherVendor, 403);
      throw new Error(`Capture produced a thin SPA shell for ${pathnameOfUrl(pageUrl)}`);
    }
  }

  // SSR hydration scripts that deleted themselves after running must come back, or
  // the site's JS crashes at startup when the clone runs it (TanStack's $_TSR, …).
  finalHtml = restoreSelfRemovingScripts(finalHtml, serverHtml);

  finalHtml = injectInteractionsScript(finalHtml, interactionsScript);
  // Markers (data-clonyfy-st) only exist in this page load — skip after a reload.
  if (/data-clonyfy-s[tr]=/.test(finalHtml)) finalHtml = injectScrollTimeline(finalHtml, scrollTimeline);

  // Bake generic media visibility so clone preview shows media without site JS.
  finalHtml = bakeStaticMediaVisibility(finalHtml);

  // Extract real page links, including SPA routes recorded from pushState/replaceState.
  const origin = new URL(pageUrl).origin;
  const { links, navLinks } = await collectPageLinks();

  // Last look at the live page: how the site keeps content below a header that is fixed
  // on small screens. Runs after the snapshot was taken, so it cannot change it.
  const fixedOffsetRules = await probeFixedHeaderOffsets(page);
  if (fixedOffsetRules?.length) finalHtml = injectFixedHeaderOffsets(finalHtml, fixedOffsetRules);

  const seenPaths = new Set<string>();
  const assets: AssetEntry[] = Array.from(assetMap.entries())
    .filter(([, localPath]) => {
      if (seenPaths.has(localPath)) return false;
      seenPaths.add(localPath);
      return true;
    })
    .map(([originalUrl, localPath]) => ({ originalUrl, localPath }));

  const route = (() => {
    try { return new URL(pageUrl).pathname || '/'; } catch { return '/'; }
  })();

  if (consoleErrors.length > 0) {
    networkLog.push({
      method: 'CONSOLE_ERROR',
      url: pageUrl,
      postData: null,
      status: 0,
      contentType: 'text/plain',
      body: consoleErrors.join('\n'),
    });
  }

  logger.debug(
    `  [PAGE DONE] ${pageUrl}\n` +
    `    network=${networkRequests} intercepted=${assetsIntercepted} saved=${assetsSaved} skipped=${assetsSkipped}\n` +
    `    css_files=${cssFilesForRewrite.size} css_rewritten=${cssRewritten} css_urls_fixed=${cssUrlsReplaced}\n` +
    `    links_found=${links.length} console_errors=${consoleErrors.length}`,
  );

  return {
    record: {
      url: pageUrl,
      route,
      html: finalHtml,
      ...(serverHtml && /<html|<body/i.test(serverHtml) && !isFrameworkErrorHtml(serverHtml) ? { serverHtml } : {}),
      ...(liveScreenshot ? { liveScreenshot } : {}),
      assets,
      network: networkLog,
      failedAssets: [...failedAssets],
      failedAssetReasons: { ...failedAssetReasons },
    },
    links: [...new Set(links)],
    navLinks: [...new Set(navLinks)],
  };

  } finally {
    await page.close().catch(() => {}); // safe even if context was already closed externally
  }
}
