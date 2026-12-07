/**
 * backlinks_verify — visit imported linking pages and record whether they still link to the site.
 *
 * Polite by design: robots.txt is respected, at most 3 pages are fetched at a time, a run handles
 * `limit` rows (never-attempted first, then the oldest), and every request goes through the
 * SSRF-guarded client with the generic User-Agent.
 */

import { z } from 'zod';
import * as cheerio from 'cheerio';
import type { ToolDefinition } from '../../types/tools.js';
import { ToolCategory } from '../../types/tools.js';
import { MCPError } from '../../types/errors.js';
import { getPinnedSiteId } from '../../dashboard/auth.js';
import { sitesStore } from '../../dashboard/services/sites-store.js';
import { backlinksStore, type BacklinkLink, type BacklinkStatus } from '../../dashboard/services/backlinks-store.js';
import { USER_AGENT } from '../../config/defaults.js';
import { createServiceLogger } from '../../utils/logger.js';
import { httpClient } from '../base.js';
import { isAllowedByRobots } from './robots.js';

const log = createServiceLogger('backlinks');

const CONCURRENCY = 3;
const MAX_LINKS_PER_PAGE = 20;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_ROBOTS_BYTES = 512 * 1024;
const ROBOTS_TOKEN = USER_AGENT.split('/')[0];

const schema = z.object({
  siteId: z.string().uuid().describe('Site (client) ID whose imported backlinks are verified'),
  limit: z.number().int().min(1).max(500).default(200).describe('Linking pages to check in this run'),
});

type Input = z.infer<typeof schema>;

interface Output {
  siteId: string;
  checked: number;
  live: number;
  lost: number;
  unreachable: number;
  robotsSkipped: number;
}

interface Verdict {
  status: BacklinkStatus;
  links: BacklinkLink[];
  lastError: string | null;
}

function bareHost(url: string): string {
  return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
}

/** Map with at most `limit` calls in flight. */
async function forEachWithConcurrency<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

type RobotsResult = { kind: 'rules'; text: string } | { kind: 'deny' } | { kind: 'down'; error: string };

/**
 * robots.txt rules (a 4xx except 429 allows everything), `deny` when the site answered but the
 * file could not be read (5xx, 429, too large), or `down` when the site could not be reached at
 * all (DNS, refused connection, SSRF block) — then the linking page itself is unreachable.
 */
async function fetchRobots(origin: string): Promise<RobotsResult> {
  try {
    const res = await httpClient.get(`${origin}/robots.txt`, { maxRedirects: 5, maxContentLength: MAX_ROBOTS_BYTES, responseType: 'text' });
    if (res.status >= 200 && res.status < 300) return { kind: 'rules', text: typeof res.data === 'string' ? res.data : '' };
    if (res.status >= 400 && res.status < 500 && res.status !== 429) return { kind: 'rules', text: '' };
    return { kind: 'deny' };
  } catch (error) {
    const response = (error as { response?: unknown }).response;
    if (response || /maxContentLength|redirect/i.test(error instanceof Error ? error.message : '')) return { kind: 'deny' };
    return { kind: 'down', error: error instanceof Error ? error.message : String(error) };
  }
}

function extractLinks(html: string, pageUrl: string, siteHost: string): BacklinkLink[] {
  const $ = cheerio.load(html);
  const links: BacklinkLink[] = [];
  for (const el of $('a[href]').toArray()) {
    if (links.length >= MAX_LINKS_PER_PAGE) break;
    let target: URL;
    try {
      target = new URL($(el).attr('href') ?? '', pageUrl);
    } catch {
      continue;
    }
    if (!['http:', 'https:'].includes(target.protocol) || bareHost(target.href) !== siteHost) continue;
    target.hash = '';
    const rel = ($(el).attr('rel') ?? '').trim();
    links.push({ target: target.href, anchor: $(el).text().replace(/\s+/g, ' ').trim(), ...(rel ? { rel } : {}) });
  }
  return links;
}

async function checkPage(url: string, siteHost: string): Promise<Verdict> {
  try {
    const res = await httpClient.get(url, { maxRedirects: 5, maxContentLength: MAX_PAGE_BYTES, responseType: 'text' });
    if (res.status === 404 || res.status === 410) return { status: 'lost', links: [], lastError: `HTTP ${res.status}` };
    if (res.status < 200 || res.status >= 300) return { status: 'unreachable', links: [], lastError: `HTTP ${res.status}` };
    const links = extractLinks(typeof res.data === 'string' ? res.data : '', url, siteHost);
    return { status: links.length > 0 ? 'live' : 'lost', links, lastError: null };
  } catch (error) {
    return { status: 'unreachable', links: [], lastError: error instanceof Error ? error.message : String(error) };
  }
}

export const backlinksVerifyTool: ToolDefinition<Input, Output> = {
  name: 'backlinks_verify',
  description:
    'Visits imported linking pages (backlinks_import_gsc_csv) and records whether each still links to the site, with target, anchor and rel. Respects robots.txt, checks 3 pages at a time and `limit` pages per run (never-checked first); run again to continue.',
  category: ToolCategory.SEO,
  inputSchema: schema,

  async handler(input): Promise<Output> {
    const pinned = getPinnedSiteId()?.trim().toLowerCase();
    if (pinned && input.siteId.toLowerCase() !== pinned) {
      throw MCPError.validationError('This server is pinned to another site; use the pinned siteId');
    }
    const site = await sitesStore.get(input.siteId);
    if (!site) throw MCPError.validationError(`Site not found: ${input.siteId}`);
    const siteHost = bareHost(site.primaryUrl);

    const rows = await backlinksStore.nextToVerify(input.siteId, input.limit);
    const robotsByOrigin = new Map<string, Promise<RobotsResult>>();
    const out: Output = { siteId: input.siteId, checked: 0, live: 0, lost: 0, unreachable: 0, robotsSkipped: 0 };

    await forEachWithConcurrency(rows, CONCURRENCY, async row => {
      const url = new URL(row.sourceUrl);
      if (!robotsByOrigin.has(url.origin)) robotsByOrigin.set(url.origin, fetchRobots(url.origin));
      const robots = await robotsByOrigin.get(url.origin)!;
      if (robots.kind !== 'down' && (robots.kind === 'deny' || !isAllowedByRobots(robots.text, `${url.pathname}${url.search}`, ROBOTS_TOKEN))) {
        out.robotsSkipped++;
        const reason = robots.kind === 'deny' ? 'robots.txt could not be read' : 'robots.txt disallows this page';
        // Keep the previous status and links: a temporary robots.txt problem must not erase a known link.
        await backlinksStore.markNotChecked(input.siteId, row.id, `Not checked: ${reason}`);
        return;
      }
      const verdict: Verdict = robots.kind === 'down'
        ? { status: 'unreachable', links: [], lastError: robots.error }
        : await checkPage(url.href, siteHost);
      out.checked++;
      if (verdict.status === 'live') out.live++;
      else if (verdict.status === 'lost') out.lost++;
      else out.unreachable++;
      await backlinksStore.saveVerification(input.siteId, row.id, verdict);
    });

    log.info('Verified backlinks', { ...out });
    return out;
  },
};
