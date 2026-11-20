/** The backend invokes only this Result port. Its caller owns Session startup
 * and can supply a real PluginHandle without importing that runtime's internals. */
type ResultPort<Value> = Promise<
  | { value: Value; error: null }
  | { value: null; error: object }
>

export async function invoke<Value>(
  plugin: { invoke(name: string, input: Record<string, unknown>): ResultPort<Value> },
  name: string, input: Record<string, unknown>,
): Promise<Value> {
  const result = await plugin.invoke(name, input)
  if (result.error !== null) throw result.error
  return result.value
}
export async function resolvePlugin<Handle extends object>(
  registry: { resolve(capability: string): ResultPort<Handle> }, capability: string,
): Promise<Handle> {
  const result = await registry.resolve(capability)
  if (result.error !== null) throw result.error
  return result.value
}
