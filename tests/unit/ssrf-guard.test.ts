import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { LookupAddress } from 'node:dns';
import { assertUrlAllowed, createGuardedLookup, isPrivateAddress } from '../../src/utils/ssrf-guard.js';
import { fetchUrl, httpClient } from '../../src/tools/base.js';
import { MCPError } from '../../src/types/errors.js';

const BLOCKED = 'Blocked request to private or internal address';

let server: Server;
let port: number;
let hits = 0;
const clientPorts: number[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    hits++;
    clientPorts.push(req.socket.remotePort ?? -1);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));
// Hermetic (S12): an exported ALLOW_PRIVATE_URLS=true in the shell must not weaken the blocking tests.
beforeEach(() => {
  vi.stubEnv('ALLOW_PRIVATE_URLS', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  hits = 0;
  clientPorts.length = 0;
});

describe('isPrivateAddress (S4)', () => {
  it.each([
    '0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '127.255.255.254', '169.254.169.254',
    '172.16.0.1', '172.31.255.255', '192.0.0.8', '192.168.1.10', '198.18.0.1', '224.0.0.1',
    '240.0.0.1', '255.255.255.255', '::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:10.0.0.1',
  ])('blocks %s', ip => {
    expect(isPrivateAddress(ip)).toBe(true);
  });

  it.each([
    '8.8.8.8', '93.184.216.34', '172.15.255.255', '172.32.0.1', '100.63.255.255', '100.128.0.1',
    '192.167.1.1', '2001:4860:4860::8888', '::ffff:8.8.8.8',
  ])('allows public %s (S7)', ip => {
    expect(isPrivateAddress(ip)).toBe(false);
  });

  it.each([
    ['64:ff9b::a9fe:a9fe', true], ['64:ff9b::a00:1', true], ['64:ff9b::808:808', false],
    ['2002:a00:1::', true], ['2002:a9fe:a9fe::1', true], ['2002:808:808::', false],
    ['2001:0:4136:e378::1', true], ['2001::1', true], ['fec0::1', true], ['feff::1', true],
  ] as const)('embedded or legacy IPv6 %s -> %s (S11)', (ip, want) => {
    expect(isPrivateAddress(ip)).toBe(want);
  });

  it.each([
    '2001:4860:4860::8888', '2606:4700::1111', '2606:4700:4700::1111', '2002:808:808::1',
    '64:ff9b::1.1.1.1', '2001:1::1', 'fbff::1',
  ])('real public IPv6 %s stays public (S11)', ip => {
    expect(isPrivateAddress(ip)).toBe(false);
  });

  it.each(['64:ff9b::127.0.0.1', '64:FF9B::C0A8:0101', '2002:7f00:1::', '2002::', 'FEC0::1', 'fed0::1'])(
    'embedded private or site-local %s is blocked (S11)', ip => {
      expect(isPrivateAddress(ip)).toBe(true);
    });

  it.each([
    ['100.127.255.255', true], ['198.19.255.255', true], ['198.20.0.1', false],
    ['223.255.255.255', false], ['192.0.1.1', false], ['FE80::1', true],
  ] as const)('range boundary %s -> %s', (ip, want) => {
    expect(isPrivateAddress(ip)).toBe(want);
  });
});

describe('createGuardedLookup: DNS rebinding (S3)', () => {
  type Cb = (err: NodeJS.ErrnoException | null, address?: string | LookupAddress[], family?: number) => void;
  const fakeResolve = (answer: LookupAddress[]) =>
    ((_host: string, options: { all?: boolean }, cb: Cb) => {
      if (options?.all) cb(null, answer);
      else cb(null, answer[0].address, answer[0].family);
    }) as unknown as typeof import('node:dns').lookup;

  const run = (lookup: ReturnType<typeof createGuardedLookup>, all: boolean) =>
    new Promise<{ err: Error | null; address?: unknown }>(resolve => {
      (lookup as unknown as (h: string, o: object, cb: Cb) => void)('evil.example', { all }, (err, address) =>
        resolve({ err, address }));
    });

  it.each([false, true])('rejects a hostname resolving to a private IP (all=%s)', async all => {
    const lookup = createGuardedLookup(fakeResolve([{ address: '10.0.0.5', family: 4 }]));
    const { err } = await run(lookup, all);
    expect(err?.message).toContain(BLOCKED);
  });

  it('rejects when any resolved address is private', async () => {
    const lookup = createGuardedLookup(fakeResolve([
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ]));
    const { err } = await run(lookup, true);
    expect(err?.message).toContain(BLOCKED);
  });

  it.each([false, true])('passes public answers through unchanged (all=%s, S7)', async all => {
    const answer = [{ address: '93.184.216.34', family: 4 }];
    const lookup = createGuardedLookup(fakeResolve(answer));
    const { err, address } = await run(lookup, all);
    expect(err).toBeNull();
    expect(address).toEqual(all ? answer : '93.184.216.34');
  });

  it.each([false, true])('fails an empty answer with ENOTFOUND instead of throwing (all=%s, S10)', async all => {
    const lookup = createGuardedLookup(fakeResolve([]));
    const { err } = await run(lookup, all);
    expect((err as NodeJS.ErrnoException | null)?.code).toBe('ENOTFOUND');
  });

  it('fails an empty answer with ENOTFOUND for family-only options (S10)', async () => {
    const lookup = createGuardedLookup(fakeResolve([]));
    const err = await new Promise<Error | null>(resolve =>
      (lookup as unknown as (h: string, o: object, cb: Cb) => void)('x.test', { family: 4 }, e => resolve(e)));
    expect((err as NodeJS.ErrnoException | null)?.code).toBe('ENOTFOUND');
  });

  it('allows private answers when ALLOW_PRIVATE_URLS=true (S6)', async () => {
    vi.stubEnv('ALLOW_PRIVATE_URLS', 'true');
    const lookup = createGuardedLookup(fakeResolve([{ address: '10.0.0.5', family: 4 }]));
    const { err } = await run(lookup, false);
    expect(err).toBeNull();
  });
});

describe('assertUrlAllowed: IP literals and redirect hops (S3, S5)', () => {
  it.each(['http://127.0.0.1/', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]:8080/', 'https://192.168.0.1/x'])(
    'throws for %s', url => {
      expect(() => assertUrlAllowed(url)).toThrow(BLOCKED);
    });

  it('does not throw for a public literal or a hostname (DNS names are checked at lookup)', () => {
    expect(() => assertUrlAllowed('https://8.8.8.8/')).not.toThrow();
    expect(() => assertUrlAllowed('https://example.com/')).not.toThrow();
  });

  it.each(['[::1]', '::ffff:7f00:1'])('beforeRedirect rejects IPv6 hop %s', hostname => {
    const hook = httpClient.defaults.beforeRedirect as unknown as (opts: Record<string, unknown>, res: unknown) => void;
    expect(() => hook({ hostname }, { headers: {} })).toThrow(BLOCKED);
  });

  it('httpClient rejects a redirect hop to a private literal', () => {
    const hook = httpClient.defaults.beforeRedirect as unknown as (opts: Record<string, unknown>, res: unknown) => void;
    expect(typeof hook).toBe('function');
    expect(() => hook({ protocol: 'http:', hostname: '169.254.169.254', port: '', path: '/' }, { headers: {} }))
      .toThrow(BLOCKED);
  });
});

describe('httpClient end to end (S5, S6)', () => {
  it.each(['127.0.0.1', 'localhost'])('blocks %s before any connection', async host => {
    await expect(httpClient.get(`http://${host}:${port}/`)).rejects.toThrow(BLOCKED);
    expect(hits).toBe(0);
  });

  it('fetchUrl surfaces the block as an MCPError', async () => {
    const err = await fetchUrl(`http://127.0.0.1:${port}/`).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MCPError);
    expect((err as Error).message).toContain(BLOCKED);
    expect(hits).toBe(0);
  });

  it('ALLOW_PRIVATE_URLS=true lets the request through', async () => {
    vi.stubEnv('ALLOW_PRIVATE_URLS', 'true');
    const res = await httpClient.get(`http://127.0.0.1:${port}/`);
    expect(res.status).toBe(200);
    expect(hits).toBe(1);
  });

  it.each(['2130706433', '0x7f000001', '0177.0.0.1', '127.1', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[0:0:0:0:0:ffff:7f00:1]'])(
    'blocks alternate loopback spelling %s', async host => {
      await expect(httpClient.get(`http://${host}:${port}/`)).rejects.toThrow(BLOCKED);
      expect(hits).toBe(0);
    });

  // The first hop is allowed by the switch; the redirecting server clears it before replying.
  async function withRedirectTo(target: string, run: (hopUrl: string) => Promise<void>) {
    const hop = createServer((_req, res) => {
      vi.stubEnv('ALLOW_PRIVATE_URLS', '');
      res.writeHead(302, { Location: target, Connection: 'close' });
      res.end();
    });
    await new Promise<void>(resolve => hop.listen(0, '127.0.0.1', resolve));
    vi.stubEnv('ALLOW_PRIVATE_URLS', 'true');
    try {
      await run(`http://127.0.0.1:${(hop.address() as AddressInfo).port}/`);
    } finally {
      await new Promise(resolve => hop.close(resolve));
    }
  }

  it.each(['localhost', '2130706433', '[::ffff:7f00:1]', '127.0.0.1'])('blocks a real redirect hop to %s (S3)', async host => {
    await withRedirectTo(`http://${host}:${port}/`, async hopUrl => {
      await expect(httpClient.get(hopUrl)).rejects.toThrow(BLOCKED);
    });
    expect(hits).toBe(0);
  });

  it('fetchUrl reports a blocked redirect as non-retryable', async () => {
    await withRedirectTo(`http://127.0.0.1:${port}/`, async hopUrl => {
      const err = await fetchUrl(hopUrl).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MCPError);
      expect((err as Error).message).toContain(BLOCKED);
      expect((err as MCPError).retryable).toBe(false);
    });
    expect(hits).toBe(0);
  });

  it('fetchUrl reports a direct block as non-retryable', async () => {
    const err = await fetchUrl(`http://127.0.0.1:${port}/`).catch((e: unknown) => e);
    expect((err as MCPError).retryable).toBe(false);
  });

  it('blocks an https request to a private DNS name before any connection (S12)', async () => {
    await expect(httpClient.get(`https://localhost:${port}/`)).rejects.toThrow(BLOCKED);
    expect(hits).toBe(0);
  });

  it('ignores HTTP_PROXY and connects directly (S8)', async () => {
    let proxyHits = 0;
    const proxy = createServer((_req, res) => {
      proxyHits++;
      res.writeHead(502);
      res.end();
    });
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    vi.stubEnv('HTTP_PROXY', proxyUrl);
    vi.stubEnv('http_proxy', proxyUrl);
    vi.stubEnv('ALLOW_PRIVATE_URLS', 'true');
    try {
      const res = await httpClient.get(`http://127.0.0.1:${port}/`);
      expect(res.status).toBe(200);
      expect(hits).toBe(1);
      expect(proxyHits).toBe(0);
    } finally {
      await new Promise(resolve => proxy.close(resolve));
    }
  });

  it('ignores HTTPS_PROXY for https targets, including CONNECT (S8)', async () => {
    let proxyHits = 0;
    const proxy = createServer((_req, res) => { proxyHits++; res.end(); });
    proxy.on('connect', (_req, sock) => { proxyHits++; sock.destroy(); });
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    vi.stubEnv('HTTPS_PROXY', proxyUrl);
    vi.stubEnv('https_proxy', proxyUrl);
    try {
      await expect(httpClient.get(`https://localhost:${port}/`)).rejects.toThrow(BLOCKED);
      expect(proxyHits).toBe(0);
      expect(hits).toBe(0);
    } finally {
      await new Promise(resolve => proxy.close(resolve));
    }
  });

  it.each(['httpAgent', 'httpsAgent'] as const)('%s pools like Node\'s global agent (S9, S13)', key => {
    const agent = httpClient.defaults[key] as { keepAlive?: boolean; options?: { scheduling?: string; timeout?: number } };
    expect(agent.keepAlive).toBe(true);
    expect(agent.options?.scheduling).toBe('lifo');
    expect(agent.options?.timeout).toBe(5000);
  });

  it.each(['httpAgent', 'httpsAgent'] as const)('%s keepSocketAlive refuses private or unknown, delegates public (S13, S14)', key => {
    const agent = httpClient.defaults[key] as unknown as { keepSocketAlive: (socket: unknown) => boolean };
    const fakeSocket = (remoteAddress?: string) => {
      const calls: string[] = [];
      return {
        calls,
        socket: {
          remoteAddress, timeout: undefined, _httpMessage: null,
          setKeepAlive: () => calls.push('keepAlive'),
          unref: () => calls.push('unref'),
          setTimeout: (ms: number) => calls.push(`timeout:${ms}`),
        },
      };
    };
    const pub = fakeSocket('93.184.216.34');
    expect(agent.keepSocketAlive(pub.socket)).toBe(true);
    expect(pub.calls).toContain('timeout:5000');
    for (const address of ['127.0.0.1', '::ffff:127.0.0.1', '::1', '169.254.169.254', undefined]) {
      const priv = fakeSocket(address);
      expect(agent.keepSocketAlive(priv.socket)).toBe(false);
      expect(priv.calls).toEqual([]);
    }
  });

  it('never pools a connection to a private address (S14)', async () => {
    vi.stubEnv('ALLOW_PRIVATE_URLS', 'true');
    await httpClient.get(`http://127.0.0.1:${port}/`);
    await httpClient.get(`http://127.0.0.1:${port}/`);
    expect(clientPorts).toHaveLength(2);
    expect(clientPorts[1]).not.toBe(clientPorts[0]);
  });

  it('turning the switch off blocks the next request to a just-allowed private name (S14)', async () => {
    vi.stubEnv('ALLOW_PRIVATE_URLS', 'true');
    expect((await httpClient.get(`http://localhost:${port}/`)).status).toBe(200);
    vi.stubEnv('ALLOW_PRIVATE_URLS', '');
    await expect(httpClient.get(`http://localhost:${port}/`)).rejects.toThrow(BLOCKED);
    expect(hits).toBe(1);
  });

  it('any other ALLOW_PRIVATE_URLS value keeps the guard on', async () => {
    vi.stubEnv('ALLOW_PRIVATE_URLS', '1');
    await expect(httpClient.get(`http://127.0.0.1:${port}/`)).rejects.toThrow(BLOCKED);
    expect(hits).toBe(0);
  });
});
