import React, { useCallback, useState } from "react"
import { createRoot } from "react-dom/client"
import { createPortal } from "react-dom"
import { Shell } from "./Shell.jsx"
import { ChatPane } from "./ChatPane.jsx"

function DemoCurrent() {
  const [mounted, setMounted] = useState(false)
  const [level, setLevel] = useState(3)
  const onMounted = useCallback(() => setMounted(true), [])
  const onLevel = useCallback(value => {
    setLevel(value)
    window.demoNative.level(value)
  }, [])
  return <Shell mode="current" onMounted={onMounted} onLevel={onLevel}>
    {mounted && ["codex", "gemini", "claude"].map(id => createPortal(
      <ChatPane paneId={id} stressLevel={level}/>,
      document.getElementById("slot-" + id), "shared-tree-" + id
    ))}
  </Shell>
}
createRoot(document.getElementById("root")).render(<DemoCurrent/>)
console.log("DEMO-READY current React root + 3 portals")
