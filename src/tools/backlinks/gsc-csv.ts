/**
 * Parser for Search Console's "Latest links" / "More sample links" CSV exports.
 *
 * The site-wide exports list the linking page and the last crawl date, not the target page.
 * Headers vary by UI language, so columns are found by name with a URL-shaped fallback.
 */

import type { ImportedBacklink } from '../../dashboard/services/backlinks-store.js';

export const MAX_GSC_ROWS = 100_000;

const LINKING_HEADERS = ['linking page', 'página que enlaza', 'source page', 'source url'];
const DATE_HEADERS = ['last crawled', 'último rastreo'];

export interface ParsedGscLinks {
  rows: ImportedBacklink[];
  invalid: number;
  duplicate: number;
}

/** RFC 4180 records: quoted fields, escaped quotes, delimiters and newlines inside quotes. */
function parseCsv(text: string, delimiter: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') {
      quoted = true;
    } else if (char === delimiter) {
      record.push(field); field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      record.push(field); records.push(record); record = []; field = '';
    } else {
      field += char;
    }
  }
  if (field !== '' || record.length > 0) { record.push(field); records.push(record); }
  return records.filter(r => r.some(cell => cell.trim() !== ''));
}

/** Absolute http(s) URL in canonical form (lowercase host, default port and #fragment dropped), else null. */
function normalizeHttpUrl(value: string): string | null {
  try {
    const url = new URL(value);
    url.hash = '';
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

function isHttpUrl(value: string): boolean {
  return normalizeHttpUrl(value) !== null;
}

/** Spanish Excel saves CSV with ';'. Decide from the header line. */
function detectDelimiter(text: string): string {
  const header = text.split(/\r\n|\r|\n/, 1)[0] ?? '';
  return header.includes(';') && !header.includes(',') ? ';' : ',';
}

/**
 * Real calendar ISO dates pass through (JS rolls 2026-02-30 over to March, Postgres rejects it,
 * so the round trip must match); other parseable text becomes the local calendar date.
 */
function toIsoDate(value: string): string | null {
  const text = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const ms = Date.parse(`${text}T00:00:00Z`);
    const valid = !Number.isNaN(ms) && Number(text.slice(0, 4)) >= 1 && new Date(ms).toISOString().slice(0, 10) === text;
    return valid ? text : null;
  }
  const ms = Date.parse(text);
  if (!text || Number.isNaN(ms)) return null;
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function parseGscLinksCsv(text: string): ParsedGscLinks {
  const clean = text.replace(/^\uFEFF/, '');
  const records = parseCsv(clean, detectDelimiter(clean));
  const [header = [], ...data] = records;
  const names = header.map(h => h.trim().toLowerCase());
  let linkCol = names.findIndex(n => LINKING_HEADERS.includes(n));
  const dateCol = names.findIndex(n => DATE_HEADERS.includes(n));
  if (linkCol === -1) {
    const sample = data.find(r => r.some(cell => isHttpUrl(cell.trim())));
    linkCol = sample ? sample.findIndex(cell => isHttpUrl(cell.trim())) : -1;
  }
  if (linkCol === -1) throw new Error('No linking-page column found: export "Latest links" from the Search Console Links report');
  if (data.length > MAX_GSC_ROWS) throw new Error(`The file must have at most ${MAX_GSC_ROWS} rows`);

  const byUrl = new Map<string, string | null>();
  let invalid = 0;
  let duplicate = 0;
  for (const record of data) {
    const sourceUrl = normalizeHttpUrl((record[linkCol] ?? '').trim());
    if (!sourceUrl) { invalid++; continue; }
    const lastCrawled = dateCol === -1 ? null : toIsoDate(record[dateCol] ?? '');
    if (byUrl.has(sourceUrl)) {
      duplicate++;
      const previous = byUrl.get(sourceUrl) ?? null;
      if (lastCrawled && (!previous || lastCrawled > previous)) byUrl.set(sourceUrl, lastCrawled);
      continue;
    }
    byUrl.set(sourceUrl, lastCrawled);
  }
  return { rows: [...byUrl].map(([sourceUrl, lastCrawled]) => ({ sourceUrl, lastCrawled })), invalid, duplicate };
}
