/** Public descriptor only. Workspace logic runs in the independent Rust backend.
 * runtimeEntry is retained as the descriptor 1.1 identity marker validated by
 * Host Runtime; the Host does not launch or import that historical JS path.
 */
export const plugin = {
  invoke(request: { api: number; input?: unknown }) {
    if (request.api === 1) return []
    if (request.api === 3) return { uninstalled: true, message: "Đã gỡ Chat Workspace" }
    if (request.api !== 2 || !request.input || typeof request.input !== "object" ||
      Array.isArray(request.input) || Object.keys(request.input).length !== 0)
      throw { source: "chat_workspace", operation: "describe", type: "validation_error",
        message: "Unsupported Chat Workspace descriptor request", data: [], causes: [] }
    return { pluginId: "chat-workspace",
      runtimeEntry: "dist/backend/workspace_service.mjs", rendererEntry: "dist/desktop/index.html",
      embeddedScript: "embedded.js", embeddedStyle: "embedded.css" }
  },
}
