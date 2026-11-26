import { useLayoutEffect, useRef } from "react"

type HeaderPresentation = {
  conversationId: string | null; title: string
  navigationWidth: number; view: "home" | "mcp" | "personalization"
}

/** Publish committed presentation identity, not a DOM header. The server
 * resolves actual conversation titles from the authoritative backend. */
export function useWorkspaceHeaderProjection(
  enabled: boolean, conversationId: string | null, title: string,
  view: HeaderPresentation["view"], report: (cause: unknown) => void,
  projectedNavigationWidth?: number,
) {
  const serial = useRef(Promise.resolve())
  const latest = useRef("")
  const reportRef = useRef(report)
  reportRef.current = report
  useLayoutEffect(() => {
    if (!enabled) return
    const capability = new URLSearchParams(location.search).get("cap")
    if (!capability) return
    const url = new URL("/workspace-control/header", location.origin)
    url.searchParams.set("cap", capability)
    let live = true
    const publish = () => {
      const frame = document.querySelector<HTMLElement>(".hh-chat-layout")
      const split = frame?.querySelector(".hh-navigation-split")
      if (projectedNavigationWidth === undefined && (!frame || !split)) return
      const navigationWidth = projectedNavigationWidth ?? (frame?.dataset.navigationOpen === "false" ? 0 : Number(split?.getAttribute("aria-valuenow")))
      if (!Number.isFinite(navigationWidth) || navigationWidth < 0) return
      const state: HeaderPresentation = { conversationId, title, navigationWidth, view }
      const body = JSON.stringify(state)
      if (latest.current === body) return
      latest.current = body
      serial.current = serial.current.catch(() => undefined).then(async () => {
        const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
          body, cache: "no-store", signal: AbortSignal.timeout(10000) })
        if (!response.ok) throw new Error("Workspace header projection failed: " + response.status)
      }).catch(cause => {
        if (latest.current === body) latest.current = ""
        if (live) reportRef.current(cause)
      })
    }
    const observer = projectedNavigationWidth === undefined ? new MutationObserver(publish) : undefined
    observer?.observe(document.getElementById("root") ?? document.body, {
      subtree: true, childList: true, attributes: true,
      attributeFilter: ["data-navigation-open", "aria-valuenow"],
    })
    publish()
    return () => { live = false; observer?.disconnect() }
  }, [enabled, conversationId, title, view, projectedNavigationWidth])
}
