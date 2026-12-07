import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { guardedAxios } from '../../src/tools/base.js';
import { searchWebTool } from '../../src/tools/search/web.js';
import { CREDENTIAL_SCHEMA, CREDENTIAL_GROUPS } from '../../src/dashboard/services/credential-store.js';
import { RATE_LIMITS } from '../../src/types/config.js';
import { registerAllTools, toolRegistry } from '../../src/tools/index.js';
import { isMutatingTool } from '../../src/dashboard/services/mutations.js';
import { MCPError } from '../../src/types/errors.js';

const ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';

const run = (input: Record<string, unknown>) =>
  searchWebTool.handler(searchWebTool.inputSchema.parse(input) as never);

let get: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.stubEnv('BRAVE_SEARCH_API_KEY', 'test-key');
  get = vi.spyOn(guardedAxios, 'get');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const brave = (results: unknown[]) => ({ status: 200, data: { web: { results } } });

describe('search_web (S33, S34)', () => {
  it('sends one Brave request with only the query parameters and the key header', async () => {
    get.mockResolvedValueOnce(brave([]) as never);
    await run({ query: '"Mi Marca" -site:mimarca.com', count: 15, offset: 2 });
    expect(get).toHaveBeenCalledTimes(1);
    const [url, config] = get.mock.calls[0] as [string, { params: Record<string, unknown>; headers: Record<string, string> }];
    expect(url).toBe(ENDPOINT);
    expect(config.params).toEqual({ q: '"Mi Marca" -site:mimarca.com', count: 15, offset: 2, text_decorations: false });
    expect(config.headers).toEqual({ 'X-Subscription-Token': 'test-key', Accept: 'application/json' });
  });

  it('defaults count 10 and offset 0, and maps web.results to title/url/description', async () => {
    get.mockResolvedValueOnce(brave([
      { title: 'A', url: 'https://a.example/', description: 'about A', extra_snippets: ['x'], age: '1d' },
      { title: 'B', url: 'https://b.example/x' },
    ]) as never);
    const out = await run({ query: 'brand' });
    expect((get.mock.calls[0][1] as { params: Record<string, unknown> }).params).toMatchObject({ count: 10, offset: 0 });
    expect(out).toEqual({
      query: 'brand',
      results: [
        { title: 'A', url: 'https://a.example/', description: 'about A' },
        { title: 'B', url: 'https://b.example/x', description: '' },
      ],
    });
  });

  it('tolerates a response without web results', async () => {
    get.mockResolvedValueOnce({ status: 200, data: {} } as never);
    expect((await run({ query: 'brand' })).results).toEqual([]);
  });

  it('fails as not configured, without any request, when the key is missing', async () => {
    vi.stubEnv('BRAVE_SEARCH_API_KEY', '');
    const err = await run({ query: 'brand' }).catch((e: unknown) => e as MCPError);
    expect(err).toBeInstanceOf(MCPError);
    expect(err.code).toBe('AUTH_NOT_CONFIGURED');
    expect(err.message).toContain('BRAVE_SEARCH_API_KEY');
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    [401, 'AUTH_INVALID_CREDENTIALS', false],
    [403, 'AUTH_INVALID_CREDENTIALS', false],
    [429, 'RATE_LIMIT_EXCEEDED', true],
    [500, 'EXTERNAL_SERVICE_ERROR', true],
  ])('maps HTTP %s to %s (retryable %s)', async (status, code, retryable) => {
    const error = Object.assign(new Error(`Request failed with status code ${status}`), { isAxiosError: true, response: { status, data: {} } });
    get.mockRejectedValueOnce(error as never);
    const err = await run({ query: 'brand' }).catch((e: unknown) => e as MCPError);
    expect(err).toBeInstanceOf(MCPError);
    expect(err.code).toBe(code);
    expect(err.retryable).toBe(retryable);
    expect(err.message).not.toContain('test-key');
  });

  it('bounds the Brave request: timeout set and no redirects, so the key never follows one (A1, A2)', async () => {
    get.mockResolvedValueOnce(brave([]) as never);
    await run({ query: 'brand' });
    const cfg = get.mock.calls[0][1] as { timeout?: number; maxRedirects?: number };
    expect(cfg.timeout).toBe(30000);
    expect(cfg.maxRedirects).toBe(0);
  });

  it('maps a network error without leaking the key', async () => {
    get.mockRejectedValueOnce(Object.assign(new Error('connect ECONNREFUSED test-key'), { code: 'ECONNREFUSED', config: { headers: { 'X-Subscription-Token': 'test-key' } } }) as never);
    const err = await run({ query: 'brand' }).catch((e: unknown) => e as MCPError);
    expect(err.code).toBe('EXTERNAL_SERVICE_ERROR');
    expect(JSON.stringify(err.toJSON())).not.toContain('test-key');
  });

  it('treats a malformed web.results as an external service error (A3)', async () => {
    get.mockResolvedValueOnce({ status: 200, data: { web: { results: { a: 1 } } } } as never);
    const err = await run({ query: 'brand' }).catch((e: unknown) => e as MCPError);
    expect(err).toBeInstanceOf(MCPError);
    expect(err.code).toBe('EXTERNAL_SERVICE_ERROR');
  });

  it.each([['an HTML string', '<html>oops</html>'], ['null', null], ['an array', []]])(
    'treats a non-object body (%s) as an external service error, never as zero results', async (_kind, data) => {
      get.mockResolvedValueOnce({ status: 200, data } as never);
      const err = await run({ query: 'brand' }).catch((e: unknown) => e as MCPError);
      expect(err).toBeInstanceOf(MCPError);
      expect(err.code).toBe('EXTERNAL_SERVICE_ERROR');
    });

  it('skips non-object result entries and keeps only string fields', async () => {
    get.mockResolvedValueOnce(brave([null, 'x', { title: { a: 1 }, url: 'https://a.example/', description: 5 }]) as never);
    expect((await run({ query: 'brand' })).results).toEqual([{ title: '', url: 'https://a.example/', description: '' }]);
  });

  it.each([[302], [400], [422]])('maps HTTP %s to a non-retryable error', async status => {
    const error = Object.assign(new Error(`status ${status}`), { isAxiosError: true, response: { status, data: {} } });
    get.mockRejectedValueOnce(error as never);
    const err = await run({ query: 'brand' }).catch((e: unknown) => e as MCPError);
    expect(err.code).toBe('EXTERNAL_SERVICE_ERROR');
    expect(err.retryable).toBe(false);
  });

  it('accepts boundary inputs', () => {
    for (const ok of [{ query: 'x'.repeat(400) }, { query: 'a', count: 1 }, { query: 'a', count: 20 }, { query: 'a', offset: 9 }]) {
      expect(searchWebTool.inputSchema.safeParse(ok).success).toBe(true);
    }
    for (const bad of [{ query: 'a', count: 1.5 }, { query: 'a', offset: -1 }]) {
      expect(searchWebTool.inputSchema.safeParse(bad).success).toBe(false);
    }
  });

  it.each([[{ query: '' }], [{ query: 'x'.repeat(401) }], [{ query: 'a', count: 0 }], [{ query: 'a', count: 21 }], [{ query: 'a', offset: 10 }]])(
    'rejects invalid input %j', bad => {
      expect(searchWebTool.inputSchema.safeParse(bad).success).toBe(false);
    });

  it('declares the Brave credential (secret, env var, group) and a 1 request/second limit (S33)', () => {
    expect(CREDENTIAL_SCHEMA.brave_search_api_key).toEqual({ envVar: 'BRAVE_SEARCH_API_KEY', label: 'Brave Search API Key', secret: true });
    expect(CREDENTIAL_GROUPS.find(g => g.id === 'brave')?.keys).toEqual(['brave_search_api_key']);
    expect(RATE_LIMITS.brave).toEqual({ requests: 1, window: 1000 });
  });

  it('is registered and non-mutating', () => {
    registerAllTools();
    expect(toolRegistry.get('search_web')).toBe(searchWebTool);
    expect(isMutatingTool('search_web')).toBe(false);
  });
});
