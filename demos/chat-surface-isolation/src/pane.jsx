import React, { useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import { ChatPane } from "./ChatPane.jsx"

const paneId = new URLSearchParams(location.search).get("pane") || "codex"
function IsolatedChatView() {
  const [level, setLevel] = useState(3)
  useEffect(() => window.demoPane.onLevel(setLevel), [])
  return <ChatPane paneId={paneId} stressLevel={level}/>
}
createRoot(document.getElementById("root")).render(<IsolatedChatView/>)
console.log("DEMO-READY isolated native pane " + paneId)
