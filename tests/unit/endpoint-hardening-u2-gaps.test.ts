import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';

const PIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DRAFT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const m = vi.hoisted(() => ({
  routes: { settings: vi.fn(), sites: vi.fn(), api: vi.fn(), agent: vi.fn(), oauth: vi.fn(), drafts: vi.fn(), posts: vi.fn(), cc: vi.fn(), signals: vi.fn() },
  sig: { listOpen: vi.fn(), listRecent: vi.fn(), openSummary: vi.fn(), acknowledge: vi.fn(), getById: vi.fn() },
  draftGet: vi.fn(), runAgent: vi.fn(), convGet: vi.fn(), convRemove: vi.fn(),
}));
vi.mock('../../src/dashboard/services/gsc-signals.js', async o => ({ ...(await o<object>()), signalsRepo: m.sig }));
vi.mock('../../src/dashboard/services/drafts-store.js', async o => ({ ...(await o<object>()), draftsRepo: { get: m.draftGet } }));
vi.mock('../../src/dashboard/services/agent-runners.js', () => ({ AGENT_RUNNERS: { writer: {} }, runAgent: m.runAgent }));
vi.mock('../../src/dashboard/services/agent-conversations.js', async o => ({
  ...(await o<object>()),
  conversationStore: { get: m.convGet, remove: m.convRemove, list: vi.fn().mockResolvedValue([]) },
}));

import { handleCommandCenterRoute } from '../../src/dashboard/routes/command-center.js';
import { handleSignalsRoute } from '../../src/dashboard/routes/signals.js';
import { handleDraftsRoute } from '../../src/dashboard/routes/drafts.js';
import { handleAgentRoute } from '../../src/dashboard/routes/agent.js';

function call(handler: (req: IncomingMessage, res: ServerResponse, path: string) => Promise<boolean>, method: string, url: string, body?: unknown) {
  const out: { status?: number; json?: any } = {};
  const res = {
    setHeader: vi.fn(), write: vi.fn(),
    writeHead: vi.fn((code: number) => { out.status = code; }),
    end: vi.fn((text?: string) => { try { out.json = text ? JSON.parse(text) : undefined; } catch { /* stream */ } }),
  } as unknown as ServerResponse;
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const req = {
    method, url, headers: { host: 'localhost:3737', authorization: 'Bearer admin-secret', 'content-type': 'application/json' },
    on(event: string, cb: (arg?: unknown) => void) {
      if (event === 'data') chunks.forEach(c => cb(c));
      if (event === 'end') cb();
      return this;
    },
  } as unknown as IncomingMessage;
  return handler(req, res, url.split('?')[0]).then(() => out);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('DASHBOARD_API_KEY', 'admin-secret');
  vi.stubEnv('DASHBOARD_AUTH_REQUIRED', 'true');
  vi.stubEnv('SANDI_ADS_SITE_ID', PIN);
  m.sig.listOpen.mockResolvedValue([]);
  m.sig.openSummary.mockResolvedValue({ total: 2, bySeverity: { critical: 1, warning: 1, info: 0 } });
});
afterEach(() => vi.unstubAllEnvs());

describe('gate: non-canonical uuid forms of another site (S5)', () => {
  vi.mock('../../src/dashboard/routes/settings.js', () => ({ handleSettingsRoute: m.routes.settings }));
  vi.mock('../../src/dashboard/routes/sites.js', () => ({ handleSitesRoute: m.routes.sites }));

  async function send(method: string, url: string) {
    const { createDashboardServer } = await import('../../src/dashboard/http-server.js');
    const out: { status?: number } = {};
    const res = { setHeader: vi.fn(), writeHead: vi.fn((c: number) => { out.status = c; }), end: vi.fn() } as unknown as ServerResponse;
    const req = { method, url, headers: { host: 'localhost:3737', authorization: 'Bearer admin-secret', 'content-type': 'application/json' }, on: vi.fn() } as unknown as IncomingMessage;
    await (createDashboardServer().listeners('request')[0] as (q: IncomingMessage, r: ServerResponse) => Promise<void>)(req, res);
    return out;
  }
  const HEX = OTHER.replace(/-/g, '');
  it.each([
    ['GET', `/api/sites/${HEX}`], ['PUT', `/api/sites/${HEX}`], ['DELETE', `/api/sites/${HEX}`],
    ['GET', `/api/sites/${HEX.toUpperCase()}`], ['GET', `/api/cc/site/${HEX}`], ['PUT', `/api/cc/site/${HEX}/profile`],
  ])('refuses %s %s', async (method, url) => {
    expect((await send(method, url)).status).toBe(403);
    expect(m.routes.sites).not.toHaveBeenCalled();
  });

  it('still lets the pinned site through without hyphens', async () => {
    await send('GET', `/api/sites/${PIN.replace(/-/g, '')}`);
    expect(m.routes.sites).toHaveBeenCalledTimes(1);
  });
});

describe('route gaps (S5)', () => {
  it.each(['/api/cc/agents', '/api/cc/agents/seo'])('scopes %s to the pinned site', async url => {
    await call(handleCommandCenterRoute, 'GET', url);
    expect(m.sig.listOpen).toHaveBeenCalledWith(PIN);
  });

  it('open=false lists only the pinned site and summarises only it', async () => {
    m.sig.listRecent.mockResolvedValue([{ id: 1, siteId: OTHER, severity: 'critical' }, { id: 2, siteId: PIN, severity: 'warning' }]);
    m.sig.listOpen.mockResolvedValue([{ id: 2, siteId: PIN, severity: 'warning' }]);
    const out = await call(handleSignalsRoute, 'GET', `/api/signals?open=false&siteId=${PIN}`);
    expect(out.json.signals.map((s: { siteId: string }) => s.siteId)).toEqual([PIN]);
    expect(out.json.summary).toEqual({ total: 1, bySeverity: { critical: 0, warning: 1, info: 0 } });
  });

  it('unpinned /api/signals keeps the global summary and the unfiltered history (regression)', async () => {
    vi.stubEnv('SANDI_ADS_SITE_ID', '');
    vi.stubEnv('WEBSITE_OPS_SITE_ID', '');
    m.sig.listRecent.mockResolvedValue([{ id: 1, siteId: PIN }, { id: 2, siteId: OTHER }]);
    const out = await call(handleSignalsRoute, 'GET', `/api/signals?open=false&siteId=${OTHER}`);
    expect(out.json.signals).toHaveLength(2);
    expect(out.json.summary.total).toBe(2);
  });

  it('pinned open=false accepts the pin in uppercase', async () => {
    m.sig.listRecent.mockResolvedValue([{ id: 1, siteId: PIN, severity: 'info' }, { id: 2, siteId: OTHER, severity: 'info' }]);
    const out = await call(handleSignalsRoute, 'GET', `/api/signals?open=false&siteId=${PIN.toUpperCase()}`);
    expect(out.json.signals.map((s: { id: number }) => s.id)).toEqual([1]);
  });

  it('rejects a non-string articleDraftId with 400', async () => {
    const out = await call(handleDraftsRoute, 'POST', '/api/drafts/agents/writer/run', { articleDraftId: [DRAFT] });
    expect(out.status).toBe(400);
    expect(m.runAgent).not.toHaveBeenCalled();
  });

  it('acknowledging another site\'s signal answers 404 and writes nothing', async () => {
    m.sig.getById.mockResolvedValue({ id: 5, siteId: OTHER });
    const out = await call(handleSignalsRoute, 'POST', '/api/signals/5/ack');
    expect(out.status).toBe(404);
    expect(m.sig.acknowledge).not.toHaveBeenCalled();
  });

  it('refuses an articleDraftId of another site without running the agent', async () => {
    m.draftGet.mockResolvedValue({ id: DRAFT, siteId: OTHER, draftType: 'article' });
    const out = await call(handleDraftsRoute, 'POST', '/api/drafts/agents/writer/run', { articleDraftId: DRAFT });
    expect(out.status).toBe(404);
    expect(m.runAgent).not.toHaveBeenCalled();
  });

  it.each([[[OTHER]], [{}], [' '], [42]])('rejects a siteId of %j with 400 (drafts run, signals run, agent chat)', async value => {
    expect((await call(handleDraftsRoute, 'POST', '/api/drafts/agents/writer/run', { siteId: value })).status).toBe(400);
    expect((await call(handleSignalsRoute, 'POST', '/api/signals/run', { siteId: value })).status).toBe(400);
    expect((await call(handleAgentRoute, 'POST', '/api/agent/chat', { siteId: value, message: 'hola' })).status).toBe(400);
    expect(m.runAgent).not.toHaveBeenCalled();
  });

  it.each([['GET'], ['DELETE']])('%s a conversation without a site answers 404 while pinned', async method => {
    m.convGet.mockResolvedValue({ id: 'c1', siteId: null, messages: [] });
    expect((await call(handleAgentRoute, method, '/api/agent/conversations/c1')).status).toBe(404);
    expect(m.convRemove).not.toHaveBeenCalled();
  });
});
