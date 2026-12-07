-- Link log: links and mentions the client earned, as the backlink plan's tracking step asks
-- ("log the source page, destination, anchor text, date and link type"; recovered vs new;
-- unlinked mentions too). Rows are written by backlinks_log_link and read by
-- backlinks_link_report. Adds a new table only; no existing table changes.

CREATE TABLE IF NOT EXISTS link_log (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id      uuid NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  source_url   text NOT NULL,
  target_url   text,                                  -- NULL for an unlinked mention
  anchor       text,
  kind         text NOT NULL CHECK (kind IN ('recovered', 'new', 'mention')),
  rel          text,
  tactic       text NOT NULL DEFAULT 'other'
    CHECK (tactic IN ('broken-link', 'unlinked-mention', 'listicle', 'resource-page', 'outreach', 'other')),
  acquired_on  date NOT NULL DEFAULT current_date,
  notes        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- One entry per site, linking page and target (a mention has no target).
CREATE UNIQUE INDEX IF NOT EXISTS link_log_site_source_target_uidx
  ON link_log (site_id, source_url, coalesce(target_url, ''));

CREATE INDEX IF NOT EXISTS link_log_site_acquired_idx ON link_log (site_id, acquired_on);
