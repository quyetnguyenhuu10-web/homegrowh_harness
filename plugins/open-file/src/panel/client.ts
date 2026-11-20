/** The renderer Public owner supplies the one canonical error normalization
 * operation. A transport leaf only reports its original failed request. */
type NormalizeClientError = (cause: unknown, context: { source: string; operation: string }) => unknown
export function createClient(base: string, normalizeError: NormalizeClientError) {
  const controller = new AbortController()
  return {
    async invoke<T>(operation: string, args: Record<string, unknown> = {}): Promise<T> {
      const response = await fetch(new URL("api", base), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ operation, args }), signal: controller.signal, cache: "no-store",
      })
      const result: unknown = await response.json()
      if (typeof result !== "object" || result === null || !("value" in result) || !("error" in result))
        throw normalizeError(Error(`Invalid response (HTTP ${response.status})`), { source: "open-file", operation })
      if (result.error !== null) throw result.error
      if (!response.ok) throw normalizeError(Error(`HTTP ${response.status}`), { source: "open-file", operation })
      return result.value as T
    },
    dispose: () => controller.abort(),
  }
}
export type Client = ReturnType<typeof createClient>
