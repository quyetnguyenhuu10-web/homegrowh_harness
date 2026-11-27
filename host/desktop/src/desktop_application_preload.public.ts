import { contextBridge, ipcRenderer } from "electron"
import type { ApplicationBridge, ApplicationEvent } from "../../renderer/applications/application.contract.js"
const bridge: ApplicationBridge = {
  request: request => ipcRenderer.invoke("desktop:application-request", request),
  font: request => ipcRenderer.invoke("desktop:application-font", request),
  copyText: text => ipcRenderer.invoke("desktop:application-copy", text),
  homeState(listener) {
    const receive = (_event: Electron.IpcRendererEvent, state: Parameters<typeof listener>[0]) => listener(state)
    ipcRenderer.on("desktop:application-home-state", receive)
    ipcRenderer.send("desktop:application-home-state-request")
    return () => { ipcRenderer.removeListener("desktop:application-home-state", receive) }
  },
  newChat: () => ipcRenderer.invoke("desktop:application-home-new-chat"),
  subscribe(listener) {
    const receive = (_event: Electron.IpcRendererEvent, value: ApplicationEvent) => listener(value)
    ipcRenderer.on("desktop:application-event", receive)
    return () => { ipcRenderer.removeListener("desktop:application-event", receive) }
  },
}
contextBridge.exposeInMainWorld("hhApplication", bridge)
window.addEventListener("DOMContentLoaded", () => {
  const root = document.documentElement
  const inspect = () => {
    if (root.dataset.applicationReady !== "true" && root.dataset.applicationError !== "true") return
    observer.disconnect()
    ipcRenderer.send("desktop:application-ready", root.dataset.applicationReady === "true")
  }
  const observer = new MutationObserver(inspect)
  observer.observe(root, { attributes: true, attributeFilter: ["data-application-ready","data-application-error"] })
  inspect()
}, { once: true })
