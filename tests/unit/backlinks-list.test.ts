import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const mocks = vi.hoisted(() => ({
  listFiltered: vi.fn(),
  summary: vi.fn(),
  getSite: vi.fn(),
}));
vi.mock('../../src/dashboard/services/backlinks-store.js', () => ({
  backlinksStore: { listFiltered: mocks.listFiltered, summary: mocks.summary },
}));
vi.mock('../../src/dashboard/services/sites-store.js', () => ({
  sitesStore: { get: mocks.getSite },
}));

import { backlinksListTool } from '../../src/tools/backlinks/list.js';
import { registerAllTools, toolRegistry } from '../../src/tools/index.js';
import { isMutatingTool } from '../../src/dashboard/services/mutations.js';

const SITE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SUMMARY = { unverified: 3, live: 2, lost: 1, unreachable: 0 };

let server: Server;
let site: string;
const hits: { method: string; url: string; auth?: string }[] = [];
let inFlight = 0;
let maxInFlight = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization });
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    setTimeout(() => {
      inFlight--;
      const status: Record<string, number> = { '/gone': 404, '/removed': 410, '/moved': 301, '/ok': 200, '/boom': 500 };
      const code = status[req.url ?? ''] ?? (req.url?.startsWith('/t/') ? 200 : 404);
      res.writeHead(code, code === 301 ? { Location: '/ok' } : { 'Content-Type': 'text/html' });
      // A body that never ends: headers-only checks must not wait for it.
      if (code === 200) { res.write('<html>'); return; }
      res.end();
    }, 40);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
beforeEach(() => {
  vi.stubEnv('ALLOW_PRIVATE_URLS', 'true'); // the client's site runs on loopback in this test
  mocks.getSite.mockResolvedValue({ id: SITE, name: 'Client', primaryUrl: `${site}/`, bindings: {} });
  mocks.summary.mockResolvedValue(SUMMARY);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  hits.length = 0;
  maxInFlight = 0;
});

const row = (sourceUrl: string, targets: string[], status = 'live') => ({
  id: sourceUrl, siteId: SITE, sourceUrl, lastCrawled: '2026-11-01', status, verifiedAt: '2026-12-01T00:00:00.000Z', lastError: null,
  links: targets.map(t => ({ target: t, anchor: 'a' })),
});
const run = (input: Record<string, unknown> = {}) =>
  backlinksListTool.handler(backlinksListTool.inputSchema.parse({ siteId: SITE, ...input }) as never);

describe('backlinks_list (S28-S31)', () => {
  it('returns the summary and the filtered rows, passing filter and limit to the store (S28, S29)', async () => {
    mocks.listFiltered.mockResolvedValueOnce([row('https://a.example/1', [], 'lost')]);
    const out = await run({ status: ['lost', 'unreachable'], limit: 10, checkTargets: false });
    expect(mocks.listFiltered).toHaveBeenCalledWith(SITE, { statuses: ['lost', 'unreachable'], limit: 10 });
    expect(out.summary).toEqual(SUMMARY);
    expect(out.items).toEqual([{
      sourceUrl: 'https://a.example/1', status: 'lost', lastCrawled: '2026-11-01', verifiedAt: '2026-12-01T00:00:00.000Z', lastError: null, links: [],
    }]);
    expect(out.brokenTargets).toBe(0);
    expect(hits).toEqual([]);
  });

  it('defaults: no status filter, limit 200, targets checked (S28)', async () => {
    mocks.listFiltered.mockResolvedValueOnce([]);
    await run();
    expect(mocks.listFiltered).toHaveBeenCalledWith(SITE, { statuses: undefined, limit: 200 });
  });

  it('checks each distinct own-site target once, headers only, and flags 404/410 as broken (S30)', async () => {
    mocks.listFiltered.mockResolvedValueOnce([
      row('https://a.example/1', [`${site}/gone`, `${site}/ok`]),
      row('https://b.example/2', [`${site}/gone`, `${site}/removed`, `${site}/moved`, `${site}/boom`]),
    ]);
    const out = await run();
    expect(hits.map(h => h.url).sort()).toEqual(['/boom', '/gone', '/moved', '/ok', '/removed']);
    const statuses = out.items.flatMap(i => i.links.map(l => [l.target.replace(site, ''), l.targetStatus]));
    expect(statuses).toEqual([
      ['/gone', 'broken'], ['/ok', 'ok'],
      ['/gone', 'broken'], ['/removed', 'broken'], ['/moved', 'redirected'], ['/boom', 'unknown'],
    ]);
    expect(out.brokenTargets).toBe(3);
  });

  it('never requests targets on other hosts, including www-less look-alikes of other sites (S30, S31)', async () => {
    mocks.listFiltered.mockResolvedValueOnce([row('https://a.example/1', ['https://other.example/x', `${site}/ok`])]);
    const out = await run();
    expect(hits.map(h => h.url)).toEqual(['/ok']);
    expect(out.items[0].links[0]).not.toHaveProperty('targetStatus');
  });

  it('with brokenTargetsOnly returns only rows that link to a broken target (S30)', async () => {
    mocks.listFiltered.mockResolvedValueOnce([
      row('https://a.example/1', [`${site}/ok`]),
      row('https://b.example/2', [`${site}/gone`]),
    ]);
    const out = await run({ brokenTargetsOnly: true, checkTargets: false });
    expect(out.items.map(i => i.sourceUrl)).toEqual(['https://b.example/2']);
    expect(out.brokenTargets).toBe(1);
  });

  it('checks at most 5 targets at a time and at most 200 distinct targets per call (S30)', async () => {
    const targets = Array.from({ length: 205 }, (_, i) => `${site}/t/${i}`);
    mocks.listFiltered.mockResolvedValueOnce([row('https://a.example/1', targets)]);
    const out = await run();
    expect(hits).toHaveLength(200);
    expect(maxInFlight).toBeLessThanOrEqual(5);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(out.items[0].links.filter(l => l.targetStatus === undefined)).toHaveLength(5);
  });

  it('never requests userinfo, IP-literal or look-alike hosts (S30, S31)', async () => {
    const port = new URL(site).port;
    mocks.getSite.mockResolvedValueOnce({ id: SITE, name: 'C', primaryUrl: `http://localhost:${port}/`, bindings: {} });
    mocks.listFiltered.mockResolvedValueOnce([row('https://a.example/1', [
      `http://localhost@127.0.0.1:${port}/ok`, `http://127.0.0.1:${port}/ok`, `http://localhost.evil.test:${port}/ok`, 'http://evil.test/?x=localhost',
    ])]);
    const out = await run();
    expect(hits).toEqual([]);
    expect(out.items[0].links.every(l => l.targetStatus === undefined)).toBe(true);
  });

  it('never requests another port of the client host (S30)', async () => {
    const other = createServer((_req, res) => { res.writeHead(200); res.end(); });
    await new Promise<void>(resolve => other.listen(0, '127.0.0.1', resolve));
    let otherHits = 0;
    other.on('request', () => { otherHits++; });
    try {
      mocks.listFiltered.mockResolvedValueOnce([row('https://a.example/1', [`http://127.0.0.1:${(other.address() as AddressInfo).port}/x`, `${site}/ok`])]);
      const out = await run();
      expect(otherHits).toBe(0);
      expect(hits.map(h => h.url)).toEqual(['/ok']);
      expect(out.items[0].links[0]).not.toHaveProperty('targetStatus');
    } finally {
      await new Promise(resolve => other.close(resolve));
    }
  });

  it('strips credentials embedded in a target before requesting it (S30)', async () => {
    const withCreds = site.replace('http://', 'http://user:pass@');
    mocks.listFiltered.mockResolvedValueOnce([row('https://a.example/1', [`${withCreds}/ok`])]);
    const out = await run();
    expect(hits).toEqual([{ method: 'GET', url: '/ok', auth: undefined }]);
    expect(out.items[0].links[0].targetStatus).toBe('ok');
  });

  it('does not follow redirects and counts broken links, not targets (S30)', async () => {
    mocks.listFiltered.mockResolvedValueOnce([
      row('https://a.example/1', [`${site}/moved`, `${site}/gone`, `${site}/gone`]),
      row('https://b.example/2', [`${site}/gone`]),
    ]);
    const out = await run();
    expect(hits.map(h => h.url).sort()).toEqual(['/gone', '/moved']);
    expect(out.brokenTargets).toBe(3);
  });

  it('checkTargets false requests nothing and adds no targetStatus (S30)', async () => {
    mocks.listFiltered.mockResolvedValueOnce([row('https://a.example/1', [`${site}/gone`])]);
    const out = await run({ checkTargets: false });
    expect(hits).toEqual([]);
    expect(out.items[0].links[0]).not.toHaveProperty('targetStatus');
    expect(out.brokenTargets).toBe(0);
  });

  it('the cap keeps the first 200 distinct targets in row order and reports the rest as unchecked (S30)', async () => {
    mocks.listFiltered.mockResolvedValueOnce([0, 1, 2].map(r => row(`https://s${r}.example/`, Array.from({ length: 80 }, (_, i) => `${site}/t/${r}-${i}`))));
    const out = await run();
    expect(out.items.map(i => i.links.filter(l => !l.targetStatus).length)).toEqual([0, 0, 40]);
    expect(out.uncheckedTargets).toBe(40);
  });

  it('tolerates malformed stored links instead of failing the whole call (S29)', async () => {
    mocks.listFiltered.mockResolvedValueOnce([
      { ...row('https://a.example/1', []), links: {} as never },
      { ...row('https://b.example/2', []), links: [null, { target: 42 }, { target: `${site}/ok` }] as never },
    ]);
    const out = await run();
    expect(out.items[0].links).toEqual([]);
    expect(out.items[1].links).toEqual([{ target: `${site}/ok`, targetStatus: 'ok' }]);
  });

  it('reports a target the guard blocks as unreachable, without contacting it (S30)', async () => {
    vi.stubEnv('ALLOW_PRIVATE_URLS', '');
    mocks.listFiltered.mockResolvedValueOnce([row('https://a.example/1', [`${site}/ok`])]);
    const out = await run();
    expect(hits).toEqual([]);
    expect(out.items[0].links[0].targetStatus).toBe('unreachable');
  });

  it('refuses another site than the pinned one and an unknown site', async () => {
    vi.stubEnv('SANDI_ADS_SITE_ID', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    await expect(run()).rejects.toThrow('pinned');
    vi.stubEnv('SANDI_ADS_SITE_ID', '');
    mocks.getSite.mockResolvedValueOnce(undefined);
    await expect(run()).rejects.toThrow('Site not found');
    expect(mocks.listFiltered).not.toHaveBeenCalled();
  });

  it.each([[{ limit: 0 }], [{ limit: 1001 }], [{ status: ['bogus'] }]])('rejects invalid input %j', bad => {
    expect(backlinksListTool.inputSchema.safeParse({ siteId: SITE, ...bad }).success).toBe(false);
  });

  it('is registered and non-mutating (S31)', () => {
    registerAllTools();
    expect(toolRegistry.get('backlinks_list')).toBe(backlinksListTool);
    expect(isMutatingTool('backlinks_list')).toBe(false);
  });
});
