import { describe, it, expect } from 'vitest';
import { isSiblingHost, siteDomain, AliasHostRegistry } from '../siteAliases.js';

describe('siteAliases — sibling hosts of the cloned site', () => {
  it('finds the registrable domain, including two-part suffixes', () => {
    expect(siteDomain('shop.nuts.com')).toBe('nuts.com');
    expect(siteDomain('www.nuts.com')).toBe('nuts.com');
    expect(siteDomain('shop.example.co.uk')).toBe('example.co.uk');
    expect(siteDomain('nuts.com')).toBe('nuts.com');
  });

  it('treats other subdomains of the same site as siblings, never the site itself', () => {
    expect(isSiblingHost('shop.nuts.com', 'https://nuts.com')).toBe(true);
    expect(isSiblingHost('account.nuts.com', 'https://nuts.com')).toBe(true);
    expect(isSiblingHost('www.nuts.com', 'https://nuts.com')).toBe(true);
    expect(isSiblingHost('nuts.com', 'https://nuts.com')).toBe(false);
    expect(isSiblingHost('NUTS.COM', 'https://nuts.com')).toBe(false);
  });

  it('never treats a different site as a sibling', () => {
    expect(isSiblingHost('www.facebook.com', 'https://nuts.com')).toBe(false);
    expect(isSiblingHost('nuts.com.evil.io', 'https://nuts.com')).toBe(false);
    expect(isSiblingHost('other.co.uk', 'https://example.co.uk')).toBe(false);
  });

  it('only resolves links on sibling hosts (no network call for other sites)', async () => {
    const registry = new AliasHostRegistry('https://nuts.com');
    expect(await registry.toSiteUrl('https://www.facebook.com/NutsDotCom/')).toBeNull();
    expect(await registry.toSiteUrl('not a url')).toBeNull();
    expect(registry.hosts()).toEqual([]);
  });
});
