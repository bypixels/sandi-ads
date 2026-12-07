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

/**
 * RFC 4180 records: quoted fields, escaped quotes, delimiters and newlines inside quotes. A quote
 * only opens a quoted field at the start of a field; elsewhere it is a literal character. An
 * unterminated quoted field rejects the file instead of silently swallowing the rows after it.
 */
function parseCsv(text: string, delimiter: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  let atFieldStart = true;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && atFieldStart) {
      quoted = true;
      atFieldStart = false;
    } else if (char === delimiter) {
      record.push(field); field = ''; atFieldStart = true;
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      record.push(field); records.push(record); record = []; field = ''; atFieldStart = true;
    } else {
      field += char;
      atFieldStart = false;
    }
  }
  if (quoted) throw new Error('Unterminated quoted field: the file looks truncated or malformed');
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

function isRealIsoDate(text: string): boolean {
  const ms = Date.parse(`${text}T00:00:00Z`);
  return !Number.isNaN(ms) && Number(text.slice(0, 4)) >= 1 && new Date(ms).toISOString().slice(0, 10) === text;
}

/**
 * Dates become YYYY-MM-DD or null, never a value Postgres would reject:
 * - ISO dates and ISO date-times keep the calendar date as written (no timezone shift), if real
 *   (JS rolls 2026-02-30 over to March; Postgres rejects it).
 * - Numeric day/month dates such as 03/11/2026 are ambiguous (US vs. Spanish order): null.
 * - Other text (e.g. "Nov 3, 2026") is read as a local calendar date within years 1-9999.
 */
function toIsoDate(value: string): string | null {
  const text = value.trim();
  if (!text) return null;
  const iso = /^(\d{4}-\d{2}-\d{2})(?:[T ].*)?$/.exec(text);
  if (iso) return isRealIsoDate(iso[1]) ? iso[1] : null;
  // Ambiguous day/month order, and signed extended years (+010000-...) that shift across timezones.
  if (/^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}$/.test(text) || /^[+-]\d/.test(text)) return null;
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) return null;
  const d = new Date(ms);
  const year = d.getFullYear();
  if (year < 1 || year > 9999) return null;
  return `${String(year).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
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
