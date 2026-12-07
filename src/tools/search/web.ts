/**
 * search_web — Brave Search web results.
 *
 * Privacy (user decision): a query carries only what the caller puts in it (for brand mentions,
 * the brand and the site's domain). Requests go through the SSRF-guarded client with no custom
 * User-Agent and no personal data; the API key travels only in its header and never in errors.
 */

import { z } from 'zod';
import type { ToolDefinition } from '../../types/tools.js';
import { ToolCategory } from '../../types/tools.js';
import { ErrorCode, MCPError } from '../../types/errors.js';
import { rateLimiter } from '../../utils/rate-limiter.js';
import { guardedAxios } from '../base.js';

const BRAVE_ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';
/** One stalled connection must not block the 1-request-at-a-time limiter forever. */
const BRAVE_TIMEOUT_MS = 30_000;

export interface WebResult {
  title: string;
  url: string;
  description: string;
}

/** One page of Brave web results (count <= 20, offset <= 9 pages). */
export async function braveSearch(query: string, count: number, offset: number): Promise<WebResult[]> {
  const apiKey = process.env.BRAVE_SEARCH_API_KEY;
  if (!apiKey) {
    throw new MCPError({
      code: ErrorCode.AUTH_NOT_CONFIGURED,
      message: 'BRAVE_SEARCH_API_KEY not set. Create a key at https://api-dashboard.search.brave.com and save it in the dashboard (Brave Search).',
      retryable: false,
      service: 'brave',
    });
  }

  let data: unknown;
  try {
    const res = await rateLimiter.execute('brave', () => guardedAxios.get(BRAVE_ENDPOINT, {
      params: { q: query, count, offset, text_decorations: false },
      headers: { 'X-Subscription-Token': apiKey, Accept: 'application/json' },
      timeout: BRAVE_TIMEOUT_MS,
      // Never follow a redirect: the key header would travel to whatever host it points to.
      maxRedirects: 0,
    }));
    data = res.data;
  } catch (error) {
    const status = (error as { response?: { status?: number } }).response?.status;
    if (status === 401 || status === 403) {
      throw MCPError.authError('Brave Search rejected the API key (check BRAVE_SEARCH_API_KEY)');
    }
    if (status === 429) throw MCPError.rateLimitError('brave');
    // Redirects (never followed) and other client errors cannot succeed on retry; 5xx and network errors can.
    const retryable = status === undefined || status >= 500;
    throw MCPError.externalServiceError('brave', status ? `HTTP ${status}` : 'request failed', retryable);
  }

  // A body that is not a JSON object must never read as "no results" (callers infer "no mentions").
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw MCPError.externalServiceError('brave', 'unexpected response format');
  }
  const results: unknown = (data as { web?: { results?: unknown } }).web?.results ?? [];
  if (!Array.isArray(results)) throw MCPError.externalServiceError('brave', 'unexpected response format');
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  return results
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
    .map(r => ({ title: text(r.title), url: text(r.url), description: text(r.description) }));
}

const schema = z.object({
  query: z.string().min(1).max(400).describe('Search query; operators like "exact phrase", -site:, site: are supported'),
  count: z.number().int().min(1).max(20).default(10).describe('Results per page (max 20)'),
  offset: z.number().int().min(0).max(9).default(0).describe('Zero-based page index (max 9)'),
});

type Input = z.infer<typeof schema>;

export const searchWebTool: ToolDefinition<Input, { query: string; results: WebResult[] }> = {
  name: 'search_web',
  description:
    'Searches the web with Brave Search (requires BRAVE_SEARCH_API_KEY). Returns title, URL and description per result. Only the query is sent.',
  category: ToolCategory.SEO,
  inputSchema: schema,

  async handler(input) {
    return { query: input.query, results: await braveSearch(input.query, input.count, input.offset) };
  },
};
