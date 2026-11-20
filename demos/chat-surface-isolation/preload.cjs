const { contextBridge, ipcRenderer } = require("electron")
contextBridge.exposeInMainWorld("demoNative", {
  geometry(rects) { ipcRenderer.send("demo:geometry", rects) },
  level(value) { ipcRenderer.send("demo:level", value) },
  onPids(listener) {
    const receive = (_event, value) => listener(value)
    ipcRenderer.on("demo:pids", receive)
    return () => ipcRenderer.removeListener("demo:pids", receive)
  },
  onEmergencyStop(listener) {
    const receive = () => listener()
    ipcRenderer.on("demo:emergency-stop", receive)
    return () => ipcRenderer.removeListener("demo:emergency-stop", receive)
  },
})
