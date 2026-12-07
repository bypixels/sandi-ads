/**
 * Backlinks module — recover lost links and find unlinked mentions from free data sources.
 */

import type { ToolDefinition } from '../../types/tools.js';
import { backlinksBrokenFromGa4Tool } from './broken-from-ga4.js';
import { backlinksImportGscCsvTool } from './import-gsc.js';
import { backlinksVerifyTool } from './verify.js';
import { backlinksListTool } from './list.js';
import { mentionsFindUnlinkedTool } from './mentions.js';
import { backlinksLogLinkTool, backlinksLinkReportTool } from './link-log.js';
import { outreachDraftPitchTool } from './outreach.js';

export {
  backlinksBrokenFromGa4Tool, backlinksImportGscCsvTool, backlinksVerifyTool, backlinksListTool, mentionsFindUnlinkedTool,
  backlinksLogLinkTool, backlinksLinkReportTool, outreachDraftPitchTool,
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const backlinksTools: ToolDefinition<any, any>[] = [
  backlinksBrokenFromGa4Tool, backlinksImportGscCsvTool, backlinksVerifyTool, backlinksListTool, mentionsFindUnlinkedTool,
  backlinksLogLinkTool, backlinksLinkReportTool, outreachDraftPitchTool,
];
