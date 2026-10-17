import { contextBridge, ipcRenderer } from "electron"
import type { DesktopBridge, DesktopRequest, HostEvent, Result } from "./protocol.js"
const bridge: DesktopBridge = {
  request: (request: DesktopRequest): Promise<Result> => ipcRenderer.invoke("desktop:request", request),
  chooseRepository: (): Promise<string | null> => ipcRenderer.invoke("desktop:choose-repository"),
  copyText: (text: string): Promise<Result<true>> => ipcRenderer.invoke("desktop:copy-text", text),
  subscribe(listener) {
    const receive = (_event: Electron.IpcRendererEvent, packet: HostEvent) => listener(packet)
    ipcRenderer.on("desktop:event", receive)
    return () => { ipcRenderer.removeListener("desktop:event", receive) }
  },
}
contextBridge.exposeInMainWorld("desktop", bridge)
