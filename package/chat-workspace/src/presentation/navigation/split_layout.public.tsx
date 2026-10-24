import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { ConversationNavigation, type ConversationNavigationProps } from "./navigation.public.js"
import { ConversationNavigationSkeleton } from "../chat_container/skeleton.public.js"
import { HomeRail } from "./home_rail.js"
import { installConversationSplitter } from "./navigation_splitter.js"
import { ConversationNavigationToggle } from "./navigation_toggle.js"
// oxlint-disable-next-line import/no-unassigned-import -- workspace owns its embedded frame
import "./split_layout.css"

/** The plugin owns its inner frame; Host grants only center/topbar outlets. */
export function ConversationSplitLayout({ navigation, children, navigationLoading = false, applicationView,
  rightPanel, extensionRailOpen = false, topbarSlotId }: {
  navigation: ConversationNavigationProps
  children: ReactNode
  navigationLoading?: boolean
  applicationView?: { name:"mcp"; onHome: () => void; content:ReactNode }
  rightPanel?: { loading:boolean }
  extensionRailOpen?: boolean
  topbarSlotId?: string
}) {
  const frame = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(() => {
    try { return typeof localStorage === "undefined" || localStorage.getItem("hh.ui.navigation.open") !== "false" }
    catch { return true }
  })
  const { onOpenMcp, ...conversationNavigation } = navigation
  const view = applicationView?.name ?? "home"
  const panel = !rightPanel ? "closed" : rightPanel.loading ? "loading" : "ready"
  useLayoutEffect(() => frame.current ? installConversationSplitter(frame.current) : undefined, [])
  useLayoutEffect(() => {
    try { localStorage.setItem("hh.ui.navigation.open", String(visible)) } catch { /* Optional preference. */ }
  }, [visible])
  useLayoutEffect(() => {
    // Browser previews may render Chat Workspace without the Desktop Host.
    if (typeof window !== "undefined" && window.desktopNative?.setLayoutState)
      window.desktopNative.setLayoutState({ panel, rail: extensionRailOpen })
  }, [panel, extensionRailOpen])
  const toggle = <ConversationNavigationToggle visible={visible} onToggle={() => setVisible(value => !value)}/>
  const topbar = topbarSlotId && typeof document !== "undefined" ? document.getElementById(topbarSlotId) : null
  if (topbarSlotId && !topbar) throw { source: "chat_workspace", operation: "mount_topbar",
    type: "state_error", message: "Granted workspace topbar outlet is missing", data: [{ slot_id: topbarSlotId }], causes: [] }
  return <div className="hh-workspace-frame">
    {topbar ? createPortal(toggle, topbar) : <header className="hh-workspace-topbar">{toggle}</header>}
    <div className="hh-ui hh-chat-layout" ref={frame} data-navigation-open={visible} data-application-view={view}>
      <HomeRail onOpenMcp={onOpenMcp} onOpenHome={applicationView?.onHome} activeView={view}/>
      <div className="left-panel-host" inert={view !== "home" || !visible}
        aria-hidden={view !== "home" || !visible}>
        {navigationLoading ? <ConversationNavigationSkeleton/> : <ConversationNavigation {...conversationNavigation} embedded/>}
      </div>
      <div className="hh-navigation-split" role="separator" aria-label="Thay đổi độ rộng thanh điều hướng"
        aria-orientation="vertical" tabIndex={0}><span className="hh-navigation-split-line" aria-hidden="true"/></div>
      <div className="hh-chat-pane" inert={view !== "home"} aria-hidden={view !== "home"}>{children}</div>
      {applicationView && <div className="hh-application-view">{applicationView.content}</div>}
    </div>
  </div>
}
