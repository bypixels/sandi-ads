import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const runReport = vi.hoisted(() => vi.fn());
vi.mock('../../src/tools/google/analytics/clients.js', () => ({
  getAnalyticsDataClient: () => ({ properties: { runReport } }),
}));

import { backlinksBrokenFromGa4Tool } from '../../src/tools/backlinks/broken-from-ga4.js';
import { registerAllTools, toolRegistry } from '../../src/tools/index.js';
import { isMutatingTool } from '../../src/dashboard/services/mutations.js';
import { zodToJsonSchema } from '../../src/utils/schema.js';

type Row = [string, string, string, number];
const report = (rows: Row[]) => ({
  data: {
    rows: rows.map(([path, title, referrer, views]) => ({
      dimensionValues: [{ value: path }, { value: title }, { value: referrer }],
      metricValues: [{ value: String(views) }],
    })),
  },
});
const pagesReport = (pages: string[]) => ({
  data: {
    rows: pages.map(path => ({
      dimensionValues: [{ value: path }, { value: 'Live page' }],
      metricValues: [{ value: '10' }],
    })),
  },
});

let server: Server;
let siteUrl: string;
const requested: string[] = [];
let inFlight = 0;
let maxInFlight = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    requested.push(req.url ?? '');
    const redirect = req.url?.match(/^\/found-(30[1278])$/);
    if (redirect) {
      res.writeHead(Number(redirect[1]), { Location: `/target-${redirect[1]}` });
    } else if (req.url === '/redirect-no-location') {
      res.writeHead(301);
    } else if (req.url === '/endless') {
      // Headers plus a first chunk, then the body never ends.
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.write('<html>'.padEnd(64 * 1024, ' '));
      return;
    } else if (req.url?.startsWith('/slow/')) {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      setTimeout(() => {
        inFlight--;
        res.writeHead(404);
        res.end();
      }, 150);
      return;
    } else if (req.url === '/moved-guide') {
      res.writeHead(301, { Location: '/new-guide' });
    } else if (req.url === '/gone-guide') {
      res.writeHead(410);
    } else if (req.url === '/back-again') {
      res.writeHead(200);
    } else if (req.url === '/weird') {
      res.writeHead(500);
    } else {
      res.writeHead(404);
    }
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  siteUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(resolve => {
  server.closeAllConnections();
  server.close(() => resolve());
}));
beforeEach(() => {
  // The test site runs on loopback; allow it explicitly (the guard itself is covered in ssrf-guard tests).
  vi.stubEnv('ALLOW_PRIVATE_URLS', 'true');
});
afterEach(() => {
  vi.unstubAllEnvs();
  runReport.mockReset();
  requested.length = 0;
  maxInFlight = 0;
});

const run = (input: Record<string, unknown>) =>
  backlinksBrokenFromGa4Tool.handler(backlinksBrokenFromGa4Tool.inputSchema.parse({ propertyId: '123', siteUrl, ...input }) as never);

describe('backlinks_broken_from_ga4', () => {
  it('queries GA4 for 404 titles over the requested window (S10)', async () => {
    runReport.mockResolvedValueOnce(report([])).mockResolvedValueOnce(pagesReport([]));
    await run({ days: 30, notFoundTitlePattern: 'oops' });
    const body = runReport.mock.calls[0][0].requestBody;
    expect(runReport.mock.calls[0][0].property).toBe('properties/123');
    expect(body.dateRanges).toEqual([{ startDate: '30daysAgo', endDate: 'today' }]);
    expect(body.dimensions.map((d: { name: string }) => d.name)).toEqual(['pagePath', 'pageTitle', 'pageReferrer']);
    expect(body.metrics.map((m: { name: string }) => m.name)).toEqual(['screenPageViews']);
    expect(body.dimensionFilter.filter.fieldName).toBe('pageTitle');
    expect(body.dimensionFilter.filter.stringFilter).toEqual({ matchType: 'PARTIAL_REGEXP', value: 'oops', caseSensitive: false });
    expect(body.orderBys).toEqual([{ metric: { metricName: 'screenPageViews' }, desc: true }]);
  });

  it('groups external referrers per path, drops empty and own-site referrers, sorts and limits (S10)', async () => {
    runReport.mockResolvedValueOnce(report([
      ['/old-guide', '404 Not Found', 'https://blog.example/post', 7],
      ['/old-guide', '404 Not Found', 'https://news.example/a', 3],
      ['/old-guide', '404 Not Found', `${siteUrl}/home`, 50],
      ['/old-guide', '404 Not Found', '', 40],
      ['/other-page', '404 Not Found', 'https://forum.example/t/1', 2],
      ['/top-page', '404 Not Found', 'https://big.example/', 20],
    ])).mockResolvedValueOnce(pagesReport([]));
    const out = await run({ limit: 2 });
    expect(out.items.map(i => i.path)).toEqual(['/top-page', '/old-guide']);
    const old = out.items[1];
    expect(old.totalViews).toBe(10);
    expect(old.referrers).toEqual([
      { url: 'https://blog.example/post', views: 7 },
      { url: 'https://news.example/a', views: 3 },
    ]);
  });

  it('treats www and bare host as the same site (S10)', async () => {
    const localSite = siteUrl.replace('127.0.0.1', 'localhost');
    runReport.mockResolvedValueOnce(report([
      ['/old-guide', '404', 'http://www.localhost/x', 5],
      ['/old-guide', '404', 'https://partner.example/y', 1],
    ])).mockResolvedValueOnce(pagesReport([]));
    const out = await backlinksBrokenFromGa4Tool.handler(backlinksBrokenFromGa4Tool.inputSchema.parse({
      propertyId: '123', siteUrl: localSite,
    }) as never);
    expect(out.items[0].referrers).toEqual([{ url: 'https://partner.example/y', views: 1 }]);
  });

  it('classifies each path once without following redirects, and never requests referrer sites (S11)', async () => {
    runReport.mockResolvedValueOnce(report([
      ['/old-guide', '404', 'https://a.example/', 6],
      ['/gone-guide', '404', 'https://b.example/', 5],
      ['/moved-guide', '404', 'https://c.example/', 4],
      ['/back-again', '404', 'https://d.example/', 3],
      ['/weird', '404', 'https://e.example/', 2],
    ])).mockResolvedValueOnce(pagesReport([]));
    const out = await run({});
    const byPath = Object.fromEntries(out.items.map(i => [i.path, i]));
    expect(byPath['/old-guide'].status).toBe('broken');
    expect(byPath['/gone-guide'].status).toBe('broken');
    expect(byPath['/moved-guide']).toMatchObject({ status: 'redirected', location: '/new-guide' });
    expect(byPath['/back-again'].status).toBe('live');
    expect(byPath['/weird'].status).toBe('unknown');
    expect(out.summary).toEqual({ broken: 2, redirected: 1, live: 1, unknown: 1, unreachable: 0 });
    expect([...requested].sort()).toEqual(['/back-again', '/gone-guide', '/moved-guide', '/old-guide', '/weird']);
  });

  it('reports a blocked private site as unreachable with the guard message (S8, S11)', async () => {
    vi.stubEnv('ALLOW_PRIVATE_URLS', '');
    runReport.mockResolvedValueOnce(report([['/old-guide', '404', 'https://a.example/', 1]])).mockResolvedValueOnce(pagesReport([]));
    const out = await run({});
    expect(out.items[0].status).toBe('unreachable');
    expect(out.items[0].error).toContain('Blocked request to private or internal address');
    expect(out.summary.unreachable).toBe(1);
    expect(requested).toEqual([]);
  });

  it.each([
    ['protocol-relative', (p: number) => `//127.0.0.1:${p}/x`],
    ['absolute', (p: number) => `http://127.0.0.1:${p}/y`],
    ['backslash', (p: number) => `/\\127.0.0.1:${p}/z`],
  ])('never requests a host other than siteUrl for a %s GA4 path (S11)', async (_kind, makePath) => {
    const evilHits: string[] = [];
    const evil = createServer((req, res) => { evilHits.push(req.url ?? ''); res.writeHead(200); res.end(); });
    await new Promise<void>(resolve => evil.listen(0, '127.0.0.1', resolve));
    try {
      const path = makePath((evil.address() as AddressInfo).port);
      runReport.mockResolvedValueOnce(report([[path, '404', 'https://ref.example/', 3]])).mockResolvedValueOnce(pagesReport([]));
      const out = await run({});
      expect(out.items[0]).toMatchObject({ path, status: 'unreachable' });
      expect(out.items[0].error).toContain('outside siteUrl');
      expect(evilHits).toEqual([]);
      expect(requested).toEqual([]);
    } finally {
      await new Promise(resolve => evil.close(resolve));
    }
  });

  it('never suggests a homepage alias such as /index.html (S4, S12)', async () => {
    runReport.mockResolvedValueOnce(report([['/index.php', '404', 'https://a.example/', 5]]))
      .mockResolvedValueOnce(pagesReport(['/index.html', '/default.aspx', '/home']));
    expect((await run({})).items[0].suggestedRedirect).toBeNull();
  });

  it('keeps a suggestion at exactly 0.3 and drops one below (S12)', async () => {
    runReport.mockResolvedValueOnce(report([['/a/b/c/d/e', '404', 'https://r.example/', 5]]))
      .mockResolvedValueOnce(pagesReport(['/', '/a/b/c/f/g/h/i/j']));
    expect((await run({})).items[0].suggestedRedirect).toEqual({ path: '/a/b/c/f/g/h/i/j', score: 0.3 });
    runReport.mockResolvedValueOnce(report([['/a/b/c/d/e', '404', 'https://r.example/', 5]]))
      .mockResolvedValueOnce(pagesReport(['/a/b/c/m/n/o/p/q/r']));
    expect((await run({})).items[0].suggestedRedirect).toBeNull();
  });

  it('suggests the closest live page, never the homepage or another broken path (S4, S12)', async () => {
    runReport.mockResolvedValueOnce(report([
      ['/blog/seo-audit-guide-2023', '404', 'https://a.example/', 5],
      ['/blog/seo-audit-checklist', '404', 'https://b.example/', 4],
      ['/random-xyz', '404', 'https://c.example/', 3],
    ])).mockResolvedValueOnce(pagesReport(['/', '/blog/seo-audit-guide', '/pricing', '/blog/seo-audit-checklist']));
    const out = await run({});
    const byPath = Object.fromEntries(out.items.map(i => [i.path, i]));
    expect(byPath['/blog/seo-audit-guide-2023'].suggestedRedirect).toEqual({ path: '/blog/seo-audit-guide', score: 0.8 });
    expect(byPath['/blog/seo-audit-checklist'].suggestedRedirect?.path).toBe('/blog/seo-audit-guide');
    expect(byPath['/random-xyz'].suggestedRedirect).toBeNull();
  });

  it('asks the second report for live pages over the same window, excluding not-found titles (S12)', async () => {
    runReport.mockResolvedValueOnce(report([])).mockResolvedValueOnce(pagesReport([]));
    await run({ days: 45, notFoundTitlePattern: 'oops' });
    const body = runReport.mock.calls[1][0].requestBody;
    expect(body.dateRanges).toEqual([{ startDate: '45daysAgo', endDate: 'today' }]);
    expect(body.dimensions.map((d: { name: string }) => d.name)).toEqual(['pagePath', 'pageTitle']);
    expect(body.dimensionFilter.notExpression.filter.stringFilter).toEqual({ matchType: 'PARTIAL_REGEXP', value: 'oops', caseSensitive: false });
    expect(body.orderBys).toEqual([{ metric: { metricName: 'screenPageViews' }, desc: true }]);
  });

  it.each([
    [{ siteUrl: 'not a url' }],
    [{ siteUrl: 'ftp://example.com' }],
    [{ days: 0 }],
    [{ days: 366 }],
    [{ limit: 201 }],
    [{ propertyId: '' }],
    [{ notFoundTitlePattern: '' }],
    [{ limit: 0 }],
    [{ days: 1.5 }],
  ])('rejects invalid input %j (S9)', bad => {
    const parsed = backlinksBrokenFromGa4Tool.inputSchema.safeParse({ propertyId: '123', siteUrl: 'https://example.com', ...bad });
    expect(parsed.success).toBe(false);
  });

  it('defaults days 90, limit 50 and the not-found pattern (S9)', () => {
    const parsed = backlinksBrokenFromGa4Tool.inputSchema.parse({ propertyId: '123', siteUrl: 'https://example.com' }) as Record<string, unknown>;
    expect(parsed).toMatchObject({ days: 90, limit: 50, notFoundTitlePattern: '404|not found|no encontrad' });
  });

  it('rejects an invalid regex pattern before any GA4 call (S9)', async () => {
    await expect(run({ notFoundTitlePattern: '(' })).rejects.toThrow('notFoundTitlePattern must be a valid regular expression');
    expect(runReport).not.toHaveBeenCalled();
    expect(requested).toEqual([]);
  });

  it('exposes typed fields and defaults in the MCP input schema (S9)', () => {
    const json = zodToJsonSchema(backlinksBrokenFromGa4Tool.inputSchema) as { properties: Record<string, Record<string, unknown>> };
    expect(json.properties.siteUrl.type).toBe('string');
    expect(json.properties.notFoundTitlePattern).toMatchObject({ type: 'string', default: '404|not found|no encontrad' });
    expect(json.properties.days).toMatchObject({ type: 'integer', default: 90 });
  });

  it.each(['302', '307', '308'])('maps %s to redirected with its location (S11)', async code => {
    runReport.mockResolvedValueOnce(report([[`/found-${code}`, '404', 'https://a.example/', 1]])).mockResolvedValueOnce(pagesReport([]));
    expect((await run({})).items[0]).toMatchObject({ status: 'redirected', location: `/target-${code}` });
  });

  it('omits location for a redirect without a Location header (S11)', async () => {
    runReport.mockResolvedValueOnce(report([['/redirect-no-location', '404', 'https://a.example/', 1]])).mockResolvedValueOnce(pagesReport([]));
    const item = (await run({})).items[0];
    expect(item.status).toBe('redirected');
    expect(item).not.toHaveProperty('location');
  });

  it('propagates a GA4 failure as a tool error without checking any path (S10)', async () => {
    runReport.mockRejectedValueOnce(new Error('GA4 quota exceeded'));
    await expect(run({})).rejects.toThrow('GA4 quota exceeded');
    expect(requested).toEqual([]);
  });

  it('reads only headers, so an endless body does not stall the check (S14)', async () => {
    runReport.mockResolvedValueOnce(report([['/endless', '404', 'https://a.example/', 1]])).mockResolvedValueOnce(pagesReport([]));
    expect((await run({})).items[0].status).toBe('live');
  }, 3000);

  it('checks at most 5 paths at a time and keeps the ranked order (S15)', async () => {
    const rows: Row[] = Array.from({ length: 10 }, (_, i) => [`/slow/${i}`, '404', 'https://a.example/', 100 - i]);
    runReport.mockResolvedValueOnce(report(rows)).mockResolvedValueOnce(pagesReport([]));
    const out = await run({});
    // Bounded (never above 5) and parallel (more than 1), without depending on exact timing.
    expect(maxInFlight).toBeLessThanOrEqual(5);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(out.items.map(i => i.path)).toEqual(rows.map(r => r[0]));
    expect(out.summary.broken).toBe(10);
  });

  it.each(['(?=404)', '(?!x)404', '(?<=a)404', '(?<!a)404', '(a)\\1', '(?<n>a)\\k<n>', '[(?=](?=x)', '[a]\\1'])(
    'rejects RE2-unsupported pattern %s before any GA4 call (S16)', async pattern => {
      await expect(run({ notFoundTitlePattern: pattern })).rejects.toThrow('notFoundTitlePattern must be a valid regular expression');
      expect(runReport).not.toHaveBeenCalled();
    });

  // `(?i:404)` needs inline modifier groups, available on the Node >= 24 that package.json requires.
  it.each(['\\d+', '\\(404\\)', '[?!]', 'a|b', '(?:404)', '(?i:404)', '\\(?=', '\\\\1', '[(?=]', '[^(?!]404', '[\\](?=]'])(
    'accepts RE2-valid pattern %s, including escaped look-alikes (S16)', async pattern => {
      runReport.mockResolvedValueOnce(report([])).mockResolvedValueOnce(pagesReport([]));
      await expect(run({ notFoundTitlePattern: pattern })).resolves.toMatchObject({ items: [] });
    });

  it('keeps the ranked order when checks mix outside-origin and slow paths (S11, S15)', async () => {
    const rows: Row[] = [['/slow/a', '404', 'https://a.example/', 9], ['//evil.example/x', '404', 'https://a.example/', 8], ['/slow/b', '404', 'https://a.example/', 7]];
    runReport.mockResolvedValueOnce(report(rows)).mockResolvedValueOnce(pagesReport([]));
    expect((await run({})).items.map(i => [i.path, i.status]))
      .toEqual([['/slow/a', 'broken'], ['//evil.example/x', 'unreachable'], ['/slow/b', 'broken']]);
  });

  it('still accepts ordinary GA4 patterns such as escapes and groups (S16)', async () => {
    runReport.mockResolvedValueOnce(report([])).mockResolvedValueOnce(pagesReport([]));
    await expect(run({ notFoundTitlePattern: '(404|not found)\\s*-\\s*Site' })).resolves.toMatchObject({ items: [] });
  });

  it('is registered and read-only (S13)', () => {
    registerAllTools();
    expect(toolRegistry.get('backlinks_broken_from_ga4')).toBe(backlinksBrokenFromGa4Tool);
    expect(isMutatingTool('backlinks_broken_from_ga4')).toBe(false);
  });
});
