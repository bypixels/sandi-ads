import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  upsertImported: vi.fn(),
  getSite: vi.fn(),
}));
vi.mock('../../src/dashboard/services/backlinks-store.js', () => ({
  backlinksStore: { upsertImported: mocks.upsertImported },
}));
vi.mock('../../src/dashboard/services/sites-store.js', () => ({
  sitesStore: { get: mocks.getSite },
}));

import { parseGscLinksCsv } from '../../src/tools/backlinks/gsc-csv.js';
import { backlinksImportGscCsvTool } from '../../src/tools/backlinks/import-gsc.js';
import { registerAllTools, toolRegistry } from '../../src/tools/index.js';
import { isMutatingTool } from '../../src/dashboard/services/mutations.js';
import { httpClient, guardedAxios } from '../../src/tools/base.js';

const SITE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

beforeEach(() => {
  mocks.getSite.mockResolvedValue({ id: SITE, name: 'Client', primaryUrl: 'https://www.client.example/', bindings: {} });
  mocks.upsertImported.mockImplementation(async (_siteId: string, rows: unknown[]) => ({ inserted: rows.length, updated: 0 }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe('parseGscLinksCsv (S19)', () => {
  it('reads the English "Latest links" export with quoted fields and a BOM', () => {
    const csv = '﻿Linking page,Last crawled\r\n'
      + 'https://blog.example/a,2026-11-03\r\n'
      + '"https://news.example/b?x=1,2",2026-10-01\r\n';
    expect(parseGscLinksCsv(csv)).toEqual({
      rows: [
        { sourceUrl: 'https://blog.example/a', lastCrawled: '2026-11-03' },
        { sourceUrl: 'https://news.example/b?x=1,2', lastCrawled: '2026-10-01' },
      ],
      invalid: 0,
      duplicate: 0,
    });
  });

  it('reads the Spanish headers in any column order and normalises parseable dates', () => {
    const csv = 'Último rastreo,Página que enlaza\n"Nov 3, 2026",https://blog.example/a\nnot a date,https://blog.example/b\n';
    expect(parseGscLinksCsv(csv).rows).toEqual([
      { sourceUrl: 'https://blog.example/a', lastCrawled: '2026-11-03' },
      { sourceUrl: 'https://blog.example/b', lastCrawled: null },
    ]);
  });

  it('accepts Source page / Source URL headers case-insensitively', () => {
    expect(parseGscLinksCsv('SOURCE URL\nhttps://a.example/\n').rows).toEqual([{ sourceUrl: 'https://a.example/', lastCrawled: null }]);
    expect(parseGscLinksCsv('source page\nhttps://b.example/\n').rows).toEqual([{ sourceUrl: 'https://b.example/', lastCrawled: null }]);
  });

  it('falls back to the first column holding an http(s) URL when headers are unknown', () => {
    expect(parseGscLinksCsv('Foo,Bar\n12,https://a.example/x\n').rows).toEqual([{ sourceUrl: 'https://a.example/x', lastCrawled: null }]);
  });

  it('counts invalid and duplicate rows', () => {
    const csv = 'Linking page,Last crawled\nhttps://a.example/x,2026-01-01\nftp://a.example/y,2026-01-01\nnot a url,\nhttps://a.example/x,2026-02-01\n\n';
    expect(parseGscLinksCsv(csv)).toEqual({
      rows: [{ sourceUrl: 'https://a.example/x', lastCrawled: '2026-02-01' }],
      invalid: 2,
      duplicate: 1,
    });
  });

  it.each([['2026-02-30'], ['2026-04-31'], ['2026-02-29'], ['0000-01-01'], ['2026-13-01']])('impossible ISO date %s becomes null (S19)', date => {
    expect(parseGscLinksCsv(`Linking page,Last crawled\nhttps://a.example/,${date}\n`).rows).toEqual([{ sourceUrl: 'https://a.example/', lastCrawled: null }]);
  });

  it('treats a quote inside an unquoted field as a literal character (S19)', () => {
    expect(parseGscLinksCsv('Linking page\nhttps://a.example/x"y\nhttps://b.example/\n')).toEqual({
      rows: [{ sourceUrl: 'https://a.example/x%22y', lastCrawled: null }, { sourceUrl: 'https://b.example/', lastCrawled: null }],
      invalid: 0,
      duplicate: 0,
    });
  });

  it('rejects a file with an unterminated quoted field instead of swallowing rows (S19)', () => {
    expect(() => parseGscLinksCsv('Linking page\n"https://a.example/\nhttps://b.example/\n')).toThrow('Unterminated quoted field');
  });

  it.each([
    ['2026-11-03T23:30:00Z', '2026-11-03'],
    ['2026-11-03 08:00', '2026-11-03'],
    ['Nov 3, 2026', '2026-11-03'],
    ['03/11/2026', null],
    ['+010000-01-01', null],
    ['-000001-01-01', null],
  ])('reads date %s as %s, independent of the server timezone (S19)', (text, want) => {
    expect(parseGscLinksCsv(`Linking page,Last crawled\nhttps://a.example/,"${text}"\n`).rows[0].lastCrawled).toBe(want);
  });

  it('keeps a real leap day (S19)', () => {
    expect(parseGscLinksCsv('Linking page,Last crawled\nhttps://a.example/,2024-02-29\n').rows)
      .toEqual([{ sourceUrl: 'https://a.example/', lastCrawled: '2024-02-29' }]);
  });

  it('drops the #fragment so anchors on one page are one row (S20)', () => {
    expect(parseGscLinksCsv('Linking page\nhttps://a.example/x#top\nhttps://a.example/x\n')).toEqual({
      rows: [{ sourceUrl: 'https://a.example/x', lastCrawled: null }], invalid: 0, duplicate: 1,
    });
  });

  it('strips the BOM before a leading date header (S19)', () => {
    expect(parseGscLinksCsv('﻿Last crawled,Linking page\n2026-11-03,https://a.example/\n').rows)
      .toEqual([{ sourceUrl: 'https://a.example/', lastCrawled: '2026-11-03' }]);
  });

  it('header-only file imports nothing; a short row is invalid (S19, S20)', () => {
    expect(parseGscLinksCsv('Linking page,Last crawled\r\n')).toEqual({ rows: [], invalid: 0, duplicate: 0 });
    expect(parseGscLinksCsv('Last crawled,Linking page\n2026-11-03\n').invalid).toBe(1);
  });

  it('handles CRLF, a lone CR and a newline inside quotes (S19)', () => {
    expect(parseGscLinksCsv('Linking page\rhttps://a.example/\r').rows).toHaveLength(1);
    expect(parseGscLinksCsv('Linking page,Note\r\nhttps://a.example/,"x\ny"\r\n').rows).toEqual([{ sourceUrl: 'https://a.example/', lastCrawled: null }]);
  });

  it('reads a semicolon-separated file such as a Spanish Excel export (S19)', () => {
    expect(parseGscLinksCsv('Página que enlaza;Último rastreo\nhttps://a.example/x;2026-11-03\n').rows)
      .toEqual([{ sourceUrl: 'https://a.example/x', lastCrawled: '2026-11-03' }]);
  });

  it('normalises URLs so case-only and default-port variants are one row (S20)', () => {
    expect(parseGscLinksCsv('Linking page\nhttps://A.Example/x\nhttps://a.example:443/x\nhttps://a.example\n')).toEqual({
      rows: [{ sourceUrl: 'https://a.example/x', lastCrawled: null }, { sourceUrl: 'https://a.example/', lastCrawled: null }],
      invalid: 0,
      duplicate: 1,
    });
  });

  it.each([[''], ['Foo,Bar\n1,2\n'], ['just text']])('rejects a file without a linking-page column: %j', csv => {
    expect(() => parseGscLinksCsv(csv)).toThrow('No linking-page column found');
  });

  it('rejects more than 100,000 data rows', () => {
    const csv = 'Linking page\n' + Array.from({ length: 100_001 }, (_, i) => `https://a.example/${i}`).join('\n');
    expect(() => parseGscLinksCsv(csv)).toThrow('at most 100000 rows');
  });
});

const run = (input: Record<string, unknown>) =>
  backlinksImportGscCsvTool.handler(backlinksImportGscCsvTool.inputSchema.parse({ siteId: SITE, ...input }) as never);

describe('backlinks_import_gsc_csv (S19-S21)', () => {
  it('drops internal links (own host, ignoring www) and upserts the rest', async () => {
    const csv = 'Linking page,Last crawled\nhttps://client.example/blog,2026-11-01\nhttps://www.client.example/x,2026-11-01\nhttps://partner.example/p,2026-11-02\nbad,\n';
    const out = await run({ csv });
    expect(mocks.upsertImported).toHaveBeenCalledWith(SITE, [{ sourceUrl: 'https://partner.example/p', lastCrawled: '2026-11-02' }]);
    expect(out).toEqual({ siteId: SITE, inserted: 1, updated: 0, skipped: { invalid: 1, internal: 2, duplicate: 0 } });
  });

  it('reports the store\'s inserted/updated split', async () => {
    mocks.upsertImported.mockResolvedValueOnce({ inserted: 1, updated: 2 });
    const out = await run({ csv: 'Linking page\nhttps://a.example/1\nhttps://a.example/2\nhttps://a.example/3\n' });
    expect(out).toMatchObject({ inserted: 1, updated: 2 });
  });

  it('rejects a malformed file and writes nothing', async () => {
    await expect(run({ csv: 'Foo,Bar\n1,2\n' })).rejects.toThrow('No linking-page column found');
    expect(mocks.upsertImported).not.toHaveBeenCalled();
  });

  it('rejects an unknown site and writes nothing', async () => {
    mocks.getSite.mockResolvedValueOnce(undefined);
    await expect(run({ csv: 'Linking page\nhttps://a.example/\n' })).rejects.toThrow('Site not found');
    expect(mocks.upsertImported).not.toHaveBeenCalled();
  });

  it('refuses a site other than the pinned one and writes nothing', async () => {
    vi.stubEnv('SANDI_ADS_SITE_ID', OTHER);
    const err = await run({ csv: 'Linking page\nhttps://a.example/\n' }).catch((e: unknown) => e as Error);
    expect(err.message).toContain('pinned');
    expect(err.message).not.toContain(OTHER);
    expect(mocks.upsertImported).not.toHaveBeenCalled();
    expect(mocks.getSite).not.toHaveBeenCalled();
  });

  it('never makes a network request (S21)', async () => {
    const a = vi.spyOn(httpClient, 'request');
    const b = vi.spyOn(guardedAxios, 'request');
    await run({ csv: 'Linking page\nhttps://a.example/\n' });
    expect(a).not.toHaveBeenCalled();
    expect(b).not.toHaveBeenCalled();
  });

  it('accepts the pinned site in any letter case (S19)', async () => {
    vi.stubEnv('SANDI_ADS_SITE_ID', SITE);
    await expect(run({ siteId: SITE.toUpperCase(), csv: 'Linking page\nhttps://a.example/\n' })).resolves.toMatchObject({ inserted: 1 });
  });

  it('caps the csv size in the schema (S19)', () => {
    expect(backlinksImportGscCsvTool.inputSchema.safeParse({ siteId: SITE, csv: 'x'.repeat(20_000_001) }).success).toBe(false);
  });

  it.each([[{ siteId: 'not-a-uuid' }], [{ csv: '' }]])('rejects invalid input %j', bad => {
    expect(backlinksImportGscCsvTool.inputSchema.safeParse({ siteId: SITE, csv: 'Linking page\n', ...bad }).success).toBe(false);
  });

  it('is registered', () => {
    registerAllTools();
    expect(toolRegistry.get('backlinks_import_gsc_csv')).toBe(backlinksImportGscCsvTool);
    expect(isMutatingTool('backlinks_import_gsc_csv')).toBe(false);
  });
});
