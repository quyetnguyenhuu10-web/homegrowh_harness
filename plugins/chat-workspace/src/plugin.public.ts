/** Public descriptor only. The plugin-owned agent/DB/Session logic runs in
 * its separate backend process and is never imported into Desktop Host.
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
