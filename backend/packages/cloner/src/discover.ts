import { fetchSitemap, prioritizeSitemapUrls } from './crawler.js';
import { normalizePageUrl } from './pageUrls.js';
import { safeFetch } from './ssrfGuard.js';
import { CLONYFY_USER_AGENT } from './userAgent.js';

export type DiscoveredPage = {
  url: string;
  /** Where it was found: the start page itself, a link on it, or the sitemap. */
  source: 'start' | 'link' | 'sitemap';
};

export type DiscoverResult = {
  /** The start URL after redirects (its origin is the site that will be cloned). */
  url: string;
  pages: DiscoveredPage[];
  /** Pages found before the cap was applied. */
  total: number;
};

const HREF = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
/** Markup that holds hrefs which are not links: script templates, styles, comments. */
const NOT_MARKUP = /<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>|<!--[\s\S]*?-->|<template\b[\s\S]*?<\/template>/gi;
/** Template leftovers ('+id+', ${x}, {{x}}) and quote characters are never real page URLs. */
const TEMPLATE_JUNK = /['"<>`]|%27|%22|%3C|\$\{|\{\{|\+\s*\w+\s*\+/i;
const NOT_A_PAGE = /\/(?:log-?out|sign-?out|cdn-cgi|\.well-known|wp-json|wp-admin|xmlrpc\.php|wp-login\.php|feed(?:\/(?:rss2?|atom|rdf))?\/?$)(?:\/|$|\.|\?)/i;

/** Same-origin page links on the start page, in document order (nav and header first). */
async function startPageLinks(url: string): Promise<{ finalUrl: string; links: string[] }> {
  const res = await safeFetch(url, {
    headers: { 'User-Agent': CLONYFY_USER_AGENT, Accept: 'text/html,application/xhtml+xml' },
    signal: AbortSignal.timeout(12_000),
  });
  const finalUrl = res.url || url;
  const type = res.headers.get('content-type') || '';
  if (!res.ok || !/html/i.test(type)) return { finalUrl, links: [] };
  const html = (await res.text()).slice(0, 3_000_000).replace(NOT_MARKUP, ' ');
  const links: string[] = [];
  for (const match of html.matchAll(HREF)) {
    const href = match[1] ?? match[2] ?? match[3] ?? '';
    if (TEMPLATE_JUNK.test(href)) continue;
    const clean = normalizePageUrl(href, finalUrl);
    if (clean) links.push(clean);
  }
  return { finalUrl, links };
}

/**
 * Lists the pages a site offers, without opening a browser, so the user can pick which ones
 * to clone: the start page, the links on it, then the sitemap. Same-origin only.
 */
export async function discoverPages(startUrl: string, limit = 1000): Promise<DiscoverResult> {
  const linksPromise = startPageLinks(startUrl).catch(() => ({ finalUrl: startUrl, links: [] }));
  const sitemapPromise = Promise.race([
    fetchSitemap(new URL(startUrl).origin).catch(() => [] as string[]),
    new Promise<string[]>((r) => setTimeout(() => r([]), 25_000)),
  ]);
  const [{ finalUrl, links }, sitemap] = await Promise.all([linksPromise, sitemapPromise]);
  const origin = new URL(finalUrl).origin;

  // Pages are stored by pathname, so query variants of one path would overwrite each other.
  const seen = new Set<string>();
  const all: DiscoveredPage[] = [];
  const add = (raw: string, source: DiscoveredPage['source']) => {
    if (TEMPLATE_JUNK.test(raw)) return;
    const clean = normalizePageUrl(raw, finalUrl);
    if (!clean) return;
    const parsed = new URL(clean);
    const key = parsed.pathname.replace(/\/+$/, '') || '/';
    if (parsed.origin !== origin || seen.has(key) || NOT_A_PAGE.test(parsed.pathname)) return;
    seen.add(key);
    all.push({ url: clean, source });
  };
  add(finalUrl, 'start');
  for (const link of links) add(link, 'link');
  for (const url of prioritizeSitemapUrls(sitemap, finalUrl, 50_000, true)) add(url, 'sitemap');

  return { url: normalizePageUrl(finalUrl) || finalUrl, pages: all.slice(0, limit), total: all.length };
}
