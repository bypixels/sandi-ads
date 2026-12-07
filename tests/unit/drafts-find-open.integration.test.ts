import { expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const enabled = process.env.RUN_DB_INTEGRATION === '1';
const schema = `drafts_it_${randomUUID().replace(/-/g, '')}`;

/**
 * Migration 0005 is applied into a throwaway schema placed first on the search_path, so `drafts`
 * lives there while `sites` resolves to the real public table. Schema and test sites are removed.
 */
it.skipIf(!enabled)('PostgreSQL: findOpenByContent matches content fields among open drafts only, per site and agent (S50)', async () => {
  const target = new URL(process.env.DATABASE_URL || 'postgres://sandi_ads:sandi_ads_dev@localhost:5434/sandi_ads');
  if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.port !== '5434' || target.pathname !== '/sandi_ads') {
    throw new Error('Integration restricted to own local sandi_ads on port 5434');
  }
  target.searchParams.set('options', `-c search_path=${schema},public`);
  vi.stubEnv('DATABASE_URL', target.toString());

  const { getPool, closeDb } = await import('../../src/db/index.js');
  const { draftsRepo } = await import('../../src/dashboard/services/drafts-store.js');
  const pool = getPool();
  const siteA = randomUUID();
  const siteB = randomUUID();
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    await pool.query(readFileSync(resolve('drizzle/0005_drafts.sql'), 'utf-8'));
    for (const id of [siteA, siteB]) {
      await pool.query('INSERT INTO sites (id, name, primary_url, bindings) VALUES ($1, $2, $3, $4)', [id, 'it', 'https://it.example/', {}]);
    }
    const make = (siteId: string, agentId: string, kind: string, pageUrl: string) =>
      draftsRepo.create({ siteId, agentId, draftType: 'outreach_email', title: 't', content: { kind, pageUrl } });

    // More than the 500-row list cap, so a list-based lookup would miss the oldest match.
    const oldest = await make(siteA, 'outreach', 'broken-link', 'https://a.example/p');
    for (let i = 0; i < 510; i++) await make(siteA, 'outreach', 'unlinked-mention', `https://filler.example/${i}`);
    expect((await draftsRepo.findOpenByContent(siteA, 'outreach', { kind: 'broken-link', pageUrl: 'https://a.example/p' }))?.id).toBe(oldest.id);

    expect(await draftsRepo.findOpenByContent(siteA, 'outreach', { kind: 'unlinked-mention', pageUrl: 'https://a.example/p' })).toBeNull();
    expect(await draftsRepo.findOpenByContent(siteB, 'outreach', { kind: 'broken-link', pageUrl: 'https://a.example/p' })).toBeNull();
    expect(await draftsRepo.findOpenByContent(siteA, 'writer', { kind: 'broken-link', pageUrl: 'https://a.example/p' })).toBeNull();

    // revised is still open; approved and rejected are not.
    await draftsRepo.setStatus(oldest.id, 'revised');
    expect((await draftsRepo.findOpenByContent(siteA, 'outreach', { kind: 'broken-link', pageUrl: 'https://a.example/p' }))?.id).toBe(oldest.id);
    await draftsRepo.setStatus(oldest.id, 'pending_review');
    await draftsRepo.setStatus(oldest.id, 'approved');
    expect(await draftsRepo.findOpenByContent(siteA, 'outreach', { kind: 'broken-link', pageUrl: 'https://a.example/p' })).toBeNull();

    // Values are parameters, never SQL.
    expect(await draftsRepo.findOpenByContent(siteA, 'outreach', { kind: "x' OR '1'='1", pageUrl: 'y' })).toBeNull();
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.query('DELETE FROM sites WHERE id = ANY($1::uuid[])', [[siteA, siteB]]);
    await closeDb();
  }
}, 60000);
