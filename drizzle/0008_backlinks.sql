-- Backlinks imported from Search Console's "Latest links" export (one row per linking page).
-- The export carries the linking page and Google's last crawl date but not the target page;
-- backlinks_verify (T2b) visits each linking page and fills status, links, verified_at.
-- Rows are rebuildable from the export, so deleting a client cascades instead of blocking.
-- Adds a new table only; no existing table changes.

CREATE TABLE IF NOT EXISTS backlinks (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id       uuid NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  source_url    text NOT NULL,
  last_crawled  date,
  status        text NOT NULL DEFAULT 'unverified'
    CHECK (status IN ('unverified', 'live', 'lost', 'unreachable')),
  links         jsonb NOT NULL DEFAULT '[]'::jsonb,   -- [{ target, anchor, rel }] found on the linking page
  verified_at   timestamptz,
  last_error    text,
  imported_at   timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (site_id, source_url)
);

CREATE INDEX IF NOT EXISTS backlinks_site_status_idx ON backlinks (site_id, status);
