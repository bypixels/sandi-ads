import { expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const enabled = process.env.RUN_DB_INTEGRATION === '1';
const schema = `link_log_it_${randomUUID().replace(/-/g, '')}`;

/**
 * Migration 0009 is applied into a throwaway schema placed first on the search_path, so
 * `link_log` lives there while `sites` resolves to the real public table. The schema and the
 * test sites are removed at the end; no test rows remain.
 */
it.skipIf(!enabled)('PostgreSQL: link_log upsert per source/target, mention uniqueness, CHECKs, range, cascade (S44-S46)', async () => {
  const target = new URL(process.env.DATABASE_URL || 'postgres://sandi_ads:sandi_ads_dev@localhost:5434/sandi_ads');
  if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.port !== '5434' || target.pathname !== '/sandi_ads') {
    throw new Error('Integration restricted to own local sandi_ads on port 5434');
  }
  target.searchParams.set('options', `-c search_path=${schema},public`);
  vi.stubEnv('DATABASE_URL', target.toString());

  const { getPool, closeDb } = await import('../../src/db/index.js');
  const { linkLogStore } = await import('../../src/dashboard/services/link-log-store.js');
  const pool = getPool();
  const siteA = randomUUID();
  const siteB = randomUUID();
  const base = { anchor: null, rel: null, tactic: null, notes: null } as const;
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    await pool.query(readFileSync(resolve('drizzle/0009_link_log.sql'), 'utf-8'));
    const resolved = await pool.query(
      `SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = to_regclass('link_log')`,
    );
    expect(resolved.rows.map(r => r.nspname)).toEqual([schema]);
    for (const id of [siteA, siteB]) {
      await pool.query('INSERT INTO sites (id, name, primary_url, bindings) VALUES ($1, $2, $3, $4)', [id, 'it', 'https://it.example/', {}]);
    }

    const first = await linkLogStore.upsert(siteA, { ...base, sourceUrl: 'https://a.example/1', targetUrl: 'https://it.example/x', kind: 'new', acquiredOn: '2026-11-01' });
    expect(first.created).toBe(true);
    expect(first.entry).toMatchObject({ siteId: siteA, sourceUrl: 'https://a.example/1', targetUrl: 'https://it.example/x', kind: 'new', acquiredOn: '2026-11-01' });

    // Same source and target: updated in place, not duplicated.
    const again = await linkLogStore.upsert(siteA, { ...base, sourceUrl: 'https://a.example/1', targetUrl: 'https://it.example/x', kind: 'recovered', tactic: 'broken-link', anchor: 'A', acquiredOn: '2026-11-02' });
    expect(again.created).toBe(false);
    expect(again.entry).toMatchObject({ id: first.entry.id, kind: 'recovered', tactic: 'broken-link', anchor: 'A', acquiredOn: '2026-11-02' });
    expect(first.entry.tactic).toBe('other');

    // Omitted optional fields, including the date, keep their stored values on a re-log (A2, R3).
    const kept = await linkLogStore.upsert(siteA, { ...base, sourceUrl: 'https://a.example/1', targetUrl: 'https://it.example/x', kind: 'recovered', acquiredOn: null }, '2026-12-05');
    expect(kept.entry).toMatchObject({ tactic: 'broken-link', anchor: 'A', acquiredOn: '2026-11-02' });
    // A new entry without a date gets the fallback date.
    const dated = await linkLogStore.upsert(siteA, { ...base, sourceUrl: 'https://fallback.example/', targetUrl: null, kind: 'mention', acquiredOn: null }, '2026-11-06');
    expect(dated.entry.acquiredOn).toBe('2026-11-06');
    await pool.query(`DELETE FROM link_log WHERE source_url = 'https://fallback.example/'`);

    // Mentions (no target) are unique per source too.
    expect((await linkLogStore.upsert(siteA, { ...base, sourceUrl: 'https://m.example/', targetUrl: null, kind: 'mention', acquiredOn: '2026-11-03' })).created).toBe(true);
    expect((await linkLogStore.upsert(siteA, { ...base, sourceUrl: 'https://m.example/', targetUrl: null, kind: 'mention', acquiredOn: '2026-11-04' })).created).toBe(false);

    await linkLogStore.upsert(siteA, { ...base, sourceUrl: 'https://a.example/1', targetUrl: 'https://it.example/y', kind: 'new', acquiredOn: '2026-12-01' });
    await linkLogStore.upsert(siteB, { ...base, sourceUrl: 'https://a.example/1', targetUrl: 'https://it.example/x', kind: 'new', acquiredOn: '2026-11-01' });

    const all = await linkLogStore.listRange(siteA, {});
    expect(all.map(e => [e.sourceUrl, e.targetUrl, e.acquiredOn])).toEqual([
      ['https://a.example/1', 'https://it.example/y', '2026-12-01'],
      ['https://m.example/', null, '2026-11-04'],
      ['https://a.example/1', 'https://it.example/x', '2026-11-02'],
    ]);
    expect((await linkLogStore.listRange(siteA, { from: '2026-11-03', to: '2026-11-30' })).map(e => e.acquiredOn)).toEqual(['2026-11-04']);
    // Inclusive bounds (S46).
    expect((await linkLogStore.listRange(siteA, { from: '2026-11-04', to: '2026-11-04' })).map(e => e.acquiredOn)).toEqual(['2026-11-04']);
    expect((await linkLogStore.listRange(siteA, { to: '2026-11-02' })).map(e => e.acquiredOn)).toEqual(['2026-11-02']);
    expect((await linkLogStore.listRange(siteA, { from: '2026-12-01' })).map(e => e.acquiredOn)).toEqual(['2026-12-01']);
    // Concurrent identical upserts create exactly one row (S45).
    const race = await Promise.all([0, 1, 2, 3].map(() => linkLogStore.upsert(siteA, { ...base, sourceUrl: 'https://race.example/', targetUrl: 'https://it.example/r', kind: 'new', acquiredOn: '2026-11-05' })));
    expect(race.filter(r => r.created)).toHaveLength(1);
    expect((await pool.query(`SELECT count(*)::int AS n FROM link_log WHERE source_url = 'https://race.example/'`)).rows[0].n).toBe(1);

    await expect(pool.query(`UPDATE link_log SET kind = 'bogus' WHERE site_id = $1`, [siteA])).rejects.toMatchObject({ code: '23514' });
    await expect(pool.query(`UPDATE link_log SET tactic = 'bogus' WHERE site_id = $1`, [siteA])).rejects.toMatchObject({ code: '23514' });

    await pool.query('DELETE FROM sites WHERE id = $1', [siteA]);
    expect((await pool.query('SELECT count(*)::int AS n FROM link_log WHERE site_id = $1', [siteA])).rows[0].n).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS n FROM link_log WHERE site_id = $1', [siteB])).rows[0].n).toBe(1);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.query('DELETE FROM sites WHERE id = ANY($1::uuid[])', [[siteA, siteB]]);
    await closeDb();
  }
});
