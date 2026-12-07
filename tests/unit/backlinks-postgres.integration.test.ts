import { expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const enabled = process.env.RUN_DB_INTEGRATION === '1';
const schema = `backlinks_it_${randomUUID().replace(/-/g, '')}`;

/**
 * Migration 0008 is applied into a throwaway schema placed first on the search_path, so
 * `backlinks` lives there while `sites` resolves to the real public table. The schema and the
 * test sites are removed at the end; no test rows remain.
 */
it.skipIf(!enabled)('PostgreSQL: backlinks upsert, last_crawled only forward, status CHECK, unique, cascade (S18, S20)', async () => {
  const target = new URL(process.env.DATABASE_URL || 'postgres://sandi_ads:sandi_ads_dev@localhost:5434/sandi_ads');
  if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.port !== '5434' || target.pathname !== '/sandi_ads') {
    throw new Error('Integration restricted to own local sandi_ads on port 5434');
  }
  target.searchParams.set('options', `-c search_path=${schema},public`);
  vi.stubEnv('DATABASE_URL', target.toString());

  const { getPool, closeDb } = await import('../../src/db/index.js');
  const { backlinksStore } = await import('../../src/dashboard/services/backlinks-store.js');
  const pool = getPool();
  const siteA = randomUUID();
  const siteB = randomUUID();
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    await pool.query(readFileSync(resolve('drizzle/0008_backlinks.sql'), 'utf-8'));
    // Only the throwaway schema matters: public.backlinks may exist once the dashboard applied 0008.
    const located = await pool.query(`SELECT table_schema FROM information_schema.tables WHERE table_name = 'backlinks'`);
    expect(located.rows.map(r => r.table_schema)).toContain(schema);
    const resolved = await pool.query(
      `SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = to_regclass('backlinks')`,
    );
    expect(resolved.rows.map(r => r.nspname)).toEqual([schema]);
    for (const id of [siteA, siteB]) {
      await pool.query('INSERT INTO sites (id, name, primary_url, bindings) VALUES ($1, $2, $3, $4)', [id, 'it', 'https://it.example/', {}]);
    }

    expect(await backlinksStore.upsertImported(siteA, [
      { sourceUrl: 'https://a.example/1', lastCrawled: '2026-11-01' },
      { sourceUrl: 'https://a.example/2', lastCrawled: null },
    ])).toEqual({ inserted: 2, updated: 0 });

    // Verification state set later by T2b must survive a re-import.
    await pool.query(`UPDATE backlinks SET status = 'live', links = '[{"target":"https://it.example/x"}]', verified_at = now() WHERE source_url = 'https://a.example/1'`);

    expect(await backlinksStore.upsertImported(siteA, [
      { sourceUrl: 'https://a.example/1', lastCrawled: '2026-10-01' }, // older: must not move back
      { sourceUrl: 'https://a.example/2', lastCrawled: '2026-11-05' }, // null -> date
      { sourceUrl: 'https://a.example/3', lastCrawled: '2026-11-06' },
    ])).toEqual({ inserted: 1, updated: 2 });

    // Same URL on another site is a separate row.
    expect(await backlinksStore.upsertImported(siteB, [{ sourceUrl: 'https://a.example/1', lastCrawled: null }])).toEqual({ inserted: 1, updated: 0 });

    const rows = (await backlinksStore.list(siteA)).map(r => ({ url: r.sourceUrl, crawled: r.lastCrawled, status: r.status, links: r.links.length }));
    expect(rows).toEqual([
      { url: 'https://a.example/1', crawled: '2026-11-01', status: 'live', links: 1 },
      { url: 'https://a.example/2', crawled: '2026-11-05', status: 'unverified', links: 0 },
      { url: 'https://a.example/3', crawled: '2026-11-06', status: 'unverified', links: 0 },
    ]);

    // A null date never erases a stored one.
    expect(await backlinksStore.upsertImported(siteA, [{ sourceUrl: 'https://a.example/1', lastCrawled: null }])).toEqual({ inserted: 0, updated: 1 });
    expect((await backlinksStore.list(siteA)).find(r => r.sourceUrl === 'https://a.example/1')?.lastCrawled).toBe('2026-11-01');

    // An impossible calendar date in the file becomes null instead of aborting the import.
    const { parseGscLinksCsv } = await import('../../src/tools/backlinks/gsc-csv.js');
    await expect(backlinksStore.upsertImported(siteA, parseGscLinksCsv('Linking page,Last crawled\nhttps://a.example/9,2026-02-30\n').rows))
      .resolves.toEqual({ inserted: 1, updated: 0 });

    // The store guards against a URL repeated within one call (Postgres would refuse the statement).
    await expect(backlinksStore.upsertImported(siteA, [
      { sourceUrl: 'https://a.example/10', lastCrawled: '2026-01-01' },
      { sourceUrl: 'https://a.example/10', lastCrawled: '2026-03-01' },
    ])).resolves.toEqual({ inserted: 1, updated: 0 });
    expect((await backlinksStore.list(siteA)).find(r => r.sourceUrl === 'https://a.example/10')?.lastCrawled).toBe('2026-03-01');

    // T2b: the queue starts with never-verified rows, then the oldest verification (S23).
    const queue = await backlinksStore.nextToVerify(siteA, 3);
    expect(queue.map(r => r.sourceUrl)).toEqual(['https://a.example/10', 'https://a.example/2', 'https://a.example/3']);
    const one = (await backlinksStore.list(siteA)).find(r => r.sourceUrl === 'https://a.example/1')!;
    // Saving is scoped by site: another site's id never changes this row.
    await backlinksStore.saveVerification(siteB, one.id, { status: 'lost', links: [], lastError: 'x' });
    expect((await backlinksStore.list(siteA)).find(r => r.id === one.id)?.status).toBe('live');
    await backlinksStore.saveVerification(siteA, one.id, { status: 'lost', links: [{ target: 'https://it.example/y', anchor: 'Y' }], lastError: 'HTTP 404' });
    const after = (await backlinksStore.list(siteA)).find(r => r.id === one.id)!;
    expect(after).toMatchObject({ status: 'lost', links: [{ target: 'https://it.example/y', anchor: 'Y' }], lastError: 'HTTP 404' });
    expect(after.verifiedAt).not.toBeNull();
    expect((await backlinksStore.nextToVerify(siteA, 50)).at(-1)?.id).toBe(one.id);

    // saveVerification stamps verified_at; among verified rows the oldest comes first.
    const two = (await backlinksStore.list(siteA)).find(r => r.sourceUrl === 'https://a.example/2')!;
    await backlinksStore.saveVerification(siteA, two.id, { status: 'live', links: [], lastError: null });
    expect((await backlinksStore.list(siteA)).find(r => r.id === two.id)?.verifiedAt).not.toBeNull();
    expect((await backlinksStore.nextToVerify(siteA, 50)).slice(-2).map(r => r.id)).toEqual([one.id, two.id]);

    // markNotChecked keeps status and links, updates only the note and the timestamp (robots.txt skip).
    const before = (await backlinksStore.list(siteA)).find(r => r.id === one.id)!;
    await backlinksStore.markNotChecked(siteB, one.id, 'other site');
    expect((await backlinksStore.list(siteA)).find(r => r.id === one.id)?.lastError).toBe('HTTP 404');
    await backlinksStore.markNotChecked(siteA, one.id, 'Not checked: robots.txt disallows this page');
    const skipped = (await backlinksStore.list(siteA)).find(r => r.id === one.id)!;
    expect(skipped).toMatchObject({ status: before.status, links: before.links, lastError: 'Not checked: robots.txt disallows this page' });
    expect(skipped.verifiedAt! > before.verifiedAt!).toBe(true);

    // T2c: summary counts every row of the site by status; listFiltered applies status and limit.
    const summary = await backlinksStore.summary(siteA);
    const all = await backlinksStore.list(siteA);
    expect(summary).toEqual({
      unverified: all.filter(r => r.status === 'unverified').length,
      live: all.filter(r => r.status === 'live').length,
      lost: all.filter(r => r.status === 'lost').length,
      unreachable: 0,
    });
    expect((await backlinksStore.listFiltered(siteA, { statuses: ['lost'], limit: 10 })).map(r => r.status)).toEqual(all.filter(r => r.status === 'lost').map(() => 'lost'));
    expect(await backlinksStore.listFiltered(siteA, { statuses: undefined, limit: 2 })).toHaveLength(2);
    expect((await backlinksStore.summary(siteB)).unverified).toBe(1);
    const mixed = await backlinksStore.listFiltered(siteA, { statuses: ['lost', 'live'], limit: 10 });
    expect(mixed.map(r => r.sourceUrl)).toEqual([...mixed.map(r => r.sourceUrl)].sort());
    expect(mixed.every(r => ['lost', 'live'].includes(r.status))).toBe(true);

    await expect(pool.query(`UPDATE backlinks SET status = 'bogus' WHERE site_id = $1`, [siteA])).rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(`INSERT INTO backlinks (site_id, source_url) VALUES ($1, 'https://a.example/1')`, [siteA])).rejects.toMatchObject({ code: '23505' });

    await pool.query('DELETE FROM sites WHERE id = $1', [siteA]);
    expect((await pool.query('SELECT count(*)::int AS n FROM backlinks WHERE site_id = $1', [siteA])).rows[0].n).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS n FROM backlinks WHERE site_id = $1', [siteB])).rows[0].n).toBe(1);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.query('DELETE FROM sites WHERE id = ANY($1::uuid[])', [[siteA, siteB]]);
    await closeDb();
  }
});
