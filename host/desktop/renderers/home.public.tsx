import { createRoot } from "react-dom/client"
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { Icon } from "@hh/chat-ui-react"
import type { HomePresentation } from "./application.contract.js"
import { unwrap } from "./application_port.js"
import "./application.css"
/** Home-specific title and new-chat presentation. Host allocates the three
 * Home surfaces without mounting chat or navigation in this document. */
function Home() {
  const [state, setState] = useState<HomePresentation>({ title: "", navigationOpen: true, locale: "vi" })
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState("")
  const heading = useRef<HTMLHeadingElement>(null), title = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const stop = window.hhApplication.homeState(setState)
    document.documentElement.dataset.applicationReady = "true"
    return stop
  }, [])
  useLayoutEffect(() => {
    if (!heading.current || !title.current) return
    const h = heading.current, s = title.current
    const measure = () => { const hidden = Math.max(0, Math.ceil(s.scrollWidth-h.clientWidth)); h.classList.toggle("is-overflowing",hidden>0); h.style.setProperty("--title-shift", `-${hidden}px`); h.style.setProperty("--title-duration", `${Math.max(1,Math.round(hidden/36*1000))}ms`) }
    const observer = new ResizeObserver(measure); observer.observe(h); observer.observe(s); measure()
    return () => observer.disconnect()
  }, [state.title])
  return <main className="hh-home-document" aria-label="Home" data-navigation-open={state.navigationOpen}>
    {!state.navigationOpen && <button className="hh-home-new-chat" type="button" title={state.locale === "vi" ? "Cuộc trò chuyện mới" : "New conversation"} disabled={busy} onClick={() => {
      setBusy(true); setFailure(""); void window.hhApplication.newChat().then(unwrap).catch(cause => setFailure(JSON.stringify(cause))).finally(() => setBusy(false))
    }}><Icon name="square-pen" size={18}/></button>}
    <h1 ref={heading} className="hh-home-title" title={state.title}><span ref={title}>{state.title}</span></h1>
    {failure && <span role="alert" title={failure}>!</span>}
  </main>
}
createRoot(document.getElementById("root")!).render(<Home/>)
