import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { ConversationNavigation, type ConversationNavigationRequest } from "@hh/chat-ui-react/navigation"
import { ConversationNavigationSkeleton } from "@hh/chat-ui-react/skeleton"
import { setLocale } from "@hh/chat-ui-react/locale"
import { setTextAppearance } from "@hh/chat-ui-react/appearance"
import { createUploadedFontLibrary } from "@hh/chat-ui-react/uploaded-fonts"
import { createDesktopTransport } from "./transport.js"
import { error, object } from "@hh/desktop-protocol"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import type { ConversationNavigationState } from "@hh/chat-ui-react/navigation/state"
import { navigationChannelName, type NavigationAction, type NavigationProjection } from "./workspace_navigation_channel.js"

export function WorkspaceNavigationView({ capability, vendorIcon }: {
  capability: string; vendorIcon: (id: string) => React.ReactNode
}) {
  const [projection, setProjection] = useState<NavigationProjection>()
  const [fonts] = useState(() => createUploadedFontLibrary(createDesktopTransport(location.href, {
    error, object, isError: is_hh_error, normalizeError: normalize_error }), undefined, normalize_error, error))
  useEffect(() => () => fonts.dispose(), [fonts])
  const fontFamilies = JSON.stringify([projection?.textAppearance?.repository.fontFamily, projection?.textAppearance?.conversation.fontFamily])
  useEffect(() => { void fonts.restore().catch(console.error) }, [fonts, fontFamilies])
  const channel = useRef<BroadcastChannel | null>(null)
  const pending = useRef(new Map<string, { resolve: () => void; reject: (cause: unknown) => void; timer: number }>())
  useLayoutEffect(() => {
    const port = new BroadcastChannel(navigationChannelName(capability))
    channel.current = port
    const marker = document.documentElement.dataset
    marker.workspaceNavigationReady = "false"
    const requests = pending.current
    port.onmessage = event => {
      const value = event.data
      if (value?.kind === "projection") {
        const next = value.value as NavigationProjection
        setLocale(next.locale)
        if (next.textAppearance) setTextAppearance(next.textAppearance)
        setProjection(next)
      } else if (value?.kind === "receipt") {
        const receipt = requests.get(value.id)
        if (!receipt) return
        requests.delete(value.id); window.clearTimeout(receipt.timer)
        if (value.error) receipt.reject(value.error); else receipt.resolve()
      }
    }
    port.postMessage({ kind: "hello" })
    return () => {
      marker.workspaceNavigationReady = "false"
      channel.current = null; port.close()
      for (const receipt of requests.values()) {
        window.clearTimeout(receipt.timer); receipt.reject(new Error("Workspace navigation closed"))
      }
      requests.clear()
    }
  }, [capability])
  useEffect(() => {
    if (projection?.ready) document.documentElement.dataset.workspaceNavigationReady = "true"
  }, [projection?.ready])
  useLayoutEffect(() => {
    if (projection?.visibilityRevision !== undefined)
      channel.current?.postMessage({ kind: "visibility-committed", revision: projection.visibilityRevision, visible: projection.visible })
  }, [projection])
  const send = useCallback((action: NavigationAction): Promise<void> => {
    const port = channel.current
    if (!port) return Promise.reject(new Error("Workspace navigation unavailable"))
    const id = crypto.randomUUID()
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        pending.current.delete(id); reject(new Error("Workspace navigation receipt timed out"))
      }, 30000)
      pending.current.set(id, { resolve, reject, timer })
      port.postMessage({ kind: "action", id, action })
    })
  }, [])
  const state = useMemo<ConversationNavigationState>(() => {
    const selection = projection?.selection ?? { conversationId: null, repositoryPath: null }
    return { snapshot: () => selection, subscribe: () => () => {}, open() {},
      requestMissingConversations() {}, clearPendingCreation() {} }
  }, [projection?.selection])
  const request = (request: ConversationNavigationRequest) => {
    const result = send({ kind: "navigate", request })
    if (["delete_conversation", "rename_conversation", "copy_conversation_database_path"].includes(request.type)) return result
    return result.catch(console.error)
  }
  const items = (projection?.repositories ?? []).map(repo => ({ kind: "repository" as const,
    path: repo.path, name: repo.name, conversations: repo.conversations.map(item => ({ kind: "conversation" as const,
      id: item.id, title: item.title, running: item.running, opensOutsidePrimary: item.outside,
      icon: item.vendor ? vendorIcon(item.vendor) : <span className="hh-vendor-navigation-icon" aria-label="Harness"><img src="./homegrowth_harness.svg" alt=""/></span> })) }))
  return <div className="hh-ui hh-chat-layout hh-workspace-navigation-only" data-navigation-open={projection?.visible ?? true}
    data-application-view="home">
      {projection?.ready ? <ConversationNavigation items={items} state={state} requestBuffer={{ push: request }}
        canOpenInSidebar={projection.canOpenInSidebar} brandLogoSrc="./homegrowth_harness.svg"
        initiallyCollapsedRepositories={projection.collapsed}
        onCollapsedRepositoriesChange={paths => { void send({ kind: "collapse", paths }).catch(console.error) }}/>
        : <div className="left-panel-host"><ConversationNavigationSkeleton/></div>}
  </div>
}
