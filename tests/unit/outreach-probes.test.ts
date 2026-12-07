import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
const mocks = vi.hoisted(() => ({ create: vi.fn(), list: vi.fn(), getSite: vi.fn() }));
vi.mock('../../src/dashboard/services/drafts-store.js', async o => ({ ...(await o<object>()), draftsRepo: { create: mocks.create, findOpenByContent: mocks.list } }));
vi.mock('../../src/dashboard/services/sites-store.js', () => ({ sitesStore: { get: mocks.getSite } }));
import { outreachDraftPitchTool as T } from '../../src/tools/backlinks/outreach.js';
const SITE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const site = (name: string) => mocks.getSite.mockResolvedValue({ id: SITE, name, primaryUrl: 'https://www.mi-marca.example/', bindings: {} });
const run = (i: Record<string, unknown>) => T.handler(T.inputSchema.parse({ siteId: SITE, ...i }) as never);
beforeEach(() => { vi.clearAllMocks(); site('Mi Marca'); mocks.list.mockResolvedValue(null); mocks.create.mockImplementation(async (i: object) => ({ id: 'd1', ...i })); });

describe('outreach probes (S49, S50)', () => {
  it.each([['es', /^Sus lectores/, /sin enlace/], ['en', /^Your readers/, /without a link/]])(
    'the %s unlinked-mention pitch leads with the readers and says the link is missing (B1, S48)', async (language, lead, missing) => {
      await run({ kind: 'unlinked-mention', pageUrl: 'https://a.example/', language });
      const body = mocks.create.mock.calls[0][0].content.body as string;
      expect(body.split('\n')[2]).toMatch(lead);
      expect(body).toMatch(missing);
    });

  it('keeps a NEL control character out of the subject and body (A3)', async () => {
    site('Mi\u0085Marca');
    await run({ kind: 'unlinked-mention', pageUrl: 'https://a.example/', contactName: 'Ana\u0085Bcc' });
    const i = mocks.create.mock.calls[0][0];
    expect(JSON.stringify(i)).not.toContain('\\u0085');
    expect(i.content.body).not.toContain('\u0085');
  });

  it('accepts exactly 99 words and rejects exactly 100 (S50, S5)', async () => {
    site(Array(35).fill('a').join(' '));
    await run({ kind: 'unlinked-mention', pageUrl: 'https://a.example/', contactName: 'x y' });
    expect(mocks.create.mock.calls[0][0].content.wordCount).toBe(99);
    await expect(run({ kind: 'unlinked-mention', pageUrl: 'https://a.example/', contactName: 'x y z' })).rejects.toThrow('The pitch would have 100 words (limit 99)');
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });

  it('names the real cause when a pitch is too long (A2)', async () => {
    site(Array(50).fill('b').join(' '));
    await expect(run({ kind: 'unlinked-mention', pageUrl: 'https://a.example/' })).rejects.toThrow('shorten the site name or the contact name');
  });

  it('rejects a pitch of 100+ words with a validation error and creates nothing (S50, S5)', async () => {
    site(Array(50).fill('b').join(' '));
    await expect(run({ kind: 'unlinked-mention', pageUrl: 'https://a.example/' })).rejects.toThrow(/would have \d+ words \(limit 99\)/);
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it.each(['broken-link', 'unlinked-mention'])('%s stays under 100 words with 2048-char URLs, a 60-char name and a 100-char site name (S50)', async kind => {
    site('M'.repeat(5000));
    const long = (h: string) => `https://${h}/` + 'p'.repeat(2048 - `https://${h}/`.length);
    for (const language of ['es', 'en']) {
      mocks.create.mockClear();
      await run({ kind, language, pageUrl: long('blog.example'), targetUrl: long('mi-marca.example'), contactName: 'x'.repeat(60), ...(kind === 'broken-link' ? { brokenUrl: long('mi-marca.example') } : {}) });
      const c = mocks.create.mock.calls[0][0].content;
      expect(c.wordCount).toBeLessThan(100);
      expect(c.body.split('\n')).toHaveLength(6);
    }
  });
  it('strips credentials from every stored URL (S49)', async () => {
    await run({ kind: 'broken-link', pageUrl: 'https://u:p@blog.example/a#f', brokenUrl: 'https://u:p@mi-marca.example/o', targetUrl: 'https://u:p@mi-marca.example/n' });
    expect(JSON.stringify(mocks.create.mock.calls[0][0])).not.toMatch(/@|#f/);
  });
  it('a multi-line site name cannot add lines to the subject or body (S50)', async () => {
    site('Brand\r\nBcc: x@evil.example');
    await run({ kind: 'unlinked-mention', pageUrl: 'https://a.example/' });
    const i = mocks.create.mock.calls[0][0];
    expect(i.title).not.toMatch(/[\r\n]/);
    expect(i.content.body.split('\n')).toHaveLength(6);
  });
});

const html = readFileSync('src/dashboard/ui/index.html', 'utf8');
const escSrc = html.match(/function esc\(s\) \{[^\n]*\}/)![0];
const block = html.slice(html.indexOf('// --- outreach drafts (begin)'), html.indexOf('// --- outreach drafts (end)'));
const ui = () => runInNewContext(`${escSrc}\n${block}; ({ ccOutreachBodyHtml, ccOutreachCanSave })`, {}) as { ccOutreachBodyHtml(d: object, dis: string): string; ccOutreachCanSave(body: string): boolean };
describe('outreach UI probes (S51)', () => {
  it('only allows saving a body under 100 words (M10)', () => {
    expect(ui().ccOutreachCanSave(Array(99).fill('w').join(' '))).toBe(true);
    expect(ui().ccOutreachCanSave(Array(100).fill('w').join(' '))).toBe(false);
  });

  const X = '"><img src=x onerror=alert(1)>';
  it('escapes subject, language and every URL with the real esc()', () => {
    const out = ui().ccOutreachBodyHtml({ title: 't', content: { kind: X, language: X, subject: X, body: X, pageUrl: 'https://a.example/' + X, targetUrl: 'https://b.example/' + X, brokenUrl: 'https://c.example/' + X, snippet: X } }, '');
    expect(out).not.toMatch(/<img/i);
    expect(out.match(/href="[^"]*"/g)).toHaveLength(3);
  });
  it.each(['javascript:alert(1)', 'JAVASCRIPT:alert(1)', ' javascript:alert(1)', 'data:text/html,x', '//evil.example'])('renders %s as text, never as a link', url => {
    expect(ui().ccOutreachBodyHtml({ title: 't', content: { pageUrl: url, targetUrl: url, brokenUrl: url } }, '')).not.toContain('<a ');
  });
});
