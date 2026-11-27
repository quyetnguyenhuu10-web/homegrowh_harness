import { clipboard, dialog, ipcMain, shell, type IpcMainEvent, type IpcMainInvokeEvent } from "electron"
import { stat } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { isAbsolute } from "node:path"
import type { Result } from "@hh/desktop-protocol/types"
import type { createHostSearchHistory } from "./host_search_history.owner.js"
import { createClipboardChunkOwner } from "../../renderer/src/clipboard_stream.shared_leaf.js"

/** Host-mediated OS services. No renderer can choose a command to execute. */
export function registerDesktopSystemIpc(deps: {
  error: (operation: string, message: string, data?: unknown[]) => unknown
  sender: (event: IpcMainEvent | IpcMainInvokeEvent) => void
  workspaceSystemSender?: (event: IpcMainEvent | IpcMainInvokeEvent) => void
  resultError: (cause: unknown, operation: string) => Result
  searchHistory: ReturnType<typeof createHostSearchHistory>
}) {
  const { sender, resultError, searchHistory, error } = deps
  const systemSender = deps.workspaceSystemSender ?? sender
  const clipboardChunks = createClipboardChunkOwner(value => clipboard.writeText(value), randomUUID)

  ipcMain.handle("desktop:host-search-history", async (event, action: unknown, query?: unknown): Promise<Result<string[]>> => {
    try {
      sender(event)
      if (action === "list" && query === undefined)
        return { value: await searchHistory.list(), error: null }
      if (action === "remember" && typeof query === "string")
        return { value: await searchHistory.remember(query), error: null }
      throw error("host_search_history", "Invalid Host history request")
    } catch (cause) { return resultError(cause, "host_search_history") as Result<string[]> }
  })

  ipcMain.handle("desktop:choose-repository", async event => {
    systemSender(event)
    const selected = await dialog.showOpenDialog({ title: "Chọn thư mục dự án",
      properties: ["openDirectory"] })
    return selected.canceled ? null : selected.filePaths[0] ?? null
  })

  ipcMain.handle("desktop:open-repository", async (event, path: unknown): Promise<Result<true>> => {
    try {
      systemSender(event)
      if (typeof path !== "string" || !isAbsolute(path))
        throw error("open_repository", "Repository path must be absolute")
      const info = await stat(path)
      if (!info.isDirectory()) throw error("open_repository", "Repository path is not a directory", [{ path }])
      const failed = await shell.openPath(path)
      if (failed) throw error("open_repository", "System could not open repository", [{ path, reason: failed }])
      return { value: true, error: null }
    } catch (cause) { return resultError(cause, "open_repository") as Result<true> }
  })

  // Generic HTTPS navigation for extension views. The main Electron process
  // owns native shell integration; sandboxed plugin workers must not guess
  // browser success from child_process.spawn('explorer.exe').
  ipcMain.handle("desktop:open-external", async (event, raw: unknown): Promise<Result<true>> => {
    try {
      sender(event)
      if (typeof raw !== "string" || raw.length > 8192)
        throw error("open_external", "Invalid external HTTPS URL")
      const url = new URL(raw)
      if (url.protocol !== "https:" || !url.hostname || url.username || url.password)
        throw error("open_external", "Only credential-free HTTPS URLs may be opened")
      await shell.openExternal(url.href)
      return { value: true, error: null }
    } catch (cause) { return resultError(cause, "open_external") as Result<true> }
  })

  ipcMain.handle("desktop:copy-text", async (event, text: unknown): Promise<Result<true>> => {
    try {
      systemSender(event)
      if (typeof text !== "string" || text.length > 16 * 1024 * 1024)
        throw error("clipboard", "Invalid text for system clipboard")
      clipboard.writeText(text)
      return { value: true, error: null }
    } catch (cause) { return resultError(cause, "clipboard") as Result<true> }
  })

  ipcMain.handle("desktop:copy-text-chunks", async (event, request: unknown): Promise<Result<string | true>> => {
    try {
      // Identical strict main-frame/source check as ordinary Clipboard IPC.
      systemSender(event)
      return { value: clipboardChunks.execute(event.sender.id, request), error: null }
    } catch (cause) { return resultError(cause, "clipboard_chunks") as Result<string | true> }
  })
}
