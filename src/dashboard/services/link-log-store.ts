/**
 * Link log store — links and mentions a site earned (migration 0009). Every query is site-scoped.
 */

import { getPool } from '../../db/index.js';

export type LinkKind = 'recovered' | 'new' | 'mention';
export type LinkTactic = 'broken-link' | 'unlinked-mention' | 'listicle' | 'resource-page' | 'outreach' | 'other';

export interface LinkLogInput {
  sourceUrl: string;
  targetUrl: string | null;
  /** null = not given: 'other' on create, the stored value is kept on update (same for anchor, rel, notes). */
  anchor: string | null;
  kind: LinkKind;
  rel: string | null;
  tactic: LinkTactic | null;
  /** YYYY-MM-DD; null = not given: the fallback date on create, the stored date kept on update. */
  acquiredOn: string | null;
  notes: string | null;
}

export interface LinkLogEntry extends Omit<LinkLogInput, 'tactic' | 'acquiredOn'> {
  id: string;
  siteId: string;
  tactic: LinkTactic;
  acquiredOn: string;
}

interface Row {
  id: string;
  site_id: string;
  source_url: string;
  target_url: string | null;
  anchor: string | null;
  kind: LinkKind;
  rel: string | null;
  tactic: LinkTactic;
  acquired_on: string;
  notes: string | null;
}

const COLUMNS = `id, site_id, source_url, target_url, anchor, kind, rel, tactic,
  to_char(acquired_on, 'YYYY-MM-DD') AS acquired_on, notes`;

function rowToEntry(r: Row): LinkLogEntry {
  return {
    id: r.id,
    siteId: r.site_id,
    sourceUrl: r.source_url,
    targetUrl: r.target_url,
    anchor: r.anchor,
    kind: r.kind,
    rel: r.rel,
    tactic: r.tactic,
    acquiredOn: r.acquired_on,
    notes: r.notes,
  };
}

export const linkLogStore = {
  /**
   * Creates the entry, or updates the existing one for the same site, source and target. On update,
   * kind is replaced; date, anchor, rel, tactic and notes are only replaced when given.
   * `fallbackAcquiredOn` (the caller's today) dates a new entry created without a date.
   */
  async upsert(siteId: string, input: LinkLogInput, fallbackAcquiredOn?: string): Promise<{ entry: LinkLogEntry; created: boolean }> {
    const r = await getPool().query<Row & { created: boolean }>(
      `INSERT INTO link_log (site_id, source_url, target_url, anchor, kind, rel, tactic, acquired_on, notes)
       VALUES ($1, $2, $3, $4, $5, $6, coalesce($7::text, 'other'), coalesce($8::date, $10::date, current_date), $9)
       ON CONFLICT (site_id, source_url, coalesce(target_url, '')) DO UPDATE
         SET kind = EXCLUDED.kind,
             acquired_on = CASE WHEN $8::date IS NULL THEN link_log.acquired_on ELSE EXCLUDED.acquired_on END,
             anchor = coalesce(EXCLUDED.anchor, link_log.anchor),
             rel = coalesce(EXCLUDED.rel, link_log.rel),
             notes = coalesce(EXCLUDED.notes, link_log.notes),
             tactic = CASE WHEN $7::text IS NULL THEN link_log.tactic ELSE EXCLUDED.tactic END,
             updated_at = now()
       RETURNING ${COLUMNS}, (xmax = 0) AS created`,
      [siteId, input.sourceUrl, input.targetUrl, input.anchor, input.kind, input.rel, input.tactic, input.acquiredOn, input.notes,
        fallbackAcquiredOn ?? null],
    );
    const row = r.rows[0];
    return { entry: rowToEntry(row), created: row.created };
  },

  /** Entries of a site acquired within the inclusive range, newest first. */
  async listRange(siteId: string, range: { from?: string; to?: string }): Promise<LinkLogEntry[]> {
    const r = await getPool().query<Row>(
      `SELECT ${COLUMNS} FROM link_log
        WHERE site_id = $1 AND ($2::date IS NULL OR acquired_on >= $2::date) AND ($3::date IS NULL OR acquired_on <= $3::date)
        ORDER BY acquired_on DESC, created_at DESC`,
      [siteId, range.from ?? null, range.to ?? null],
    );
    return r.rows.map(rowToEntry);
  },
};
