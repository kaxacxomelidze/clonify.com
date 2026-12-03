import { beforeEach, describe, expect, it, vi } from 'vitest';

import { findGeoPinCookies } from '../geoPin.js';

const { fetchMock, net } = vi.hoisted(() => ({ fetchMock: vi.fn(), net: { down: false } }));
vi.mock('../ssrfGuard.js', () => ({
  safeFetch: (...args: unknown[]) => (net.down ? Promise.reject(new Error('offline')) : fetchMock(...args)),
}));

const page = (prefix: string) => new Response(
  `<html><body>${['pricing', 'payments', 'billing', 'connect', 'about', 'jobs'].map((p) => `<a href="${prefix}/${p}">${p}</a>`).join('')}</body></html>`,
  { status: 200, headers: { 'content-type': 'text/html' } },
);
const redirect = (to: string) => new Response(null, { status: 307, headers: { location: to } });
const cookieOf = (init?: RequestInit) => String((init?.headers as Record<string, string> | undefined)?.Cookie || '');

describe('findGeoPinCookies', () => {
  beforeEach(() => { fetchMock.mockReset(); net.down = false; });

  it('pins the country cookie when the site serves the server region instead', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => (
      cookieOf(init).includes('country=US') ? page('') : page('/en-de')
    ));
    const logs: string[] = [];
    const cookies = await findGeoPinCookies('https://stripe.com/', (m) => logs.push(m));
    expect(cookies).toEqual([{ name: 'country', value: 'US', domain: '.stripe.com', path: '/' }]);
    expect(logs.join('\n')).toContain('/en-de');
  });

  it('handles a geo redirect to a locale path', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => (
      cookieOf(init).includes('country=US') ? page('') : redirect('/jp')
    ));
    expect(await findGeoPinCookies('https://www.stripe.com/')).toEqual([
      { name: 'country', value: 'US', domain: '.stripe.com', path: '/' },
    ]);
  });

  it('sends nothing for sites that are not geo-localized', async () => {
    fetchMock.mockImplementation(async () => page(''));
    expect(await findGeoPinCookies('https://linear.app/')).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never overrides a locale the user picked', async () => {
    expect(await findGeoPinCookies('https://stripe.com/en-gb')).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns nothing when no cookie candidate works', async () => {
    fetchMock.mockImplementation(async () => page('/en-de'));
    expect(await findGeoPinCookies('https://example.com/')).toEqual([]);
  });

  it('survives network errors', async () => {
    net.down = true;
    expect(await findGeoPinCookies('https://stripe.com/')).toEqual([]);
  });
});
