import { createServer, type AddressInfo, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Classify loopback as public so the agent pools it; this file checks pooling, not the guard.
vi.mock('../../src/utils/ssrf-guard.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  isPrivateAddress: () => false,
}));
const { httpClient } = await import('../../src/tools/base.js');

afterEach(() => vi.unstubAllEnvs());

describe('public connection pooling (S9, S13)', () => {
  it('reuses public sockets and drops them after 5 s idle, so a stale socket never resets', async () => {
    let connections = 0;
    const sockets = new Set<Socket>();
    // Raw server without a Keep-Alive hint that resets any connection reused after 5.5 s idle.
    const server = createServer((socket: Socket) => {
      connections++;
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      let lastRequest = 0;
      let buffer = '';
      socket.on('error', () => {});
      socket.on('data', chunk => {
        buffer += chunk.toString();
        while (buffer.includes('\r\n\r\n')) {
          buffer = buffer.slice(buffer.indexOf('\r\n\r\n') + 4);
          if (lastRequest && Date.now() - lastRequest > 5500) {
            socket.resetAndDestroy();
            return;
          }
          lastRequest = Date.now();
          socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: keep-alive\r\n\r\nok');
        }
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    vi.stubEnv('ALLOW_PRIVATE_URLS', 'true');
    try {
      await httpClient.get(url);
      await httpClient.get(url);
      expect(connections).toBe(1);
      await new Promise(resolve => setTimeout(resolve, 6000));
      expect((await httpClient.get(url)).status).toBe(200);
      expect(connections).toBe(2);
    } finally {
      // Close the still-open keep-alive connection so no handle outlives the test.
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    }
  }, 15000);
});
