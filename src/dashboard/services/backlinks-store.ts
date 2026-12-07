/**
 * Backlinks store — one row per external page linking to a site (migration 0008).
 *
 * Every query is scoped by site_id. Imports only add rows or move last_crawled forward; the
 * verification state (status, links, verified_at) belongs to backlinks_verify and survives
 * re-imports.
 */

import { getPool } from '../../db/index.js';

export type BacklinkStatus = 'unverified' | 'live' | 'lost' | 'unreachable';

export interface BacklinkLink {
  target: string;
  anchor?: string;
  rel?: string;
}

export interface Backlink {
  id: string;
  siteId: string;
  sourceUrl: string;
  /** YYYY-MM-DD or null when the export had no usable date. */
  lastCrawled: string | null;
  status: BacklinkStatus;
  links: BacklinkLink[];
  verifiedAt: string | null;
  lastError: string | null;
}

export interface ImportedBacklink {
  sourceUrl: string;
  lastCrawled: string | null;
}

interface BacklinkRow {
  id: string;
  site_id: string;
  source_url: string;
  last_crawled: string | null;
  status: BacklinkStatus;
  links: BacklinkLink[];
  verified_at: Date | null;
  last_error: string | null;
}

function rowToBacklink(r: BacklinkRow): Backlink {
  return {
    id: r.id,
    siteId: r.site_id,
    sourceUrl: r.source_url,
    lastCrawled: r.last_crawled,
    status: r.status,
    links: r.links,
    verifiedAt: r.verified_at ? r.verified_at.toISOString() : null,
    lastError: r.last_error,
  };
}

export const backlinksStore = {
  /** Upserts imported rows for one site in a single statement; returns how many were new. */
  async upsertImported(siteId: string, input: ImportedBacklink[]): Promise<{ inserted: number; updated: number }> {
    // One statement cannot touch the same row twice: merge repeats, keeping the latest date.
    const merged = new Map<string, string | null>();
    for (const row of input) {
      const previous = merged.get(row.sourceUrl) ?? null;
      merged.set(row.sourceUrl, row.lastCrawled && (!previous || row.lastCrawled > previous) ? row.lastCrawled : previous);
    }
    const rows = [...merged].map(([sourceUrl, lastCrawled]) => ({ sourceUrl, lastCrawled }));
    if (rows.length === 0) return { inserted: 0, updated: 0 };
    const r = await getPool().query<{ inserted: boolean }>(
      `INSERT INTO backlinks (site_id, source_url, last_crawled)
       SELECT $1, u.source_url, u.last_crawled
         FROM unnest($2::text[], $3::date[]) AS u(source_url, last_crawled)
       ON CONFLICT (site_id, source_url) DO UPDATE
         SET last_crawled = GREATEST(backlinks.last_crawled, EXCLUDED.last_crawled),
             updated_at = now()
       RETURNING (xmax = 0) AS inserted`,
      [siteId, rows.map(row => row.sourceUrl), rows.map(row => row.lastCrawled)],
    );
    const inserted = r.rows.filter(row => row.inserted).length;
    return { inserted, updated: r.rows.length - inserted };
  },

  /** All backlinks of a site, ordered by linking page. */
  async list(siteId: string): Promise<Backlink[]> {
    const r = await getPool().query<BacklinkRow>(
      `SELECT id, site_id, source_url, to_char(last_crawled, 'YYYY-MM-DD') AS last_crawled,
              status, links, verified_at, last_error
         FROM backlinks WHERE site_id = $1 ORDER BY source_url`,
      [siteId],
    );
    return r.rows.map(rowToBacklink);
  },
};
