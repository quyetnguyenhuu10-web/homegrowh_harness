/** Declaration-only contract extracted from commands.ts. Runtime APIs remain in their original owner. */

import type { UInt64 } from "./uint64.contract.js";

export type CommandId = UInt64;

export type StreamingRequestStatus = {
  turn_id: UInt64;
  model_finished: boolean;
  tools_seen: UInt64;
  tools_completed: UInt64;
  next_tool: {
    tool_index: UInt64;
    tool_call: unknown;
    ready: boolean;
  } | null;
  ready_tools?: Array<{
    tool_index: UInt64;
    tool_call: unknown;
    ready: boolean;
  }>;
  context_usage: UInt64;
  context_limit: UInt64;
  checkpoint_exact: boolean;
};

export type SessionConfigV2 = {
  model: {
    id: string;
    url: string;
    credential_signature: string;
    provider_id: string;
    protocol_id: string;
    transport_id: "http_sse";
    reasoning_effort?: string;
    /** True/default renders compaction transcript; false appends prompt to native context. */
    transcript?: boolean;
    /** Model feature declarations; only image execution is implemented for now. */
    multimodal?: Array<"image" | "video" | "audio">;
  };
  protocol: {
    registry_path: string;
    include_thinking_in_history?: boolean;
  };
  conversation: {
    history: unknown[];
    current: unknown;
    compaction_prompt: string;
    context_prompt?: string;
    // Trusted Host conversation identifier, never a model tool argument.
    terminal_owner_id?: string;
    conversation_db_path?: string;
    mcp_endpoint?: string;
    mcp_address?: string;
  };
  tools: {
    definitions: unknown[];
    groups?: Record<string, unknown[]>;
    result_timeout_ms: number;
  };
  context: {
    limit_tokens: UInt64;
    compact_threshold_tokens: UInt64;
    previous_request_context_usage?: UInt64;
    previous_history_message_count?: UInt64;
    previous_history_fingerprint?: string;
  };
  runtime: {
    workspace_path: string;
    runtime_path: string;
    session_timeout_ms: number;
    /** Native PSEC enforces read-only workspace for this Session. */
    workspace_read_only?: boolean;
    /** Extra directory roots merged with the workspace in one native PSEC policy. */
    filesystem_permissions?: Array<{
      path: string;
      access: "read_only" | "read_write";
    }>;
    /** Independent permission for local host TCP/UDP loopback. */
    host_loopback?: boolean;
  };
};

export type SessionConfig = SessionConfigV2;

export type SessionConfigWireV2 = Omit<SessionConfigV2, "context"> & {
  context: {
    limit_tokens: bigint;
    compact_threshold_tokens: bigint;
    previous_request_context_usage?: bigint;
    previous_history_message_count?: bigint;
    previous_history_fingerprint?: string;
  };
};

export type SessionConfigWire = SessionConfigWireV2;

export type SessionCommand = readonly [bigint, 1, SessionConfigWire] | readonly [bigint, 2] | readonly [bigint, 8] | readonly [bigint, 9] | readonly [bigint, 10] | readonly [bigint, 11, {
  turn_id: bigint;
  tool_index: bigint;
}] | readonly [bigint, 19, {
  turn_id: bigint;
  tool_indices: bigint[];
}] | readonly [bigint, 12, {
  turn_id: bigint;
}] | readonly [bigint, 13] | readonly [bigint, 20] | readonly [bigint, 21] | readonly [bigint, 14, {
  path: string;
}] | readonly [bigint, 17, {
  turn_id: bigint;
  tool_index: bigint;
  tool_call_id: string;
  tool_name: string;
  result: {
    value: unknown;
    error: unknown;
  };
}] | readonly [bigint, 18, {
  input_id: string;
  content: string;
}] | readonly [bigint, 22, {
  failed_turn_id: bigint;
  origin_turn_id: bigint;
  attempt: number;
  maximum: number;
}] | readonly [bigint, 23, {
  turn_id: bigint;
  tool_index: bigint;
  child_indices: bigint[];
}];
