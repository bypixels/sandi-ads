/**
 * Web search module (Brave Search).
 */

import type { ToolDefinition } from '../../types/tools.js';
import { searchWebTool } from './web.js';

export { searchWebTool };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const searchTools: ToolDefinition<any, any>[] = [searchWebTool];
