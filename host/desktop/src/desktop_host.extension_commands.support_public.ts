import { ipcMain, type IpcMainInvokeEvent } from "electron"
import type { Result } from "@hh/desktop-protocol/types"

/** Electron owns sender authorization only. Host Runtime owns all extension
 * commands, validation and lifecycle. No privileged route reaches the renderer. */
export function registerDesktopExtensionCommands(deps: {
  sender(event: IpcMainInvokeEvent): void
  handle(request: unknown): Promise<Result>
  resultError(cause: unknown, operation: string): Result
}): void {
  ipcMain.handle("desktop:extension-command", async (event, request: unknown): Promise<Result> => {
    try { deps.sender(event); return await deps.handle(request) }
    catch (cause) { return deps.resultError(cause, "extension_command") }
  })
}
