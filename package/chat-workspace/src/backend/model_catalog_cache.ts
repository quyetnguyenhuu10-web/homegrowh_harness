import type { PluginHandle } from "../../internal/session/dist/session.public.js"
import type { Model } from "../protocol.public.js"

/** One Host-lifetime snapshot for all Session sends. Explicit model refreshes
 * replace the source array; no Session may mutate the shared cached value. */
export function createCachedModelHandle(upstream: PluginHandle, staticModels: () => readonly Model[],
  runtimePath: string): PluginHandle {
  return {
    async invoke(name, input) {
      if (name === "list_models" && input.runtime_config_path === runtimePath)
        return { value: structuredClone(staticModels()), error: null }
      return upstream.invoke(name, input)
    },
  }
}
