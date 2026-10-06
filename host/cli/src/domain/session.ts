import { PluginRegistry, type PluginHandle } from "@hh/plugin-loader";
import { resolve } from "node:path";
import type { RuntimeEvent } from "../runtime.js";
import type { PreparedSessionConfig } from "../lib/session-config-api.js";
export type SessionConfig = Partial<PreparedSessionConfig> & Pick<PreparedSessionConfig, "settings_path" | "credential_signature" | "model_id">;
export type RequestStatus = { turn_id: number | bigint; model_finished: boolean; tools_seen: number | bigint;
  tools_completed: number | bigint; next_tool: { tool_index: number | bigint; ready: boolean; tool_call: unknown } | null;
  context_usage: number | bigint; context_limit: number | bigint; checkpoint_exact: boolean };
export type CommandResult = { command_id: number | bigint; state: string; result: unknown };
export type SessionConnectionApi = {
  id: number | bigint;
  command(name: string, ...args: unknown[]): Promise<CommandResult>;
  readEvent(): Promise<unknown | null>;
  parseEvent(raw: unknown): Promise<RuntimeEvent>;
  closeSession?(): Promise<void>;
  close(): Promise<void>;
};
export type SessionApi = { open(settings: string): Promise<SessionConnectionApi> };
async function call<T>(plugin: PluginHandle, name: string, ...args: unknown[]): Promise<T> {
  const result = await plugin.call(name, ...args);
  if (result.error) throw result.error;
  const output = result.value as { value: T; error: unknown };
  if (output.error) throw output.error;
  return output.value;
}
export async function createSessionApi(): Promise<SessionApi> {
  const loaded = await new PluginRegistry().load(resolve(import.meta.dir, "../../../../plugins/session-api/plugin.json"));
  if (loaded.error) throw loaded.error;
  const plugin = loaded.value;
  return { async open(settings) {
    const { runtime_id } = await call<{ runtime_id: bigint }>(plugin, "open_runtime", settings);
    let next = 0n;
    return { id: runtime_id,
      command: (name, ...args) => call(plugin, name, runtime_id, ++next, ...args),
      readEvent: () => call(plugin, "stream_event", runtime_id),
      parseEvent: raw => call(plugin, "parse_event", raw),
      closeSession: async () => { await call(plugin, "close", runtime_id, ++next); },
      close: async () => { await call(plugin, "close_runtime", runtime_id); },
    };
  } };
}
