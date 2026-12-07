/**
 * Backlinks module — recover lost links and find unlinked mentions from free data sources.
 */

import type { ToolDefinition } from '../../types/tools.js';
import { backlinksBrokenFromGa4Tool } from './broken-from-ga4.js';

export { backlinksBrokenFromGa4Tool };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const backlinksTools: ToolDefinition<any, any>[] = [backlinksBrokenFromGa4Tool];
