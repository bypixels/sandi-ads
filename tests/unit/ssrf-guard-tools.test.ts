import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { guardedAxios } from '../../src/tools/base.js';
import { canonicalCheckTool, redirectCheckTool } from '../../src/tools/seo-technical/redirects.js';
import { brokenLinksTool } from '../../src/tools/utilities/broken-links.js';
import { a11yCheckImagesTool } from '../../src/tools/accessibility/images.js';

const BLOCKED = 'Blocked request to private or internal address';

let server: Server;
let origin: string;
const hits: { url: string; userAgent?: string }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push({ url: req.url ?? '', userAgent: req.headers['user-agent'] });
    if (req.url === '/missing') {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><head><link rel="canonical" href="/"><title>t</title></head><body><a href="/missing">x</a><img src="/a.png"></body></html>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>(resolve => {
  server.closeAllConnections();
  server.close(() => resolve());
}));
beforeEach(() => vi.stubEnv('ALLOW_PRIVATE_URLS', ''));
afterEach(() => {
  vi.unstubAllEnvs();
  hits.length = 0;
});

describe('guardedAxios (S15)', () => {
  it('blocks a private target before any connection', async () => {
    await expect(guardedAxios.get(`${origin}/`)).rejects.toThrow(BLOCKED);
    await expect(guardedAxios.get(origin.replace('127.0.0.1', 'localhost'))).rejects.toThrow(BLOCKED);
    expect(hits).toEqual([]);
  });

  it('keeps plain axios semantics: throws on 404 and sends no custom User-Agent', async () => {
    vi.stubEnv('ALLOW_PRIVATE_URLS', 'true');
    await expect(guardedAxios.get(`${origin}/missing`)).rejects.toMatchObject({ response: { status: 404 } });
    const ok = await guardedAxios.get(`${origin}/`);
    expect(ok.status).toBe(200);
    expect(hits.map(h => h.userAgent)).toEqual([expect.stringMatching(/^axios\//), expect.stringMatching(/^axios\//)]);
  });

  it('honours a per-call validateStatus like plain axios', async () => {
    vi.stubEnv('ALLOW_PRIVATE_URLS', 'true');
    const res = await guardedAxios.get(`${origin}/missing`, { validateStatus: () => true });
    expect(res.status).toBe(404);
  });
});

const files = (dir: string): string[] => readdirSync(dir).flatMap(name => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : [];
});

describe('no tool bypasses the guard (S16)', () => {
  it('only base.ts imports axios values under src/tools (type-only imports allowed)', () => {
    const offenders = files(join(__dirname, '../../src/tools'))
      .filter(path => !path.endsWith('/tools/base.ts'))
      .filter(path => readFileSync(path, 'utf8').split('\n')
        .some(line => /from ['"]axios['"]/.test(line) && !/^import type /.test(line)))
      .map(path => path.split('src/tools/')[1]);
    expect(offenders).toEqual([]);
  });

  it('no module under src/tools calls raw axios request methods', () => {
    const offenders = files(join(__dirname, '../../src/tools')).flatMap(path =>
      readFileSync(path, 'utf8').split('\n')
        .map((line, i) => ({ line, at: `${path.split('src/tools/')[1]}:${i + 1}` }))
        .filter(({ line }) => /\baxios(\.(get|head|post|put|patch|delete|request))?\(/.test(line))
        .map(({ at }) => at));
    expect(offenders).toEqual([]);
  });
});

async function startServer(handler: Parameters<typeof createServer>[1]) {
  const extra = createServer(handler);
  await new Promise<void>(resolve => extra.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(extra.address() as AddressInfo).port}`,
    close: () => new Promise<void>(resolve => { extra.closeAllConnections(); extra.close(() => resolve()); }),
  };
}

describe('guarded hops (S15, S17)', () => {
  it('guardedAxios blocks a redirect hop to a private address', async () => {
    const site = await startServer((req, res) => {
      if (req.url === '/r') {
        vi.stubEnv('ALLOW_PRIVATE_URLS', '');
        res.writeHead(302, { Location: '/dest' });
        res.end();
        return;
      }
      hits.push({ url: req.url ?? '' });
      res.end('ok');
    });
    vi.stubEnv('ALLOW_PRIVATE_URLS', 'true');
    try {
      await expect(guardedAxios.get(`${site.url}/r`)).rejects.toThrow(BLOCKED);
      expect(hits).toEqual([]);
    } finally {
      await site.close();
    }
  });

  it('util_broken_links checks each link through the guard', async () => {
    const site = await startServer((req, res) => {
      hits.push({ url: req.url ?? '' });
      if (req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<a href="/missing">m</a>');
        vi.stubEnv('ALLOW_PRIVATE_URLS', '');
        return;
      }
      res.end();
    });
    vi.stubEnv('ALLOW_PRIVATE_URLS', 'true');
    try {
      const out = await brokenLinksTool.handler({ url: `${site.url}/`, checkExternal: false, maxLinks: 5 } as never) as { brokenLinks: { error?: string }[] };
      expect(hits.map(h => h.url)).toEqual(['/']);
      expect(out.brokenLinks[0]?.error).toContain(BLOCKED);
    } finally {
      await site.close();
    }
  });
});

describe('migrated tools (S17)', () => {
  const cases = [
    ['seo_redirect_check', () => redirectCheckTool.handler({ url: `${origin}/`, maxRedirects: 3 } as never)],
    ['seo_canonical_check', () => canonicalCheckTool.handler({ url: `${origin}/` } as never)],
    ['util_broken_links', () => brokenLinksTool.handler({ url: `${origin}/`, checkExternal: false, maxLinks: 5 } as never)],
    ['a11y_check_images', () => a11yCheckImagesTool.handler({ url: `${origin}/` } as never)],
  ] as const;

  it.each(cases)('%s does not contact a private target with the guard on', async (_name, call) => {
    await call().catch(() => undefined);
    expect(hits).toEqual([]);
  });

  it.each(cases)('%s still reaches the target with ALLOW_PRIVATE_URLS=true', async (_name, call) => {
    vi.stubEnv('ALLOW_PRIVATE_URLS', 'true');
    await call().catch(() => undefined);
    expect(hits.length).toBeGreaterThan(0);
  });
});
