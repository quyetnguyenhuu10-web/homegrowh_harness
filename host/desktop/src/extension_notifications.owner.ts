/** Extension Store banner uses the same error/warning/success states and
 * lifetime policy as Chat Workspace, without importing its renderer. */
type BannerStatus = "error" | "warning" | "success"
type Notice = { id: number; raw: string; element: HTMLElement; timer?: ReturnType<typeof setTimeout> }
type DisplayError = { message: string; causes: DisplayError[] }
type ErrorPort = {
  isError(value: unknown): value is DisplayError
  normalizeError(cause: unknown, operation: string): DisplayError
}

const element = <T extends keyof HTMLElementTagNameMap>(tag: T, className?: string): HTMLElementTagNameMap[T] => {
  const value = document.createElement(tag)
  if (className) value.className = className
  return value
}

type Glyph = "error" | "down" | "up" | "copy" | "check" | "close"
const icon = (name: Glyph): SVGSVGElement => {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg")
  for (const [key, value] of Object.entries({ width: name === "error" ? "18" : "16",
    height: name === "error" ? "18" : "16", viewBox: "0 0 24 24", fill: "none",
    stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round",
    "aria-hidden": "true" })) svg.setAttribute(key, value)
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path")
  path.setAttribute("d", name === "down" ? "m6 9 6 6 6-6"
    : name === "up" ? "m6 15 6-6 6 6"
    : name === "check" ? "m5 12 4 4L19 6"
    : name === "close" ? "m18 6-12 12M6 6l12 12"
    : name === "copy" ? "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"
    : "M12 8v5M12 16h.01")
  if (name === "error") {
    const circle = document.createElementNS("http://www.w3.org/2000/svg", "circle")
    circle.setAttribute("cx", "12"); circle.setAttribute("cy", "12"); circle.setAttribute("r", "9")
    svg.append(circle)
  }
  if (name === "copy") {
    const rectangle = document.createElementNS("http://www.w3.org/2000/svg", "rect")
    rectangle.setAttribute("x", "9"); rectangle.setAttribute("y", "9")
    rectangle.setAttribute("width", "13"); rectangle.setAttribute("height", "13")
    rectangle.setAttribute("rx", "2")
    svg.append(rectangle)
  }
  svg.append(path)
  return svg
}

export function createExtensionNotifications(
  hostContent: HTMLElement,
  copyRaw: (raw: string) => Promise<void>,
  { isError, normalizeError }: ErrorPort,
) {
  const stack = element("div", "extension-notification-stack")
  stack.setAttribute("role", "region")
  stack.setAttribute("aria-label", "Thông báo Extension")
  hostContent.append(stack)
  let nextId = 0
  const notices: Notice[] = []
  const clear = (id?: number) => {
    for (let i = notices.length - 1; i >= 0; --i) {
      const notice = notices[i]!
      if (id !== undefined && notice.id !== id) continue
      if (notice.timer !== undefined) clearTimeout(notice.timer)
      notice.element.remove()
      notices.splice(i, 1)
    }
  }
  const present = (summary: string, raw: string, status: BannerStatus, persistent = false): number => {
    if (status === "error" && notices.some(notice => notice.raw === raw)) return -1
    const id = ++nextId
    const card = element("article", "extension-notification " + status)
    card.setAttribute("role", status === "error" ? "alert" : "status")
    const iconSlot = element("span", "extension-notification__icon")
    iconSlot.append(icon(status === "success" ? "check" : "error"))
    const body = element("div", "extension-notification__body")
    const heading = element("div", "extension-notification__summary")
    heading.textContent = summary
    body.append(heading)
    const details = element("pre", "extension-notification__details")
    details.id = `extension-notification-details-${id}`
    details.tabIndex = 0
    details.textContent = raw
    details.hidden = true
    body.append(details)
    const control = (label: string, glyph: Glyph) => {
      const button = element("button")
      button.type = "button"; button.title = label
      button.setAttribute("aria-label", label)
      button.append(icon(glyph))
      return button
    }
    const disclosure = control("Xem chi tiết", "down")
    disclosure.setAttribute("aria-expanded", "false")
    disclosure.setAttribute("aria-controls", details.id)
    disclosure.addEventListener("click", () => {
      details.hidden = !details.hidden
      disclosure.setAttribute("aria-expanded", String(!details.hidden))
      disclosure.setAttribute("aria-label", details.hidden ? "Xem chi tiết" : "Ẩn chi tiết")
      disclosure.replaceChildren(icon(details.hidden ? "down" : "up"))
    })
    const copy = control("Sao chép chi tiết", "copy")
    let copying = false
    let resetCopy: ReturnType<typeof setTimeout> | undefined
    copy.addEventListener("click", () => {
      if (copying) return
      copying = true
      copy.disabled = true
      void copyRaw(raw).then(() => {
        if (!card.isConnected) return undefined
        copy.replaceChildren(icon("check"))
        copy.title = "Đã sao chép"
        resetCopy = setTimeout(() => {
          if (!card.isConnected) return
          copy.replaceChildren(icon("copy"))
          copy.title = "Sao chép chi tiết"
        }, 2000)
      }, () => {
        if (!card.isConnected) return
        let state = body.querySelector<HTMLElement>(".extension-notification__copy-status")
        if (!state) {
          state = element("span", "extension-notification__copy-status")
          state.setAttribute("role", "status")
          body.append(state)
        }
        state.textContent = "Không thể sao chép"
      }).finally(() => { copying = false; copy.disabled = false })
    })
    const close = control("Đóng thông báo", "close")
    close.addEventListener("click", () => {
      if (resetCopy !== undefined) clearTimeout(resetCopy)
      clear(id)
    })
    card.append(iconSlot, body, disclosure, copy, close)
    stack.append(card)
    const notice: Notice = { id, raw, element: card }
    if (!persistent && status !== "error") notice.timer = setTimeout(() => {
      if (resetCopy !== undefined) clearTimeout(resetCopy)
      clear(id)
    }, 10_000)
    notices.push(notice)
    if (notices.length > 5) clear(notices[0]!.id)
    return id
  }
  const show = (cause: unknown) => {
    const issue = isError(cause) ? cause : normalizeError(cause, "extension_store")
    const raw = JSON.stringify(issue, null, 2)
    let detail = issue
    while (detail.causes.length) detail = detail.causes[0]!
    present(detail.message, raw, "error")
  }
  return { show, showStatus: present, clear, dispose: () => { clear(); stack.remove() } }
}
