import { PluginRegistry, type PluginHandle } from "@hh/plugin-loader"

export async function loadPlugin(registry: PluginRegistry, path: string): Promise<PluginHandle> {
  const loaded = await registry.load(path)
  if (loaded.error !== null) throw loaded.error
  return loaded.value
}

export async function pluginCall<T>(plugin: PluginHandle, name: string, ...args: unknown[]): Promise<T> {
  const invoked = await plugin.call(name, ...args)
  if (invoked.error !== null) throw invoked.error
  const result = invoked.value as { value: T | null; error: unknown | null }
  if (result.error !== null) throw result.error
  return result.value as T
}

export async function pluginInvoke<T>(plugin: PluginHandle, name: string, input: unknown): Promise<T> {
  const api = plugin.apis.find((candidate) => candidate.name === name)
  if (!api) throw new Error(`Plugin API not found: ${name}`)
  const invoked = await api.invoke(input)
  if (invoked.error !== null) throw invoked.error
  const result = invoked.value as { value: T | null; error: unknown | null }
  if (result.error !== null) throw result.error
  return result.value as T
}
