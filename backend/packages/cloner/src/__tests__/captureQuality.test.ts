import { describe, expect, it } from 'vitest';
import {
  isBrowserErrorPage,
  isFrameworkErrorHtml,
  isSoftNotFoundPage,
  isThinSpaShell,
  restoreSelfRemovingScripts,
  normalizePathname,
  pathnameOfUrl,
  pathnamesMatch,
  shouldReplaceCapturedHtml,
} from '../captureQuality.js';

describe('normalizePathname / pathnamesMatch', () => {
  it('treats trailing slash and index.html as the same route', () => {
    expect(pathnamesMatch('/apps', '/apps/')).toBe(true);
    expect(pathnamesMatch('/apps/', '/apps/index.html')).toBe(true);
    expect(pathnamesMatch('/', '/index.html')).toBe(true);
  });

  it('distinguishes different product pages', () => {
    expect(pathnamesMatch('/apps', '/')).toBe(false);
    expect(pathnamesMatch('/apps', '/payments')).toBe(false);
  });

  it('reads pathnames from full URLs', () => {
    expect(pathnameOfUrl('https://stripe.com/apps?x=1')).toBe('/apps');
    expect(normalizePathname('/Payments/')).toBe('/payments');
  });
});

describe('isFrameworkErrorHtml', () => {
  it('flags the Next.js client-side crash page (griffin.com)', () => {
    const html = '<html><body><div id="__next"><div><h2>Application error: a client-side exception has occurred (see the browser console for more information).</h2></div></div><script src="/_assets/a.js"></script></body></html>';
    expect(isFrameworkErrorHtml(html)).toBe(true);
    expect(isThinSpaShell(html)).toBe(true);
  });

  it('does not flag real pages that mention errors in long copy', () => {
    const copy = 'Banking for businesses. '.repeat(60) + 'Application error handling is built in.';
    expect(isFrameworkErrorHtml(`<html><body><main>${copy}</main></body></html>`)).toBe(false);
  });
});

describe('isThinSpaShell', () => {
  it('keeps a full page that also has an empty widget root (resilia.shop)', () => {
    const copy = '<p>' + 'Oil of oregano supplements, shipping and contact details. '.repeat(60) + '</p>';
    expect(isThinSpaShell(`<html><body><main>${copy}</main><div id="app"></div></body></html>`)).toBe(false);
  });
  it('flags empty Next.js roots', () => {
    expect(isThinSpaShell('<!doctype html><html><body><div id="__next"></div></body></html>')).toBe(true);
    expect(isThinSpaShell('<html><body><div id="root"></div><script src="/app.js"></script></body></html>')).toBe(true);
  });

  it('accepts real page content', () => {
    const html = `<!doctype html><html><body><div id="__next">
      <main><h1>Stripe Apps</h1><p>Build apps on Stripe with our platform toolkit and partner program.</p>
      <p>More marketing copy so this is clearly not an empty shell document for capture.</p>
      </main></div></body></html>`;
    expect(isThinSpaShell(html)).toBe(false);
  });

  it('flags short application error boundaries', () => {
    expect(
      isThinSpaShell(
        '<html><body><h1>Application Error</h1><p>Something has gone wrong and this page could not be displayed.</p></body></html>',
      ),
    ).toBe(true);
  });
});

describe('shouldReplaceCapturedHtml', () => {
  const rich = `<!doctype html><html><body><div id="__next"><h1>Apps</h1><p>${'content '.repeat(40)}</p></div></body></html>`;
  const shell = '<!doctype html><html><body><div id="__next"></div></body></html>';

  it('does not overwrite a good page with a shell', () => {
    expect(shouldReplaceCapturedHtml(rich, shell)).toBe(false);
  });

  it('replaces a shell with a real page', () => {
    expect(shouldReplaceCapturedHtml(shell, rich)).toBe(true);
  });
});

describe('restoreSelfRemovingScripts', () => {
  const server = '<html><head><script>theme()</script></head><body>'
    + '<script class="$tsr">self.$_TSR={c:1};document.currentScript.remove()</script>'
    + '<div id="app">Hi</div><script type="application/json">{"a":1}</script>'
    + '<script src="/a.js"></script><script>analytics()</script></body></html>';

  it('puts back hydration scripts that removed themselves', () => {
    const snapshot = '<html><head><script>theme()</script></head><body><div id="app">Hi</div></body></html>';
    const out = restoreSelfRemovingScripts(snapshot, server);
    expect(out).toContain('<body><script class="$tsr" data-clonyfy-restored-ssr>self.$_TSR={c:1}');
    expect(out).not.toContain('analytics()'); // ordinary scripts that weren't self-removing stay out
    expect(out.match(/theme\(\)/g)).toHaveLength(1); // already present â€” not duplicated
  });

  it('leaves the snapshot alone when nothing is missing or no server HTML exists', () => {
    const snapshot = '<body><script>self.$_TSR={c:1};document.currentScript.remove()</script></body>';
    expect(restoreSelfRemovingScripts(snapshot, server)).toBe(snapshot);
    expect(restoreSelfRemovingScripts(snapshot, '')).toBe(snapshot);
  });
});

describe('isBrowserErrorPage', () => {
  it('flags Chromium error pages so they are never saved as a clone', () => {
    const chromeError = '<html><body style="font-family: system-ui"><div id="main-frame-error" class="interstitial-wrapper"><h1>Hmmmâ€¦ can\'t reach this page</h1></div></body></html>';
    expect(isBrowserErrorPage(chromeError)).toBe(true);
    expect(isThinSpaShell(chromeError)).toBe(true);
    expect(isBrowserErrorPage('<html><body class="neterror"></body></html>')).toBe(true);
  });

  it('leaves real pages alone', () => {
    const real = `<html><body><main><h1>Framer is the design agent</h1><p>${'Build sites. '.repeat(40)}</p></main></body></html>`;
    expect(isBrowserErrorPage(real)).toBe(false);
    expect(isThinSpaShell(real)).toBe(false);
  });
});

describe('isSoftNotFoundPage', () => {
  it('flags a site 404 screen served as a normal page', () => {
    const page = '<html><head><title>Griffin</title></head><body><header><a>Products</a><a>Pricing</a></header><main><h1>404</h1><p>Page not found</p><p>The page you are looking for does not exist or has been moved.</p><a>Go home</a></main><footer>© Griffin</footer></body></html>';
    expect(isSoftNotFoundPage(page)).toBe(true);
    expect(isThinSpaShell(page)).toBe(true);
    expect(isSoftNotFoundPage('<html><head><title>404 Not Found</title></head><body><p>Nothing here.</p></body></html>')).toBe(true);
  });

  it('keeps real pages that merely mention 404', () => {
    const real = `<html><head><title>Pricing</title></head><body><h1>Pricing</h1><p>${'Plans for every team, from 404 seats upward. '.repeat(30)}</p></body></html>`;
    expect(isSoftNotFoundPage(real)).toBe(false);
  });
});
