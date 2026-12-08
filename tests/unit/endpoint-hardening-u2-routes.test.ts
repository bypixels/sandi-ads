import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';

const PIN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DRAFT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const m = vi.hoisted(() => ({
  draftGet: vi.fn(), setStatus: vi.fn(), draftUpdate: vi.fn(), draftRemove: vi.fn(), runAgent: vi.fn(),
  convGet: vi.fn(), convRemove: vi.fn(), sitesList: vi.fn(), auditRecent: vi.fn(),
}));
vi.mock('../../src/dashboard/services/drafts-store.js', async o => ({
  ...(await o<object>()),
  draftsRepo: { get: m.draftGet, setStatus: m.setStatus, update: m.draftUpdate, remove: m.draftRemove },
}));
vi.mock('../../src/dashboard/services/agent-runners.js', () => ({ AGENT_RUNNERS: { writer: {} }, runAgent: m.runAgent }));
vi.mock('../../src/dashboard/services/agent-conversations.js', async o => ({
  ...(await o<object>()),
  conversationStore: { get: m.convGet, remove: m.convRemove, list: vi.fn().mockResolvedValue([]) },
}));
vi.mock('../../src/dashboard/services/sites-store.js', async o => ({
  ...(await o<object>()),
  sitesStore: { list: m.sitesList, get: vi.fn() },
}));
vi.mock('../../src/dashboard/services/audit-log.js', async o => ({
  ...(await o<object>()),
  auditLog: { readRecent: m.auditRecent, append: vi.fn() },
}));

import { handleDraftsRoute } from '../../src/dashboard/routes/drafts.js';
import { handleAgentRoute } from '../../src/dashboard/routes/agent.js';
import { handleSitesRoute } from '../../src/dashboard/routes/sites.js';
import { handleApiRoute } from '../../src/dashboard/routes/api.js';

function call(handler: (req: IncomingMessage, res: ServerResponse, path: string) => Promise<boolean>, method: string, url: string, body?: unknown) {
  const out: { status?: number; json?: unknown } = {};
  const res = {
    setHeader: vi.fn(), write: vi.fn(),
    writeHead: vi.fn((code: number) => { out.status = code; }),
    end: vi.fn((text?: string) => { try { out.json = text ? JSON.parse(text) : undefined; } catch { /* SSE */ } }),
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
});
afterEach(() => vi.unstubAllEnvs());

describe('records of another site are invisible while pinned (S5)', () => {
  it.each([
    ['GET', `/api/drafts/${DRAFT}`],
    ['PUT', `/api/drafts/${DRAFT}`],
    ['DELETE', `/api/drafts/${DRAFT}`],
    ['POST', `/api/drafts/${DRAFT}/approve`],
  ])('%s %s of another site answers 404 and changes nothing', async (method, url) => {
    m.draftGet.mockResolvedValue({ id: DRAFT, siteId: OTHER, status: 'pending_review' });
    const out = await call(handleDraftsRoute, method, url, method === 'PUT' ? { title: 'x' } : undefined);
    expect(out.status).toBe(404);
    expect(m.setStatus).not.toHaveBeenCalled();
    expect(m.draftUpdate).not.toHaveBeenCalled();
    expect(m.draftRemove).not.toHaveBeenCalled();
  });

  it('still approves a draft of the pinned site', async () => {
    m.draftGet.mockResolvedValue({ id: DRAFT, siteId: PIN, status: 'pending_review' });
    m.setStatus.mockResolvedValue({ id: DRAFT, status: 'approved' });
    await call(handleDraftsRoute, 'POST', `/api/drafts/${DRAFT}/approve`);
    expect(m.setStatus).toHaveBeenCalledTimes(1);
  });

  it.each([['GET'], ['DELETE']])('%s a conversation of another site answers 404', async method => {
    m.convGet.mockResolvedValue({ id: 'c1', siteId: OTHER, messages: [] });
    const out = await call(handleAgentRoute, method, '/api/agent/conversations/c1');
    expect(out.status).toBe(404);
    expect(m.convRemove).not.toHaveBeenCalled();
  });

  it('lists only the pinned site', async () => {
    m.sitesList.mockResolvedValue([{ id: PIN, name: 'A' }, { id: OTHER, name: 'B' }]);
    const out = await call(handleSitesRoute, 'GET', '/api/sites');
    expect((out.json as { sites: { id: string }[] }).sites.map(s => s.id)).toEqual([PIN]);
  });

  it('shows only the pinned site in the audit log', async () => {
    m.auditRecent.mockResolvedValue([{ siteId: PIN, tool: 'a' }, { siteId: OTHER, tool: 'b' }, { tool: 'c' }]);
    const out = await call(handleApiRoute, 'GET', '/api/audit');
    expect((out.json as { entries: { tool: string }[] }).entries.map(e => e.tool)).toEqual(['a']);
  });
});

describe('site ids in request bodies (S5)', () => {
  it('refuses running a draft agent for another site', async () => {
    const out = await call(handleDraftsRoute, 'POST', '/api/drafts/agents/writer/run', { siteId: OTHER });
    expect(out.status).toBe(403);
    expect(m.runAgent).not.toHaveBeenCalled();
  });

  it('runs a draft agent for the pinned site when the body omits it', async () => {
    m.runAgent.mockResolvedValue({ ok: true });
    await call(handleDraftsRoute, 'POST', '/api/drafts/agents/writer/run', {});
    expect(m.runAgent).toHaveBeenCalledWith('writer', PIN, expect.anything());
  });

  it('refuses an agent chat for another site', async () => {
    const out = await call(handleAgentRoute, 'POST', '/api/agent/chat', { siteId: OTHER, message: 'hola' });
    expect(out.status).toBe(403);
  });

  it('refuses continuing a conversation that belongs to another site', async () => {
    m.convGet.mockResolvedValue({ id: 'c1', siteId: OTHER, messages: [] });
    const out = await call(handleAgentRoute, 'POST', '/api/agent/chat', { conversationId: 'c1', message: 'hola' });
    expect(out.status).toBe(403);
  });
});
