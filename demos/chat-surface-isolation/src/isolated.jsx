import React, { useCallback } from "react"
import { createRoot } from "react-dom/client"
import { Shell } from "./Shell.jsx"

function DemoIsolated() {
  const onGeometry = useCallback(geometry => window.demoNative.geometry(geometry), [])
  const onLevel = useCallback(level => window.demoNative.level(level), [])
  return <Shell mode="isolated" onGeometry={onGeometry} onLevel={onLevel}/>
}
createRoot(document.getElementById("root")).render(<DemoIsolated/>)
console.log("DEMO-READY isolated host React root, no chat React descendants")
