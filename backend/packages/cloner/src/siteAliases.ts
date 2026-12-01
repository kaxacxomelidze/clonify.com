/**
 * Alias hosts: sibling subdomains that permanently redirect to the same path on the site
 * being cloned. nuts.com links half of its menu to shop.nuts.com/…, which answers
 * 301 → nuts.com/…: the same pages under another host name. The crawl treats those
 * links as the site's own, and the preview resolves them to the cloned pages instead
 * of calling them "External link — not cloned yet".
 */
import { isPublicUrl } from './ssrfGuard.js';

const SECOND_LEVEL = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'com.au', 'net.au', 'org.au', 'co.nz', 'co.jp', 'ne.jp',
  'or.jp', 'co.kr', 'com.br', 'com.mx', 'com.ar', 'com.tr', 'com.cn', 'com.hk', 'com.sg', 'com.tw',
  'co.in', 'co.za', 'co.il', 'com.my', 'com.ph', 'com.vn', 'com.pl', 'com.ua', 'com.co', 'com.pe',
]);

const bare = (host: string) => String(host || '').toLowerCase().replace(/\.$/, '').replace(/^www\./, '');

/** Registrable domain of a host (approximation good enough for sibling checks). */
export function siteDomain(host: string): string {
  const labels = bare(host).split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const lastTwo = labels.slice(-2).join('.');
  return SECOND_LEVEL.has(lastTwo) ? labels.slice(-3).join('.') : lastTwo;
}

/**
 * Another host of the same site family (shop.example.com or www.example.com for
 * example.com) — not the site's own host.
 */
export function isSiblingHost(host: string, origin: string): boolean {
  let siteHost = '';
  try { siteHost = new URL(origin).hostname.toLowerCase(); } catch { return false; }
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!h || h === siteHost) return false;
  return siteDomain(h) === siteDomain(siteHost);
}

const samePath = (a: string, b: string) => (a.replace(/\/+$/, '') || '/') === (b.replace(/\/+$/, '') || '/');

/**
 * One probe per host: request a page on it without following redirects and check that
 * it answers with a redirect to the same path on `origin`. Only public hosts are asked.
 */
export async function probeAliasHost(sampleUrl: string, origin: string, timeoutMs = 6000): Promise<boolean> {
  let sample: URL;
  let site: URL;
  try { sample = new URL(sampleUrl); site = new URL(origin); } catch { return false; }
  if (!/^https?:$/.test(sample.protocol) || !isSiblingHost(sample.hostname, origin)) return false;
  if (!(await isPublicUrl(sample.href))) return false;
  const headers = {
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    accept: 'text/html,application/xhtml+xml',
  };
  for (const method of ['HEAD', 'GET'] as const) {
    try {
      const res = await fetch(sample.href, { method, redirect: 'manual', headers, signal: AbortSignal.timeout(timeoutMs) });
      try { await res.body?.cancel(); } catch { /* no body */ }
      if (method === 'HEAD' && (res.status === 405 || res.status === 501)) continue;
      if (![301, 302, 303, 307, 308].includes(res.status)) return false;
      const location = res.headers.get('location');
      if (!location) return false;
      const target = new URL(location, sample.href);
      return bare(target.hostname) === bare(site.hostname) && samePath(target.pathname, sample.pathname);
    } catch {
      if (method === 'GET') return false;
    }
  }
  return false;
}

/** Caches probe results for one clone; aliases found are reported once each. */
export class AliasHostRegistry {
  private readonly results = new Map<string, Promise<boolean>>();
  private readonly confirmed = new Set<string>();

  constructor(private readonly origin: string, private readonly onAlias?: (host: string) => void) {}

  /** Resolve a link on an alias host to the same URL on the site's origin; null otherwise. */
  async toSiteUrl(link: string): Promise<string | null> {
    let url: URL;
    try { url = new URL(link); } catch { return null; }
    if (!isSiblingHost(url.hostname, this.origin)) return null;
    const host = url.hostname.toLowerCase();
    let pending = this.results.get(host);
    if (!pending) {
      pending = probeAliasHost(url.href, this.origin).then((ok) => {
        if (ok && !this.confirmed.has(host)) {
          this.confirmed.add(host);
          this.onAlias?.(host);
        }
        return ok;
      });
      this.results.set(host, pending);
    }
    if (!(await pending)) return null;
    const site = new URL(this.origin);
    return `${site.origin}${url.pathname}${url.search}`;
  }

  hosts(): string[] {
    return [...this.confirmed];
  }
}
