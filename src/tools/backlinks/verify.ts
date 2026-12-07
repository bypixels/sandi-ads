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
import { compileRobots, isAllowedByCompiled, type CompiledRobots } from './robots.js';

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

const MAX_HOPS = 5;
const MAX_ANCHOR_CHARS = 300;
const MAX_REL_CHARS = 100;
const MAX_TARGET_CHARS = 2048;

/** Error codes meaning the linking site itself cannot be reached (not just its robots.txt). */
const SITE_DOWN_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED',
  'EHOSTUNREACH', 'ENETUNREACH', 'ERR_SSRF_BLOCKED',
]);

class TooManyRedirectsError extends Error {
  readonly code = 'ERR_TOO_MANY_REDIRECTS';
  constructor() {
    super(`Too many redirects (more than ${MAX_HOPS})`);
  }
}

/** Codes along the error's cause chain (axios wraps the guard's error as `cause`). */
function errorCodes(error: unknown): string[] {
  const codes: string[] = [];
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') codes.push(code);
    current = (current as { cause?: unknown }).cause;
  }
  return codes;
}

function isSiteDown(error: unknown): boolean {
  return errorCodes(error).some(code => SITE_DOWN_CODES.has(code));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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

/** GET without automatic redirects; 3xx responses are returned so each hop can be checked. */
function getOnce(url: string, maxBytes: number) {
  return httpClient.get(url, { maxRedirects: 0, maxContentLength: maxBytes, responseType: 'text' });
}

type Redirect = { next: string } | { invalid: string } | null;

/** The next hop of a 3xx response; a malformed or non-http(s) Location is reported, never thrown. */
function redirectTarget(res: { status: number; headers: Record<string, unknown> }, from: string): Redirect {
  const location = res.headers.location;
  if (res.status < 300 || res.status >= 400 || typeof location !== 'string') return null;
  let next: URL;
  try {
    next = new URL(location, from);
  } catch {
    return { invalid: 'Invalid redirect target' };
  }
  if (next.protocol !== 'http:' && next.protocol !== 'https:') return { invalid: `Unsupported redirect protocol ${next.protocol}` };
  return { next: next.href };
}

/** At most `max` characters (code points), so an emoji or other surrogate pair is never split. */
function truncateChars(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max).join('') : text;
}

type RobotsResult =
  | { kind: 'rules'; compiled: CompiledRobots }
  | { kind: 'deny'; reason: string }
  | { kind: 'down'; error: string };

/**
 * robots.txt for an origin, parsed once. A 4xx except 429 allows everything; 5xx, 429, oversized,
 * looping or over-long rule sets mean "not checked"; only DNS/connection/timeout codes and the
 * SSRF block mean the site is down.
 */
async function fetchRobots(origin: string): Promise<RobotsResult> {
  try {
    let current = `${origin}/robots.txt`;
    for (let hop = 0; ; hop++) {
      const res = await getOnce(current, MAX_ROBOTS_BYTES);
      const redirect = redirectTarget(res, current);
      if (redirect && 'invalid' in redirect) return { kind: 'deny', reason: 'robots.txt could not be read' };
      if (redirect) {
        if (hop >= MAX_HOPS) throw new TooManyRedirectsError();
        current = redirect.next;
        continue;
      }
      if (res.status >= 400 && res.status < 500 && res.status !== 429) return { kind: 'rules', compiled: { rules: [] } };
      if (res.status < 200 || res.status >= 300) return { kind: 'deny', reason: 'robots.txt could not be read' };
      const compiled = compileRobots(typeof res.data === 'string' ? res.data : '', ROBOTS_TOKEN);
      return compiled ? { kind: 'rules', compiled } : { kind: 'deny', reason: 'robots.txt has too many rules' };
    }
  } catch (error) {
    return isSiteDown(error) ? { kind: 'down', error: messageOf(error) } : { kind: 'deny', reason: 'robots.txt could not be read' };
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
    if (target.href.length > MAX_TARGET_CHARS) continue;
    const rel = truncateChars(($(el).attr('rel') ?? '').trim(), MAX_REL_CHARS);
    const anchor = truncateChars($(el).text().replace(/\s+/g, ' ').trim(), MAX_ANCHOR_CHARS);
    links.push({ target: target.href, anchor, ...(rel ? { rel } : {}) });
  }
  return links;
}

type VisitResult = Verdict | { notChecked: string };

/** Visits a linking page hop by hop, checking robots.txt for every URL before requesting it. */
async function visitPage(start: string, siteHost: string, robotsFor: (origin: string) => Promise<RobotsResult>): Promise<VisitResult> {
  let current = start;
  for (let hop = 0; ; hop++) {
    const url = new URL(current);
    const robots = await robotsFor(url.origin);
    if (robots.kind === 'down') return { status: 'unreachable', links: [], lastError: robots.error };
    const where = hop === 0 ? 'this page' : 'a redirect target';
    if (robots.kind === 'deny') return { notChecked: hop === 0 ? robots.reason : `${robots.reason} for a redirect target` };
    if (!isAllowedByCompiled(robots.compiled, `${url.pathname}${url.search}`)) return { notChecked: `robots.txt disallows ${where}` };

    let res;
    try {
      res = await getOnce(current, MAX_PAGE_BYTES);
    } catch (error) {
      return { status: 'unreachable', links: [], lastError: messageOf(error) };
    }
    const redirect = redirectTarget(res, current);
    if (redirect && 'invalid' in redirect) return { status: 'unreachable', links: [], lastError: redirect.invalid };
    // An expired or merged linking domain that now forwards to the client is not a backlink: its
    // own navigation links would otherwise count as live. The client's site is never requested.
    if (redirect && bareHost(redirect.next) === siteHost) {
      return { status: 'lost', links: [], lastError: 'Linking page now redirects to the site itself' };
    }
    if (redirect) {
      if (hop >= MAX_HOPS) return { status: 'unreachable', links: [], lastError: new TooManyRedirectsError().message };
      current = redirect.next;
      continue;
    }
    if (res.status === 404 || res.status === 410) return { status: 'lost', links: [], lastError: `HTTP ${res.status}` };
    if (res.status < 200 || res.status >= 300) return { status: 'unreachable', links: [], lastError: `HTTP ${res.status}` };
    const links = extractLinks(typeof res.data === 'string' ? res.data : '', current, siteHost);
    return { status: links.length > 0 ? 'live' : 'lost', links, lastError: null };
  }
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
    const robotsByOrigin = new Map<string, Promise<RobotsResult>>();
    const robotsFor = (origin: string) => {
      if (!robotsByOrigin.has(origin)) robotsByOrigin.set(origin, fetchRobots(origin));
      return robotsByOrigin.get(origin)!;
    };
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
