import { useEffect, useRef, useState } from "react"
export function FileMenu({ onCopy, path, onRefresh, onError, onCopySuccess }: {
  onCopy?: () => Promise<void>; path: string; onRefresh(): void; onError(cause: unknown): void;
  onCopySuccess(summary: string): void
}) {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const focusFirst = useRef(false)
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => { if (!anchor.current?.contains(event.target as Node)) setOpen(false) }
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); setOpen(false); trigger.current?.focus() }
      if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
        const items = [...(anchor.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])]
        if (!items.length) return
        event.preventDefault()
        const index = items.indexOf(document.activeElement as HTMLButtonElement)
        const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 :
          (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length
        items[next]?.focus()
      }
    }
    document.addEventListener("pointerdown", outside)
    anchor.current?.addEventListener("keydown", key)
    const menu = anchor.current
    // Hover must not steal focus from the editor or another control.
    if (focusFirst.current) menu?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
    focusFirst.current = false
    return () => { document.removeEventListener("pointerdown", outside); menu?.removeEventListener("keydown", key) }
  }, [open])
  const copy = (work: () => Promise<void>, summary: string) => {
    setOpen(false)
    void work().then(() => onCopySuccess(summary)).catch(onError)
  }
  return <div className="of-menu-anchor" ref={anchor}
    onPointerEnter={() => setOpen(true)} onPointerLeave={() => setOpen(false)}>
    <button ref={trigger} className="of-more" aria-label="Thao tác file" aria-haspopup="menu" aria-expanded={open}
      onClick={() => setOpen(true)} onKeyDown={event => {
        if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
          event.preventDefault(); focusFirst.current = true; setOpen(true)
          if (open) anchor.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
        }
      }}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/></svg>
    </button>
    {open && <div className="of-file-menu" role="menu" aria-label="Thao tác file" onBlur={event => {
      if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false)
    }}>
      <button role="menuitem" onClick={() => { setOpen(false); trigger.current?.focus(); onRefresh() }}>Làm mới</button>
      <button role="menuitem" disabled={!onCopy} onClick={() => {
        if (onCopy) copy(onCopy, "Đã sao chép nội dung file")
      }}>Sao chép</button>
      <button role="menuitem" onClick={() => copy(() => navigator.clipboard.writeText(path), "Đã sao chép đường dẫn")}>Sao chép đường dẫn</button>
    </div>}
  </div>
}
