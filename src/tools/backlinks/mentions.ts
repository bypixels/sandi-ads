/**
 * mentions_find_unlinked — pages that mention the brand without linking to the site.
 *
 * Privacy (user decision): Brave receives only `"<brand>" -site:<site host>`. Result pages are
 * visited with the same polite fetch as backlinks_verify (robots.txt on every hop, SSRF guard,
 * size caps, 3 at a time). Nothing is stored: the output is a worklist for outreach.
 */

import { z } from 'zod';
import * as cheerio from 'cheerio';
import type { ToolDefinition } from '../../types/tools.js';
import { ToolCategory } from '../../types/tools.js';
import { MCPError } from '../../types/errors.js';
import { getPinnedSiteId } from '../../dashboard/auth.js';
import { sitesStore } from '../../dashboard/services/sites-store.js';
import { createServiceLogger } from '../../utils/logger.js';
import { braveSearch, type WebResult } from '../search/web.js';
import { bareHost, createRobotsCache, politeGet } from './polite-fetch.js';

const log = createServiceLogger('backlinks');

const BRAVE_PAGE_SIZE = 20;
const BRAVE_MAX_PAGE = 9;
const CONCURRENCY = 3;
const SNIPPET_CHARS = 200;
const SNIPPET_LEAD = 80;

const schema = z.object({
  siteId: z.string().uuid().describe('Site (client) ID'),
  brand: z.string().min(1).max(100).optional().describe('Brand name to look for (default: the site name)'),
  maxResults: z.number().int().min(1).max(50).default(20).describe('Distinct search results to visit'),
});

type Input = z.infer<typeof schema>;

type Outcome = 'unlinked' | 'linked' | 'noMention' | 'notChecked' | 'unreachable' | 'redirectsToSite';

interface UnlinkedMention {
  url: string;
  title: string;
  snippet: string;
}

interface Output {
  siteId: string;
  query: string;
  searched: number;
  unlinked: UnlinkedMention[];
  counts: Record<Outcome, number>;
}

/** Case- and accent-insensitive form of one character (may be empty for combining marks). */
function fold(char: string): string {
  return char.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

const BLOCK_ELEMENTS = new Set([
  'p', 'div', 'li', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'td', 'th', 'tr', 'section', 'article', 'header',
  'footer', 'aside', 'nav', 'blockquote', 'pre', 'dd', 'dt', 'figcaption', 'main', 'ul', 'ol', 'table',
]);
const HIDDEN_ELEMENTS = new Set(['script', 'style', 'noscript', 'template']);

/** Marks a block boundary: words never run together across it and a brand never spans it. */
const BLOCK_BREAK = '\u0001';

interface DomNode {
  type: string;
  name?: string;
  data?: string;
  children?: DomNode[];
}

/**
 * Visible text of an HTML page in one pass over the parsed tree (no DOM mutation, so the cost is
 * linear in the page size): scripts, styles, noscript and templates skipped, block elements
 * wrapped in BLOCK_BREAK, whitespace collapsed. An explicit stack avoids deep recursion.
 */
function visibleText($: cheerio.CheerioAPI): string {
  const parts: string[] = [];
  const start = ($('body')[0] ?? $.root()[0]) as unknown as DomNode;
  const stack: Array<DomNode | typeof BLOCK_BREAK> = [...(start.children ?? [])].reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node === BLOCK_BREAK) {
      parts.push(BLOCK_BREAK);
      continue;
    }
    if (node.type === 'text') {
      parts.push(node.data ?? '');
      continue;
    }
    const name = node.name?.toLowerCase() ?? '';
    if (!node.children || HIDDEN_ELEMENTS.has(name) || node.type === 'script' || node.type === 'style') {
      if (BLOCK_ELEMENTS.has(name)) parts.push(BLOCK_BREAK);
      continue;
    }
    const block = BLOCK_ELEMENTS.has(name);
    if (block) parts.push(BLOCK_BREAK);
    if (block) stack.push(BLOCK_BREAK);
    for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]);
  }
  return parts.join('').replace(/\s+/g, ' ').trim();
}

const WORD_CHAR = /[\p{L}\p{N}]/u;

/** Snippet (at most SNIPPET_CHARS characters) around the first folded match of `brand`, or null. */
function findMention(text: string, brand: string): string | null {
  const chars = Array.from(text);
  const starts: number[] = [];
  let folded = '';
  for (const char of chars) {
    starts.push(folded.length);
    folded += fold(char);
  }
  const needle = Array.from(brand.replace(/\s+/g, ' ').trim()).map(fold).join('');
  if (!needle) return null;
  // Whole-word match: "Luna" must not match inside "Lunatic".
  let at = folded.indexOf(needle);
  while (at !== -1 && (WORD_CHAR.test(folded[at - 1] ?? '') || WORD_CHAR.test(folded[at + needle.length] ?? ''))) {
    at = folded.indexOf(needle, at + 1);
  }
  if (at === -1) return null;
  let charIndex = 0;
  while (charIndex + 1 < starts.length && starts[charIndex + 1] <= at) charIndex++;
  const from = Math.max(0, charIndex - SNIPPET_LEAD);
  return chars.slice(from, from + SNIPPET_CHARS).join('').replaceAll(BLOCK_BREAK, ' ').replace(/\s+/g, ' ').trim();
}

function linksToSite($: cheerio.CheerioAPI, pageUrl: string, siteHost: string): boolean {
  return $('a[href]').toArray().some(el => {
    try {
      const target = new URL($(el).attr('href') ?? '', pageUrl);
      return ['http:', 'https:'].includes(target.protocol) && bareHost(target.href) === siteHost;
    } catch {
      return false;
    }
  });
}

/** The site's host or any of its subdomains (bare: no www., no trailing dot). */
function isOwnHost(host: string, siteHost: string): boolean {
  return host === siteHost || host.endsWith(`.${siteHost}`);
}

/** Distinct third-party result pages, paging through Brave until `max` or a short page. */
async function collectResults(query: string, siteHost: string, max: number): Promise<WebResult[]> {
  const seen = new Set<string>();
  const collected: WebResult[] = [];
  for (let page = 0; page <= BRAVE_MAX_PAGE && collected.length < max; page++) {
    const results = await braveSearch(query, BRAVE_PAGE_SIZE, page);
    for (const result of results) {
      if (collected.length >= max) break;
      let url: URL;
      try {
        url = new URL(result.url);
      } catch {
        continue;
      }
      url.hash = '';
      if (!['http:', 'https:'].includes(url.protocol) || isOwnHost(bareHost(url.href), siteHost) || seen.has(url.href)) continue;
      seen.add(url.href);
      collected.push({ ...result, url: url.href });
    }
    if (results.length < BRAVE_PAGE_SIZE) break;
  }
  return collected;
}

export const mentionsFindUnlinkedTool: ToolDefinition<Input, Output> = {
  name: 'mentions_find_unlinked',
  description:
    'Finds web pages that mention the brand but do not link to the site (Brave Search; requires BRAVE_SEARCH_API_KEY). Only "<brand>" -site:<domain> is sent to Brave; result pages are visited politely (robots.txt, 3 at a time). Returns the unlinked mentions with a snippet, ready for outreach.',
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
    const cleaned = (input.brand ?? site.name).replace(/"/g, '').replace(/\s+/g, ' ').trim();
    const brand = Array.from(cleaned).slice(0, 100).join('').trim();
    if (!brand) throw MCPError.validationError('brand is empty after removing quotes');

    const query = `"${brand}" -site:${siteHost}`;
    const results = await collectResults(query, siteHost, input.maxResults);

    const robotsFor = createRobotsCache();
    const counts: Record<Outcome, number> = { unlinked: 0, linked: 0, noMention: 0, notChecked: 0, unreachable: 0, redirectsToSite: 0 };
    const found: Array<UnlinkedMention | null> = new Array(results.length).fill(null);
    let next = 0;
    const worker = async () => {
      while (next < results.length) {
        const index = next++;
        const result = results[index];
        const page = await politeGet(result.url, robotsFor, host => isOwnHost(host, siteHost));
        if (page.kind === 'notChecked') { counts.notChecked++; continue; }
        if (page.kind === 'unreachable') { counts.unreachable++; continue; }
        if (page.kind === 'redirectsToHost') { counts.redirectsToSite++; continue; }
        if (page.status < 200 || page.status >= 300) { counts.unreachable++; continue; }
        const $ = cheerio.load(page.body); // parsed once for both checks
        const snippet = findMention(visibleText($), brand);
        if (!snippet) { counts.noMention++; continue; }
        if (linksToSite($, page.url, siteHost)) { counts.linked++; continue; }
        counts.unlinked++;
        found[index] = { url: result.url, title: result.title, snippet };
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, results.length) }, worker));

    const unlinked = found.filter((m): m is UnlinkedMention => m !== null);
    log.info('Unlinked mentions', { siteId: input.siteId, searched: results.length, ...counts });
    return { siteId: input.siteId, query, searched: results.length, unlinked, counts };
  },
};
