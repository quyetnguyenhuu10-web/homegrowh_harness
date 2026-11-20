import type { Model } from "@hh/desktop-protocol/types"

/** Narrow capability boundary. The Session implementation owns its actual
 * error contract; this cache only returns its original Result unchanged. */
export type CachedModelPort<Failure extends object> = {
  invoke(name: string, input: Record<string, unknown>): Promise<
    | { value: unknown; error: null }
    | { value: null; error: Failure }
  >
}

/** One Host-lifetime snapshot for all Session sends. Explicit model refreshes
 * replace the source array; no Session may mutate the shared cached value. */
export function createCachedModelHandle<Failure extends object>(
  upstream: CachedModelPort<Failure>, staticModels: () => readonly Model[],
  runtimePath: string,
): CachedModelPort<Failure> {
  return {
    async invoke(name, input) {
      if (name === "list_models" && input.runtime_config_path === runtimePath)
        return { value: structuredClone(staticModels()), error: null }
      return upstream.invoke(name, input)
    },
  }
}
