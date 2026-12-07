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
import { createServiceLogger } from '../../utils/logger.js';
import { bareHost, createRobotsCache, messageOf, politeGet, type RobotsResult } from './polite-fetch.js';

const log = createServiceLogger('backlinks');

const CONCURRENCY = 3;
const MAX_LINKS_PER_PAGE = 20;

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

const MAX_ANCHOR_CHARS = 300;
const MAX_REL_CHARS = 100;
const MAX_TARGET_CHARS = 2048;

/**
 * Runs `fn` with at most `limit` calls in flight. After the first failure no new item starts;
 * in-flight calls finish, then the failure is returned with how many items completed.
 */
async function forEachUntilFailure<T>(
  items: T[], limit: number, fn: (item: T) => Promise<void>,
): Promise<{ completed: number; failure?: unknown }> {
  let next = 0;
  let completed = 0;
  let failure: unknown;
  let stopped = false;
  const worker = async () => {
    while (!stopped && next < items.length) {
      const item = items[next++];
      try {
        await fn(item);
        completed++;
      } catch (error) {
        if (!stopped) failure = error;
        stopped = true;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return stopped ? { completed, failure } : { completed };
}

/** At most `max` characters (code points), so an emoji or other surrogate pair is never split. */
function truncateChars(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max).join('') : text;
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
    if (target.href.length > MAX_TARGET_CHARS) continue;
    const rel = truncateChars(($(el).attr('rel') ?? '').trim(), MAX_REL_CHARS);
    const anchor = truncateChars($(el).text().replace(/\s+/g, ' ').trim(), MAX_ANCHOR_CHARS);
    links.push({ target: target.href, anchor, ...(rel ? { rel } : {}) });
  }
  return links;
}

type VisitResult = Verdict | { notChecked: string };

/** Visits a linking page politely and turns the outcome into a verification verdict. */
async function visitPage(start: string, siteHost: string, robotsFor: (origin: string) => Promise<RobotsResult>): Promise<VisitResult> {
  const result = await politeGet(start, robotsFor, host => host === siteHost);
  if (result.kind === 'notChecked') return { notChecked: result.reason };
  if (result.kind === 'unreachable') return { status: 'unreachable', links: [], lastError: result.error };
  // An expired or merged linking domain that now forwards to the client is not a backlink: its
  // own navigation links would otherwise count as live. The client's site is never requested.
  if (result.kind === 'redirectsToHost') return { status: 'lost', links: [], lastError: 'Linking page now redirects to the site itself' };
  if (result.status === 404 || result.status === 410) return { status: 'lost', links: [], lastError: `HTTP ${result.status}` };
  if (result.status < 200 || result.status >= 300) return { status: 'unreachable', links: [], lastError: `HTTP ${result.status}` };
  const links = extractLinks(result.body, result.url, siteHost);
  return { status: links.length > 0 ? 'live' : 'lost', links, lastError: null };
}

export const backlinksVerifyTool: ToolDefinition<Input, Output> = {
  name: 'backlinks_verify',
  description:
    'Visits imported linking pages (backlinks_import_gsc_csv) and records whether each still links to the site, with target, anchor and rel. Respects robots.txt (also on redirects), checks 3 pages at a time and `limit` pages per run (never-checked first); run again to continue.',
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
    const robotsFor = createRobotsCache();
    const out: Output = { siteId: input.siteId, checked: 0, live: 0, lost: 0, unreachable: 0, robotsSkipped: 0 };

    const { completed, failure } = await forEachUntilFailure(rows, CONCURRENCY, async row => {
      const result = await visitPage(row.sourceUrl, siteHost, robotsFor);
      if ('notChecked' in result) {
        // Keep the previous status and links: a robots.txt problem must not erase a known link.
        await backlinksStore.markNotChecked(input.siteId, row.id, `Not checked: ${result.notChecked}`);
        out.robotsSkipped++;
        return;
      }
      await backlinksStore.saveVerification(input.siteId, row.id, result);
      out.checked++;
      if (result.status === 'live') out.live++;
      else if (result.status === 'lost') out.lost++;
      else out.unreachable++;
    });

    if (failure !== undefined) {
      log.error('Backlink verification stopped', { ...out, completed, errorMessage: messageOf(failure) });
      throw MCPError.externalServiceError(
        'backlinks_verify',
        `Verification stopped after ${completed} of ${rows.length} pages: ${messageOf(failure)}`,
      );
    }
    log.info('Verified backlinks', { ...out });
    return out;
  },
};
