import { useEffect, useState } from "react"
import type { BannerNotice, BannerStatus, ErrorBannerApi } from "../chat_container/types.js"
import { Icon } from "../icons.js"
// oxlint-disable-next-line import/no-unassigned-import -- banner stylesheet
import "./styles.css"

/** Same lifetime and API as TUI: one active notice, replaced on show; auto-dismiss after 10s. */
export function createErrorBanner(): ErrorBannerApi {
  let notice: BannerNotice | null = null
  let nextId = 1
  let timeout: ReturnType<typeof setTimeout> | undefined
  const listeners = new Set<(value: BannerNotice | null) => void>()
  const publish = () => { for (const listener of listeners) listener(notice) }
  const dismiss = () => {
    if (timeout !== undefined) clearTimeout(timeout)
    timeout = undefined
    if (notice !== null) { notice = null; publish() }
  }
  return {
    show(summary: string, raw: string, status: BannerStatus) {
      if (timeout !== undefined) clearTimeout(timeout)
      notice = { id: nextId++, summary, raw, status }
      publish()
      timeout = setTimeout(dismiss, 10_000)
    },
    current: () => notice,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    dismiss,
    dispose() { dismiss(); listeners.clear() },
  }
}

/** Pure renderer; depends only on the injected banner API and browser clipboard. */
export function ErrorBanner({ banner, copyText }: { banner: ErrorBannerApi; copyText?: (text: string) => Promise<void> }) {
  const [notice, setNotice] = useState<BannerNotice | null>(() => banner.current())
  const [copyState, setCopyState] = useState<"idle" | "copying" | "copied" | "unavailable">("idle")
  useEffect(() => banner.subscribe((next) => { setNotice(next); setCopyState("idle") }), [banner])
  useEffect(() => {
    if (copyState !== "copied") return undefined
    const timeout = setTimeout(() => setCopyState("idle"), 2_000)
    return () => clearTimeout(timeout)
  }, [copyState])
  if (!notice) return null
  const copyRaw = async () => {
    if (copyState === "copying") return
    setCopyState("copying")
    try {
      if (copyText) await copyText(notice.raw)
      else {
        if (!navigator.clipboard?.writeText) throw Error("Clipboard unavailable")
        await navigator.clipboard.writeText(notice.raw)
      }
      setCopyState("copied")
    } catch {
      setCopyState("unavailable")
    }
  }
  return <div className={`error-banner ${notice.status}`} role="alert">
    <div className="notice-title">
      <strong>{notice.status === "success" ? "Success" : notice.status === "error" ? "Error" : "Warning"}</strong>
      <span>{notice.summary}</span>
      <details className="notice-details"><summary>Chi tiết lỗi</summary><pre tabIndex={0}>{notice.raw}</pre></details>
      {copyState === "copied" && <span role="status">Đã sao chép</span>}
      {copyState === "unavailable" && <span role="status">Không sao chép được. Có thể chọn văn bản trong chi tiết lỗi.</span>}
    </div>
    <button type="button" title="Copy raw" onClick={() => { void copyRaw() }}>
      <Icon name="copy" size={15}/>
      <span className="sr-only">{copyState === "copied" ? "Copied" : copyState === "unavailable" ? "Copy unavailable" : "Copy raw"}</span>
    </button>
    <button type="button" title="Dismiss" onClick={() => banner.dismiss()}><Icon name="close" size={15}/></button>
  </div>
}
