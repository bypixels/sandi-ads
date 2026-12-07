import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import net from 'node:net';
import type { Server } from 'node:http';

const mocks = vi.hoisted(() => ({
  settings: vi.fn(), agent: vi.fn(), oauth: vi.fn(), api: vi.fn(), posts: vi.fn(),
}));
vi.mock('../../src/dashboard/routes/settings.js', () => ({ handleSettingsRoute: mocks.settings }));
vi.mock('../../src/dashboard/routes/agent.js', () => ({ handleAgentRoute: mocks.agent }));
vi.mock('../../src/dashboard/routes/oauth.js', () => ({ handleOAuthRoute: mocks.oauth }));
vi.mock('../../src/dashboard/routes/api.js', () => ({ handleApiRoute: mocks.api }));
vi.mock('../../src/dashboard/routes/posts.js', () => ({ handlePostsRoute: mocks.posts }));

import { createDashboardServer } from '../../src/dashboard/http-server.js';

let server: Server;
let port = 0;
/** Raw HTTP/1.1 over a real loopback socket so Host/Origin/Content-Type are exactly what a browser or attacker sends. */
function raw(method: string, path: string, headers: string[], body = ''): Promise<{ status: number; text: string }> {
  return new Promise(resolve => {
    const s = net.connect(port, '127.0.0.1');
    let out = '';
    s.on('data', d => { out += d.toString(); });
    s.on('end', () => resolve({ status: Number(out.split(' ')[1]), text: out }));
    const lines = [`${method} ${path} HTTP/1.1`, ...headers, 'Connection: close'];
    if (body) lines.push(`Content-Length: ${Buffer.byteLength(body)}`);
    s.write(lines.join('\r\n') + '\r\n\r\n' + body);
  });
}
const own = () => `Host: localhost:${port}`;
const acao = (text: string) => /access-control-allow-origin: ([^\r]*)/i.exec(text)?.[1];
const anyRoute = () => Object.values(mocks).some(fn => fn.mock.calls.length > 0);

beforeAll(async () => {
  process.env.DASHBOARD_AUTH_REQUIRED = 'false';
  delete process.env.DASHBOARD_API_KEY;
  process.env.DASHBOARD_PORT = '3737';
  server = createDashboardServer();
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as net.AddressInfo).port;
});
afterAll(() => {
  server.close();
  delete process.env.DASHBOARD_AUTH_REQUIRED;
  delete process.env.DASHBOARD_PORT;
});
beforeEach(() => {
  vi.clearAllMocks();
  for (const fn of Object.values(mocks)) fn.mockImplementation(async (_req: unknown, res: { writeHead: (n: number) => void; end: () => void }) => { res.writeHead(200); res.end(); return true; });
});

describe('S1 dev mode over a real socket', () => {
  it.each([
    ['/api/agent/approve'], ['/api/settings/credentials/clear'], ['/api/oauth/google/init'],
  ])('refuses CORS-simple cross-origin writes to %s with 403 and runs no handler', async path => {
    for (const ct of ['application/x-www-form-urlencoded', 'text/plain', 'text/plain;application/json', 'multipart/form-data; boundary=x', null]) {
      const headers = [own(), 'Origin: https://evil.example', ...(ct ? [`Content-Type: ${ct}`] : [])];
      const r = await raw('POST', path, headers, 'a=b');
      expect(r.status, String(ct)).toBe(403);
      expect(acao(r.text)).toBeUndefined();
    }
    expect(anyRoute()).toBe(false);
  });

  it.each([['application/json'], ['application/json; charset=utf-8'], ['Application/JSON']])('lets JSON (%s) through', async ct => {
    expect((await raw('POST', '/api/agent/approve', [own(), `Content-Type: ${ct}`], '{}')).status).toBe(200);
    expect(mocks.agent).toHaveBeenCalledTimes(1);
  });

  it.each([['application/json-patch+json'], ['application/jsonp'], ['imagex/png']])('refuses look-alike type %s', async ct => {
    expect((await raw('POST', '/api/agent/approve', [own(), `Content-Type: ${ct}`], '{}')).status).toBe(403);
  });

  it('answers a foreign-origin preflight without Access-Control-Allow-Origin', async () => {
    for (const origin of ['https://evil.example', 'null', 'http://localhost:9999', `https://localhost:${port}`]) {
      const r = await raw('OPTIONS', '/api/agent/approve', [own(), `Origin: ${origin}`, 'Access-Control-Request-Method: POST']);
      expect(acao(r.text), origin).toBeUndefined();
    }
    expect(acao((await raw('OPTIONS', '/api/agent/approve', [own(), `Origin: http://localhost:${port}`])).text)).toBe(`http://localhost:${port}`);
  });

  it.each([['evil.example'], ['evil.example:PORT'], ['localhost.:PORT'], ['127.0.0.1.nip.io:PORT'], ['localhost']])('refuses Host %s (DNS rebinding)', async host => {
    const r = await raw('GET', '/api/health', [`Host: ${host.replace('PORT', String(port))}`]);
    expect(r.status).toBe(403);
    expect(anyRoute()).toBe(false);
  });

  it.each([['127.0.0.1:PORT'], ['[::1]:PORT'], ['LOCALHOST:PORT'], ['localhost:3737']])('accepts Host %s', async host => {
    expect((await raw('GET', '/api/health', [`Host: ${host.replace('PORT', String(port))}`])).status).toBe(200);
  });

  it('refuses an HTTP/1.0 request without Host', async () => {
    const r = await new Promise<string>(resolve => {
      const s = net.connect(port, '127.0.0.1'); let o = '';
      s.on('data', d => { o += d; }); s.on('end', () => resolve(o));
      s.write('GET /api/health HTTP/1.0\r\n\r\n');
    });
    expect(r.split(' ')[1]).toBe('403');
  });
});

describe('S1 authenticated mode over a real socket', () => {
  beforeAll(() => { process.env.DASHBOARD_AUTH_REQUIRED = 'true'; process.env.DASHBOARD_API_KEY = 'admin-secret'; });
  afterAll(() => { process.env.DASHBOARD_AUTH_REQUIRED = 'false'; delete process.env.DASHBOARD_API_KEY; });

  it('keeps 401 for anonymous writes, whatever the content type', async () => {
    for (const ct of ['text/plain', 'application/json']) {
      expect((await raw('POST', '/api/agent/approve', [own(), `Content-Type: ${ct}`], '{}')).status).toBe(401);
    }
  });

  it('lets Bearer and X-API-Key clients write without a content type, on any Host', async () => {
    expect((await raw('POST', '/api/oauth/google/init', ['Host: dash.example.com', 'Authorization: Bearer admin-secret'])).status).toBe(200);
    expect((await raw('POST', '/api/agent/approve', [own(), 'X-API-Key: admin-secret'], '{}')).status).toBe(200);
  });

  it('echoes only the dashboard port, not another localhost port (S3)', async () => {
    expect(acao((await raw('GET', '/api/health', [own(), 'Origin: http://localhost:5173', 'Authorization: Bearer admin-secret'])).text)).toBeUndefined();
    expect(acao((await raw('GET', '/api/health', [own(), 'Origin: http://localhost:3737', 'Authorization: Bearer admin-secret'])).text)).toBe('http://localhost:3737');
  });
});
