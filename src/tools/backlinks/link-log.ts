/**
 * Link log tools: record earned links and mentions, and report them the way the backlink plan
 * asks — recovered separately from new, linking sites as well as total links, unlinked mentions too.
 * Local data only: nothing is fetched or sent anywhere.
 */

import { z } from 'zod';
import type { ToolDefinition } from '../../types/tools.js';
import { ToolCategory } from '../../types/tools.js';
import { MCPError } from '../../types/errors.js';
import { getPinnedSiteId } from '../../dashboard/auth.js';
import { sitesStore, type Site } from '../../dashboard/services/sites-store.js';
import { linkLogStore, type LinkKind, type LinkLogEntry, type LinkTactic } from '../../dashboard/services/link-log-store.js';
import { bareHost } from './polite-fetch.js';

const KINDS = ['recovered', 'new', 'mention'] as const;
const TACTICS = ['broken-link', 'unlinked-mention', 'listicle', 'resource-page', 'outreach', 'other'] as const;

/** Shape-level date check (real calendar validity is checked in the handler). */
const ISO_DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
/** Long tracking URLs would exceed Postgres' index row size; reject them with a clear message. */
const MAX_URL_CHARS = 2048;
const httpUrl = z.string().max(MAX_URL_CHARS).url().regex(/^https?:\/\//i, 'must be an http(s) URL');

function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * The calendar date where it is latest on Earth (UTC+14). A date is only "in the future" when it
 * is still future there, so a server running in UTC never rejects today's date for a user whose
 * evening has already crossed midnight UTC.
 */
function latestTodayIso(): string {
  return new Date(Date.now() + 14 * 3_600_000).toISOString().slice(0, 10);
}

function isRealDate(text: string): boolean {
  const ms = Date.parse(`${text}T00:00:00Z`);
  return !Number.isNaN(ms) && Number(text.slice(0, 4)) >= 1 && new Date(ms).toISOString().slice(0, 10) === text;
}

/** No #fragment and no credentials, so the same page is always stored the same way. */
function normalizeUrl(raw: string): string {
  const url = new URL(raw);
  url.hash = '';
  url.username = '';
  url.password = '';
  return url.href;
}

function cleanText(value: string | undefined): string | null {
  const text = (value ?? '').replace(/\s+/g, ' ').trim();
  return text === '' ? null : text;
}

/** Notes keep their line breaks; only surrounding whitespace is trimmed. */
function cleanNotes(value: string | undefined): string | null {
  const text = (value ?? '').trim();
  return text === '' ? null : text;
}

async function resolveSite(siteId: string): Promise<Site> {
  const pinned = getPinnedSiteId()?.trim().toLowerCase();
  if (pinned && siteId.toLowerCase() !== pinned) {
    throw MCPError.validationError('This server is pinned to another site; use the pinned siteId');
  }
  const site = await sitesStore.get(siteId);
  if (!site) throw MCPError.validationError(`Site not found: ${siteId}`);
  return site;
}

const logSchema = z.object({
  siteId: z.string().uuid().describe('Site (client) ID'),
  sourceUrl: httpUrl.describe('Page on another site that links to (or mentions) the site'),
  kind: z.enum(KINDS).describe('recovered (a lost link brought back), new, or mention (unlinked mention)'),
  targetUrl: httpUrl.optional().describe('Page of the site the link points to (required unless kind is mention)'),
  anchor: z.string().max(300).optional().describe('Anchor text (kept when re-logging without it)'),
  rel: z.string().max(100).optional().describe('rel attribute, e.g. nofollow, sponsored, ugc (kept when re-logging without it)'),
  tactic: z.enum(TACTICS).optional().describe('How it was earned (default: other; kept when re-logging)'),
  acquiredOn: z.string().regex(ISO_DATE, 'must be YYYY-MM-DD').optional()
    .describe('Date earned (default: today for a new entry; kept when re-logging without it)'),
  notes: z.string().max(500).optional().describe('Free notes (kept when re-logging without them)'),
});

type LogInput = z.infer<typeof logSchema>;

export const backlinksLogLinkTool: ToolDefinition<LogInput, { entry: LinkLogEntry; created: boolean }> = {
  name: 'backlinks_log_link',
  description:
    'Records an earned link (recovered or new) or an unlinked mention in the site\'s link log: source page, target page, anchor, rel, tactic and date. Logging the same source and target again updates the entry; optional fields left out keep their stored values. Local only.',
  category: ToolCategory.SEO,
  inputSchema: logSchema,

  async handler(input) {
    const site = await resolveSite(input.siteId);
    const siteHost = bareHost(site.primaryUrl);

    if (input.kind === 'mention' && input.targetUrl) throw MCPError.validationError('A mention has no targetUrl');
    if (input.kind !== 'mention' && !input.targetUrl) throw MCPError.validationError('targetUrl is required for recovered and new links');
    const sourceHost = bareHost(input.sourceUrl);
    if (sourceHost === siteHost || sourceHost.endsWith(`.${siteHost}`)) {
      throw MCPError.validationError('sourceUrl must be on another site, not the site itself');
    }
    if (input.targetUrl && bareHost(input.targetUrl) !== siteHost) {
      throw MCPError.validationError('targetUrl must be a page of the site');
    }
    const acquiredOn = input.acquiredOn ?? null;
    if (acquiredOn !== null && (!isRealDate(acquiredOn) || acquiredOn > latestTodayIso())) {
      throw MCPError.validationError('acquiredOn must be a real date, not in the future');
    }

    return linkLogStore.upsert(input.siteId, {
      sourceUrl: normalizeUrl(input.sourceUrl),
      targetUrl: input.targetUrl ? normalizeUrl(input.targetUrl) : null,
      kind: input.kind as LinkKind,
      anchor: cleanText(input.anchor),
      rel: cleanText(input.rel),
      tactic: (input.tactic ?? null) as LinkTactic | null,
      acquiredOn,
      notes: cleanNotes(input.notes),
    }, todayIso());
  },
};

const reportSchema = z.object({
  siteId: z.string().uuid().describe('Site (client) ID'),
  from: z.string().regex(ISO_DATE, 'must be YYYY-MM-DD').optional().describe('First acquired date included'),
  to: z.string().regex(ISO_DATE, 'must be YYYY-MM-DD').optional().describe('Last acquired date included'),
  limit: z.number().int().min(1).max(500).default(50).describe('Latest entries to list'),
});

type ReportInput = z.infer<typeof reportSchema>;

type KindCounts = Record<LinkKind, number>;

interface ReportOutput {
  siteId: string;
  totals: Record<LinkKind, { links: number; linkingSites: number }>;
  byTactic: Partial<Record<LinkTactic, number>>;
  byMonth: Record<string, KindCounts>;
  entries: LinkLogEntry[];
}

export const backlinksLinkReportTool: ToolDefinition<ReportInput, ReportOutput> = {
  name: 'backlinks_link_report',
  description:
    'Reports the site\'s link log: links and distinct linking sites per kind (recovered, new, mention), counts by tactic and by month, and the latest entries. Read-only.',
  category: ToolCategory.SEO,
  inputSchema: reportSchema,

  async handler(input) {
    await resolveSite(input.siteId);
    for (const [field, value] of [['from', input.from], ['to', input.to]] as const) {
      if (value && !isRealDate(value)) throw MCPError.validationError(`${field} must be a real date`);
    }
    if (input.from && input.to && input.from > input.to) throw MCPError.validationError('from must not be after to');

    const entries = await linkLogStore.listRange(input.siteId, { from: input.from, to: input.to });
    const hosts: Record<LinkKind, Set<string>> = { recovered: new Set(), new: new Set(), mention: new Set() };
    const totals = { recovered: { links: 0, linkingSites: 0 }, new: { links: 0, linkingSites: 0 }, mention: { links: 0, linkingSites: 0 } };
    const byTactic: Partial<Record<LinkTactic, number>> = {};
    const byMonth: Record<string, KindCounts> = {};
    for (const entry of entries) {
      totals[entry.kind].links++;
      hosts[entry.kind].add(bareHost(entry.sourceUrl));
      byTactic[entry.tactic] = (byTactic[entry.tactic] ?? 0) + 1;
      const month = entry.acquiredOn.slice(0, 7);
      byMonth[month] ??= { recovered: 0, new: 0, mention: 0 };
      byMonth[month][entry.kind]++;
    }
    for (const kind of KINDS) totals[kind].linkingSites = hosts[kind].size;

    const sortedMonths = Object.fromEntries(Object.entries(byMonth).sort(([a], [b]) => a.localeCompare(b)));
    const latest = [...entries].sort((a, b) => b.acquiredOn.localeCompare(a.acquiredOn)).slice(0, input.limit);
    return { siteId: input.siteId, totals, byTactic, byMonth: sortedMonths, entries: latest };
  },
};
