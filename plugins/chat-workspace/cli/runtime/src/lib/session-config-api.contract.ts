/** Declaration-only contract extracted from session-config-api.ts. Runtime APIs remain in their original owner. */

export type PreparedSessionConfig = {
  repo_json_path: string;
  model: {
    id: string;
    url: string;
    credential_signature: string;
    reasoning_effort?: string;
  };
  protocol: {
    registry_path: string;
    include_thinking_in_history?: boolean;
  };
  conversation: {
    history: unknown[];
    current: Record<string, unknown>;
    compaction_prompt: string;
    context_prompt?: string;
    terminal_owner_id: string;
    conversation_db_path: string;
  };
  tools: {
    definitions: unknown[];
    groups?: Record<string, unknown[]>;
    result_timeout_ms: number;
  };
  context: {
    limit_tokens: number;
    compact_threshold_tokens: number;
  };
  runtime: {
    workspace_path: string;
    runtime_path: string;
    session_timeout_ms: number;
    network_access?: "none" | "internet_client";
    filesystem_permissions?: Array<{
      path: string;
      access: "read_only" | "read_write";
    }>;
  };
};

export type SessionConfigApi = {
  build(workspace: string, conversationId: string, modelId: string, history: unknown[], sessionCurrent: Record<string, unknown>, reasoningEffort?: string): Promise<PreparedSessionConfig>;
};
