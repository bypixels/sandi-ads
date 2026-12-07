import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';

const mocks = vi.hoisted(() => ({ remove: vi.fn(), setStatus: vi.fn(), reinit: vi.fn() }));
vi.mock('../../src/dashboard/services/credential-store.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  credentialStore: { remove: mocks.remove, getStatus: () => ({}), set: vi.fn(), clear: vi.fn(), applyToEnv: vi.fn() },
}));
vi.mock('../../src/auth/index.js', () => ({ authManager: { reinitialize: mocks.reinit } }));
vi.mock('../../src/dashboard/services/drafts-store.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  draftsRepo: { setStatus: mocks.setStatus },
}));

import { handleSettingsRoute } from '../../src/dashboard/routes/settings.js';
import { handleDraftsRoute } from '../../src/dashboard/routes/drafts.js';

function fakeRes() {
  const out: { status?: number; body?: string } = {};
  const res = {
    setHeader: vi.fn(),
    writeHead: vi.fn((code: number) => { out.status = code; }),
    end: vi.fn((body?: string) => { out.body = body; }),
  } as unknown as ServerResponse;
  return { res, out };
}
const req = (method: string, url: string, headers: Record<string, string> = {}) =>
  ({ method, url, headers: { host: 'localhost:3737', authorization: 'Bearer admin-secret', ...headers }, on: vi.fn() }) as unknown as IncomingMessage;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('DASHBOARD_API_KEY', 'admin-secret');
  vi.stubEnv('DASHBOARD_AUTH_REQUIRED', 'true');
});
afterEach(() => vi.unstubAllEnvs());

describe('credential keys (S2)', () => {
  it.each([['constructor'], ['__proto__'], ['tostring'], ['hasownproperty']])('rejects the prototype key %s without removing anything', async key => {
    const { res, out } = fakeRes();
    await handleSettingsRoute(req('DELETE', `/api/settings/credentials/${key}`), res, `/api/settings/credentials/${key}`);
    expect(out.status).toBe(400);
    expect(mocks.remove).not.toHaveBeenCalled();
  });

  it('still removes a real credential key', async () => {
    const { res, out } = fakeRes();
    await handleSettingsRoute(req('DELETE', '/api/settings/credentials/brave_search_api_key'), res, '/api/settings/credentials/brave_search_api_key');
    expect(out.status).toBe(200);
    expect(mocks.remove).toHaveBeenCalledWith('brave_search_api_key');
  });
});

describe('draft decisions (S3)', () => {
  it('records the authenticated role, never a client-supplied X-Reviewer header', async () => {
    mocks.setStatus.mockResolvedValue({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', status: 'approved' });
    const { res } = fakeRes();
    const path = '/api/drafts/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/approve';
    await handleDraftsRoute(req('POST', path, { 'x-reviewer': 'Mallory' }), res, path);
    expect(mocks.setStatus).toHaveBeenCalledWith('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'approved', 'dashboard:admin');
  });
});
