/** Web Host has no extension lifecycle or Desktop extension capability. */
export async function extensionControl(_request: unknown, _signal: AbortSignal,
  _port: unknown): Promise<unknown> {
  throw { source: "web_host", operation: "extension_control", type: "unsupported",
    message: "Web Host does not install or open extensions", data: [], causes: [] }
}
