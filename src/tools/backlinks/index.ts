/**
 * Backlinks module — recover lost links and find unlinked mentions from free data sources.
 */

import type { ToolDefinition } from '../../types/tools.js';
import { backlinksBrokenFromGa4Tool } from './broken-from-ga4.js';
import { backlinksImportGscCsvTool } from './import-gsc.js';
import { backlinksVerifyTool } from './verify.js';
import { backlinksListTool } from './list.js';

export { backlinksBrokenFromGa4Tool, backlinksImportGscCsvTool, backlinksVerifyTool, backlinksListTool };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const backlinksTools: ToolDefinition<any, any>[] = [
  backlinksBrokenFromGa4Tool, backlinksImportGscCsvTool, backlinksVerifyTool, backlinksListTool,
];
