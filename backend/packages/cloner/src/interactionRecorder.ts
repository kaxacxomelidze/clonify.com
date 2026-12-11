import { createHash } from 'crypto';
import type { Page } from 'playwright-core';
import { logger } from './logger.js';
import { IS_FAST_CLONE } from './serverlessBudget.js';

/**
 * Records how interactive UI opens (hover or click) on the live page so the
 * clone can replay it without the original site JS.
 *
 * Prefers header/nav menus, then page-level toggles (accordions, tabs, modals,
 * carousels, aria-controls). Also captures click→navigate destinations (e.g.
 * Login / Sign up buttons that JS-route to another origin) and bakes them as
 * `data-href` so the preview navigation runtime can handle them.
 *
 * Output: `<script type="application/json" id="__clonyfy_interactions__">` with
 * items keyed by `data-clonyfy-ix` (trigger) and ops referencing
 * `data-clonyfy-ixt` (targets). The serve-time runtime applies/reverts the ops.
 */

type Ref = { s: 'root' | 'body' | 'html' | 'head' | 'self'; p: number[] };
type RawOp =
  | { k: 'attr'; t: Ref; n: string; on: string | null; off: string | null }
  | { k: 'cls'; t: Ref; a: string[]; r: string[] }
  | { k: 'add'; p: Ref; b: Ref | null; h: string };
type RawItem = { i: number; ev: 'hover' | 'click'; ops: RawOp[] };

type FinalOp =
  | { k: 'attr'; t: string; n: string; on: string | null; off: string | null }
  | { k: 'cls'; t: string; a: string[]; r: string[] }
  | { k: 'add'; p: string; b: string | null; h: string };
type FinalItem = { i: number; ev: 'hover' | 'click'; ops: FinalOp[] };

const MAX_TRIGGERS = IS_FAST_CLONE ? 14 : 28;
const HOVER_WAIT_MS = IS_FAST_CLONE ? 260 : 340;
const CLICK_WAIT_MS = IS_FAST_CLONE ? 300 : 400;
const SETTLE_MS = IS_FAST_CLONE ? 120 : 160;
/** Idle watch before recording: whatever changes on its own is noise, not a reaction. */
const BASELINE_MS = IS_FAST_CLONE ? 1_200 : 2_000;
const DEFAULT_TIME_BUDGET_MS = IS_FAST_CLONE ? 10_000 : 28_000;
const MAX_ADD_HTML = 250_000;
const MAX_TOTAL_JSON = 1_200_000;

const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX = 200;
type CachedRecording = {
  at: number;
  items: RawItem[];
  hrefs: Array<[number, string]>;
  hrefLabels: Array<[number, string]>;
};
const recordedNavCache = new Map<string, CachedRecording>();

function cacheGet(key: string): { items: RawItem[]; hrefs: Array<[number, string]>; hrefLabels: Array<[number, string]> } | null {
  const hit = recordedNavCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    recordedNavCache.delete(key);
    return null;
  }
  return { items: hit.items, hrefs: hit.hrefs || [], hrefLabels: hit.hrefLabels || [] };
}

function cacheSet(
  key: string,
  items: RawItem[],
  hrefs: Array<[number, string]> = [],
  hrefLabels: Array<[number, string]> = [],
): void {
  if (recordedNavCache.size >= CACHE_MAX) {
    const oldest = recordedNavCache.keys().next().value;
    if (oldest !== undefined) recordedNavCache.delete(oldest);
  }
  recordedNavCache.set(key, { at: Date.now(), items, hrefs, hrefLabels });
}

export function interactionsScriptHtml(items: FinalItem[]): string {
  if (!items.length) return '';
  const json = JSON.stringify({ v: 1, items }).replace(/</g, '\\u003c');
  return `<script type="application/json" id="__clonyfy_interactions__">${json}</script>`;
}

export function injectInteractionsScript(html: string, scriptHtml: string): string {
  if (!scriptHtml || html.includes('id="__clonyfy_interactions__"')) return html;
  const idx = html.toLowerCase().lastIndexOf('</body>');
  if (idx === -1) return html + scriptHtml;
  return html.slice(0, idx) + scriptHtml + html.slice(idx);
}

/** Install in-page helpers, tag interactive triggers (nav first, then page body). */
async function setupRecorder(page: Page, maxTriggers: number, maxAddHtml: number) {
  return page.evaluate(({ maxTriggers, maxAddHtml }: { maxTriggers: number; maxAddHtml: number }) => {
    const w = window as any;
    if (!document.body) return null;
    const navRoot = document.querySelector('header, [role="banner"]')
      || document.querySelector('nav, [role="navigation"]');
    // Path refs prefer a stable nav root; fall back to body so page buttons still record.
    const root = navRoot || document.body;
    root.setAttribute('data-clonyfy-ix-root', '');

    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      const cs = getComputedStyle(el);
      return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.05;
    };
    const realHref = (el: Element) => {
      if (el.tagName !== 'A') return false;
      const h = (el.getAttribute('href') || '').trim();
      return !!h && !/^#!?$/.test(h) && !/^javascript:/i.test(h);
    };
    const hasHiddenSubmenu = (li: Element) => Array.from(li.children).some((c) => (
      /^(UL|OL|DIV|SECTION|NAV)$/.test(c.tagName) && !!c.querySelector('a[href]') && !visible(c)
    ));
    const TRIGGER_SEL = [
      '[aria-haspopup]:not([aria-haspopup="false"])',
      '[aria-expanded]',
      '[aria-controls]',
      '[data-toggle]',
      '[data-bs-toggle]',
      '[data-state]',
      '[role="tab"]',
      '[role="button"]',
      'button',
      'summary',
      '[data-accordion-trigger]',
      '[data-radix-collection-item]',
      '.carousel-control-prev',
      '.carousel-control-next',
      '[class*="carousel"] [class*="next"]',
      '[class*="carousel"] [class*="prev"]',
      '[class*="accordion"] button',
      '[class*="Accordion"] button',
      '[class*="tabs"] button',
      '[class*="Tabs"] button',
    ].join(', ');

    const COMMERCE_ACTION = /\badd[\s_-]*to[\s_-]*(?:cart|bag|basket)\b|\bbuy[\s_-]*(?:it[\s_-]*)?now\b|\bcheck[\s_-]*out\b|\bsubscribe\b|\bpre-?order\b|\bproduct-form__submit\b/i;
    const picked: Element[] = [];
    const consider = (el: Element | null) => {
      if (!el || picked.includes(el)) return;
      for (const s of picked) if (s.contains(el) || el.contains(s)) return;
      if (!visible(el)) return;
      if ((el as HTMLButtonElement).type === 'submit' && el.closest('form')) return;
      // Theme switches flip the whole site (and persist): never record them as interactions.
      const themeIds = `${el.id || ''} ${typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : ''}`;
      const themeLabel = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`;
      if (/(?:theme|mode|scheme)[\s_-]*(?:toggle|switch|switcher|picker|selector|btn|button)|(?:toggle|switch)[\s_-]*(?:theme|mode|dark|light)|dark[\s_-]?mode|light[\s_-]?mode|night[\s_-]?mode|colou?r[\s_-]?scheme/i.test(themeIds)
        || /\b(?:theme|dark mode|light mode|night mode|dark theme|light theme|colou?r (?:mode|scheme)|appearance)\b/i.test(themeLabel)) return;
      // Store actions change the shop's state, not the page's: clicking them put real
      // items in the cart (nuts.com product cards) and the badge count into the clone.
      if (COMMERCE_ACTION.test(`${el.textContent || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('name') || ''} ${typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : ''}`)
        || el.closest('form[action*="/cart"], [data-add-to-cart], [data-product-form]')) return;
      // Skip plain navigation links — the nav runtime handles those.
      if (realHref(el) && !el.hasAttribute('aria-expanded') && !el.hasAttribute('aria-haspopup')
        && !el.hasAttribute('aria-controls') && !el.hasAttribute('data-toggle')
        && !el.hasAttribute('data-bs-toggle')) return;
      picked.push(el);
    };

    // Priority 1: nav / header menus (what users click first).
    if (navRoot) {
      navRoot.querySelectorAll(TRIGGER_SEL).forEach((el) => consider(el));
      navRoot.querySelectorAll('li').forEach((li) => {
        if (hasHiddenSubmenu(li)) {
          consider(li.querySelector(':scope > a, :scope > button, :scope > span, :scope > div') || li);
        }
      });
    }

    // Priority 2: rest of the page — accordions, tabs, modal/dialog triggers, carousels.
    const pageScopes: Element[] = [];
    const main = document.querySelector('main, [role="main"], #__next, #root, #app') || document.body;
    pageScopes.push(main);
    if (main !== document.body) pageScopes.push(document.body);
    for (const scope of pageScopes) {
      if (picked.length >= maxTriggers) break;
      scope.querySelectorAll(TRIGGER_SEL).forEach((el) => {
        if (picked.length >= maxTriggers) return;
        if (navRoot && navRoot.contains(el)) return;
        consider(el);
      });
    }

    const list = picked.slice(0, maxTriggers);
    const signature: string[] = [root.tagName, `n=${list.length}`];
    const clickable: boolean[] = [];
    list.forEach((el, i) => {
      el.setAttribute('data-clonyfy-ix', String(i));
      signature.push(`${el.tagName}:${(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40)}:${el.getAttribute('aria-controls') || el.getAttribute('data-bs-toggle') || ''}`);
      clickable.push(!realHref(el) && (
        el.tagName === 'BUTTON' || el.tagName === 'A' || el.tagName === 'SUMMARY'
        || el.getAttribute('role') === 'button' || el.getAttribute('role') === 'tab'
        || el.hasAttribute('aria-expanded') || el.hasAttribute('aria-controls') || el.hasAttribute('aria-haspopup')
        || el.hasAttribute('data-toggle') || el.hasAttribute('data-bs-toggle')
        || el.hasAttribute('data-state')
      ));
    });

    const ATTRS = [
      'class', 'style', 'hidden', 'open', 'inert',
      'aria-expanded', 'aria-hidden', 'aria-selected',
      'data-state', 'data-open', 'data-expanded', 'data-active', 'data-show', 'data-visible', 'data-headlessui-state',
    ];
    const SKIP_TAGS = /^(SCRIPT|NOSCRIPT|IFRAME|LINK|META|TEMPLATE|OBJECT|EMBED|BASE)$/;
    const ROOTS = new Set<Element>([document.documentElement, document.body, document.head]);

    const st: any = {
      els: [] as Element[],
      noisy: new Set<Node>(),
      noisyRootAttrs: new Map<Element, Set<string>>(),
      mo: null as MutationObserver | null,
      records: [] as MutationRecord[],
      guard: true,
    };
    w.__clonyfyIx = st;

    st.start = () => {
      st.records = [];
      st.mo = new MutationObserver((l) => { st.records.push(...l); });
      st.mo.observe(document.documentElement, {
        subtree: true, childList: true, attributes: true, attributeOldValue: true, attributeFilter: ATTRS,
      });
    };
    st.collect = (): MutationRecord[] => {
      if (!st.mo) return [];
      st.records.push(...st.mo.takeRecords());
      st.mo.disconnect();
      st.mo = null;
      const recs = st.records;
      st.records = [];
      return recs;
    };
    st.baseline = () => {
      for (const r of st.collect()) {
        const t = r.target as Element;
        if (ROOTS.has(t)) {
          if (r.type === 'attributes' && r.attributeName) {
            let s = st.noisyRootAttrs.get(t);
            if (!s) { s = new Set<string>(); st.noisyRootAttrs.set(t, s); }
            s.add(r.attributeName);
          }
        } else {
          st.noisy.add(t);
        }
      }
    };
    st.isNoisy = (n: Node | null) => {
      for (let x: Node | null = n; x; x = x.parentNode) if (st.noisy.has(x)) return true;
      return false;
    };
    st.idx = (el: Element) => {
      let i = st.els.indexOf(el);
      if (i === -1) { i = st.els.length; st.els.push(el); }
      return i;
    };
    st.serialize = (node: Element) => {
      const c = node.cloneNode(true) as Element;
      const all = [c, ...Array.from(c.querySelectorAll('*'))];
      const abs = (v: string) => { try { return new URL(v, document.baseURI).href; } catch { return v; } };
      for (const el of all) {
        for (const a of ['src', 'href', 'poster', 'action', 'data-src']) {
          const v = el.getAttribute(a);
          if (!v || /^(#|data:|javascript:|mailto:|tel:|blob:)/i.test(v.trim())) continue;
          el.setAttribute(a, abs(v.trim()));
        }
        for (const a of ['srcset', 'data-srcset']) {
          const v = el.getAttribute(a);
          if (!v || v.includes('data:')) continue;
          el.setAttribute(a, v.split(/,\s+|(?<=\s[\d.]+[wxh]),/).map((part) => {
            const s = part.trim();
            if (!s) return s;
            const sp = s.search(/\s/);
            const u = sp === -1 ? s : s.slice(0, sp);
            return abs(u) + (sp === -1 ? '' : s.slice(sp));
          }).join(', '));
        }
        const style = el.getAttribute('style');
        if (style && /url\(/i.test(style)) {
          el.setAttribute('style', style.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (m, q, u) => (
            /^data:/i.test(u) ? m : `url(${q}${abs(u)}${q})`
          )));
        }
        el.removeAttribute('data-clonyfy-ix');
        el.removeAttribute('data-clonyfy-ixt');
      }
      return c.outerHTML;
    };
    st.stop = () => {
      const recs: MutationRecord[] = st.collect();
      const added = new Set<Element>();
      for (const r of recs) {
        if (r.type !== 'childList') continue;
        r.addedNodes.forEach((n) => { if (n.nodeType === 1) added.add(n as Element); });
      }
      const insideAdded = (n: Node | null) => {
        for (let x = n?.parentNode ?? null; x; x = x.parentNode) if (added.has(x as Element)) return true;
        return false;
      };
      const firstOld = new Map<Element, Map<string, string | null>>();
      for (const r of recs) {
        if (r.type !== 'attributes' || !r.attributeName) continue;
        const el = r.target as Element;
        const name = r.attributeName;
        if (name.startsWith('data-clonyfy')) continue;
        if (!el.isConnected || added.has(el) || insideAdded(el)) continue;
        if (ROOTS.has(el)) {
          // Inline style on <html>/<body> is driven by scroll/animation JS
          // (e.g. rotateX, CSS vars) — replaying it can flip or shift the whole page.
          if (name === 'style') continue;
          if (st.noisyRootAttrs.get(el)?.has(name)) continue;
        } else if (st.isNoisy(el)) continue;
        let m = firstOld.get(el);
        if (!m) { m = new Map(); firstOld.set(el, m); }
        if (!m.has(name)) m.set(name, r.oldValue);
      }
      const ops: any[] = [];
      for (const [el, m] of firstOld) {
        for (const [name, off] of m) {
          const on = el.getAttribute(name);
          if (on === off) continue;
          ops.push({ k: 'attr', el: st.idx(el), n: name, on, off });
        }
      }
      for (const node of added) {
        if (!node.isConnected || insideAdded(node) || SKIP_TAGS.test(node.tagName)) continue;
        const parent = node.parentElement;
        if (!parent) continue;
        if (!ROOTS.has(parent) && st.isNoisy(parent)) continue;
        if (node.tagName !== 'STYLE' && !(node.textContent || '').trim() && !node.querySelector('img,svg,video,picture,canvas')) continue;
        let next: Element | null = node.nextElementSibling;
        while (next && added.has(next)) next = next.nextElementSibling;
        const h = st.serialize(node);
        if (!h || h.length > maxAddHtml) continue;
        ops.push({ k: 'add', el: st.idx(node), p: st.idx(parent), b: next ? st.idx(next) : -1, h });
      }
      return ops;
    };
    // Hovering a control in one page section doesn't change another section — what does
    // change there is that section's own looping animation (e.g. a code demo
    // while hovering the customer stories). Header/nav menus may render anywhere: kept.
    st.relevant = (ops: any[], triggerIndex: number) => {
      const trigger = document.querySelector(`[data-clonyfy-ix="${triggerIndex}"]`);
      if (!trigger || trigger.closest('header,nav,[role="navigation"],[role="banner"]')) return ops;
      const section = trigger.closest('section,[role="region"],article');
      if (!section || section === document.body) return ops;
      return ops.filter((op) => {
        const el: Element | undefined = st.els[op.k === 'add' ? op.p : op.el];
        if (!el || !el.isConnected) return true;
        if (ROOTS.has(el) || el.contains(section)) return true;
        return section.contains(el);
      });
    };
    st.revert = (ops: any[]) => {
      for (const op of ops) {
        if (op.k === 'attr') {
          const el: Element | undefined = st.els[op.el];
          if (!el || !el.isConnected || el.getAttribute(op.n) === op.off) continue;
          try {
            if (op.off === null) el.removeAttribute(op.n);
            else el.setAttribute(op.n, op.off);
          } catch { /* ignore */ }
        } else if (op.k === 'add') {
          const n: Element | undefined = st.els[op.el];
          if (n && n.isConnected) {
            // Never remove framework-owned nodes live: React/Vue remove them on their
            // own close and crash ("removeChild … not a child") if they're already gone.
            // Hide now; the snapshot drops them via the deferred-edit pass.
            try {
              const deferId = `clonyfy-ix-${op.el}-${Date.now()}`;
              const w = window as any;
              w.__clonyfyDeferred = w.__clonyfyDeferred || {};
              w.__clonyfyDeferred[deferId] = { mode: 'replace', html: '' };
              n.setAttribute('data-clonyfy-defer', deferId);
              (n as HTMLElement).style?.setProperty('display', 'none', 'important');
            } catch { /* ignore */ }
          }
        }
      }
    };
    st.ref = (i: number, trigger: Element | null) => {
      const el: Element | undefined = st.els[i];
      if (!el || !el.isConnected) return null;
      if (el === document.documentElement) return { s: 'html', p: [] };
      if (el === document.body) return { s: 'body', p: [] };
      if (el === document.head) return { s: 'head', p: [] };
      if (trigger && el === trigger) return { s: 'self', p: [] };
      const base = root.contains(el) ? root : document.body;
      const p: number[] = [];
      let x: Element = el;
      while (x !== base) {
        const parent = x.parentElement;
        if (!parent) return null;
        p.unshift(Array.prototype.indexOf.call(parent.children, x));
        x = parent;
      }
      return { s: base === root ? 'root' : 'body', p };
    };
    st.finalize = (ops: any[], triggerIndex: number) => {
      const trigger = document.querySelector(`[data-clonyfy-ix="${triggerIndex}"]`);
      const out: any[] = [];
      const tokens = (v: string | null) => String(v || '').split(/\s+/).filter(Boolean);
      for (const op of ops) {
        if (op.k === 'attr') {
          const t = st.ref(op.el, trigger);
          if (!t) continue;
          if (op.n === 'class') {
            const on = tokens(op.on);
            const off = tokens(op.off);
            const a = on.filter((c) => !off.includes(c));
            const r = off.filter((c) => !on.includes(c));
            if (a.length || r.length) out.push({ k: 'cls', t, a, r });
          } else {
            out.push({ k: 'attr', t, n: op.n, on: op.on, off: op.off });
          }
        } else if (op.k === 'add') {
          const p = st.ref(op.p, trigger);
          if (!p) continue;
          const b = op.b >= 0 ? st.ref(op.b, trigger) : null;
          out.push({ k: 'add', p, b, h: op.h });
        }
      }
      return out;
    };

    // Remember intended URLs and cancel navigations in-page when possible.
    // Cross-origin CTAs are also aborted at the Playwright route layer so the
    // capture tab never leaves (leaving often crashes Chromium mid-clone).
    st.pendingNav = null;
    const rememberNav = (raw) => {
      if (raw == null || raw === '') return;
      try {
        const href = new URL(String(raw), document.baseURI).href;
        if (/^https?:/i.test(href)) st.pendingNav = href;
      } catch { /* ignore */ }
    };
    const nav = w.navigation;
    if (nav && typeof nav.addEventListener === 'function') {
      w.__clonyfyIxNav = (e) => {
        if (!st.guard) return;
        try {
          if (e && e.destination && e.destination.url) rememberNav(e.destination.url);
        } catch { /* ignore */ }
        if (!e.hashChange && e.cancelable) e.preventDefault();
      };
      nav.addEventListener('navigate', w.__clonyfyIxNav);
    }
    w.__clonyfyIxOpen = window.open;
    window.open = (url) => {
      if (st.guard && url != null && url !== '') rememberNav(url);
      return null;
    };
    w.__clonyfyIxPush = history.pushState.bind(history);
    w.__clonyfyIxReplace = history.replaceState.bind(history);
    history.pushState = function (state, title, url) {
      if (st.guard && url != null && url !== '') rememberNav(url);
      // Do not change the address bar during recording — soft SPA routes are
      // stored as data-href instead.
      if (st.guard && url != null && url !== '') return;
      return w.__clonyfyIxPush(state, title, url);
    };
    history.replaceState = function (state, title, url) {
      if (st.guard && url != null && url !== '') rememberNav(url);
      if (st.guard && url != null && url !== '') return;
      return w.__clonyfyIxReplace(state, title, url);
    };
    w.__clonyfyIxSubmit = (e) => e.preventDefault();
    document.addEventListener('submit', w.__clonyfyIxSubmit, true);
    st.takePendingNav = () => {
      const v = st.pendingNav;
      st.pendingNav = null;
      return v;
    };

    return { count: list.length, signature: signature.join('|'), clickable };
  }, { maxTriggers, maxAddHtml });
}

async function teardownRecorder(page: Page, keep: number[]): Promise<void> {
  await page.evaluate((keep: number[]) => {
    const w = window as any;
    const st = w.__clonyfyIx;
    if (st) {
      st.guard = false;
      try { st.collect(); } catch { /* ignore */ }
    }
    if (w.__clonyfyIxNav && w.navigation) w.navigation.removeEventListener('navigate', w.__clonyfyIxNav);
    if (w.__clonyfyIxOpen) window.open = w.__clonyfyIxOpen;
    if (w.__clonyfyIxPush) history.pushState = w.__clonyfyIxPush;
    if (w.__clonyfyIxReplace) history.replaceState = w.__clonyfyIxReplace;
    if (w.__clonyfyIxSubmit) document.removeEventListener('submit', w.__clonyfyIxSubmit, true);
    delete w.__clonyfyIx;
    delete w.__clonyfyIxNav;
    delete w.__clonyfyIxOpen;
    delete w.__clonyfyIxPush;
    delete w.__clonyfyIxReplace;
    delete w.__clonyfyIxSubmit;
    document.querySelectorAll('[data-clonyfy-ix-root]').forEach((el) => el.removeAttribute('data-clonyfy-ix-root'));
    const keepSet = new Set(keep.map(String));
    document.querySelectorAll('[data-clonyfy-ix]').forEach((el) => {
      if (!keepSet.has(el.getAttribute('data-clonyfy-ix') || '')) el.removeAttribute('data-clonyfy-ix');
    });
  }, keep).catch(() => {});
}

/** Tag targets on this page and convert path refs into `t:<n>` handles. */
async function resolveItems(page: Page, items: RawItem[]): Promise<FinalItem[]> {
  return page.evaluate((items: RawItem[]) => {
    const root = document.querySelector('[data-clonyfy-ix-root]');
    let n = 0;
    const tagOf = new Map<Element, string>();
    const resolveEl = (ref: any, trigger: Element): Element | string | null => {
      if (!ref) return null;
      // A 'body' ref with a path points at a descendant of <body>, not at <body> itself:
      // collapsing it applied unrelated class changes (e.g. other sections' animation
      // states) to <body> on replay.
      if (ref.s === 'html' || ref.s === 'head' || ref.s === 'self') return ref.s;
      if (ref.s === 'body' && !(ref.p && ref.p.length)) return 'body';
      let x: Element | null = ref.s === 'root' ? root : document.body;
      for (const i of ref.p as number[]) {
        x = x ? (x.children[i] ?? null) : null;
        if (!x) return null;
      }
      if (!x) return null;
      if (x === trigger) return 'self';
      return x;
    };
    const handle = (target: Element | string): string => {
      if (typeof target === 'string') return target;
      let tag = tagOf.get(target);
      if (!tag) {
        tag = String(n++);
        tagOf.set(target, tag);
        target.setAttribute('data-clonyfy-ixt', tag);
      }
      return `t:${tag}`;
    };
    const elementFor = (target: Element | string, trigger: Element): Element | null => {
      if (typeof target !== 'string') return target;
      if (target === 'html') return document.documentElement;
      if (target === 'body') return document.body;
      if (target === 'head') return document.head;
      return trigger;
    };
    const out: any[] = [];
    for (const it of items) {
      const trigger = document.querySelector(`[data-clonyfy-ix="${it.i}"]`);
      if (!trigger) continue;
      const ops: any[] = [];
      for (const op of it.ops as any[]) {
        if (op.k === 'attr') {
          const t = resolveEl(op.t, trigger);
          if (!t) continue;
          if ((t === 'html' || t === 'body') && op.n === 'style') continue;
          const el = elementFor(t, trigger);
          // Closed state must match this page (cached recordings come from a sibling page).
          const off = el ? el.getAttribute(op.n) : op.off;
          if (off === op.on) continue;
          ops.push({ k: 'attr', t: handle(t), n: op.n, on: op.on, off });
        } else if (op.k === 'cls') {
          const t = resolveEl(op.t, trigger);
          if (t) ops.push({ k: 'cls', t: handle(t), a: op.a, r: op.r });
        } else if (op.k === 'add') {
          const p = resolveEl(op.p, trigger);
          if (!p) continue;
          const b = op.b ? resolveEl(op.b, trigger) : null;
          ops.push({ k: 'add', p: handle(p), b: b ? handle(b) : null, h: op.h });
        }
      }
      if (ops.length) out.push({ i: it.i, ev: it.ev, ops });
    }
    return out;
  }, items);
}

/**
 * Record nav menu interactions and return the JSON script tag to embed in the
 * captured HTML ('' when nothing interactive was found). Leaves the DOM in its
 * closed state so the snapshot matches the original page.
 */
export async function recordNavInteractions(page: Page, pageUrl: string, budgetMs = DEFAULT_TIME_BUDGET_MS): Promise<string> {
  const started = Date.now();
  const TIME_BUDGET_MS = Math.min(budgetMs, DEFAULT_TIME_BUDGET_MS);
  const startUrl = page.url();
  let keep: number[] = [];
  try {
    const setup = await setupRecorder(page, MAX_TRIGGERS, MAX_ADD_HTML);
    if (!setup || !setup.count) {
      await teardownRecorder(page, []);
      return '';
    }

    let origin = '';
    try { origin = new URL(pageUrl).origin; } catch { /* ignore */ }
    const cacheKey = `${origin}|${createHash('sha1').update(setup.signature).digest('hex')}`;
    const cached = cacheGet(cacheKey);
    let raw: RawItem[] = cached?.items ? [...cached.items] : [];
    const touchedOps: any[] = [];
    let hrefEntries: Array<[number, string]> = cached?.hrefs ? [...cached.hrefs] : [];
    let hrefLabels: Array<[number, string]> = cached?.hrefLabels ? [...cached.hrefLabels] : [];

    if (!cached) {
      raw = [];
      const hrefByIndex = new Map<number, string>();
      const hrefTextByIndex = new Map<number, string>();
      const viewport = page.viewportSize() || { width: 1440, height: 900 };
      const restX = Math.round(viewport.width / 2);
      const restY = Math.max(1, viewport.height - 4);
      let blockedNavUrl: string | null = null;
      // The probes click Sign in / cart / menu triggers, and sites keep what those did in
      // cookies and storage (nuts.com: Shop's sign-in popup with a page-dimming backdrop,
      // items in the cart). Rewind the session before each reload so the page saved after
      // it is the first visit again, not the state left by our clicks.
      const ctx = page.context();
      const cookieSnapshot = await ctx.cookies().catch(() => null);
      const storageSnapshot = await page.evaluate(() => {
        const dump = (s: Storage) => {
          const o: Record<string, string> = {};
          for (let i = 0; i < s.length; i++) {
            const k = s.key(i);
            if (k != null) o[k] = s.getItem(k) ?? '';
          }
          return o;
        };
        try { return { l: dump(localStorage), s: dump(sessionStorage) }; } catch { return null; }
      }).catch(() => null);
      const rewindSession = async () => {
        // Only drop cookies our clicks created (cart, sign-in state). Cookies the site set
        // on load stay exactly as they are — bot protection would challenge a reset.
        if (cookieSnapshot) {
          const had = new Set(cookieSnapshot.map((c) => `${c.name}|${c.domain}|${c.path}`));
          const now = await ctx.cookies().catch(() => []);
          for (const c of now) {
            if (had.has(`${c.name}|${c.domain}|${c.path}`)) continue;
            await ctx.clearCookies({ name: c.name, domain: c.domain, path: c.path }).catch(() => {});
          }
        }
        let sameOrigin = false;
        try { sameOrigin = new URL(page.url()).origin === origin; } catch { /* ignore */ }
        if (storageSnapshot && sameOrigin) {
          await page.evaluate((st: { l: Record<string, string>; s: Record<string, string> }) => {
            try {
              localStorage.clear();
              for (const [k, v] of Object.entries(st.l)) localStorage.setItem(k, v);
              sessionStorage.clear();
              for (const [k, v] of Object.entries(st.s)) sessionStorage.setItem(k, v);
            } catch { /* storage blocked */ }
          }, storageSnapshot).catch(() => {});
        }
      };
      const startPath = (() => {
        try {
          const u = new URL(startUrl);
          return u.origin + u.pathname.replace(/\/$/, '') + (u.search || '');
        } catch { return startUrl; }
      })();
      const sameCapturePage = (href: string) => {
        try {
          const u = new URL(href);
          const p = u.origin + u.pathname.replace(/\/$/, '') + (u.search || '');
          return p === startPath;
        } catch { return href === startUrl; }
      };
      // Abort main-frame navigations away from this page so Login/Sign-up CTAs
      // cannot yank Chromium onto app.* (that was crashing mid-clone).
      const blockNavRoute = async (route: import('playwright').Route) => {
        const req = route.request();
        if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
          const dest = req.url();
          if (dest && !sameCapturePage(dest) && !dest.startsWith('about:')) {
            blockedNavUrl = dest;
            await route.abort('aborted');
            return;
          }
        }
        // Hand everything else to the capture's own handler (private-address block,
        // local /_assets, script stubs) — `continue()` would send it straight out.
        await route.fallback();
      };
      await page.route('**/*', blockNavRoute);

      const CTA_LABELS = [
        'Login', 'Log in', 'Sign in', 'Sign up', 'Register', 'Get started',
        'Se connecter', "S'inscrire", 'Essayer', 'Try', 'Commencer',
      ];

      // A blocked navigation leaves this very document in place. Reloading anyway threw
      // away everything the capture had prepared on it, and could land on a bot check
      // (nuts.com: Cloudflare "Just a moment…"). Only reload when the page really changed:
      // another URL, another document, or an SPA that tore its header down.
      const docToken = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const stampDoc = () => page.evaluate((t: string) => { (window as any).__clonyfyRecDoc = t; }, docToken).catch(() => {});
      await stampDoc();
      const pageIntact = async () => {
        if (!sameCapturePage(page.url())) return false;
        return page.evaluate(({ t, n }: { t: string; n: number }) => (
          (window as any).__clonyfyRecDoc === t && document.querySelectorAll('[data-clonyfy-ix]').length >= n
        ), { t: docToken, n: setup.count }).catch(() => false);
      };

      const healCapturePage = async () => {
        logger.debug(`  [INTERACTIONS] page changed (${page.url()}) — reloading ${startUrl}`);
        touchedOps.length = 0; // element indexes die with the old document
        await teardownRecorder(page, []).catch(() => {});
        await rewindSession();
        await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
        await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
        await page.waitForTimeout(400);
        const again = await setupRecorder(page, MAX_TRIGGERS, MAX_ADD_HTML);
        if (!again || !again.count) return false;
        setup.clickable = again.clickable;
        setup.count = again.count;
        await stampDoc();
        return true;
      };

      const probeNavCtas = async () => {
        for (const name of CTA_LABELS) {
          if (Date.now() - started > TIME_BUDGET_MS) break;
          const loc = page.getByRole('button', { name, exact: true }).first();
          if (!(await loc.count().catch(() => 0))) continue;
          if (!(await loc.isVisible().catch(() => false))) continue;
          blockedNavUrl = null;
          await page.evaluate(() => {
            const st = (window as any).__clonyfyIx;
            if (st) st.pendingNav = null;
          }).catch(() => {});
          const clicked = await loc.click({ timeout: 900, force: true, noWaitAfter: true }).then(() => true).catch(() => false);
          if (!clicked) continue;
          await page.waitForTimeout(CLICK_WAIT_MS + 400);
          let pendingNav: string | null = await page.evaluate(() => {
            const st = (window as any).__clonyfyIx;
            return st?.takePendingNav ? st.takePendingNav() : null;
          }).catch(() => null);
          if (!pendingNav && blockedNavUrl) pendingNav = blockedNavUrl;
          if (!pendingNav && page.url() !== startUrl) pendingNav = page.url();
          if (!pendingNav) continue;
          const key = -1 - hrefTextByIndex.size;
          hrefByIndex.set(key, pendingNav);
          hrefTextByIndex.set(key, name);
          logger.debug(`  [INTERACTIONS] CTA "${name}" -> ${pendingNav}`);
          if ((blockedNavUrl || page.url() !== startUrl) && !(await pageIntact())) {
            if (!(await healCapturePage())) return;
          }
        }
      };

      // Snapshot labels up front — after a blocked Login navigation the SPA can
      // tear down the header, so end-of-pass bake must match by text.
      const indexLabels: string[] = [];
      for (let i = 0; i < setup.count; i++) {
        const t = await page.locator(`[data-clonyfy-ix="${i}"]`).first().innerText().catch(() => '');
        indexLabels[i] = String(t || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      }

      try {
        // Triggers that are the open/selected one at rest (an accordion's first story, the
        // selected tab). Clicking a sibling makes the *app* switch; reverting the DOM alone
        // leaves the framework's state on the sibling and the next render brings it back —
        // An accordion of stories ended on the last story, half-collapsed. Clicking
        // the original back restores the app's own state.
        const activeAtRest: number[] = await page.evaluate((count: number) => {
          const out: number[] = [];
          for (let j = 0; j < count; j++) {
            const el = document.querySelector(`[data-clonyfy-ix="${j}"]`);
            if (!el) continue;
            if (['aria-expanded', 'aria-selected', 'aria-pressed'].some((a) => el.getAttribute(a) === 'true')) out.push(j);
          }
          return out;
        }, setup.count).catch(() => []);
        const lostActiveTrigger = (skip: number): Promise<number> => page.evaluate(({ active, skip }: { active: number[]; skip: number }) => {
          for (const j of active) {
            if (j === skip) continue;
            const el = document.querySelector(`[data-clonyfy-ix="${j}"]`);
            if (el && !['aria-expanded', 'aria-selected', 'aria-pressed'].some((a) => el.getAttribute(a) === 'true')) return j;
          }
          return -1;
        }, { active: activeAtRest, skip }).catch(() => -1);
        // Tabs/accordions switch on hover or on click: bring the original back the same way
        // (a hover-switched one by hovering it, else by clicking). Runs after every path that can switch one —
        // the nav-CTA probe and blocked links included (e.g. a "Read the story" link
        // also opens its row).
        const restoreActiveTrigger = async (trigger: number, ev: 'hover' | 'click' = 'click') => {
          if (!activeAtRest.length) return;
          let lost = await lostActiveTrigger(trigger);
          if (lost < 0) return;
          await page.evaluate(() => (window as any).__clonyfyIx?.start?.()).catch(() => {});
          if (ev === 'hover') {
            await page.locator(`[data-clonyfy-ix="${lost}"]`).first().hover({ timeout: 900, force: true }).catch(() => {});
            await page.waitForTimeout(HOVER_WAIT_MS);
            lost = await lostActiveTrigger(trigger);
          }
          if (lost >= 0) {
            await page.locator(`[data-clonyfy-ix="${lost}"]`).first().click({ timeout: 900, force: true, noWaitAfter: true }).catch(() => {});
            await page.waitForTimeout(CLICK_WAIT_MS + 200);
          }
          await page.mouse.move(restX, restY).catch(() => {});
          await page.waitForTimeout(SETTLE_MS);
          await page.evaluate(() => (window as any).__clonyfyIx?.stop?.()).catch(() => {});
        };

        // Probe known nav CTAs first (Login / Get started) while the page is healthy.
        await probeNavCtas();
        await restoreActiveTrigger(-1);

        await page.keyboard.press('Escape').catch(() => {});
        await page.mouse.move(restX, restY).catch(() => {});
        await page.evaluate(() => (window as any).__clonyfyIx?.start?.());
        // Long enough to catch looping demos that step every second or two (e.g.
        // a developer graphic moving its cursor via inline CSS vars): seen in 400ms they were
        // missed, and every hover "changed" the page — no trigger got its click tried.
        await page.waitForTimeout(BASELINE_MS);
        await page.evaluate(() => (window as any).__clonyfyIx?.baseline?.());

        for (let i = 0; i < setup.count; i++) {
          if (Date.now() - started > TIME_BUDGET_MS) break;
          const loc = page.locator(`[data-clonyfy-ix="${i}"]`).first();
          if (!(await loc.isVisible().catch(() => false))) continue;
          // Skip labels already captured as nav CTAs.
          const already = (indexLabels[i] || '').trim().toLowerCase();
          if (already && [...hrefTextByIndex.values()].some((t) => t.toLowerCase() === already)) continue;

          let ev: 'hover' | 'click' = 'hover';
          blockedNavUrl = null;
          await page.evaluate(() => {
            const st = (window as any).__clonyfyIx;
            if (st) st.pendingNav = null;
            st?.start();
          });
          // Rest values of the trigger's own subtree, read before the pointer arrives: a slow
          // hover tween (burger lines turning) lands after the hover window and would
          // otherwise be taken as the "before" state of the click, and reverted *to*.
          await loc.evaluate((el) => {
            const m = new Map<Element, [string | null, string | null]>();
            for (const n of [el, ...Array.from(el.querySelectorAll('*')).slice(0, 300)]) m.set(n, [n.getAttribute('style'), n.getAttribute('class')]);
            (window as any).__clonyfyIxPreHover = m;
          }).catch(() => {});
          const hovered = await loc.hover({ timeout: 900 }).then(() => true).catch(() => false);
          if (hovered) await page.waitForTimeout(HOVER_WAIT_MS);
          let ops: any[] = await page.evaluate(() => (window as any).__clonyfyIx.stop()).catch(() => []);
          if (ops.length) {
            ops = await page.evaluate(({ ops, i }: { ops: any[]; i: number }) => (
              (window as any).__clonyfyIx?.relevant ? (window as any).__clonyfyIx.relevant(ops, i) : ops
            ), { ops, i }).catch(() => ops);
          }
          let pendingNav: string | null = await page.evaluate(() => {
            const st = (window as any).__clonyfyIx;
            return st?.takePendingNav ? st.takePendingNav() : null;
          }).catch(() => null);
          if (!pendingNav && blockedNavUrl) pendingNav = blockedNavUrl;

          if (!ops.length && !pendingNav && setup.clickable[i]) {
            ev = 'click';
            blockedNavUrl = null;
            await page.evaluate(() => {
              const st = (window as any).__clonyfyIx;
              if (st) st.pendingNav = null;
              st?.start();
            });
            const clicked = await loc.click({ timeout: 900, force: true, noWaitAfter: true }).then(() => true).catch(() => false);
            if (clicked) await page.waitForTimeout(CLICK_WAIT_MS + 200);
            ops = await page.evaluate(() => {
              const w = window as any;
              const out: any[] = w.__clonyfyIx.stop() || [];
              const pre: Map<Element, [string | null, string | null]> | undefined = w.__clonyfyIxPreHover;
              if (pre) {
                for (const op of out) {
                  if (op.k !== 'attr' || (op.n !== 'style' && op.n !== 'class')) continue;
                  const v = pre.get(w.__clonyfyIx.els?.[op.el]);
                  if (v) op.off = op.n === 'style' ? v[0] : v[1];
                }
              }
              return out.filter((op) => op.k !== 'attr' || op.on !== op.off);
            }).catch(() => []);
            pendingNav = await page.evaluate(() => {
              const st = (window as any).__clonyfyIx;
              return st?.takePendingNav ? st.takePendingNav() : null;
            }).catch(() => null);
            if (!pendingNav && blockedNavUrl) pendingNav = blockedNavUrl;
          }

          const leftPage = page.url() !== startUrl;
          if (leftPage && !pendingNav) pendingNav = page.url();

          if (pendingNav) {
            hrefByIndex.set(i, pendingNav);
            const label = indexLabels[i] || '';
            if (label) hrefTextByIndex.set(i, label);
          }

          if (pendingNav && (blockedNavUrl || leftPage)) {
            if (await pageIntact()) {
              // Navigation blocked, document untouched: undo what the click changed instead
              // of reloading. The trigger is recorded as a link (data-href), not as ops.
              logger.debug(`  [INTERACTIONS] blocked navigation to ${pendingNav} — page intact, no reload`);
              await page.mouse.move(restX, restY).catch(() => {});
              await page.keyboard.press('Escape').catch(() => {});
              await restoreActiveTrigger(i, ev);
              if (ops.length) await page.evaluate((o: any[]) => (window as any).__clonyfyIx?.revert?.(o), ops).catch(() => {});
              await page.evaluate(() => (window as any).__clonyfyIx?.baseline?.()).catch(() => {});
              continue;
            }
            if (!(await healCapturePage())) break;
            await page.evaluate(() => (window as any).__clonyfyIx?.start?.());
            await page.waitForTimeout(200);
            await page.evaluate(() => (window as any).__clonyfyIx?.baseline?.());
            await page.mouse.move(restX, restY).catch(() => {});
            continue;
          }

          // A toggle the click opened (menu/burger/disclosure): let the site close it itself
          // with a second click. Only reverting our DOM diff leaves the framework's state
          // "open", and its tweens (Webflow IX2 burger → ✕) keep running into the snapshot.
          if (ev === 'click' && ops.length) {
            const opened = await loc.evaluate((el) => (
              el.getAttribute('aria-expanded') === 'true' || /\b(w--open|is-open|open|active)\b/.test(el.getAttribute('class') || '')
            ) && el.getAttribute('aria-expanded') !== 'false').catch(() => false);
            if (opened) {
              await loc.click({ timeout: 900, force: true, noWaitAfter: true }).catch(() => {});
              await page.waitForTimeout(CLICK_WAIT_MS + 500);
            }
          }
          await page.mouse.move(restX, restY).catch(() => {});
          await page.keyboard.press('Escape').catch(() => {});
          await page.waitForTimeout(SETTLE_MS);
          if (ops.length) await restoreActiveTrigger(i, ev);

          const finalized: RawOp[] = ops.length ? await page.evaluate(({ ops, i }: { ops: any[]; i: number }) => {
            const st = (window as any).__clonyfyIx;
            if (!st) return [];
            st.revert(ops);
            return st.finalize(ops, i);
          }, { ops, i }).catch(() => []) : [];
          if (finalized.length) raw.push({ i, ev, ops: finalized });
          // The site's own close tween (Webflow IX2, GSAP) can keep writing inline styles
          // after our revert; all touched attributes get their rest values once more at the end.
          if (ops.length) touchedOps.push(...ops.filter((o) => o.k === 'attr'));
        }
      } finally {
        await page.unroute('**/*', blockNavRoute).catch(() => {});
      }

      hrefEntries = [...hrefByIndex.entries()];
      hrefLabels = [...hrefTextByIndex.entries()];
      // Heal once more so bake runs on a clean DOM with header CTAs present — only when
      // the page was actually replaced or torn down.
      if (hrefEntries.length && !(await pageIntact())) {
        logger.debug(`  [INTERACTIONS] page changed (${page.url()}) — reloading ${startUrl} before baking links`);
        touchedOps.length = 0; // element indexes die with the old document
        await teardownRecorder(page, []).catch(() => {});
        await rewindSession();
        try {
          await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
          await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
          await page.waitForTimeout(500);
        } catch { /* best effort */ }
        await setupRecorder(page, MAX_TRIGGERS, MAX_ADD_HTML).catch(() => null);
      }
      if (raw.length || hrefEntries.length) cacheSet(cacheKey, raw, hrefEntries, hrefLabels);
    }

    // Bake click→navigate destinations onto triggers for the preview nav runtime.
    if (hrefEntries.length) {
      await page.evaluate(({ entries, labels }: { entries: Array<[number, string]>; labels: Array<[number, string]> }) => {
        const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
        const byLabel = new Map(labels.map(([i, t]) => [i, norm(t)]));
        for (const [idx, href] of entries) {
          let el: Element | null = document.querySelector(`[data-clonyfy-ix="${idx}"]`);
          if (!el) {
            const want = byLabel.get(idx) || '';
            if (want) {
              el = [...document.querySelectorAll('button, [role="button"], a')].find((node) => (
                norm(node.textContent || '') === want
              )) || null;
            }
          }
          if (el) el.setAttribute('data-href', href);
        }
      }, { entries: hrefEntries, labels: hrefLabels }).catch(() => {});
      logger.debug(`  [INTERACTIONS] ${pageUrl}: ${hrefEntries.length} navigation CTA(s) tagged with data-href`);
    }

    // Last word on every attribute an interaction touched: a slow tween started by an
    // earlier trigger may have rewritten it after its own revert.
    if (touchedOps.length) {
      // Only attributes not yet back at rest; seen once more after a beat, since a
      // tween still running rewrites them right after the first put-back.
      const driftRevert = () => page.evaluate((o: any[]) => {
        const st = (window as any).__clonyfyIx;
        if (!st) return 0;
        const drifted = o.filter((op) => {
          const el = st.els?.[op.el];
          return el?.isConnected && el.getAttribute(op.n) !== op.off;
        });
        if (drifted.length) st.revert(drifted);
        return drifted.length;
      }, touchedOps).catch(() => 0);
      if (await driftRevert()) {
        await page.waitForTimeout(500);
        await driftRevert();
      }
    }

    let items: FinalItem[] = [];
    try {
      items = raw.length ? await resolveItems(page, raw) : [];
      while (items.length && JSON.stringify(items).length > MAX_TOTAL_JSON) items = items.slice(0, -1);
      keep = items.map((it) => it.i);
      await teardownRecorder(page, keep);
    } catch (err) {
      // data-href bake above must survive even if menu replay resolve fails.
      logger.debug(`  [INTERACTIONS WARN] resolve/teardown: ${(err as Error).message}`);
      await teardownRecorder(page, keep).catch(() => {});
    }
    if (items.length || hrefEntries.length) {
      logger.debug(`  [INTERACTIONS] ${pageUrl}: ${items.length} trigger(s), ${hrefEntries.length} href CTA(s) in ${Date.now() - started}ms`);
    }
    return interactionsScriptHtml(items);
  } catch (err) {
    logger.debug(`  [INTERACTIONS WARN] ${(err as Error).message}`);
    await teardownRecorder(page, keep).catch(() => {});
    return '';
  } finally {
    // Always leave the browser on the page we were asked to capture.
    try {
      if (page.url() !== startUrl) {
        await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 12_000 }).catch(() => {});
      }
    } catch { /* ignore */ }
  }
}
