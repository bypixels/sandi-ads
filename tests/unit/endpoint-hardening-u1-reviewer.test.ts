import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
const mocks = vi.hoisted(() => ({ setStatus: vi.fn(), get: vi.fn() }));
vi.mock('../../src/dashboard/services/drafts-store.js', async importOriginal => ({
  ...(await importOriginal<object>()), draftsRepo: { setStatus: mocks.setStatus, get: mocks.get },
}));
import { handleDraftsRoute } from '../../src/dashboard/routes/drafts.js';
const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const res = () => ({ setHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn() }) as unknown as ServerResponse;
const req = (headers: Record<string, string>) => ({ method: 'POST', url: `/api/drafts/${ID}/approve`, headers: { host: 'localhost:3737', ...headers }, on: vi.fn() }) as unknown as IncomingMessage;
// With a pinned site the route first loads the draft to check it belongs to that site (U2, S5).
beforeEach(() => { vi.clearAllMocks(); mocks.setStatus.mockResolvedValue({ id: ID, status: 'approved' }); mocks.get.mockResolvedValue({ id: ID, siteId: ID, status: 'pending_review' }); });
afterEach(() => vi.unstubAllEnvs());
describe('S3 reviewedBy', () => {
  it.each(['approve', 'reject', 'revise', 'publish'])('reviewer role on %s', async action => {
    vi.stubEnv('DASHBOARD_API_KEY', 'admin'); vi.stubEnv('DASHBOARD_REVIEWER_API_KEY', 'rev'); vi.stubEnv('SANDI_ADS_SITE_ID', ID);
    const p = `/api/drafts/${ID}/${action}`;
    await handleDraftsRoute({ ...req({ authorization: 'Bearer rev', 'x-reviewer': 'Mallory' }), url: p } as IncomingMessage, res(), p);
    expect(mocks.setStatus.mock.calls[0][2]).toBe('dashboard:reviewer');
  });
  it('dev mode without key records dashboard:admin and ignores X-Reviewer', async () => {
    vi.stubEnv('DASHBOARD_API_KEY', ''); vi.stubEnv('DASHBOARD_AUTH_REQUIRED', 'false');
    await handleDraftsRoute(req({ 'x-reviewer': 'Mallory' }), res(), `/api/drafts/${ID}/approve`);
    expect(mocks.setStatus).toHaveBeenCalledWith(ID, 'approved', 'dashboard:admin');
  });
  it('X-API-Key admin records dashboard:admin', async () => {
    vi.stubEnv('DASHBOARD_API_KEY', 'admin');
    await handleDraftsRoute(req({ 'x-api-key': 'admin', 'x-reviewer': 'Mallory' }), res(), `/api/drafts/${ID}/approve`);
    expect(mocks.setStatus).toHaveBeenCalledWith(ID, 'approved', 'dashboard:admin');
  });
});
