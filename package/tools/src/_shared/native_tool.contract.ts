/** Declaration-only contract extracted from native_tool.ts. Runtime APIs remain in their original owner. */

import type { ExecutableCommand } from "./tool_types.js";

export interface ToolExecutionContext {
  repositoryPath: string;
  conversationId?: string;
  requestId?: string;
  signal?: AbortSignal;
  /** Optional executable capability; host owns an alternate isolated tool process. */
  toolHostUrl?: URL;
  /** Native tools may use a standalone path or an executable with argv prefix. */
  nativeTools?: Record<string, string | ExecutableCommand>;
  /** Legacy edit_file command; nativeTools.edit_file takes precedence when set. */
  editFileExecutable?: string | ExecutableCommand;
}
