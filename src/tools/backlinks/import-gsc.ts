/**
 * backlinks_import_gsc_csv — load Search Console's "Latest links" export into the backlinks table.
 *
 * Offline by design: it only parses the file and writes rows. backlinks_verify later visits each
 * linking page to learn the target and whether the link is still alive.
 */

import { z } from 'zod';
import type { ToolDefinition } from '../../types/tools.js';
import { ToolCategory } from '../../types/tools.js';
import { MCPError } from '../../types/errors.js';
import { getPinnedSiteId } from '../../dashboard/auth.js';
import { sitesStore } from '../../dashboard/services/sites-store.js';
import { backlinksStore } from '../../dashboard/services/backlinks-store.js';
import { createServiceLogger } from '../../utils/logger.js';
import { parseGscLinksCsv } from './gsc-csv.js';

const log = createServiceLogger('backlinks');

/** ~100,000 rows of long URLs; the schema rejects anything larger before parsing. */
const MAX_CSV_CHARS = 20_000_000;

const schema = z.object({
  siteId: z.string().uuid().describe('Site (client) ID the backlinks belong to'),
  csv: z.string().min(1).max(MAX_CSV_CHARS).describe('Text of the Search Console "Latest links" (or "More sample links") CSV export'),
});

type Input = z.infer<typeof schema>;

interface Output {
  siteId: string;
  inserted: number;
  updated: number;
  skipped: { invalid: number; internal: number; duplicate: number };
}

function bareHost(url: string): string {
  return new URL(url).hostname.toLowerCase().replace(/^www\./, '');
}

export const backlinksImportGscCsvTool: ToolDefinition<Input, Output> = {
  name: 'backlinks_import_gsc_csv',
  description:
    'Imports the Search Console Links report export ("Latest links") for a site into the backlinks table. Offline: run backlinks_verify afterwards to learn each link\'s target and whether it is still live.',
  category: ToolCategory.SEO,
  inputSchema: schema,

  async handler(input): Promise<Output> {
    const pinned = getPinnedSiteId()?.trim().toLowerCase();
    if (pinned && input.siteId.toLowerCase() !== pinned) {
      throw MCPError.validationError('This server is pinned to another site; use the pinned siteId');
    }
    const site = await sitesStore.get(input.siteId);
    if (!site) throw MCPError.validationError(`Site not found: ${input.siteId}`);

    let parsed;
    try {
      parsed = parseGscLinksCsv(input.csv);
    } catch (error) {
      throw MCPError.validationError(error instanceof Error ? error.message : String(error));
    }

    const ownHost = bareHost(site.primaryUrl);
    const external = parsed.rows.filter(row => bareHost(row.sourceUrl) !== ownHost);
    const { inserted, updated } = await backlinksStore.upsertImported(input.siteId, external);
    const skipped = { invalid: parsed.invalid, internal: parsed.rows.length - external.length, duplicate: parsed.duplicate };
    log.info('Imported GSC links', { siteId: input.siteId, inserted, updated, ...skipped });
    return { siteId: input.siteId, inserted, updated, skipped };
  },
};
