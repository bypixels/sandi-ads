import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ upsert: vi.fn(), listRange: vi.fn(), getSite: vi.fn() }));
vi.mock('../../src/dashboard/services/link-log-store.js', () => ({
  linkLogStore: { upsert: mocks.upsert, listRange: mocks.listRange },
}));
vi.mock('../../src/dashboard/services/sites-store.js', () => ({ sitesStore: { get: mocks.getSite } }));

import { backlinksLogLinkTool, backlinksLinkReportTool } from '../../src/tools/backlinks/link-log.js';
import { registerAllTools, toolRegistry } from '../../src/tools/index.js';
import { isMutatingTool } from '../../src/dashboard/services/mutations.js';
import { httpClient, guardedAxios } from '../../src/tools/base.js';

const SITE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

beforeEach(() => {
  mocks.getSite.mockResolvedValue({ id: SITE, name: 'Mi Marca', primaryUrl: 'https://www.mi-marca.example/', bindings: {} });
  mocks.upsert.mockImplementation(async (_siteId: string, entry: Record<string, unknown>) => ({ entry: { id: 'e1', siteId: SITE, ...entry }, created: true }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const log = (input: Record<string, unknown>) =>
  backlinksLogLinkTool.handler(backlinksLogLinkTool.inputSchema.parse({ siteId: SITE, ...input }) as never);

describe('backlinks_log_link (S44, S45)', () => {
  it('stores a new link with normalised URLs and defaults, and reports created (S45)', async () => {
    const out = await log({
      sourceUrl: 'https://user:pw@Blog.Example/post#comments', targetUrl: 'https://mi-marca.example/guia#top',
      kind: 'new', anchor: '  Guía  completa ', rel: 'nofollow',
    });
    expect(mocks.upsert).toHaveBeenCalledWith(SITE, {
      sourceUrl: 'https://blog.example/post', targetUrl: 'https://mi-marca.example/guia', kind: 'new',
      anchor: 'Guía completa', rel: 'nofollow', tactic: null, acquiredOn: null, notes: null,
    }, today());
    expect(out).toMatchObject({ created: true, entry: { id: 'e1', kind: 'new' } });
  });

  it('reports updated when the store says the entry existed (S45)', async () => {
    mocks.upsert.mockResolvedValueOnce({ entry: { id: 'e1' }, created: false });
    expect((await log({ sourceUrl: 'https://blog.example/p', targetUrl: 'https://www.mi-marca.example/x', kind: 'recovered', tactic: 'broken-link', acquiredOn: '2026-11-30' })).created).toBe(false);
  });

  it('accepts a look-alike host as another site (S45)', async () => {
    await log({ sourceUrl: 'https://notmi-marca.example/p', kind: 'mention' });
    expect(mocks.upsert).toHaveBeenCalledTimes(1);
  });

  it('accepts a date that is already today somewhere on Earth, rejects one that is future everywhere (A4)', async () => {
    const d = new Date(Date.now() + 14 * 3600_000);
    const latest = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    await log({ sourceUrl: 'https://a.example/', kind: 'mention', acquiredOn: latest });
    expect(mocks.upsert).toHaveBeenCalledTimes(1);
    const after = new Date(Date.parse(`${latest}T00:00:00Z`) + 86400_000).toISOString().slice(0, 10);
    await expect(log({ sourceUrl: 'https://a.example/', kind: 'mention', acquiredOn: after })).rejects.toThrow('acquiredOn');
  });

  it('keeps line breaks in notes while trimming them (R3-notes)', async () => {
    await log({ sourceUrl: 'https://a.example/', kind: 'mention', notes: '  línea 1\n  línea 2  ' });
    expect(mocks.upsert.mock.calls[0][1].notes).toBe('línea 1\n  línea 2');
  });

  it.each([['sourceUrl'], ['targetUrl']])('caps %s at 2048 characters in the schema (R4)', field => {
    const long = `https://a.example/${'x'.repeat(2048)}`;
    const input = { siteId: SITE, sourceUrl: 'https://a.example/', kind: 'new', targetUrl: 'https://mi-marca.example/', [field]: long };
    expect(backlinksLogLinkTool.inputSchema.safeParse(input).success).toBe(false);
  });

  it('passes omitted optional fields as null so a re-log keeps stored values (A2)', async () => {
    await log({ sourceUrl: 'https://a.example/', kind: 'new', targetUrl: 'https://mi-marca.example/x', acquiredOn: '2026-11-30' });
    expect(mocks.upsert.mock.calls[0][1]).toMatchObject({ anchor: null, rel: null, tactic: null, notes: null, acquiredOn: '2026-11-30' });
    await log({ sourceUrl: 'https://a.example/', kind: 'new', targetUrl: 'https://mi-marca.example/x' });
    expect(mocks.upsert.mock.calls[1][1].acquiredOn).toBeNull();
  });

  it('logs an unlinked mention without a target (S43, S45)', async () => {
    await log({ sourceUrl: 'https://news.example/a', kind: 'mention', tactic: 'unlinked-mention' });
    expect(mocks.upsert.mock.calls[0][1]).toMatchObject({ kind: 'mention', targetUrl: null, tactic: 'unlinked-mention' });
  });

  it.each([
    [{ sourceUrl: 'https://blog.example/p', kind: 'new' }, 'targetUrl is required'],
    [{ sourceUrl: 'https://blog.example/p', kind: 'mention', targetUrl: 'https://mi-marca.example/' }, 'mention has no targetUrl'],
    [{ sourceUrl: 'https://blog.example/p', kind: 'new', targetUrl: 'https://other.example/' }, 'targetUrl must be a page of the site'],
    [{ sourceUrl: 'https://blog.mi-marca.example/p', kind: 'new', targetUrl: 'https://mi-marca.example/' }, 'sourceUrl must be on another site'],
    [{ sourceUrl: 'https://blog.example/p', kind: 'new', targetUrl: 'https://mi-marca.example/', acquiredOn: '2026-02-30' }, 'acquiredOn'],
    [{ sourceUrl: 'https://blog.example/p', kind: 'new', targetUrl: 'https://mi-marca.example/', acquiredOn: '2999-01-01' }, 'acquiredOn'],
    [{ sourceUrl: 'https://WWW.Mi-Marca.example./p', kind: 'new', targetUrl: 'https://mi-marca.example/' }, 'sourceUrl must be on another site'],
    [{ sourceUrl: 'https://a.b.mi-marca.example/p', kind: 'mention' }, 'sourceUrl must be on another site'],
    [{ sourceUrl: 'https://blog.example/p', kind: 'new', targetUrl: 'https://blog.mi-marca.example/' }, 'targetUrl must be a page of the site'],
    [{ sourceUrl: 'https://blog.example/p', kind: 'mention', acquiredOn: '2023-02-29' }, 'acquiredOn'],
    [{ sourceUrl: 'https://blog.example/p', kind: 'mention', acquiredOn: '0000-01-01' }, 'acquiredOn'],
  ])('rejects %j without writing (S45)', async (input, message) => {
    await expect(log(input)).rejects.toThrow(message);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it.each([
    [{ sourceUrl: 'ftp://a.example/', kind: 'new' }], [{ sourceUrl: 'nope', kind: 'new' }], [{ sourceUrl: 'https://a.example/', kind: 'bogus' }],
    [{ sourceUrl: 'https://a.example/', kind: 'mention', tactic: 'bogus' }], [{ sourceUrl: 'https://a.example/', kind: 'mention', anchor: 'x'.repeat(301) }],
    [{ sourceUrl: 'https://a.example/', kind: 'mention', notes: 'x'.repeat(501) }], [{ sourceUrl: 'https://a.example/', kind: 'mention', rel: 'x'.repeat(101) }],
  ])('schema rejects %j (S45)', bad => {
    expect(backlinksLogLinkTool.inputSchema.safeParse({ siteId: SITE, ...bad }).success).toBe(false);
  });

  it('refuses another site than the pinned one and an unknown site', async () => {
    vi.stubEnv('SANDI_ADS_SITE_ID', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
    await expect(log({ sourceUrl: 'https://a.example/', kind: 'mention' })).rejects.toThrow('pinned');
    vi.stubEnv('SANDI_ADS_SITE_ID', '');
    mocks.getSite.mockResolvedValueOnce(undefined);
    await expect(log({ sourceUrl: 'https://a.example/', kind: 'mention' })).rejects.toThrow('Site not found');
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('never makes a network request (S45)', async () => {
    const a = vi.spyOn(httpClient, 'request');
    const b = vi.spyOn(guardedAxios, 'request');
    await log({ sourceUrl: 'https://a.example/', kind: 'mention' });
    expect(a).not.toHaveBeenCalled();
    expect(b).not.toHaveBeenCalled();
  });
});

const entry = (sourceUrl: string, kind: string, acquiredOn: string, tactic = 'other') =>
  ({ id: sourceUrl + acquiredOn, siteId: SITE, sourceUrl, targetUrl: kind === 'mention' ? null : 'https://mi-marca.example/', anchor: null, kind, rel: null, tactic, acquiredOn, notes: null });

const report = (input: Record<string, unknown> = {}) =>
  backlinksLinkReportTool.handler(backlinksLinkReportTool.inputSchema.parse({ siteId: SITE, ...input }) as never);

describe('backlinks_link_report (S46)', () => {
  it('counts links and distinct linking sites per kind, by tactic and by month', async () => {
    mocks.listRange.mockResolvedValueOnce([
      entry('https://a.example/1', 'new', '2026-10-05', 'outreach'),
      entry('https://www.a.example/2', 'new', '2026-11-01', 'outreach'),
      entry('https://b.example/1', 'new', '2026-11-03', 'listicle'),
      entry('https://c.example/x', 'recovered', '2026-11-20', 'broken-link'),
      entry('https://d.example/m', 'mention', '2026-11-21', 'unlinked-mention'),
    ]);
    const out = await report();
    expect(out.totals).toEqual({
      new: { links: 3, linkingSites: 2 },
      recovered: { links: 1, linkingSites: 1 },
      mention: { links: 1, linkingSites: 1 },
    });
    expect(out.byTactic).toEqual({ outreach: 2, listicle: 1, 'broken-link': 1, 'unlinked-mention': 1 });
    expect(out.byMonth).toEqual({
      '2026-10': { new: 1, recovered: 0, mention: 0 },
      '2026-11': { new: 2, recovered: 1, mention: 1 },
    });
    expect(out.entries.map(e => e.acquiredOn)).toEqual(['2026-11-21', '2026-11-20', '2026-11-03', '2026-11-01', '2026-10-05']);
  });

  it('merges www. and trailing-dot hosts but counts subdomains as separate linking sites (S46)', async () => {
    mocks.listRange.mockResolvedValueOnce([
      entry('https://WWW.A.example./1', 'new', '2026-11-01'), entry('https://a.example/2', 'new', '2026-11-02'), entry('https://b.a.example/1', 'new', '2026-11-03'),
    ]);
    expect((await report()).totals.new).toEqual({ links: 3, linkingSites: 2 });
  });

  it('accepts a single-day range and rejects a year-0 date with a validation error (S46, A1)', async () => {
    mocks.listRange.mockResolvedValueOnce([]);
    await report({ from: '2026-11-01', to: '2026-11-01' });
    expect(mocks.listRange).toHaveBeenCalledWith(SITE, { from: '2026-11-01', to: '2026-11-01' });
    await expect(report({ from: '0000-01-01' })).rejects.toThrow('real date');
  });

  it('passes the date range to the store and limits the entries list (S46)', async () => {
    mocks.listRange.mockResolvedValueOnce([entry('https://a.example/1', 'new', '2026-11-01'), entry('https://a.example/2', 'new', '2026-11-02')]);
    const out = await report({ from: '2026-11-01', to: '2026-11-30', limit: 1 });
    expect(mocks.listRange).toHaveBeenCalledWith(SITE, { from: '2026-11-01', to: '2026-11-30' });
    expect(out.entries).toHaveLength(1);
    expect(out.totals.new.links).toBe(2);
  });

  it.each([[{ from: '2026-13-01' }], [{ to: 'ayer' }], [{ limit: 0 }], [{ limit: 501 }]])('schema rejects %j (S46)', bad => {
    expect(backlinksLinkReportTool.inputSchema.safeParse({ siteId: SITE, ...bad }).success).toBe(false);
  });

  it('rejects from after to without reading', async () => {
    await expect(report({ from: '2026-12-01', to: '2026-11-01' })).rejects.toThrow('from');
    expect(mocks.listRange).not.toHaveBeenCalled();
  });
});

describe('registration (S47)', () => {
  it('registers both tools as non-mutating', () => {
    registerAllTools();
    expect(toolRegistry.get('backlinks_log_link')).toBe(backlinksLogLinkTool);
    expect(toolRegistry.get('backlinks_link_report')).toBe(backlinksLinkReportTool);
    expect(isMutatingTool('backlinks_log_link')).toBe(false);
    expect(isMutatingTool('backlinks_link_report')).toBe(false);
  });
});
