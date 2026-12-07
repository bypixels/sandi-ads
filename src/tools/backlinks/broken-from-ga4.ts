/**
 * backlinks_broken_from_ga4 — find external links that land on 404 pages, using only GA4.
 *
 * Free alternative to a paid backlink index: GA4 records the referrer of every page view, so
 * not-found pages that still receive external referrals are lost links worth recovering. Each path
 * is checked live on the site, and a 301 target is suggested from the site's own live pages
 * (never the homepage, which Google can treat as a soft 404).
 */

import { z } from 'zod';
import type { ToolDefinition } from '../../types/tools.js';
import { ToolCategory } from '../../types/tools.js';
import { getAnalyticsDataClient } from '../google/analytics/clients.js';
import { httpClient } from '../base.js';
import { MCPError } from '../../types/errors.js';
import { createServiceLogger } from '../../utils/logger.js';

const log = createServiceLogger('backlinks');

const DEFAULT_NOT_FOUND_PATTERN = '404|not found|no encontrad';
const MIN_SUGGESTION_SCORE = 0.3;
const GA4_ROW_LIMIT = '10000';

/**
 * GA4 filters use RE2, which has no lookaround and no backreferences. The scan skips escaped
 * characters and the inside of character classes, so literals such as `\(?=`, `\\1` or `[(?=]`
 * are not mistaken for those constructs.
 */
function usesRe2UnsupportedSyntax(pattern: string): boolean {
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === '\\') {
      const next = pattern[i + 1] ?? '';
      if (!inClass && (/[1-9]/.test(next) || (next === 'k' && pattern[i + 2] === '<'))) return true;
      i++; // the escaped character is a literal
    } else if (inClass) {
      if (char === ']') inClass = false;
    } else if (char === '[') {
      inClass = true;
      // A ']' right after '[' or '[^' is a literal member, not the end of the class.
      if (pattern[i + 1] === '^') i++;
      if (pattern[i + 1] === ']') i++;
    } else if (char === '(' && /^\(\?<?[=!]/.test(pattern.slice(i, i + 4))) {
      return true;
    }
  }
  return false;
}

function isValidRegex(pattern: string): boolean {
  if (usesRe2UnsupportedSyntax(pattern)) return false;
  try {
    new RegExp(pattern, 'i');
    return true;
  } catch {
    return false;
  }
}

/** `/`, `/index.*`, `/default.*` and `/home` all serve the homepage (S4). */
const HOMEPAGE_ALIAS = /^\/((index|default)(\.[a-z0-9]+)?|home)?\/?$/i;

const BY_VIEWS_DESC = [{ metric: { metricName: 'screenPageViews' }, desc: true }];

/** Path checks in flight at once: fast on big lists, gentle on the site. */
const CHECK_CONCURRENCY = 5;

/** Map with at most `limit` calls in flight, keeping input order. */
async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const schema = z.object({
  propertyId: z.string().min(1).describe('GA4 property ID (with or without the "properties/" prefix)'),
  // Checks (not refinements) so the MCP JSON schema keeps the field types and defaults.
  siteUrl: z.string().url().regex(/^https?:\/\//i, 'siteUrl must be an http(s) URL')
    .describe('Site origin, e.g. https://example.com'),
  days: z.number().int().min(1).max(365).default(90).describe('Lookback window in days'),
  notFoundTitlePattern: z.string().min(1).default(DEFAULT_NOT_FOUND_PATTERN)
    .describe('Case-insensitive regex matching the page title of the site\'s 404 page'),
  limit: z.number().int().min(1).max(200).default(50).describe('Maximum broken paths to return'),
});

type Input = z.infer<typeof schema>;

type LinkStatus = 'broken' | 'redirected' | 'live' | 'unknown' | 'unreachable';

interface BrokenLinkItem {
  path: string;
  status: LinkStatus;
  location?: string;
  error?: string;
  totalViews: number;
  referrers: { url: string; views: number }[];
  suggestedRedirect: { path: string; score: number } | null;
}

interface Output {
  siteUrl: string;
  days: number;
  items: BrokenLinkItem[];
  summary: Record<LinkStatus, number>;
}

function bareHost(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

function titleFilter(pattern: string) {
  return { filter: { fieldName: 'pageTitle', stringFilter: { matchType: 'PARTIAL_REGEXP', value: pattern, caseSensitive: false } } };
}

function tokens(path: string): Set<string> {
  return new Set(path.toLowerCase().split(/[/\-_.]+/).filter(Boolean));
}

function similarity(a: Set<string>, b: Set<string>): number {
  let shared = 0;
  for (const t of a) if (b.has(t)) shared++;
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
}

function suggest(path: string, candidates: string[]): BrokenLinkItem['suggestedRedirect'] {
  const source = tokens(path);
  let best: { path: string; score: number } | null = null;
  for (const candidate of candidates) {
    const score = similarity(source, tokens(candidate));
    if (score >= MIN_SUGGESTION_SCORE && (!best || score > best.score)) best = { path: candidate, score };
  }
  return best && { path: best.path, score: Math.round(best.score * 100) / 100 };
}

/**
 * GA4 paths can be spoofed (crafted URLs, measurement-protocol spam), so only same-origin paths are
 * requested: `//host`, absolute URLs and backslashes could otherwise point the check at another host.
 */
function sameOriginUrl(siteUrl: string, path: string): string | null {
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return null;
  const origin = new URL(siteUrl).origin;
  const url = new URL(path, origin);
  return url.origin === origin ? url.href : null;
}

async function checkPath(siteUrl: string, path: string): Promise<Pick<BrokenLinkItem, 'status' | 'location' | 'error'>> {
  const target = sameOriginUrl(siteUrl, path);
  if (!target) return { status: 'unreachable', error: `Path is outside siteUrl and was not requested: ${path}` };
  try {
    // Only the status line and headers matter: stream the response and drop the body unread.
    const res = await httpClient.get(target, { maxRedirects: 0, responseType: 'stream' });
    (res.data as { destroy?: () => void } | undefined)?.destroy?.();
    if (res.status === 404 || res.status === 410) return { status: 'broken' };
    if ([301, 302, 307, 308].includes(res.status)) {
      const location = res.headers.location;
      return { status: 'redirected', ...(typeof location === 'string' ? { location } : {}) };
    }
    if (res.status >= 200 && res.status < 300) return { status: 'live' };
    return { status: 'unknown' };
  } catch (error) {
    return { status: 'unreachable', error: error instanceof Error ? error.message : String(error) };
  }
}

export const backlinksBrokenFromGa4Tool: ToolDefinition<Input, Output> = {
  name: 'backlinks_broken_from_ga4',
  description:
    'Finds external links that land on 404 pages using GA4 referrer data (no paid backlink index), checks each path live on the site, and suggests the closest live page for a 301 (never the homepage).',
  category: ToolCategory.SEO,
  inputSchema: schema,

  async handler(input): Promise<Output> {
    // Validated here, not with a schema refinement, so the exposed MCP schema stays typed.
    if (!isValidRegex(input.notFoundTitlePattern)) {
      throw MCPError.validationError('notFoundTitlePattern must be a valid regular expression');
    }
    const property = input.propertyId.startsWith('properties/') ? input.propertyId : `properties/${input.propertyId}`;
    const dateRanges = [{ startDate: `${input.days}daysAgo`, endDate: 'today' }];
    const siteHost = bareHost(input.siteUrl);
    const analyticsData = getAnalyticsDataClient();

    const notFound = await analyticsData.properties.runReport({
      property,
      requestBody: {
        dateRanges,
        dimensions: [{ name: 'pagePath' }, { name: 'pageTitle' }, { name: 'pageReferrer' }],
        metrics: [{ name: 'screenPageViews' }],
        dimensionFilter: titleFilter(input.notFoundTitlePattern),
        orderBys: BY_VIEWS_DESC,
        limit: GA4_ROW_LIMIT,
      },
    });

    const byPath = new Map<string, Map<string, number>>();
    for (const row of notFound.data.rows ?? []) {
      const [path, , referrer] = (row.dimensionValues ?? []).map(d => d.value ?? '');
      const views = Number(row.metricValues?.[0]?.value ?? 0);
      const refHost = referrer ? bareHost(referrer) : null;
      if (!path || !refHost || refHost === siteHost) continue;
      const refs = byPath.get(path) ?? new Map<string, number>();
      refs.set(referrer, (refs.get(referrer) ?? 0) + views);
      byPath.set(path, refs);
    }

    const ranked = [...byPath.entries()]
      .map(([path, refs]) => {
        const referrers = [...refs.entries()].map(([url, views]) => ({ url, views })).sort((a, b) => b.views - a.views);
        return { path, referrers, totalViews: referrers.reduce((sum, r) => sum + r.views, 0) };
      })
      .sort((a, b) => b.totalViews - a.totalViews)
      .slice(0, input.limit);

    const live = await analyticsData.properties.runReport({
      property,
      requestBody: {
        dateRanges,
        dimensions: [{ name: 'pagePath' }, { name: 'pageTitle' }],
        metrics: [{ name: 'screenPageViews' }],
        dimensionFilter: { notExpression: titleFilter(input.notFoundTitlePattern) },
        orderBys: BY_VIEWS_DESC,
        limit: GA4_ROW_LIMIT,
      },
    });
    const brokenPaths = new Set(byPath.keys());
    const candidates = [...new Set((live.data.rows ?? []).map(r => r.dimensionValues?.[0]?.value ?? ''))]
      .filter(path => path && !HOMEPAGE_ALIAS.test(path) && !brokenPaths.has(path));

    const items: BrokenLinkItem[] = await mapWithConcurrency(ranked, CHECK_CONCURRENCY, async entry => ({
      path: entry.path,
      ...(await checkPath(input.siteUrl, entry.path)),
      totalViews: entry.totalViews,
      referrers: entry.referrers,
      suggestedRedirect: suggest(entry.path, candidates),
    }));

    const summary: Record<LinkStatus, number> = { broken: 0, redirected: 0, live: 0, unknown: 0, unreachable: 0 };
    for (const item of items) summary[item.status]++;
    log.info('Broken backlinks from GA4', { paths: items.length, ...summary });

    return { siteUrl: input.siteUrl, days: input.days, items, summary };
  },
};
