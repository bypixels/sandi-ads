import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const mocks = vi.hoisted(() => ({ braveSearch: vi.fn(), getSite: vi.fn() }));
vi.mock('../../src/tools/search/web.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  braveSearch: mocks.braveSearch,
}));
vi.mock('../../src/dashboard/services/sites-store.js', () => ({ sitesStore: { get: mocks.getSite } }));

import { mentionsFindUnlinkedTool } from '../../src/tools/backlinks/mentions.js';
import { registerAllTools, toolRegistry } from '../../src/tools/index.js';
import { isMutatingTool } from '../../src/dashboard/services/mutations.js';

const SITE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

let server: Server;
let origin: string;
const hits: string[] = [];
let inFlight = 0;
let maxInFlight = 0;

const PAGES: Record<string, string> = {
  '/unlinked': '<html><body><p>Ayer probamos <b>Mi   Marca</b> en la oficina y nos encantó el servicio.</p><script>var x = "Mi Marca";</script></body></html>',
  '/linked': '<html><body><p>Recomendamos Mi Marca.</p><a href="https://mi-marca.example/precios">ver</a></body></html>',
  '/nomention': '<html><body><p>Nada que ver aquí.</p></body></html>',
  '/scriptonly': '<html><head><style>.mi-marca{}</style></head><body><script>"Mi Marca"</script><p>otra cosa</p></body></html>',
  '/accent': '<html><body><p>El mejor CAFE LUNA de la ciudad.</p></body></html>',
};

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push(req.url ?? '');
    if (req.url === '/robots.txt') { res.writeHead(200); res.end('User-agent: *\nDisallow: /private\n'); return; }
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    setTimeout(() => {
      inFlight--;
      if (req.url === '/gone') { res.writeHead(404); res.end(); return; }
      if (req.url === '/to-site') { res.writeHead(301, { Location: 'https://www.mi-marca.example/x' }); res.end(); return; }
      if (req.url === '/to-subdomain') { res.writeHead(301, { Location: `http://blog.localhost:${(server.address() as AddressInfo).port}/p` }); res.end(); return; }
      const body = PAGES[req.url ?? ''] ?? '<html><body>Mi Marca sin enlace</body></html>';
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(body);
    }, 40);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
beforeEach(() => {
  vi.stubEnv('ALLOW_PRIVATE_URLS', 'true'); // the result pages run on loopback in this test
  mocks.getSite.mockResolvedValue({ id: SITE, name: 'Mi Marca', primaryUrl: 'https://www.mi-marca.example/', bindings: {} });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  hits.length = 0;
  maxInFlight = 0;
});

const result = (path: string, title = path) => ({ title, url: path.startsWith('http') ? path : `${origin}${path}`, description: '' });
const run = (input: Record<string, unknown> = {}) =>
  mentionsFindUnlinkedTool.handler(mentionsFindUnlinkedTool.inputSchema.parse({ siteId: SITE, ...input }) as never);

describe('mentions_find_unlinked (S35-S38)', () => {
  it('sends Brave only the brand and the site host, defaulting the brand to the site name (S32, S35)', async () => {
    mocks.braveSearch.mockResolvedValueOnce([]);
    const out = await run();
    expect(mocks.braveSearch).toHaveBeenCalledWith('"Mi Marca" -site:mi-marca.example', 20, 0);
    expect(out.query).toBe('"Mi Marca" -site:mi-marca.example');
  });

  it('strips double quotes from a given brand', async () => {
    mocks.braveSearch.mockResolvedValueOnce([]);
    await run({ brand: 'Café "Luna"' });
    expect(mocks.braveSearch).toHaveBeenCalledWith('"Café Luna" -site:mi-marca.example', 20, 0);
  });

  it('classifies unlinked, linked and no-mention pages; ignores text inside scripts and styles (S37)', async () => {
    mocks.braveSearch.mockResolvedValueOnce([result('/unlinked', 'Blog A'), result('/linked'), result('/nomention'), result('/scriptonly')]);
    const out = await run();
    expect(out.unlinked).toHaveLength(1);
    expect(out.unlinked[0]).toMatchObject({ url: `${origin}/unlinked`, title: 'Blog A' });
    expect(out.unlinked[0].snippet).toContain('Mi Marca');
    expect(out.unlinked[0].snippet.length).toBeLessThanOrEqual(200);
    expect(out.counts).toEqual({ unlinked: 1, linked: 1, noMention: 2, notChecked: 0, unreachable: 0, redirectsToSite: 0 });
    expect(out.searched).toBe(4);
  });

  it('matches the brand case- and accent-insensitively (S37)', async () => {
    mocks.braveSearch.mockResolvedValueOnce([result('/accent')]);
    const out = await run({ brand: 'Café Luna' });
    expect(out.counts.unlinked).toBe(1);
  });

  it('drops results on the site and its subdomains without requesting them (S36)', async () => {
    mocks.braveSearch.mockResolvedValueOnce([
      result('https://mi-marca.example/a'), result('https://blog.mi-marca.example/post'), result('https://www.mi-marca.example/b'), result('/unlinked'),
    ]);
    const out = await run();
    expect(out.searched).toBe(1);
    expect(out.counts.unlinked).toBe(1);
  });

  it('respects robots.txt, reports 404 as unreachable and a redirect onto the site without following it (S36, S37)', async () => {
    mocks.braveSearch.mockResolvedValueOnce([result('/private/x'), result('/gone'), result('/to-site')]);
    const out = await run();
    expect(hits).not.toContain('/private/x');
    expect(out.counts).toMatchObject({ notChecked: 1, unreachable: 1, redirectsToSite: 1, unlinked: 0 });
  });

  it('a result redirecting to a subdomain of the site is redirectsToSite and the subdomain is never requested (S36)', async () => {
    const port = new URL(origin).port;
    mocks.getSite.mockResolvedValueOnce({ id: SITE, name: 'Mi Marca', primaryUrl: `http://localhost:${port}/`, bindings: {} });
    mocks.braveSearch.mockResolvedValueOnce([result('/to-subdomain')]);
    const out = await run();
    expect(out.counts).toMatchObject({ redirectsToSite: 1, unlinked: 0 });
    expect(hits).not.toContain('/p');
  });

  it('caps the snippet at 200 code points without splitting surrogates (S37)', async () => {
    PAGES['/long'] = `<html><body><p>${'\u{1F600}'.repeat(300)}Mi Marca${'\u{1F600}'.repeat(300)}</p></body></html>`;
    mocks.braveSearch.mockResolvedValueOnce([result('/long')]);
    const { unlinked: [m] } = await run();
    expect(Array.from(m.snippet).length).toBeLessThanOrEqual(200);
    expect(m.snippet).toContain('Mi Marca');
    expect(m.snippet.isWellFormed()).toBe(true);
  });

  it.each([
    ['x" OR site:evil.com', '"x OR site:evil.com" -site:mi-marca.example'],
    ['Mi\nMarca\t ', '"Mi Marca" -site:mi-marca.example'],
  ])('builds a safe query from %j (S32, S35)', async (brand, want) => {
    mocks.braveSearch.mockResolvedValueOnce([]);
    await run({ brand });
    expect(mocks.braveSearch).toHaveBeenCalledWith(want, 20, 0);
  });

  it('rejects a brand that is only quotes without searching (S35)', async () => {
    await expect(run({ brand: '"""' })).rejects.toThrow('empty');
    expect(mocks.braveSearch).not.toHaveBeenCalled();
  });

  it('caps a default brand taken from a long site name at 100 characters (S35)', async () => {
    mocks.getSite.mockResolvedValueOnce({ id: SITE, name: 'N'.repeat(150), primaryUrl: 'https://www.mi-marca.example/', bindings: {} });
    mocks.braveSearch.mockResolvedValueOnce([]);
    await run();
    expect(mocks.braveSearch).toHaveBeenCalledWith(`"${'N'.repeat(100)}" -site:mi-marca.example`, 20, 0);
  });

  it.each([
    ['C++', '<p>Usamos C++</p>', 'unlinked'],
    ['a.b', '<p>axb</p>', 'noMention'],
    ['Café Luna', '<p>Caf&eacute; Luna</p>', 'unlinked'],
    ['Mi Marca', '<p>Mi Marca</p><a href="https://mi-marca.example.evil.com/">x</a>', 'unlinked'],
    ['Mi Marca', '<p>Mi</p><p>Marca</p>', 'noMention'],
    ['Mi Marca', '<div>Algo de Mi</div><div>Marca</div>', 'noMention'],
    ['Luna', '<p>Lunatic fringe</p>', 'noMention'],
    ['Luna', '<p>La Luna, hoy.</p>', 'unlinked'],
    ['Mi Marca', '<p>Hablamos de</p><p>Mi Marca hoy</p>', 'unlinked'],
    ['Mi Marca', '<li>uno</li><li>Mi Marca</li>', 'unlinked'],
  ])('%j in %j -> %s (S37)', async (brand, html, want) => {
    PAGES['/case'] = `<html><body>${html}</body></html>`;
    mocks.braveSearch.mockResolvedValueOnce([result('/case')]);
    const out = await run({ brand });
    expect(Object.entries(out.counts).filter(([, v]) => v).map(([k]) => k)).toEqual([want]);
  });

  it('treats URLs differing only by #fragment as one result, and a trailing-dot own host as the site (S36)', async () => {
    mocks.braveSearch.mockResolvedValueOnce([result('/unlinked#a'), result('/unlinked#b'), result('https://mi-marca.example./x')]);
    const out = await run();
    expect(out.searched).toBe(1);
  });

  it('handles a 2 MB page of block elements in linear time (B2, S36, S37)', async () => {
    PAGES['/brs'] = `<html><body>${'<br>'.repeat(500_000)}Mi Marca</body></html>`;
    mocks.braveSearch.mockResolvedValueOnce([result('/brs')]);
    const started = performance.now();
    const out = await run();
    expect(performance.now() - started).toBeLessThan(3000);
    expect(out.counts.unlinked).toBe(1);
  }, 20000);

  it('handles deeply nested markup without recursion (S37)', async () => {
    PAGES['/deep'] = `<html><body>${'<div>'.repeat(12000)}Mi Marca${'</div>'.repeat(12000)}</body></html>`;
    mocks.braveSearch.mockResolvedValueOnce([result('/deep')]);
    expect((await run()).counts.unlinked).toBe(1);
  }, 30000);

  it.each([['<p>Mi<div>Marca</div></p>'], ['<p>Mi<br>Marca</p>']])('a block boundary never joins a brand: %s', async html => {
    PAGES['/bb'] = `<html><body>${html}</body></html>`;
    mocks.braveSearch.mockResolvedValueOnce([result('/bb')]);
    expect((await run()).counts.noMention).toBe(1);
  });

  it('never leaks the block marker into the snippet', async () => {
    PAGES['/blk'] = '<html><body><p>Hablamos de</p><p>Mi Marca</p><div>fin</div></body></html>';
    mocks.braveSearch.mockResolvedValueOnce([result('/blk')]);
    expect((await run()).unlinked[0].snippet).toBe('Hablamos de Mi Marca fin');
  });

  it.each([['<p>x23M y</p>', 0], ['<p>Compramos 3M.</p>', 1], ['<p>3M3</p>', 0]])('digit boundaries for "3M": %s', async (html, n) => {
    PAGES['/d'] = `<html><body>${html}</body></html>`;
    mocks.braveSearch.mockResolvedValueOnce([result('/d')]);
    expect((await run({ brand: '3M' })).counts.unlinked).toBe(n);
  });

  it('ignores noscript and template text', async () => {
    PAGES['/ns'] = '<html><body><noscript>Mi Marca</noscript><template>Mi Marca</template><p>x</p></body></html>';
    mocks.braveSearch.mockResolvedValueOnce([result('/ns')]);
    expect((await run()).counts.noMention).toBe(1);
  });

  it('pages through Brave until maxResults distinct URLs, stopping when a page is short (S35)', async () => {
    const page = (from: number, n: number) => Array.from({ length: n }, (_, i) => result(`/p/${from + i}`));
    mocks.braveSearch
      .mockResolvedValueOnce([...page(0, 20)])
      .mockResolvedValueOnce([...page(15, 20)]) // 5 repeats, 15 new
      .mockResolvedValueOnce([...page(35, 3)]);
    const out = await run({ maxResults: 40 });
    expect(mocks.braveSearch.mock.calls.map(c => c[2])).toEqual([0, 1, 2]);
    expect(out.searched).toBe(38);
    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it('stops paging once maxResults is reached', async () => {
    mocks.braveSearch.mockResolvedValueOnce(Array.from({ length: 20 }, (_, i) => result(`/p/${i}`)));
    const out = await run({ maxResults: 5 });
    expect(mocks.braveSearch).toHaveBeenCalledTimes(1);
    expect(out.searched).toBe(5);
  });

  it('a page the SSRF guard blocks is unreachable and never contacted (S36)', async () => {
    vi.stubEnv('ALLOW_PRIVATE_URLS', '');
    mocks.braveSearch.mockResolvedValueOnce([result('/unlinked')]);
    const out = await run();
    expect(hits).toEqual([]);
    expect(out.counts.unreachable).toBe(1);
  });

  it('refuses another site than the pinned one and an unknown site, without searching', async () => {
    vi.stubEnv('SANDI_ADS_SITE_ID', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    await expect(run()).rejects.toThrow('pinned');
    vi.stubEnv('SANDI_ADS_SITE_ID', '');
    mocks.getSite.mockResolvedValueOnce(undefined);
    await expect(run()).rejects.toThrow('Site not found');
    expect(mocks.braveSearch).not.toHaveBeenCalled();
  });

  it.each([[{ brand: '' }], [{ brand: 'x'.repeat(101) }], [{ maxResults: 0 }], [{ maxResults: 51 }]])('rejects invalid input %j', bad => {
    expect(mentionsFindUnlinkedTool.inputSchema.safeParse({ siteId: SITE, ...bad }).success).toBe(false);
  });

  it('is registered and non-mutating (S38)', () => {
    registerAllTools();
    expect(toolRegistry.get('mentions_find_unlinked')).toBe(mentionsFindUnlinkedTool);
    expect(isMutatingTool('mentions_find_unlinked')).toBe(false);
  });
});

describe('mentions_find_unlinked visible text scope', () => {
  it('reads the body only: a brand only in <title> is not a mention', async () => {
    mocks.braveSearch.mockResolvedValueOnce([result('/title-only')]);
    PAGES['/title-only'] = '<html><head><title>Mi Marca</title></head><body><p>otra cosa</p></body></html>';
    vi.stubEnv('ALLOW_PRIVATE_URLS', 'true');
    mocks.getSite.mockResolvedValue({ id: SITE, name: 'Mi Marca', primaryUrl: 'https://www.mi-marca.example/', bindings: {} });
    expect((await run()).counts.noMention).toBe(1);
  });
});
