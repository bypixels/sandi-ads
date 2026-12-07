import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const mocks = vi.hoisted(() => ({
  nextToVerify: vi.fn(),
  saveVerification: vi.fn(),
  markNotChecked: vi.fn(),
  getSite: vi.fn(),
}));
vi.mock('../../src/dashboard/services/backlinks-store.js', () => ({
  backlinksStore: { nextToVerify: mocks.nextToVerify, saveVerification: mocks.saveVerification, markNotChecked: mocks.markNotChecked },
}));
vi.mock('../../src/dashboard/services/sites-store.js', () => ({
  sitesStore: { get: mocks.getSite },
}));

import { isAllowedByRobots } from '../../src/tools/backlinks/robots.js';
import { backlinksVerifyTool } from '../../src/tools/backlinks/verify.js';
import { registerAllTools, toolRegistry } from '../../src/tools/index.js';
import { isMutatingTool } from '../../src/dashboard/services/mutations.js';

const SITE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('isAllowedByRobots (S24)', () => {
  const robots = [
    'User-agent: *',
    'Disallow: /private',
    'Allow: /private/open',
    '',
    'User-agent: OtherBot',
    'Disallow: /',
  ].join('\n');

  it.each([
    ['/public/page', true],
    ['/private', false],
    ['/private/x', false],
    ['/private/open/y', true],
  ])('generic group: %s -> %s', (path, want) => {
    expect(isAllowedByRobots(robots, path, 'WebsiteOpsMCP')).toBe(want);
  });

  it('prefers the group naming the client token over *', () => {
    const txt = 'User-agent: *\nDisallow: /\n\nUser-agent: WebsiteOpsMCP\nDisallow: /secret\n';
    expect(isAllowedByRobots(txt, '/blog', 'WebsiteOpsMCP')).toBe(true);
    expect(isAllowedByRobots(txt, '/secret/1', 'WebsiteOpsMCP')).toBe(false);
  });

  it('supports * and $ and lets Allow win a tie', () => {
    const txt = 'User-agent: *\nDisallow: /*.pdf$\nDisallow: /tmp/\nAllow: /tmp/\n';
    expect(isAllowedByRobots(txt, '/files/a.pdf', 'X')).toBe(false);
    expect(isAllowedByRobots(txt, '/files/a.pdf?x=1', 'X')).toBe(true);
    expect(isAllowedByRobots(txt, '/tmp/a', 'X')).toBe(true);
  });

  it('matches percent-encoded paths against UTF-8 and lowercase-hex rules (S24, RFC 9309 2.2.2)', () => {
    expect(isAllowedByRobots('User-agent: *\nDisallow: /café\n', '/caf%C3%A9', 'WebsiteOpsMCP')).toBe(false);
    expect(isAllowedByRobots('User-agent: *\nDisallow: /caf%c3%a9\n', '/caf%C3%A9', 'WebsiteOpsMCP')).toBe(false);
    expect(isAllowedByRobots('User-agent: *\nDisallow: /caf%C3%A9\n', '/caf%c3%a9', 'WebsiteOpsMCP')).toBe(false);
  });

  it('matches many-wildcard rules in linear time (S24, hostile robots.txt)', () => {
    const start = performance.now();
    expect(isAllowedByRobots(`User-agent: *\nDisallow: /${'*a'.repeat(12)}b\n`, `/${'a'.repeat(5000)}`, 'WebsiteOpsMCP')).toBe(true);
    expect(performance.now() - start).toBeLessThan(200);
  });

  it('selects the own group by product token, not by substring or an empty agent (S24)', () => {
    expect(isAllowedByRobots('User-agent: *\nDisallow: /\n\nUser-agent: Web\nAllow: /\n', '/x', 'WebsiteOpsMCP')).toBe(false);
    expect(isAllowedByRobots('User-agent: *\nDisallow: /\n\nUser-agent:\nAllow: /\n', '/x', 'WebsiteOpsMCP')).toBe(false);
    expect(isAllowedByRobots('User-agent: *\nDisallow: /\n\nUser-agent: websiteopsmcp/1.0\nAllow: /\n', '/x', 'WebsiteOpsMCP')).toBe(true);
  });

  it('treats an empty Disallow and an empty file as allow-all', () => {
    expect(isAllowedByRobots('User-agent: *\nDisallow:\n', '/x', 'X')).toBe(true);
    expect(isAllowedByRobots('', '/x', 'X')).toBe(true);
  });
});

let server: Server;
let origin: string;
const hits: string[] = [];
let inFlight = 0;
let maxInFlight = 0;
let robotsBody = 'User-agent: *\nDisallow: /private\n';
let robotsStatus = 200;
let robotsRedirect: string | null = null;
let redirectOverride: Record<string, string> = {};

const page = (body: string) => `<html><body>${body}</body></html>`;

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push(req.url ?? '');
    if (req.url === '/robots.txt' && robotsRedirect) {
      res.writeHead(301, { Location: robotsRedirect });
      res.end();
      return;
    }
    if (req.url === '/robots.txt') {
      res.writeHead(robotsStatus, { 'Content-Type': 'text/plain' });
      res.end(robotsBody);
      return;
    }
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    setTimeout(() => {
      inFlight--;
      const html: Record<string, string> = {
        '/live': page('<a href="https://www.client.example/guide#top" rel="nofollow ugc"> Our  guide </a><a href="https://other.example/">x</a><a href="/local">y</a>'),
        '/two': page('<a href="https://client.example/a">A</a><a href="https://client.example/b">B</a>'),
        '/nolink': page('<a href="https://other.example/">nothing for us</a>'),
        '/longtext': page(`<a href="https://client.example/ok" rel="${'r'.repeat(500)}">${'x'.repeat(5000)}</a><a href="https://client.example/${'p'.repeat(3000)}">too long</a>`),
      };
      html['/emoji'] = page(`<a href="https://client.example/e" rel="${'r'.repeat(99)}😀">${'x'.repeat(299)}😀tail</a>`);
      const redirects: Record<string, string> = {
        '/redir-private': '/private/x', '/redir-ok': '/live', '/redir-loop': '/redir-loop',
        '/redir-bad': 'http://[', '/redir-js': 'javascript:alert(1)', '/redir-file': 'file:///etc/passwd',
        '/redir-mailto': 'mailto:a@b.example', '/redir-nohost': 'http://',
      };
      Object.assign(redirects, redirectOverride);
      if (redirects[req.url ?? '']) { res.writeHead(301, { Location: redirects[req.url ?? ''] }); res.end(); return; }
      if (req.url === '/gone') { res.writeHead(404); res.end(); return; }
      if (req.url === '/error') { res.writeHead(500); res.end(); return; }
      if (req.url?.startsWith('/slow/')) { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(page('<a href="https://client.example/">home</a>')); return; }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(html[req.url ?? ''] ?? page(''));
    }, 60);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
beforeEach(() => {
  vi.stubEnv('ALLOW_PRIVATE_URLS', 'true'); // the linking "sites" run on loopback in this test
  mocks.getSite.mockResolvedValue({ id: SITE, name: 'Client', primaryUrl: 'https://client.example/', bindings: {} });
  mocks.saveVerification.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  hits.length = 0;
  maxInFlight = 0;
  robotsBody = 'User-agent: *\nDisallow: /private\n';
  robotsStatus = 200;
  robotsRedirect = null;
  redirectOverride = {};
});

const rows = (...paths: string[]) => paths.map((p, i) => ({ id: `id-${i}`, sourceUrl: `${origin}${p}` }));
const saved = () => Object.fromEntries(mocks.saveVerification.mock.calls.map(([siteId, id, result]) => [id, { siteId, ...result }]));
const run = (input: Record<string, unknown> = {}) =>
  backlinksVerifyTool.handler(backlinksVerifyTool.inputSchema.parse({ siteId: SITE, ...input }) as never);

describe('backlinks_verify hardening (S27)', () => {
  it('stops starting pages at the first store failure and reports what was processed (1)', async () => {
    robotsBody = '';
    mocks.nextToVerify.mockResolvedValueOnce(rows(...Array.from({ length: 12 }, (_, i) => `/slow/${i}`)));
    let calls = 0;
    let succeeded = 0;
    mocks.saveVerification.mockImplementation(async () => {
      calls++;
      if (calls === 2) throw new Error('connection terminated');
      succeeded++;
    });
    const err = await run({ limit: 12 }).catch((e: unknown) => e as Error);
    expect(err.message).toMatch(/stopped after \d+ of 12 pages.*connection terminated/i);
    // The reported count is exactly the pages whose result was saved (in-flight pages included).
    expect(Number(/after (\d+) of/.exec(err.message)?.[1])).toBe(succeeded);
    const pagesAtFailure = hits.filter(h => h.startsWith('/slow/')).length;
    expect(pagesAtFailure).toBeLessThanOrEqual(5);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(hits.filter(h => h.startsWith('/slow/')).length).toBe(pagesAtFailure);
  });

  it('does not check an origin whose robots.txt has more than 1,000 rules for us (2)', async () => {
    robotsBody = 'User-agent: *\n' + Array.from({ length: 1001 }, (_, i) => `Disallow: /x${i}`).join('\n');
    mocks.nextToVerify.mockResolvedValueOnce(rows('/live'));
    expect(await run()).toMatchObject({ checked: 0, robotsSkipped: 1 });
    expect(hits).toEqual(['/robots.txt']);
    expect(mocks.markNotChecked).toHaveBeenCalledWith(SITE, 'id-0', expect.stringContaining('too many rules'));
  });

  it('checks robots.txt on every redirect hop: a disallowed target is not requested (3)', async () => {
    mocks.nextToVerify.mockResolvedValueOnce(rows('/redir-private', '/redir-ok'));
    const out = await run();
    expect(hits).not.toContain('/private/x');
    expect(mocks.markNotChecked).toHaveBeenCalledWith(SITE, 'id-0', expect.stringContaining('redirect'));
    expect(saved()['id-1']).toMatchObject({ status: 'live' });
    expect(out).toMatchObject({ checked: 1, live: 1, robotsSkipped: 1 });
  });

  it('a redirect loop on a page is unreachable after 5 hops (3)', async () => {
    mocks.nextToVerify.mockResolvedValueOnce(rows('/redir-loop'));
    await run();
    expect(hits.filter(h => h === '/redir-loop')).toHaveLength(6);
    expect(saved()['id-0']).toMatchObject({ status: 'unreachable', lastError: expect.stringContaining('redirects') });
  });

  it('an oversized robots.txt means not checked and never erases known links (4)', async () => {
    robotsBody = `User-agent: *\n# ${'x'.repeat(600 * 1024)}\n`;
    mocks.nextToVerify.mockResolvedValueOnce(rows('/live'));
    expect(await run()).toMatchObject({ checked: 0, robotsSkipped: 1 });
    expect(mocks.saveVerification).not.toHaveBeenCalled();
    expect(mocks.markNotChecked).toHaveBeenCalledWith(SITE, 'id-0', expect.stringContaining('could not be read'));
  });

  it('caps anchor and rel lengths and skips overlong targets (5)', async () => {
    mocks.nextToVerify.mockResolvedValueOnce(rows('/longtext'));
    await run();
    const links = saved()['id-0'].links as { target: string; anchor: string; rel?: string }[];
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ target: 'https://client.example/ok' });
    expect(links[0].anchor).toHaveLength(300);
    expect(links[0].rel).toHaveLength(100);
  });

  it.each(['/redir-bad', '/redir-js', '/redir-file', '/redir-mailto', '/redir-nohost'])('a malformed or non-http redirect (%s) makes only that page unreachable (3)', async path => {
    mocks.nextToVerify.mockResolvedValueOnce(rows(path, '/live'));
    const out = await run();
    expect(out).toMatchObject({ checked: 2, unreachable: 1, live: 1, robotsSkipped: 0 });
    expect(saved()['id-0']).toMatchObject({ status: 'unreachable', links: [], lastError: expect.stringMatching(/redirect/i) });
  });

  it('a robots.txt that redirects to a malformed address means not checked (3, 4)', async () => {
    robotsRedirect = 'http://[';
    mocks.nextToVerify.mockResolvedValueOnce(rows('/live'));
    expect(await run()).toMatchObject({ checked: 0, robotsSkipped: 1 });
    expect(hits).not.toContain('/live');
    expect(mocks.markNotChecked).toHaveBeenCalledWith(SITE, 'id-0', 'Not checked: robots.txt could not be read');
  });

  it('truncates by characters, never splitting an emoji (5)', async () => {
    mocks.nextToVerify.mockResolvedValueOnce(rows('/emoji'));
    await run();
    const [link] = saved()['id-0'].links as { anchor: string; rel: string }[];
    expect(link.anchor.isWellFormed()).toBe(true);
    expect(link.rel.isWellFormed()).toBe(true);
    expect([...link.anchor]).toHaveLength(300);
    expect(link.anchor.endsWith('😀')).toBe(true);
    expect([...link.rel]).toHaveLength(100);
    expect(() => JSON.parse(JSON.stringify(saved()['id-0'].links))).not.toThrow();
  });

  it('a linking page that now redirects onto the site itself is lost, not live (R3-001)', async () => {
    const siteOrigin = origin.replace('127.0.0.1', 'localhost');
    mocks.getSite.mockResolvedValueOnce({ id: SITE, name: 'Client', primaryUrl: `${siteOrigin}/`, bindings: {} });
    redirectOverride = { '/expired-domain': `${siteOrigin}/two` };
    mocks.nextToVerify.mockResolvedValueOnce(rows('/expired-domain'));
    const out = await run();
    expect(out).toMatchObject({ checked: 1, live: 0, lost: 1 });
    expect(saved()['id-0']).toMatchObject({ status: 'lost', links: [], lastError: expect.stringContaining('redirects to the site itself') });
    expect(hits).not.toContain('/two');
  });

  it('robots.txt token comes from the generic User-Agent (WebsiteOpsMCP)', async () => {
    robotsBody = 'User-agent: *\nDisallow: /\n\nUser-agent: WebsiteOpsMCP\nAllow: /\n';
    mocks.nextToVerify.mockResolvedValueOnce(rows('/live'));
    expect(await run()).toMatchObject({ checked: 1, live: 1, robotsSkipped: 0 });
  });
});

describe('backlinks_verify (S23-S26)', () => {
  it('records live links to the site with target, anchor and rel; ignores other links', async () => {
    mocks.nextToVerify.mockResolvedValueOnce(rows('/live', '/two'));
    const out = await run();
    const s = saved();
    expect(s['id-0']).toEqual({ siteId: SITE, status: 'live', links: [{ target: 'https://www.client.example/guide', anchor: 'Our guide', rel: 'nofollow ugc' }], lastError: null });
    expect(s['id-1'].links).toEqual([{ target: 'https://client.example/a', anchor: 'A' }, { target: 'https://client.example/b', anchor: 'B' }]);
    expect(out).toEqual({ siteId: SITE, checked: 2, live: 2, lost: 0, unreachable: 0, robotsSkipped: 0 });
  });

  it('marks a page without a link to the site, or a 404, as lost; a 500 as unreachable', async () => {
    mocks.nextToVerify.mockResolvedValueOnce(rows('/nolink', '/gone', '/error'));
    const out = await run();
    const s = saved();
    expect(s['id-0']).toMatchObject({ status: 'lost', links: [], lastError: null });
    expect(s['id-1']).toMatchObject({ status: 'lost', links: [], lastError: 'HTTP 404' });
    expect(s['id-2']).toMatchObject({ status: 'unreachable', links: [], lastError: 'HTTP 500' });
    expect(out).toMatchObject({ checked: 3, live: 0, lost: 2, unreachable: 1 });
  });

  it('respects robots.txt: a disallowed page is not requested and stays unverified (S24)', async () => {
    mocks.nextToVerify.mockResolvedValueOnce(rows('/private/page', '/live'));
    const out = await run();
    expect(hits.filter(h => h.startsWith('/private'))).toEqual([]);
    expect(hits.filter(h => h === '/robots.txt')).toHaveLength(1);
    // A1: the skipped row keeps its previous status and links; only the note and timestamp change.
    expect(mocks.markNotChecked).toHaveBeenCalledWith(SITE, 'id-0', expect.stringContaining('robots.txt disallows'));
    expect(saved()['id-0']).toBeUndefined();
    expect(out).toMatchObject({ checked: 1, live: 1, robotsSkipped: 1 });
  });

  it('a 404 robots.txt allows everything; a 5xx disallows the origin (S24)', async () => {
    robotsStatus = 404;
    mocks.nextToVerify.mockResolvedValueOnce(rows('/private/page'));
    expect(await run()).toMatchObject({ checked: 1, robotsSkipped: 0 });
    hits.length = 0;
    robotsStatus = 503;
    mocks.nextToVerify.mockResolvedValueOnce(rows('/live'));
    expect(await run()).toMatchObject({ checked: 0, robotsSkipped: 1 });
    expect(hits).toEqual(['/robots.txt']);
    expect(mocks.markNotChecked).toHaveBeenLastCalledWith(SITE, 'id-0', expect.stringContaining('robots.txt could not be read'));
  });

  it('treats a 429 robots.txt like a server error: the origin is not visited (S24)', async () => {
    robotsStatus = 429;
    mocks.nextToVerify.mockResolvedValueOnce(rows('/live'));
    expect(await run()).toMatchObject({ checked: 0, robotsSkipped: 1 });
    expect(hits).toEqual(['/robots.txt']);
  });

  it('a linking site that cannot be reached at all is unreachable, not skipped (S24, S25)', async () => {
    mocks.nextToVerify.mockResolvedValueOnce([{ id: 'dead', sourceUrl: 'http://127.0.0.1:1/page' }]);
    const out = await run();
    expect(out).toMatchObject({ checked: 1, unreachable: 1, robotsSkipped: 0 });
    expect(saved()['dead']).toMatchObject({ status: 'unreachable', links: [], lastError: expect.stringContaining('ECONNREFUSED') });
  });

  it('fetches at most 3 pages at a time and passes the limit to the store (S23)', async () => {
    robotsBody = '';
    mocks.nextToVerify.mockResolvedValueOnce(rows(...Array.from({ length: 9 }, (_, i) => `/slow/${i}`)));
    const out = await run({ limit: 9 });
    expect(mocks.nextToVerify).toHaveBeenCalledWith(SITE, 9);
    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(out).toMatchObject({ checked: 9, live: 9 });
  });

  it('defaults the limit to 200 and caps it at 500 (S23)', async () => {
    mocks.nextToVerify.mockResolvedValueOnce([]);
    await run();
    expect(mocks.nextToVerify).toHaveBeenCalledWith(SITE, 200);
    expect(backlinksVerifyTool.inputSchema.safeParse({ siteId: SITE, limit: 501 }).success).toBe(false);
    expect(backlinksVerifyTool.inputSchema.safeParse({ siteId: SITE, limit: 0 }).success).toBe(false);
  });

  it('goes through the SSRF guard: a private linking page is unreachable and never contacted (S25)', async () => {
    vi.stubEnv('ALLOW_PRIVATE_URLS', '');
    mocks.nextToVerify.mockResolvedValueOnce(rows('/live'));
    const out = await run();
    expect(hits).toEqual([]);
    expect(out).toMatchObject({ checked: 1, unreachable: 1, robotsSkipped: 0 });
    expect(saved()['id-0']).toMatchObject({ status: 'unreachable', lastError: expect.stringContaining('Blocked request to private or internal address') });
  });

  it('refuses another site than the pinned one and an unknown site', async () => {
    vi.stubEnv('SANDI_ADS_SITE_ID', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    await expect(run()).rejects.toThrow('pinned');
    vi.stubEnv('SANDI_ADS_SITE_ID', '');
    mocks.getSite.mockResolvedValueOnce(undefined);
    await expect(run()).rejects.toThrow('Site not found');
    expect(mocks.nextToVerify).not.toHaveBeenCalled();
  });

  it('is registered and non-mutating (S26)', () => {
    registerAllTools();
    expect(toolRegistry.get('backlinks_verify')).toBe(backlinksVerifyTool);
    expect(isMutatingTool('backlinks_verify')).toBe(false);
  });
});
