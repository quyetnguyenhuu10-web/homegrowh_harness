import { useEffect, useState, type ReactNode } from "react"
import { createErrorBanner, ErrorBanner } from "@hh/chat-ui-react/error-banner"
import { normalize_error } from "@hh/error-contract"
import { unwrap } from "./application_port.js"
import "@hh/chat-ui-react/styles.css"
import "./application.css"
export function useApplicationErrors() {
  const [banner] = useState(createErrorBanner)
  useEffect(() => () => banner.dispose(), [banner])
  return { banner, report: (cause: unknown) => { const original = normalize_error(cause, { source: "desktop_application", operation: "request" }); banner.show(original.message, JSON.stringify(original, null, 2), "error") } }
}
export function ApplicationFrame({ children, banner }: { children: ReactNode; banner: ReturnType<typeof createErrorBanner> }) {
  useEffect(() => { document.documentElement.dataset.applicationReady = "true" }, [])
  return <div className="hh-ui hh-standalone-application">{children}<ErrorBanner banner={banner} copyText={async text => { unwrap(await window.hhApplication.copyText(text)) }}/></div>
}
