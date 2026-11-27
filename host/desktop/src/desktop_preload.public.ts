import { contextBridge, ipcRenderer } from "electron"
import { createHostRenderer } from "../../renderer/src/renderer_bootstrap.public.js"

// Electron owns the isolated world and transport; the shared renderer owns UI.
const { desktopNative, hostViewRegistry } = createHostRenderer(ipcRenderer)
contextBridge.exposeInMainWorld("desktopNative", desktopNative)
contextBridge.exposeInMainWorld("hostViewRegistry", hostViewRegistry)
