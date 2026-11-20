/** The CLI's independent Message Hub port speaks the Plugin Service's
 * process-neutral request/result envelope, not the Plugin Loader runtime. */
import type { HHError } from "../error.contract.js"

export type PluginServiceRequest = { id: string; reply_address: string } & (
  { method: "resolve"; capability: string; version?: string }
  | { method: "invoke"; instance_id: string; generation: number;
      capability: string; name: string; input: Record<string, unknown> }
)
export type PluginServiceResult<T> =
  | { value: T; error: null }
  | { value: null; error: HHError }

export type PluginHubService = {
  close(): Promise<void>;
};
