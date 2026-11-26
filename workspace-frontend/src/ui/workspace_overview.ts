import { installNativeOverviewMirror } from "./native_overview_mirror.js"

/** The main guest contains only the chat body. Attach
 * only the presentation here; the Host owns catalog, actions and open state. */
export function mountWorkspaceOverviewPanel(chat: HTMLElement): () => void {
  const host = window.desktopNative
  const subscribe = host?.onOverviewPresentation
  const dispatch = host?.overviewAction
  if (!subscribe || !dispatch)
    return () => {}

  const send = (action: string) => { void dispatch(action).catch(cause => console.error("Overview action failed", cause)) }
  let initial = true
  const stop = installNativeOverviewMirror("primary", receive => subscribe(value => {
    if (initial && value.visible) chat.dataset.hostOverviewRestoring = "true"
    chat.dataset.hostOverviewOpen = String(value.visible)
    receive(value)
    if (initial && value.visible) {
      void chat.getBoundingClientRect()
      requestAnimationFrame(() => { delete chat.dataset.hostOverviewRestoring })
    }
    initial = false
  }), dispatch, document, chat)
  const escape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || chat.dataset.hostOverviewOpen !== "true") return
    event.preventDefault()
    send("dismiss")
  }
  document.addEventListener("keydown", escape)
  return () => {
    document.removeEventListener("keydown", escape)
    stop()
    delete chat.dataset.hostOverviewOpen
    delete chat.dataset.hostOverviewRestoring
  }
}
