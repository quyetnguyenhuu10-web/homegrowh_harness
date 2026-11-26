import { useCallback, useEffect, useRef, useState } from "react"

type VisibilityCommand = { revision: number; visible: boolean }
function isCommand(value: unknown): value is VisibilityCommand {
  if (!value || typeof value !== "object") return false
  const candidate = value as Record<string, unknown>
  return Object.keys(candidate).length === 2 && typeof candidate.revision === "number" &&
    Number.isSafeInteger(candidate.revision) && candidate.revision >= 0 && typeof candidate.visible === "boolean"
}

/** The frontend, not Host, applies and acknowledges commands after its split
 * layout has committed. EventSource is the sole incoming command transport. */
export function useWorkspaceNavigationControl(capability: string | undefined) {
  const [command, setCommand] = useState<VisibilityCommand>()
  const current = useRef<VisibilityCommand | undefined>(undefined)
  const acknowledged = useRef(-1)
  const live = useRef(false)
  useEffect(() => {
    if (!capability) return
    live.current = true
    const marker = document.documentElement.dataset
    marker.workspaceControlReady = "false"
    const url = new URL("/workspace-control/events", location.origin)
    url.searchParams.set("cap", capability)
    const stream = new EventSource(url)
    stream.onmessage = event => {
      try {
        const value: unknown = JSON.parse(event.data)
        if (!isCommand(value) || (current.current && value.revision <= current.current.revision))
          throw new Error("Invalid Workspace navigation revision")
        current.current = value
        setCommand(value)
      } catch (cause) {
        marker.workspaceControlError = "true"
        console.error(cause)
        stream.close()
      }
    }
    stream.onerror = () => { marker.workspaceControlReady = "false" }
    return () => { live.current = false; stream.close(); marker.workspaceControlReady = "false" }
  }, [capability])
  const committed = useCallback((visible: boolean) => {
    if (!capability || !command || current.current !== command || visible !== command.visible ||
      acknowledged.current >= command.revision) return
    acknowledged.current = command.revision
    const url = new URL("/workspace-control/navigation/ack", location.origin)
    url.searchParams.set("cap", capability)
    void fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(command), cache: "no-store", signal: AbortSignal.timeout(10000) }).then(async response => {
      const receipt: unknown = await response.json()
      if (!response.ok || !isCommand(receipt) || receipt.revision !== command.revision || receipt.visible !== visible)
        throw new Error("Workspace navigation acknowledgement failed")
      if (live.current && current.current === command) document.documentElement.dataset.workspaceControlReady = "true"
    }).catch(cause => {
      if (live.current && current.current === command) {
        document.documentElement.dataset.workspaceControlReady = "false"
        document.documentElement.dataset.workspaceControlError = "true"
        console.error(cause)
      }
    })
  }, [capability, command])
  return { visible: command?.visible, revision: command?.revision, committed }
}
