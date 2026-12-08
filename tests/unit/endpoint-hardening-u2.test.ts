import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';

const mocks = vi.hoisted(() => ({
  settings: vi.fn(), sites: vi.fn(), api: vi.fn(), agent: vi.fn(), oauth: vi.fn(), drafts: vi.fn(), posts: vi.fn(), cc: vi.fn(), signals: vi.fn(),
}));
vi.mock('../../src/dashboard/routes/settings.js', () => ({ handleSettingsRoute: mocks.settings }));
vi.mock('../../src/dashboard/routes/sites.js', () => ({ handleSitesRoute: mocks.sites }));
vi.mock('../../src/dashboard/routes/api.js', () => ({ handleApiRoute: mocks.api }));
vi.mock('../../src/dashboard/routes/agent.js', () => ({ handleAgentRoute: mocks.agent }));
vi.mock('../../src/dashboard/routes/oauth.js', () => ({ handleOAuthRoute: mocks.oauth }));
vi.mock('../../src/dashboard/routes/drafts.js', () => ({ handleDraftsRoute: mocks.drafts }));
vi.mock('../../src/dashboard/routes/posts.js', () => ({ handlePostsRoute: mocks.posts }));
vi.mock('../../src/dashboard/routes/command-center.js', () => ({ handleCommandCenterRoute: mocks.cc }));
vi.mock('../../src/dashboard/routes/signals.js', () => ({ handleSignalsRoute: mocks.signals }));

import { createDashboardServer } from '../../src/dashboard/http-server.js';

const PIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

async function send(method: string, url: string, headers: Record<string, string> = {}) {
  const out: { status?: number; req?: IncomingMessage } = {};
  const res = {
    setHeader: vi.fn(),
    writeHead: vi.fn((code: number) => { out.status = code; }),
    end: vi.fn(),
  } as unknown as ServerResponse;
  const req = {
    method, url,
    headers: { host: 'localhost:3737', authorization: 'Bearer admin-secret', 'content-type': 'application/json', ...headers },
  } as unknown as IncomingMessage;
  out.req = req;
  const server = createDashboardServer();
  await (server.listeners('request')[0] as (req: IncomingMessage, res: ServerResponse) => Promise<void>)(req, res);
  return out;
}
const anyRoute = () => Object.values(mocks).some(fn => fn.mock.calls.length > 0);

beforeEach(() => {
  vi.clearAllMocks();
  for (const fn of Object.values(mocks)) fn.mockResolvedValue(true);
  vi.stubEnv('DASHBOARD_API_KEY', 'admin-secret');
  vi.stubEnv('DASHBOARD_AUTH_REQUIRED', 'true');
  vi.stubEnv('SANDI_ADS_SITE_ID', PIN);
});
afterEach(() => vi.unstubAllEnvs());

describe('central site-pin gate for admin requests (S5)', () => {
  it.each([
    ['GET', `/api/sites/${OTHER}`, {}],
    ['PUT', `/api/sites/${OTHER}`, {}],
    ['GET', `/api/cc/site/${OTHER}`, {}],
    ['POST', `/api/cc/site/${OTHER}/refresh`, {}],
    ['GET', `/api/drafts?siteId=${OTHER}`, {}],
    ['GET', `/api/signals?siteId=${OTHER}`, {}],
    ['GET', `/api/agent/conversations?siteId=${OTHER}`, {}],
    ['POST', '/api/tool/gsc_top_queries', { 'x-site-id': OTHER }],
  ])('refuses %s %s for another site before any route runs', async (method, url, headers) => {
    const out = await send(method, url, headers as Record<string, string>);
    expect(out.status).toBe(403);
    expect(anyRoute()).toBe(false);
  });

  it.each([['/api/sites'], ['/api/sites/bulk-import']])('refuses creating sites with POST %s while pinned', async url => {
    expect((await send('POST', url)).status).toBe(403);
    expect(anyRoute()).toBe(false);
  });

  it('lets the pinned site through, case-insensitively', async () => {
    await send('GET', `/api/sites/${PIN.toUpperCase()}`);
    expect(mocks.sites).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['/api/drafts', mocks.drafts], ['/api/drafts/summary', mocks.drafts], ['/api/signals', mocks.signals],
    ['/api/agent/conversations', mocks.agent], ['/api/agent/conversations?siteId=__none__', mocks.agent],
  ])('scopes the list %s to the pinned site', async (url, handler) => {
    const out = await send('GET', url);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(new URL(out.req!.url!, 'http://x').searchParams.get('siteId')).toBe(PIN);
  });

  it('changes nothing when no site is pinned', async () => {
    vi.stubEnv('SANDI_ADS_SITE_ID', '');
    const out = await send('GET', `/api/sites/${OTHER}`);
    expect(out.status).toBeUndefined();
    expect(mocks.sites).toHaveBeenCalledTimes(1);
    const list = await send('GET', '/api/drafts');
    expect(list.req!.url).toBe('/api/drafts');
  });
});
