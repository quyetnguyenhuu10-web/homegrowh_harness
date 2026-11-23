/** Declaration-only contract extracted from static_config.public.ts. Runtime APIs remain in their original owner. */

import type { SessionConfigV2 } from "./commands.contract.js";

import type { ModelModality } from "./model_multimodal.contract.js";

export type StaticSessionConfig = Omit<SessionConfigV2, "conversation"> & {
  /** Tool Dispatcher ownership: returned separately, never sent to Session. */
  tools: {
    definitions: unknown[];
    groups?: Record<string, unknown[]>;
    result_timeout_ms: number;
  };
  conversation: Omit<SessionConfigV2["conversation"], "history" | "current">;
};

export type MapStaticConfigInput = {
  workspace_path: string;
  runtime_config_path: string;
  model_id: string;
  /** Trusted, caller-owned model from a live extension. Never persisted to settings.toml. */
  model_override?: Record<string, unknown>;
};

export type BuildSessionConfigInput = MapStaticConfigInput & {
  /** Trusted snapshot resolved for this selected model/workspace before Session
   * admission. When present, buildSessionConfig only projects current/history:
   * it does not read runtimev2.toml, settings.toml or model definitions. */
  static_config?: StaticSessionConfig;
  history: unknown[];
  session_current: unknown;
  conversation_db_path?: string;
};

export type ModelSummary = {
  provider: string;
  model_id: string;
  name: string;
  credential_signature: string;
  context_limit: number;
  reasoning_efforts: string[];
  reasoning_effort?: string;
  multimodal: ModelModality[];
};
