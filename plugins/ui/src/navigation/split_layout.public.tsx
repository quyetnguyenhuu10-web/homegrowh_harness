import { useCallback, useState, type ReactNode, type CSSProperties } from "react"
import { ConversationNavigation, type ConversationNavigationProps } from "./navigation.public.js"
import { NavigationSplitBar, NAVIGATION_DEFAULT_WIDTH, NAVIGATION_MAX_WIDTH, NAVIGATION_MIN_WIDTH } from "./split_bar.js"
// oxlint-disable-next-line import/no-unassigned-import -- split layout stylesheet
import "./split_layout.css"

const widthKey = "hh.ui.navigation.width"

function initialWidth(): number {
  if (typeof window === "undefined") return NAVIGATION_DEFAULT_WIDTH
  try {
    const stored = window.localStorage.getItem(widthKey)
    const width = stored === null ? NaN : Number(stored)
    return Number.isFinite(width) ? Math.max(NAVIGATION_MIN_WIDTH, Math.min(NAVIGATION_MAX_WIDTH, width))
      : NAVIGATION_DEFAULT_WIDTH
  } catch { return NAVIGATION_DEFAULT_WIDTH }
}

/** Presentation-only composition. Navigation and ChatContainer are independent siblings. */
export function ConversationSplitLayout({ navigation, children }: {
  navigation: ConversationNavigationProps
  children: ReactNode
}) {
  const [width, setWidth] = useState(initialWidth)
  const resize = useCallback((next: number) => {
    setWidth(next)
    try { window.localStorage.setItem(widthKey, String(next)) }
    catch { /* Optional preference storage must not break resizing. */ }
  }, [])
  return <div className="hh-ui hh-chat-layout" style={{ "--hh-navigation-width": `${width}px` } as CSSProperties}>
    <ConversationNavigation {...navigation}/>
    <NavigationSplitBar width={width} onResize={resize}/>
    <div className="hh-chat-pane">{children}</div>
  </div>
}
