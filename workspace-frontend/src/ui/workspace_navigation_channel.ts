import { useLayoutEffect, useRef } from "react"
import type { ConversationNavigationRequest } from "@hh/chat-ui-react/navigation"
import type { ConversationSelection } from "@hh/chat-ui-react/navigation/state"
import { normalize_error } from "@hh/error-contract"
import type { TextAppearance } from "@hh/chat-ui-react/appearance"

export type NavigationProjection = {
  ready: boolean; visible: boolean; locale: "vi" | "en"; textAppearance: TextAppearance
  visibilityRevision?: number
  selection: ConversationSelection; collapsed: string[]; canOpenInSidebar: boolean
  repositories: { path: string; name: string; conversations: { id: string; title: string;
    vendor?: string; outside: boolean; running: boolean }[] }[]
}
export type NavigationAction = { kind: "navigate"; request: ConversationNavigationRequest }
  | { kind: "collapse"; paths: string[] }

export const navigationChannelName = (capability: string) => `hh-workspace-navigation:${capability}`

export function useNavigationProjectionOwner(capability: string | undefined,
  projection: NavigationProjection, execute: (action: NavigationAction) => Promise<void>,
  committed?: (visible: boolean) => void) {
  const channel = useRef<BroadcastChannel | null>(null)
  const latest = useRef(projection)
  const action = useRef(execute)
  const commit = useRef(committed)
  const lastPublished = useRef("")
  latest.current = projection; action.current = execute; commit.current = committed
  useLayoutEffect(() => {
    if (!capability) return
    const port = new BroadcastChannel(navigationChannelName(capability))
    channel.current = port
    let live = true
    port.onmessage = event => {
      const value = event.data
      if (value?.kind === "hello") { port.postMessage({ kind: "projection", value: latest.current }); return }
      if (value?.kind === "visibility-committed") {
        if (typeof value.revision === "number" && value.revision === latest.current.visibilityRevision
          && value.visible === latest.current.visible) commit.current?.(value.visible)
        return
      }
      if (value?.kind !== "action" || typeof value.id !== "string" || !value.action) return
      const id = value.id as string
      void Promise.resolve().then(() => action.current(value.action)).then(() => {
        if (live) port.postMessage({ kind: "receipt", id, error: null })
      }, cause => {
        if (live) port.postMessage({ kind: "receipt", id,
          error: normalize_error(cause, { source: "workspace_frontend", operation: "navigation_action" }) })
      })
    }
    port.postMessage({ kind: "projection", value: latest.current })
    return () => { live = false; port.close(); channel.current = null; lastPublished.current = "" }
  }, [capability])
  useLayoutEffect(() => {
    if (!channel.current) return
    const json = JSON.stringify(projection)
    if (lastPublished.current === json) return
    lastPublished.current = json
    channel.current.postMessage({ kind: "projection", value: projection })
  })
}
