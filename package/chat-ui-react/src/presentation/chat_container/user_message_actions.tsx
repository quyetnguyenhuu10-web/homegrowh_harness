import { useCopyFeedback } from "../copy_feedback.shared_leaf.js"
import { Icon } from "../icons.shared_leaf.js"

/** The timestamp travels with the existing user row, sourced from the DB
 * event on recovery and from the optimistic Send until that event arrives. */
export function formatUserMessageTime(timestampMs?: number): string | null {
  if (timestampMs === undefined || !Number.isSafeInteger(timestampMs) || timestampMs < 0) return null
  const date = new Date(timestampMs)
  if (!Number.isFinite(date.getTime())) return null
  const time = new Intl.DateTimeFormat("vi-VN", {
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(date)
  const day = new Intl.DateTimeFormat("vi-VN", {
    day: "2-digit", month: "2-digit", year: "numeric",
  }).format(date)
  return `${time} · ${day}`
}

export function UserMessageActions({ content, timestampMs, copyText, onCopyError }: {
  content: string
  timestampMs?: number
  copyText?: (text: string) => Promise<void>
  onCopyError?: (cause: unknown) => void
}) {
  const [copied, setCopied] = useCopyFeedback()
  const timestamp = formatUserMessageTime(timestampMs)
  const copy = async () => {
    try {
      if (copyText) await copyText(content)
      else {
        if (!navigator.clipboard?.writeText) throw Error("Clipboard unavailable")
        await navigator.clipboard.writeText(content)
      }
      setCopied(true)
    } catch (cause) {
      setCopied(false)
      onCopyError?.(cause)
    }
  }
  return <div className="user-message__footer">
    {timestamp && <time className="user-message__timestamp" dateTime={new Date(timestampMs!).toISOString()}>
      {timestamp}
    </time>}
    <button type="button" className="user-message__copy"
      disabled={!content} title={copied ? "Đã sao chép" : "Sao chép tin nhắn"}
      aria-label={copied ? "Đã sao chép" : "Sao chép tin nhắn"}
      onClick={() => { void copy() }}>
      <Icon name={copied ? "check" : "copy"} size={14}/>
    </button>
  </div>
}
