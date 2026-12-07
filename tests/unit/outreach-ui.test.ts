import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const html = readFileSync('src/dashboard/ui/index.html', 'utf8');
const begin = html.indexOf('// --- outreach drafts (begin)');
const end = html.indexOf('// --- outreach drafts (end)');
const esc = (value: unknown) => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!));
const ui = () => runInNewContext(`${html.slice(begin, end)}; ({ ccOutreachBodyHtml, ccOutreachPatch, ccWordCount });`, { esc }) as {
  ccOutreachBodyHtml(d: Record<string, unknown>, dis: string): string;
  ccOutreachPatch(d: Record<string, unknown>, values: { subject: string; body: string }): { title: string; content: Record<string, unknown> };
  ccWordCount(text: string): number;
};

const draft = (extra: Record<string, unknown> = {}) => ({
  draftType: 'outreach_email', status: 'pending_review', title: 'Asunto',
  content: {
    kind: 'broken-link', language: 'es', subject: 'Asunto', body: 'Hola,\n\nTexto del <b>pitch</b>.',
    pageUrl: 'https://blog.example/p', brokenUrl: 'https://mi-marca.example/vieja', targetUrl: 'https://mi-marca.example/nueva',
    snippet: '<img src=x onerror=alert(1)>', wordCount: 4, ...extra,
  },
});

describe('outreach_email drafts in the dashboard (S51)', () => {
  it('exists as a delimited, testable block', () => {
    expect(begin).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(begin);
  });

  it('shows kind, their page, the broken URL, the suggested page and an escaped snippet', () => {
    const out = ui().ccOutreachBodyHtml(draft(), '');
    expect(out).toContain('https://blog.example/p');
    expect(out).toContain('https://mi-marca.example/vieja');
    expect(out).toContain('https://mi-marca.example/nueva');
    expect(out).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(out).not.toContain('<img src=x');
    expect(out).toContain('id="ccOutreachSubject"');
    expect(out).toContain('id="ccOutreachBody"');
    expect(out).toContain('Texto del &lt;b&gt;pitch&lt;/b&gt;.');
  });

  it('only renders http(s) links (no javascript: href from stored data)', () => {
    const out = ui().ccOutreachBodyHtml(draft({ pageUrl: 'javascript:alert(1)' }), '');
    expect(out).not.toContain('href="javascript:');
  });

  it('disables editing when the draft is not editable', () => {
    expect(ui().ccOutreachBodyHtml(draft(), ' disabled')).toMatch(/id="ccOutreachBody"[^>]* disabled/);
  });

  it('builds the save patch with subject as title and an updated word count', () => {
    const patch = ui().ccOutreachPatch(draft(), { subject: '  Nuevo asunto ', body: 'uno dos tres' });
    expect(patch.title).toBe('Nuevo asunto');
    expect(patch.content).toMatchObject({ subject: 'Nuevo asunto', body: 'uno dos tres', wordCount: 3, pageUrl: 'https://blog.example/p' });
  });

  it('counts words like the server does', () => {
    expect(ui().ccWordCount('  Hola,\n\nuna   prueba ')).toBe(3);
    expect(ui().ccWordCount('')).toBe(0);
  });
});
