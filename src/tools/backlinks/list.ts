/**
 * backlinks_list — the site's backlinks by status, flagging links whose target on the site is gone.
 *
 * Only the client's own site is requested (headers only, no redirects followed), so the most
 * urgent recoveries — live links pointing at a page that now returns 404 — stand out.
 */

import { z } from 'zod';
import type { ToolDefinition } from '../../types/tools.js';
import { ToolCategory } from '../../types/tools.js';
import { MCPError } from '../../types/errors.js';
import { getPinnedSiteId } from '../../dashboard/auth.js';
import { sitesStore } from '../../dashboard/services/sites-store.js';
import { backlinksStore, type BacklinkLink, type BacklinkStatus } from '../../dashboard/services/backlinks-store.js';
import { httpClient } from '../base.js';

const STATUSES = ['unverified', 'live', 'lost', 'unreachable'] as const;
const TARGET_CONCURRENCY = 5;
const MAX_TARGETS_PER_CALL = 200;

const schema = z.object({
  siteId: z.string().uuid().describe('Site (client) ID'),
  status: z.array(z.enum(STATUSES)).optional().describe('Only rows with these statuses (default: all)'),
  limit: z.number().int().min(1).max(1000).default(200).describe('Maximum rows returned'),
  checkTargets: z.boolean().default(true).describe('Check each link target on the site (headers only) and flag 404/410'),
  brokenTargetsOnly: z.boolean().default(false).describe('Only rows linking to a broken target (implies checkTargets)'),
});

type Input = z.infer<typeof schema>;

type TargetStatus = 'broken' | 'redirected' | 'ok' | 'unknown' | 'unreachable';

interface ListedLink extends BacklinkLink {
  targetStatus?: TargetStatus;
}

interface ListedBacklink {
  sourceUrl: string;
  status: BacklinkStatus;
  lastCrawled: string | null;
  verifiedAt: string | null;
  lastError: string | null;
  links: ListedLink[];
}

interface Output {
  siteId: string;
  summary: Record<BacklinkStatus, number>;
  brokenTargets: number;
  /** Distinct own-site targets left unchecked because of the per-call cap. */
  uncheckedTargets: number;
  items: ListedBacklink[];
}

function bareHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, '');
}

/**
 * The URL to request for a stored target, or null when it is not a page of the client's site:
 * same host (ignoring www.), same port, http(s). Credentials a third party embedded in the link
 * are dropped so they are never sent, and the #fragment is irrelevant to the status.
 */
function ownSiteRequestUrl(target: string, site: URL): string | null {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (bareHost(url.hostname) !== bareHost(site.hostname) || url.port !== site.port) return null;
  url.username = '';
  url.password = '';
  url.hash = '';
  return url.href;
}

/** Stored links come from jsonb: keep only well-formed entries so one bad row cannot fail the call. */
function wellFormedLinks(links: unknown): BacklinkLink[] {
  if (!Array.isArray(links)) return [];
  return links.filter((l): l is BacklinkLink => !!l && typeof (l as BacklinkLink).target === 'string');
}

/** Status of one page of the client's site from its status line only; the body is never read. */
async function targetStatus(url: string): Promise<TargetStatus> {
  try {
    const res = await httpClient.get(url, { maxRedirects: 0, responseType: 'stream' });
    (res.data as { destroy?: () => void } | undefined)?.destroy?.();
    if (res.status === 404 || res.status === 410) return 'broken';
    if (res.status >= 300 && res.status < 400) return 'redirected';
    if (res.status >= 200 && res.status < 300) return 'ok';
    return 'unknown';
  } catch {
    return 'unreachable';
  }
}

async function checkAll(urls: string[]): Promise<Map<string, TargetStatus>> {
  const results = new Map<string, TargetStatus>();
  let next = 0;
  const worker = async () => {
    while (next < urls.length) {
      const url = urls[next++];
      results.set(url, await targetStatus(url));
    }
  };
  await Promise.all(Array.from({ length: Math.min(TARGET_CONCURRENCY, urls.length) }, worker));
  return results;
}

export const backlinksListTool: ToolDefinition<Input, Output> = {
  name: 'backlinks_list',
  description:
    'Lists a site\'s backlinks (imported and verified) with a summary by status, and flags links whose target page on the site returns 404/410 — the most urgent links to recover with a 301. Only the client\'s own site is requested.',
  category: ToolCategory.SEO,
  inputSchema: schema,

  async handler(input): Promise<Output> {
    const pinned = getPinnedSiteId()?.trim().toLowerCase();
    if (pinned && input.siteId.toLowerCase() !== pinned) {
      throw MCPError.validationError('This server is pinned to another site; use the pinned siteId');
    }
    const site = await sitesStore.get(input.siteId);
    if (!site) throw MCPError.validationError(`Site not found: ${input.siteId}`);
    const siteUrl = new URL(site.primaryUrl);

    const [summary, rows] = await Promise.all([
      backlinksStore.summary(input.siteId),
      backlinksStore.listFiltered(input.siteId, { statuses: input.status, limit: input.limit }),
    ]);

    const linksByRow = rows.map(r => wellFormedLinks(r.links));
    const statusByTarget = new Map<string, TargetStatus>();
    let uncheckedTargets = 0;
    if (input.checkTargets || input.brokenTargetsOnly) {
      // Distinct stored targets on the client's site, in row then link order.
      const requestUrlByTarget = new Map<string, string>();
      for (const target of new Set(linksByRow.flat().map(l => l.target))) {
        const requestUrl = ownSiteRequestUrl(target, siteUrl);
        if (requestUrl) requestUrlByTarget.set(target, requestUrl);
      }
      const targets = [...requestUrlByTarget.keys()];
      uncheckedTargets = Math.max(0, targets.length - MAX_TARGETS_PER_CALL);
      const checked = targets.slice(0, MAX_TARGETS_PER_CALL);
      const byRequestUrl = await checkAll([...new Set(checked.map(t => requestUrlByTarget.get(t)!))]);
      for (const target of checked) statusByTarget.set(target, byRequestUrl.get(requestUrlByTarget.get(target)!)!);
    }

    let brokenTargets = 0;
    let items: ListedBacklink[] = rows.map((r, index) => ({
      sourceUrl: r.sourceUrl,
      status: r.status,
      lastCrawled: r.lastCrawled,
      verifiedAt: r.verifiedAt,
      lastError: r.lastError,
      links: linksByRow[index].map(link => {
        const status = statusByTarget.get(link.target);
        if (status === 'broken') brokenTargets++;
        return status ? { ...link, targetStatus: status } : { ...link };
      }),
    }));
    if (input.brokenTargetsOnly) items = items.filter(i => i.links.some(l => l.targetStatus === 'broken'));

    return { siteId: input.siteId, summary, brokenTargets, uncheckedTargets, items };
  },
};
