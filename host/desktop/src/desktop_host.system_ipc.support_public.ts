import { clipboard, dialog, ipcMain, shell, type IpcMainEvent, type IpcMainInvokeEvent } from "electron"
import { stat } from "node:fs/promises"
import { isAbsolute } from "node:path"
import { error, type Result } from "./desktop_protocol.public.js"

/** Host-mediated OS services. No renderer can choose a command to execute. */
export function registerDesktopSystemIpc(deps: {
  sender: (event: IpcMainEvent | IpcMainInvokeEvent) => void
  resultError: (cause: unknown, operation: string) => Result
}) {
  const { sender, resultError } = deps

  ipcMain.handle("desktop:choose-repository", async event => {
    sender(event)
    const selected = await dialog.showOpenDialog({ title: "Chọn thư mục dự án",
      properties: ["openDirectory"] })
    return selected.canceled ? null : selected.filePaths[0] ?? null
  })

  ipcMain.handle("desktop:open-repository", async (event, path: unknown): Promise<Result<true>> => {
    try {
      sender(event)
      if (typeof path !== "string" || !isAbsolute(path))
        throw error("open_repository", "Repository path must be absolute")
      const info = await stat(path)
      if (!info.isDirectory()) throw error("open_repository", "Repository path is not a directory", [{ path }])
      const failed = await shell.openPath(path)
      if (failed) throw error("open_repository", "System could not open repository", [{ path, reason: failed }])
      return { value: true, error: null }
    } catch (cause) { return resultError(cause, "open_repository") as Result<true> }
  })

  ipcMain.handle("desktop:copy-text", async (event, text: unknown): Promise<Result<true>> => {
    try {
      sender(event)
      if (typeof text !== "string" || text.length > 16 * 1024 * 1024)
        throw error("clipboard", "Invalid text for system clipboard")
      clipboard.writeText(text)
      return { value: true, error: null }
    } catch (cause) { return resultError(cause, "clipboard") as Result<true> }
  })
}
