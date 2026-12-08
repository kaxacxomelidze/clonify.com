/** Carousel / text-rotator normalization — keep one active layer, hide stacked siblings. */

export const CAROUSEL_SKIP_SELECTOR = [
  '[class*="slideshow"]',
  '[class*="carousel"]',
  '[class*="slider"]',
  '[data-slider]',
  '[data-carousel]',
  '[role="region"][aria-roledescription*="carousel" i]',
  '[class*="rotat"]',
  '[class*="word-cycle"]',
  '[class*="text-cycle"]',
  '[class*="text-rotat"]',
  '[class*="headline-rotat"]',
  '[class*="animated-text"]',
  '[data-text-rotat]',
  '[data-rotator]',
  '[data-animate-text]',
  '.clonyfy-stacked-rotator',
].join(',');

export const CAROUSEL_CONTAINER_SELECTOR = CAROUSEL_SKIP_SELECTOR;

export const CAROUSEL_SLIDE_SELECTOR = [
  '[class*="slide"]',
  '[data-slide]',
  '[role="group"]',
  'li[class*="slide"]',
  '[class*="rotat"] > *',
  '[aria-hidden]',
].join(',');

/**
 * Runs inside the browser via `page.evaluate(fn)`, which ships only this function's own
 * source — so every helper and selector it uses must be declared inside it.
 */
export function normalizeAllMotionStacksInDocument(): void {
  const CAROUSEL_CONTAINER_SELECTOR = [
    '[class*="slideshow"]',
    '[class*="carousel"]',
    '[class*="slider"]',
    '[data-slider]',
    '[data-carousel]',
    '[role="region"][aria-roledescription*="carousel" i]',
    '[class*="rotat"]',
    '[class*="word-cycle"]',
    '[class*="text-cycle"]',
    '[class*="text-rotat"]',
    '[class*="headline-rotat"]',
    '[class*="animated-text"]',
    '[data-text-rotat]',
    '[data-rotator]',
    '[data-animate-text]',
    '.clonyfy-stacked-rotator',
  ].join(',');

  function rectsOverlapHeavily(a: DOMRect, b: DOMRect): boolean {
    const ix = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
    const iy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    const inter = ix * iy;
    if (inter <= 0) return false;
    const areaA = Math.max(1, a.width * a.height);
    const areaB = Math.max(1, b.width * b.height);
    return inter / Math.min(areaA, areaB) >= 0.45;
  }

  /**
   * Inline text in normal flow (section titles such as `<h2 inline>Title.</h2><p inline>
   * Grey continuation…</p>`) shares one bounding box with its siblings while its line
   * fragments sit side by side — that's one sentence, not stacked alternatives.
   */
  function flowsInline(el: Element): boolean {
    const cs = window.getComputedStyle(el);
    return cs.display.startsWith('inline') && cs.display !== 'inline-flex' && cs.display !== 'inline-grid'
      && (cs.position === 'static' || cs.position === 'relative')
      && (!cs.transform || cs.transform === 'none');
  }

  function elementsOverlapHeavily(a: Element, b: Element): boolean {
    if (!rectsOverlapHeavily(a.getBoundingClientRect(), b.getBoundingClientRect())) return false;
    if (!flowsInline(a) && !flowsInline(b)) return true;
    const fa = Array.from(a.getClientRects());
    const fb = Array.from(b.getClientRects());
    let inter = 0;
    for (const r of fa) {
      for (const s of fb) {
        inter += Math.max(0, Math.min(r.right, s.right) - Math.max(r.left, s.left))
          * Math.max(0, Math.min(r.bottom, s.bottom) - Math.max(r.top, s.top));
      }
    }
    const area = (rs: DOMRect[]) => rs.reduce((n, r) => n + r.width * r.height, 0);
    return inter / Math.max(1, Math.min(area(fa), area(fb))) >= 0.45;
  }

  function looksLikeTextLayer(el: Element): boolean {
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (text.length < 2 || text.length > 180) return false;
    const tag = el.tagName;
    if (/^(SCRIPT|STYLE|LINK|META|SVG|PATH|IMG|VIDEO|SOURCE|IFRAME|CANVAS)$/i.test(tag)) return false;
    return true;
  }

  function layerScore(el: Element): number {
    const cs = window.getComputedStyle(el);
    const z = parseInt(cs.zIndex, 10) || 0;
    const op = parseFloat(cs.opacity) || 0;
    const ariaHidden = el.getAttribute('aria-hidden') === 'true' ? -50 : 0;
    const activeClass = /\b(is-active|active|current|visible|show|in)\b/i.test(el.className || '') ? 40 : 0;
    return z * 100 + op * 20 + ariaHidden + activeClass;
  }

  function hideInactiveLayer(el: HTMLElement, active: boolean): void {
    if (active) {
      el.style.opacity = '1';
      el.style.visibility = 'visible';
      el.style.pointerEvents = '';
      el.style.position = el.style.position || '';
      el.removeAttribute('aria-hidden');
      el.removeAttribute('hidden');
    } else {
      el.style.opacity = '0';
      el.style.visibility = 'hidden';
      el.style.pointerEvents = 'none';
      el.style.transform = 'none';
      el.setAttribute('aria-hidden', 'true');
    }
  }

  /** Named carousel/slider containers — keep one active slide. */
  function normalizeCarouselsInDocument(): void {
    const containerSel = CAROUSEL_CONTAINER_SELECTOR;
    const slideSel = '[class*="slide"],[data-slide],[role="group"],li[class*="slide"]';
    const containers = document.querySelectorAll(containerSel);
    containers.forEach((container) => {
      const slides = container.querySelectorAll(slideSel);
      if (slides.length < 2) return;

      let active = container.querySelector(
        '.is-active,.active,.current,[aria-current="true"],[aria-hidden="false"],[data-active="true"],[data-state="active"]',
      );
      if (!active || !container.contains(active)) {
        let best: Element = slides[0];
        let bestScore = -1;
        slides.forEach((slide) => {
          const score = layerScore(slide);
          if (score > bestScore) {
            bestScore = score;
            best = slide;
          }
        });
        active = best;
      }

      slides.forEach((slide) => {
        const el = slide as HTMLElement;
        const isActive = slide === active || slide.contains(active) || active?.contains(slide);
        hideInactiveLayer(el, !!isActive);
      });
    });
  }

  /**
   * Shopify-style hero text rotators stack multiple phrases in the same box
   * (absolute/relative + animation). Without JS they all paint and overlap.
   * Detect geometric stacks and keep only the strongest layer.
   */
  function normalizeStackedTextRotatorsInDocument(): void {
    const seen = new Set<Element>();

    // Prefer the accessible static headline (sr-only sibling) over the animated stack.
    document.querySelectorAll('[aria-hidden="true"]').forEach((animated) => {
      const absCount = animated.querySelectorAll('[class*="absolute"],.absolute').length;
      const fadedCount = animated.querySelectorAll('[class*="opacity-0"],.opacity-0').length;
      if (absCount < 1 && fadedCount < 2) return;
      const prev = animated.previousElementSibling as HTMLElement | null;
      if (!prev) return;
      const prevClass = String(prev.className || '');
      const hasFallbackHeading = !!(prev.querySelector('h1,h2,h3') || /^H[1-3]$/.test(prev.tagName));
      const looksSrOnly = /\bsr-only\b|visually-hidden|clip-rect|js-disabled:not-sr-only/i.test(prevClass)
        || prevClass.includes('sr-only');
      if (!hasFallbackHeading && !looksSrOnly) return;

      (animated as HTMLElement).style.setProperty('display', 'none', 'important');
      seen.add(animated);
      prev.classList.remove('sr-only');
      prev.style.setProperty('position', 'static', 'important');
      prev.style.setProperty('width', 'auto', 'important');
      prev.style.setProperty('height', 'auto', 'important');
      prev.style.setProperty('overflow', 'visible', 'important');
      prev.style.setProperty('clip', 'auto', 'important');
      prev.style.setProperty('clip-path', 'none', 'important');
      prev.style.setProperty('white-space', 'normal', 'important');
      prev.style.setProperty('margin', '0', 'important');
      prev.style.setProperty('padding', '0', 'important');
      prev.style.setProperty('border', '0', 'important');
      prev.removeAttribute('aria-hidden');
      seen.add(prev);
    });

    // Shopify homepage: .relative > div > span.absolute (one phrase per sibling div)
    document.querySelectorAll('.relative, [class*="relative"]').forEach((rel) => {
      if (seen.has(rel) || (rel as Element).closest?.('[style*="display: none"]')) return;
      const phraseRoots = Array.from(rel.children).filter((child) => {
        if (!child.querySelector) return false;
        const abs = child.querySelector('[class*="absolute"],.absolute');
        if (!abs) return false;
        const text = (child.textContent || '').replace(/\s+/g, ' ').trim();
        return text.length >= 2 && text.length <= 180;
      }) as Element[];
      if (phraseRoots.length < 2) return;
      // A rotator stacks its phrases in one spot. Side-by-side groups that merely hold an
      // absolute element (a header's Search / Cart icons with a cart badge) are layout.
      {
        const shown = phraseRoots.filter((el) => el.getClientRects().length > 0);
        if (shown.length < 2) return;
        const rects = shown.map((el) => el.getBoundingClientRect());
        let stacked = rects.some((r) => r.width < 2 || r.height < 2);
        const abs = shown.map((el) => {
          const a = el.querySelector('[class*="absolute"],.absolute');
          return a && a.getClientRects().length ? a.getBoundingClientRect() : null;
        });
        for (let i = 0; i < shown.length && !stacked; i++) {
          for (let j = i + 1; j < shown.length && !stacked; j++) {
            const ai = abs[i];
            const aj = abs[j];
            if (rectsOverlapHeavily(rects[i], rects[j]) || (ai && aj && rectsOverlapHeavily(ai, aj))) stacked = true;
          }
        }
        if (!stacked) return;
      }

      let active = phraseRoots.find((el) => {
        const live = el.querySelector('[class*="opacity-100"],.opacity-100');
        const dead = el.querySelector('[class*="opacity-0"],.opacity-0,[class*="translate-y-100"],[class*="translate-y-full"]');
        return !!live && !dead;
      }) || null;
      if (!active) {
        active = phraseRoots.reduce((best, el) => {
          const spans = el.querySelectorAll('span');
          let score = 0;
          spans.forEach((s) => { score += layerScore(s); });
          const bestScore = Array.from(best.querySelectorAll('span')).reduce((n, s) => n + layerScore(s), 0);
          return score > bestScore ? el : best;
        }, phraseRoots[0]);
      }

      (rel as HTMLElement).classList.add('clonyfy-stacked-rotator');
      phraseRoots.forEach((el) => {
        seen.add(el);
        hideInactiveLayer(el as HTMLElement, el === active);
        el.querySelectorAll('span').forEach((span) => {
          hideInactiveLayer(span as HTMLElement, el === active);
        });
      });
    });

    const parents = document.querySelectorAll('h1,h2,h3,[class*="hero"],[class*="Hero"],[class*="headline"],[class*="Headline"],[class*="banner"],[data-hero],section,header,main');

    parents.forEach((parent) => {
      if (seen.has(parent)) return;
      const children = Array.from(parent.children).filter((el) => {
        if (seen.has(el)) return false;
        if (!looksLikeTextLayer(el)) return false;
        const cs = window.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        if (rect.width < 40 || rect.height < 16) return false;
        const positioned = cs.position === 'absolute' || cs.position === 'fixed' || cs.position === 'sticky';
        const transformed = cs.transform && cs.transform !== 'none';
        const aria = el.hasAttribute('aria-hidden');
        return positioned || transformed || aria || parseFloat(cs.opacity) < 0.95;
      }) as Element[];

      if (children.length < 2) {
        Array.from(parent.children).forEach((wrap) => {
          if (seen.has(wrap)) return;
          const nested = Array.from(wrap.children).filter((el) => looksLikeTextLayer(el)) as Element[];
          if (nested.length < 2) return;
          let overlapPairs = 0;
          for (let i = 0; i < nested.length; i++) {
            for (let j = i + 1; j < nested.length; j++) {
              if (elementsOverlapHeavily(nested[i], nested[j])) overlapPairs++;
            }
          }
          if (overlapPairs < 1) return;
          collapseStack(nested, seen);
        });
        return;
      }

      let overlapPairs = 0;
      for (let i = 0; i < children.length; i++) {
        for (let j = i + 1; j < children.length; j++) {
          if (elementsOverlapHeavily(children[i], children[j])) overlapPairs++;
        }
      }
      if (overlapPairs < 1) return;
      collapseStack(children, seen);
    });

    document.querySelectorAll('div,span,p,li').forEach((parent) => {
      if (seen.has(parent)) return;
      const kids = Array.from(parent.children).filter((el) => looksLikeTextLayer(el)) as Element[];
      if (kids.length < 2 || kids.length > 12) return;
      let heavy = 0;
      for (let i = 0; i < kids.length; i++) {
        for (let j = i + 1; j < kids.length; j++) {
          if (elementsOverlapHeavily(kids[i], kids[j])) heavy++;
        }
      }
      const maxPairs = (kids.length * (kids.length - 1)) / 2;
      if (heavy < Math.max(1, Math.floor(maxPairs * 0.4))) return;
      collapseStack(kids, seen);
    });
  }

  /**
   * A full-screen scene built from stacked layers (background image, shadow, 3D canvas,
   * headline: `.back-screen` / `.middle-screen` / `.front-screen`) is one composition,
   * not slides. Slides and alternate states repeat one class (`.slide`, `.state`); scene
   * layers each have their own role. Collapsing such a stack left the hero blank.
   */
  function isLayeredScene(layers: Element[]): boolean {
    if (layers.length < 2) return false;
    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    const big = layers.filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width >= vw * 0.6 && r.height >= vh * 0.5;
    });
    if (big.length < 2) return false;
    const tokens = (el: Element) => new Set(String(el.getAttribute('class') || '').split(/\s+/).filter((t) => t && !t.startsWith('clonyfy-')));
    const sets = layers.map(tokens);
    // A class every layer shares → repeated items (slides/states).
    const shared = [...sets[0]].some((t) => sets.every((set) => set.has(t)));
    return !shared;
  }

  function collapseStack(candidates: Element[], seen: Set<Element>): void {
    // Only the layers actually stacked on one another are alternatives. A sibling in normal
    // flow (a product-demo card: its header above two stacked
    // screens) is not — counting it let it win, and both real screens were hidden.
    const layers = candidates.filter((el, i) => candidates.some((other, j) => j !== i && elementsOverlapHeavily(el, other)));
    if (layers.length < 2) return;
    if (isLayeredScene(layers)) return;
    // Layers moved by the recorded scroll animation (stacked cards, step panels) overlap by
    // design — they are not carousel slides; hiding them would break the animation.
    if (layers.some((el) => el.closest('[data-clonyfy-st],[data-clonyfy-sr]') || el.querySelector('[data-clonyfy-st]'))) return;
    let active = layers.find((el) =>
      el.getAttribute('aria-hidden') === 'false'
      || /\b(is-active|active|current|visible|show|in)\b/i.test(el.className || ''),
    ) || null;
    if (!active) {
      active = layers.reduce((best, el) => (layerScore(el) > layerScore(best) ? el : best), layers[0]);
    }
    const parent = layers[0]?.parentElement;
    if (parent) {
      parent.classList.add('clonyfy-stacked-rotator');
      const pcs = window.getComputedStyle(parent);
      if (pcs.position === 'static') (parent as HTMLElement).style.position = 'relative';
    }
    layers.forEach((el) => {
      seen.add(el);
      hideInactiveLayer(el as HTMLElement, el === active);
    });
  }

  /** Shell screenshots that overlap sibling chrome (titles, buttons) would paint it twice. */
  function normalizeShellCaptureOverlapsInDocument(): void {
    document.querySelectorAll('img[data-clonyfy-shell-capture]').forEach((img) => {
      const host = img.parentElement;
      if (!host || host.hasAttribute('data-clonyfy-stack-hidden')) return;
      const cls = String(host.className || '');
      const looksDecorativeBorder = /(?:^|[\s_-])(?:border|overlay|frame|mask|outline)(?:[\s_-]|$)|__border\b/i.test(cls);
      const imgRect = img.getBoundingClientRect();
      if (imgRect.width < 40 || imgRect.height < 40) return;

      let overlapsChrome = looksDecorativeBorder;
      if (!overlapsChrome) {
        const root = host.parentElement || host;
        for (const sib of Array.from(root.children)) {
          if (sib === host) continue;
          const text = (sib.textContent || '').replace(/\s+/g, ' ').trim();
          const hasUi = !!sib.querySelector('h1,h2,h3,h4,h5,h6,button,a,svg,[aria-haspopup],summary');
          if (!hasUi && !/^H[1-6]$/.test(sib.tagName) && text.length < 4) continue;
          const r = sib.getBoundingClientRect();
          if (r.width < 8 || r.height < 8) continue;
          if (rectsOverlapHeavily(imgRect, r)) { overlapsChrome = true; break; }
          const ix = Math.max(0, Math.min(imgRect.right, r.right) - Math.max(imgRect.left, r.left));
          const iy = Math.max(0, Math.min(imgRect.bottom, r.bottom) - Math.max(imgRect.top, r.top));
          if ((ix * iy) / Math.max(1, r.width * r.height) >= 0.35) { overlapsChrome = true; break; }
        }
      }

      if (!overlapsChrome) return;
      const hostEl = host as HTMLElement;
      const imgEl = img as HTMLElement;
      hostEl.setAttribute('data-clonyfy-stack-hidden', '1');
      hostEl.setAttribute('aria-hidden', 'true');
      imgEl.setAttribute('data-clonyfy-stack-hidden', '1');
      hostEl.style.setProperty('display', 'none', 'important');
      hostEl.style.setProperty('visibility', 'hidden', 'important');
      hostEl.style.setProperty('opacity', '0', 'important');
      imgEl.style.setProperty('display', 'none', 'important');
    });
  }

  /** Undo mistaken collapses of blend-mode layer pairs (a title painted twice, one copy blended). */
  function restoreHeroBlendLayersInDocument(): void {
    const blended = (n: Element | null) => {
      if (!n) return false;
      const m = window.getComputedStyle(n).mixBlendMode;
      return !!m && m !== 'normal';
    };
    document.querySelectorAll('[data-clonyfy-stack-hidden]').forEach((node) => {
      const el = node as HTMLElement;
      if (!blended(el) && !blended(el.nextElementSibling) && !blended(el.previousElementSibling)) return;
      el.removeAttribute('data-clonyfy-stack-hidden');
      el.style.removeProperty('display');
      el.style.removeProperty('visibility');
      el.style.removeProperty('opacity');
      el.style.removeProperty('pointer-events');
    });
  }

  normalizeCarouselsInDocument();
  normalizeStackedTextRotatorsInDocument();
  normalizeShellCaptureOverlapsInDocument();
  restoreHeroBlendLayersInDocument();
}

export function isInsideCarousel(el: Element | null): boolean {
  return !!(el && 'closest' in el && (el as Element).closest(CAROUSEL_SKIP_SELECTOR));
}

export function domAssetUrlScore(url: string): number {
  if (/shopify-brochure|\/b\/shopify/i.test(url)) return 12;
  if (/\.(png|jpe?g|webp|avif|gif|svg)(\?|$)/i.test(url)) return 10;
  if (/\.(css|woff2?|ttf|otf|eot)(\?|$)/i.test(url)) return 9;
  if (/cdn\.shopify|shopifycdn|shopify\.com\/.*\/assets/i.test(url)) return 9;
  if (/\/files\/|\/assets\/|\/media\/|\/images\//i.test(url)) return 7;
  return 1;
}
