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

  /** Next rows to verify: never attempted first, then the oldest verification. */
  async nextToVerify(siteId: string, limit: number): Promise<{ id: string; sourceUrl: string }[]> {
    const r = await getPool().query<{ id: string; source_url: string }>(
      `SELECT id, source_url FROM backlinks WHERE site_id = $1
        ORDER BY verified_at ASC NULLS FIRST, source_url LIMIT $2`,
      [siteId, limit],
    );
    return r.rows.map(row => ({ id: row.id, sourceUrl: row.source_url }));
  },

  /** Stores one verification result; scoped by site so another site's row is never touched. */
  async saveVerification(
    siteId: string, id: string, result: { status: BacklinkStatus; links: BacklinkLink[]; lastError: string | null },
  ): Promise<void> {
    await getPool().query(
      `UPDATE backlinks
          SET status = $3, links = $4::jsonb, last_error = $5, verified_at = now(), updated_at = now()
        WHERE id = $2 AND site_id = $1`,
      [siteId, id, result.status, JSON.stringify(result.links), result.lastError],
    );
  },

  /** Records a skipped check (robots.txt) without touching the last known status or links. */
  async markNotChecked(siteId: string, id: string, reason: string): Promise<void> {
    await getPool().query(
      `UPDATE backlinks SET last_error = $3, verified_at = now(), updated_at = now() WHERE id = $2 AND site_id = $1`,
      [siteId, id, reason],
    );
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

  /** Up to `limit` backlinks of a site, optionally only some statuses, ordered by linking page. */
  async listFiltered(siteId: string, filter: { statuses?: BacklinkStatus[]; limit: number }): Promise<Backlink[]> {
    const r = await getPool().query<BacklinkRow>(
      `SELECT id, site_id, source_url, to_char(last_crawled, 'YYYY-MM-DD') AS last_crawled,
              status, links, verified_at, last_error
         FROM backlinks
        WHERE site_id = $1 AND ($2::text[] IS NULL OR status = ANY($2::text[]))
        ORDER BY source_url LIMIT $3`,
      [siteId, filter.statuses && filter.statuses.length > 0 ? filter.statuses : null, filter.limit],
    );
    return r.rows.map(rowToBacklink);
  },

  /** Count of every backlink of a site by status. */
  async summary(siteId: string): Promise<Record<BacklinkStatus, number>> {
    const r = await getPool().query<{ status: BacklinkStatus; n: number }>(
      'SELECT status, count(*)::int AS n FROM backlinks WHERE site_id = $1 GROUP BY status',
      [siteId],
    );
    const counts: Record<BacklinkStatus, number> = { unverified: 0, live: 0, lost: 0, unreachable: 0 };
    for (const row of r.rows) counts[row.status] = row.n;
    return counts;
  },
};
