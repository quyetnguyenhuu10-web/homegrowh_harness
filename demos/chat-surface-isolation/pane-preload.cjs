const { contextBridge, ipcRenderer } = require("electron")
contextBridge.exposeInMainWorld("demoPane", {
  onLevel(listener) {
    const receive = (_event, value) => listener(value)
    ipcRenderer.on("demo:level", receive)
    return () => ipcRenderer.removeListener("demo:level", receive)
  },
})
