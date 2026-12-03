/**
 * Keep the site version the user asked for, wherever the clone server runs.
 *
 * Geo-localized sites serve a server's *location* instead of the URL it requested:
 * `https://example.com/` from a server in Germany is the German-English site (`/en-de/…`
 * links, UK spelling, other graphics, other numbers), from Japan a redirect to `/jp`.
 * The user typed `example.com` and compares the clone with what *they* see — the default
 * (US) site — so every regional difference reads as a cloning mistake.
 *
 * When the start URL has no locale of its own and the site localizes it, we try the
 * country/locale cookies such sites honor for "show me the default site" and keep the
 * first set that makes the site serve the requested page without a locale. Verified per
 * site: nothing is sent unless it demonstrably works. URLs with a locale
 * (`example.com/en-gb`) are never touched — the user picked that version.
 */
import { dominantLocalePrefix, isLocaleSegment, pathSegments, startLocalePrefix } from './localePaths.js';
import { safeFetch } from './ssrfGuard.js';

export interface PinCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
}

/** Cookie sets geo-localized sites read as an explicit country/locale choice. */
const CANDIDATES: Array<Record<string, string>> = [
  { country: 'US' },
  { country: 'us', locale: 'en-US' },
  { geo_country: 'US', locale: 'en_US' },
];

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PROBE_TIMEOUT_MS = 12_000;

interface Probe {
  /** Locale the response sends the visitor to / builds its links under, or null. */
  locale: string | null;
  ok: boolean;
}

function hrefsOf(html: string, base: string): string[] {
  const out: string[] = [];
  const re = /<a\b[^>]*?\shref\s*=\s*["']([^"'#]+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) && out.length < 600) {
    try { out.push(new URL(m[1]!, base).href); } catch { /* skip */ }
  }
  return out;
}

/** First path segment when it is a locale (`/en-de/x` → `en-de`, `/jp` → `jp`). */
function localeOf(pathname: string): string | null {
  const first = pathSegments(pathname)[0];
  return first && isLocaleSegment(first) ? first.toLowerCase() : null;
}

async function probe(url: string, cookies: Record<string, string> | null): Promise<Probe> {
  const headers: Record<string, string> = {
    'User-Agent': BROWSER_UA,
    'Accept': 'text/html,application/xhtml+xml',
    'Accept-Language': 'en-US,en;q=0.9',
  };
  if (cookies) headers.Cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  const res = await safeFetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
  const origin = new URL(url).origin;
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    const loc = res.headers.get('location');
    if (!loc) return { locale: null, ok: false };
    const target = new URL(loc, url);
    if (target.origin !== origin) return { locale: null, ok: false };
    return { locale: localeOf(target.pathname), ok: false };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return { locale: null, ok: false };
  }
  const html = (await res.text()).slice(0, 3_000_000);
  return { locale: dominantLocalePrefix(hrefsOf(html, url), origin), ok: true };
}

/**
 * Cookies that make the site serve the start URL's own (non-localized) version, or []
 * when the site isn't geo-localized, the user picked a locale, or no candidate works.
 */
export async function findGeoPinCookies(startUrl: string, log: (msg: string) => void = () => {}): Promise<PinCookie[]> {
  let url: URL;
  try { url = new URL(startUrl); } catch { return []; }
  if (startLocalePrefix(startUrl)) return [];
  let plain: Probe;
  try { plain = await probe(url.href, null); } catch { return []; }
  if (!plain.locale) return [];
  for (const set of CANDIDATES) {
    let pinned: Probe;
    try { pinned = await probe(url.href, set); } catch { continue; }
    if (pinned.ok && !pinned.locale) {
      log(`  [REGION] ${url.host} serves this server's location (/${plain.locale}); cloning the site as requested (${Object.keys(set).join(', ')} cookie)`);
      const domain = url.hostname.replace(/^www\./, '');
      return Object.entries(set).map(([name, value]) => ({ name, value, domain: `.${domain}`, path: '/' }));
    }
  }
  log(`  [REGION] ${url.host} serves this server's location (/${plain.locale}); no way to request the default version — cloning that one`);
  return [];
}
