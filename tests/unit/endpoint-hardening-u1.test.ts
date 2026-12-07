import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';

const mocks = vi.hoisted(() => ({
  settings: vi.fn(), sites: vi.fn(), api: vi.fn(), agent: vi.fn(), oauth: vi.fn(), drafts: vi.fn(), posts: vi.fn(),
}));
vi.mock('../../src/dashboard/routes/settings.js', () => ({ handleSettingsRoute: mocks.settings }));
vi.mock('../../src/dashboard/routes/sites.js', () => ({ handleSitesRoute: mocks.sites }));
vi.mock('../../src/dashboard/routes/api.js', () => ({ handleApiRoute: mocks.api }));
vi.mock('../../src/dashboard/routes/agent.js', () => ({ handleAgentRoute: mocks.agent }));
vi.mock('../../src/dashboard/routes/oauth.js', () => ({ handleOAuthRoute: mocks.oauth }));
vi.mock('../../src/dashboard/routes/drafts.js', () => ({ handleDraftsRoute: mocks.drafts }));
vi.mock('../../src/dashboard/routes/posts.js', () => ({ handlePostsRoute: mocks.posts }));

import { createDashboardServer } from '../../src/dashboard/http-server.js';

interface Sent { status?: number; headers: Record<string, string> }

async function send(method: string, url: string, headers: Record<string, string> = {}): Promise<Sent> {
  const sent: Sent = { headers: {} };
  const res = {
    setHeader: vi.fn((k: string, v: string) => { sent.headers[k.toLowerCase()] = v; }),
    writeHead: vi.fn((code: number, h?: Record<string, string>) => {
      sent.status = code;
      for (const [k, v] of Object.entries(h ?? {})) sent.headers[k.toLowerCase()] = v;
    }),
    end: vi.fn(),
  } as unknown as ServerResponse;
  const req = { method, url, headers: { host: 'localhost:3737', ...headers } } as unknown as IncomingMessage;
  const server = createDashboardServer();
  await (server.listeners('request')[0] as (req: IncomingMessage, res: ServerResponse) => Promise<void>)(req, res);
  return sent;
}

const anyRoute = () => Object.values(mocks).some(fn => fn.mock.calls.length > 0);

beforeEach(() => {
  vi.clearAllMocks();
  for (const fn of Object.values(mocks)) fn.mockResolvedValue(true);
});
afterEach(() => vi.unstubAllEnvs());

describe('dev mode without a key (S1)', () => {
  beforeEach(() => {
    vi.stubEnv('DASHBOARD_API_KEY', '');
    vi.stubEnv('DASHBOARD_AUTH_REQUIRED', 'false');
    vi.stubEnv('DASHBOARD_PORT', '3737');
  });

  it('never answers CORS for a foreign origin, including preflight', async () => {
    expect((await send('GET', '/api/agent/pending-approvals', { origin: 'https://evil.example' })).headers['access-control-allow-origin']).toBeUndefined();
    expect((await send('OPTIONS', '/api/agent/approve', { origin: 'https://evil.example' })).headers['access-control-allow-origin']).toBeUndefined();
  });

  it.each([
    ['text/plain'], ['application/x-www-form-urlencoded'], ['multipart/form-data; boundary=x'], [''],
  ])('refuses a state-changing request with content-type %j before any route runs', async contentType => {
    const headers: Record<string, string> = contentType ? { 'content-type': contentType } : {};
    const sent = await send('POST', '/api/settings/credentials/clear', headers);
    expect(sent.status).toBe(403);
    expect(anyRoute()).toBe(false);
  });

  it('accepts a JSON request from the dashboard itself', async () => {
    await send('POST', '/api/settings/credentials/clear', { 'content-type': 'application/json' });
    expect(mocks.settings).toHaveBeenCalledTimes(1);
  });

  it('accepts an image upload', async () => {
    await send('POST', '/api/media?siteId=x', { 'content-type': 'image/png' });
    expect(mocks.posts).toHaveBeenCalledTimes(1);
  });

  it('allows reads without a content type', async () => {
    await send('GET', '/api/sites');
    expect(mocks.sites).toHaveBeenCalledTimes(1);
  });

  it.each([['evil.example:3737'], ['attacker.test'], ['localhost.evil.example:3737']])('refuses a request whose Host is %s (DNS rebinding)', async host => {
    const sent = await send('GET', '/api/sites', { host });
    expect(sent.status).toBe(403);
    expect(anyRoute()).toBe(false);
  });

  it.each([['localhost:3737'], ['127.0.0.1:3737'], ['[::1]:3737']])('accepts the dashboard host %s', async host => {
    await send('GET', '/api/sites', { host });
    expect(mocks.sites).toHaveBeenCalledTimes(1);
  });

  it('accepts extra hosts listed in DASHBOARD_ALLOWED_HOSTS', async () => {
    vi.stubEnv('DASHBOARD_ALLOWED_HOSTS', 'dash.internal:3737, other.internal');
    await send('GET', '/api/sites', { host: 'dash.internal:3737' });
    expect(mocks.sites).toHaveBeenCalledTimes(1);
  });
});

describe('authenticated mode (S1, S3)', () => {
  beforeEach(() => {
    vi.stubEnv('DASHBOARD_API_KEY', 'admin-secret');
    vi.stubEnv('DASHBOARD_AUTH_REQUIRED', 'true');
    vi.stubEnv('DASHBOARD_PORT', '3737');
  });

  it('keeps API clients with a key working without a content type', async () => {
    await send('POST', '/api/oauth/google/init', { authorization: 'Bearer admin-secret' });
    expect(mocks.oauth).toHaveBeenCalledTimes(1);
  });

  it('does not check the Host header when a key is required', async () => {
    await send('GET', '/api/sites', { host: 'dash.example.com', authorization: 'Bearer admin-secret' });
    expect(mocks.sites).toHaveBeenCalledTimes(1);
  });

  it('echoes only the dashboard origin, not any localhost port', async () => {
    expect((await send('GET', '/api/sites', { origin: 'http://localhost:3737', authorization: 'Bearer admin-secret' })).headers['access-control-allow-origin']).toBe('http://localhost:3737');
    expect((await send('GET', '/api/sites', { origin: 'http://127.0.0.1:3737', authorization: 'Bearer admin-secret' })).headers['access-control-allow-origin']).toBe('http://127.0.0.1:3737');
    expect((await send('GET', '/api/sites', { origin: 'http://localhost:9999', authorization: 'Bearer admin-secret' })).headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('advisories after verification (S1)', () => {
  beforeEach(() => {
    vi.stubEnv('DASHBOARD_API_KEY', 'admin-secret');
    vi.stubEnv('DASHBOARD_AUTH_REQUIRED', 'true');
    vi.stubEnv('DASHBOARD_PORT', '3737');
  });

  it('answers 400 instead of crashing on a malformed Host header', async () => {
    const sent = await send('GET', '/api/sites', { host: 'localhost:1234.evil', authorization: 'Bearer admin-secret' });
    expect(sent.status).toBe(400);
    expect(anyRoute()).toBe(false);
  });

  it('accepts image/* without credentials only on the upload route', async () => {
    vi.stubEnv('DASHBOARD_API_KEY', '');
    vi.stubEnv('DASHBOARD_AUTH_REQUIRED', 'false');
    expect((await send('POST', '/api/settings/credentials/clear', { 'content-type': 'image/svg+xml' })).status).toBe(403);
    expect(mocks.settings).not.toHaveBeenCalled();
    await send('POST', '/api/media?siteId=x', { 'content-type': 'image/png' });
    expect(mocks.posts).toHaveBeenCalledTimes(1);
  });
});

describe('review follow-ups (S1)', () => {
  it('accepts the dashboard host without a port when it listens on port 80', async () => {
    vi.stubEnv('DASHBOARD_API_KEY', '');
    vi.stubEnv('DASHBOARD_AUTH_REQUIRED', 'false');
    vi.stubEnv('DASHBOARD_PORT', '80');
    await send('GET', '/api/sites', { host: 'localhost' });
    expect(mocks.sites).toHaveBeenCalledTimes(1);
  });

  it('treats an unset DASHBOARD_AUTH_REQUIRED without a key as closed, not open dev mode', async () => {
    vi.stubEnv('DASHBOARD_API_KEY', '');
    vi.stubEnv('DASHBOARD_AUTH_REQUIRED', '');
    const sent = await send('GET', '/api/sites', { host: 'localhost:3737' });
    expect(sent.status).toBe(401);
    expect(anyRoute()).toBe(false);
  });
});
