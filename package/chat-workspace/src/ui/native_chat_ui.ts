import type { ChatUIProps, ChatUIAction, ChatUISnapshot, ChatUIEvent } from "@hh/desktop-protocol/types"

/** UI only: labels/actions belong to the contribution, never to a particular vendor. */
function mountModePill(initial: ChatUIProps, dispatch: (intent: ChatUIAction) => Promise<void>,
  target: Document, elementId: string, report: (cause: unknown) => void) {
  const style = target.createElement("style")
  style.textContent = `
    #hh-native-vendor-pill-layer{position:fixed;inset:0;z-index:2147483647;isolation:isolate;pointer-events:none;color-scheme:dark}
    #hh-native-vendor-pill{position:absolute;display:flex;flex-direction:column;align-items:center;
      width:46px;padding:3px;gap:3px;box-sizing:border-box;border:1px solid #515151;
      border-radius:999px;color:#d9d9d9;background:rgba(34,34,34,.97);
      box-shadow:0 5px 20px #0009,0 1px 4px #0006;pointer-events:auto;
      touch-action:none;user-select:none;-webkit-user-select:none}
    #hh-native-vendor-pill[hidden],#hh-native-vendor-pill .hh-native-vendor-tabs[hidden]{
      display:none}
    #hh-native-vendor-pill[data-expanded="false"]{height:46px;border-radius:50%}
    #hh-native-vendor-pill button{display:grid;place-items:center;position:relative;
      width:38px;height:38px;min-width:38px;min-height:38px;margin:0;padding:0;
      box-sizing:border-box;border:0;border-radius:50%;background:transparent;
      color:#bdbdbd;cursor:pointer;font:inherit;touch-action:none}
    #hh-native-vendor-pill button:hover,#hh-native-vendor-pill button:focus-visible{
      color:#fff;background:#ffffff1a}
    #hh-native-vendor-pill button:focus-visible{outline:1px solid #a7a7a7;outline-offset:-2px}
    #hh-native-vendor-pill .hh-native-vendor-brand{color:#e5e5e5}
    #hh-native-vendor-pill svg{display:block;width:21px;height:21px;flex:none;
      overflow:visible;pointer-events:none}
    #hh-native-vendor-pill .hh-native-vendor-brand svg{width:23px;height:23px}
    #hh-native-vendor-pill .hh-native-vendor-brand .hh-native-account-indicator>svg:not(.hh-native-account-ring):not(.hh-native-account-dots){width:17px;height:17px}
    #hh-native-vendor-pill .hh-native-vendor-brand .hh-native-account-indicator>svg.hh-native-account-ring,
    #hh-native-vendor-pill .hh-native-vendor-brand .hh-native-account-indicator>svg.hh-native-account-dots{width:32px;height:32px}
    #hh-native-vendor-pill .hh-native-vendor-tab-entry{position:relative;width:38px;height:38px}
    #hh-native-vendor-pill .hh-native-vendor-tabs{display:flex;flex-direction:column;
      align-items:center;gap:2px}
    #hh-native-vendor-pill [role="tab"][aria-selected="true"]{color:#fff;background:#ffffff22}
    #hh-native-vendor-pill button[data-tooltip]::after{content:attr(data-tooltip);
      position:absolute;z-index:10;top:50%;right:calc(100% + 10px);
      transform:translateY(-50%);padding:6px 9px;border:1px solid #535353;
      border-radius:6px;color:#eee;background:#272727;box-shadow:0 3px 12px #0009;
      font:12px/1.35 system-ui,sans-serif;white-space:nowrap;opacity:0;
      pointer-events:none;transition:opacity 120ms ease}
    #hh-native-vendor-pill[data-tooltip-side="right"] button[data-tooltip]::after{
      right:auto;left:calc(100% + 10px)}
    #hh-native-vendor-pill button[data-tooltip]:is(:hover,:focus-visible)::after{opacity:1}

    #hh-native-vendor-pill .hh-native-account-indicator{position:relative;display:grid;place-items:center;
      width:32px;height:32px;isolation:isolate}
    #hh-native-vendor-pill .hh-native-account-indicator>svg:not(.hh-native-account-ring):not(.hh-native-account-dots){
      width:17px;height:17px}
    #hh-native-vendor-pill .hh-native-account-ring,
    #hh-native-vendor-pill .hh-native-account-dots{position:absolute;inset:0;width:32px;height:32px;
      overflow:visible;pointer-events:none}
    #hh-native-vendor-pill .hh-native-account-dots{transform-box:view-box;transform-origin:50% 50%;animation:hh-native-account-rotate 6s linear infinite}
    #hh-native-vendor-pill .hh-native-account-dots circle{fill:currentColor;
      animation:hh-native-account-dot 1.02s ease-in-out infinite}
    @keyframes hh-native-account-rotate{from{transform:rotate(360deg)}to{transform:rotate(0deg)}}
    @keyframes hh-native-account-dot{0%,100%{opacity:.25;r:1px}45%{opacity:1;r:1.8px}}
    #hh-native-vendor-pill .hh-native-account-avatar{position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);display:grid;place-items:center;
      width:20px;height:20px;border-radius:50%;background:#45515c;color:#fff;
      font:600 11px/1 system-ui,sans-serif}
    #hh-native-vendor-pill .hh-native-account-progress,
    #hh-native-vendor-pill .hh-native-account-track{fill:none;stroke-width:2.5;stroke-linecap:round}
    #hh-native-vendor-pill .hh-native-account-track{stroke:#505050;opacity:.85}
    #hh-native-vendor-pill .hh-native-account-progress-first{stroke:#dedede}
    #hh-native-vendor-pill .hh-native-account-progress-second{stroke:#b8b8b8}
    #hh-native-vendor-pill[data-vendor="antigravity"] .hh-native-account-progress-first,
    #hh-native-vendor-pill[data-vendor="antigravity"] .hh-native-account-progress-second{stroke:#dedede}
    #hh-native-vendor-pill .hh-native-account-indicator:has(.hh-native-account-hit-first:hover) .hh-native-account-progress-first,
    #hh-native-vendor-pill .hh-native-account-indicator:has(.hh-native-account-hit-full:hover) .hh-native-account-progress-first{stroke:#fff;filter:drop-shadow(0 0 2px #fff7)}
    #hh-native-vendor-pill .hh-native-account-indicator:has(.hh-native-account-hit-second:hover) .hh-native-account-progress-second{stroke:#fff;filter:drop-shadow(0 0 2px #fff7)}
    #hh-native-vendor-pill .hh-native-account-hit{position:absolute;inset:0;cursor:pointer;pointer-events:auto}
    #hh-native-vendor-pill .hh-native-account-hit-first{bottom:auto;height:50%}
    #hh-native-vendor-pill .hh-native-account-hit-second{top:50%;height:50%}
    #hh-native-vendor-pill .hh-native-account-hit::after{content:attr(data-quota-tooltip);
      position:absolute;z-index:50;top:50%;left:calc(100% + 13px);transform:translateY(-50%);
      padding:6px 9px;border:1px solid #535353;border-radius:6px;
      color:#eee;background:#272727;box-shadow:0 3px 12px #0009;
      white-space:nowrap;font:12px/1.35 system-ui,sans-serif;opacity:0;
      pointer-events:none;transition:opacity 120ms ease}
    #hh-native-vendor-pill[data-tooltip-side="left"] .hh-native-account-hit::after{
      left:auto;right:calc(100% + 13px)}
    #hh-native-vendor-pill .hh-native-account-hit:hover::after{opacity:1}

    @media(prefers-reduced-motion:reduce){
      #hh-native-vendor-pill button[data-tooltip]::after{transition:none}}
  `
  style.textContent = style.textContent.replaceAll("#hh-native-vendor-pill", `#${elementId}`)
  target.head.append(style)
  const layer = target.createElement("section")
  layer.id = elementId + "-layer"
  const pill = target.createElement("div")
  pill.id = elementId
  pill.dataset.chatUiPill = ""
  pill.hidden = true
  const brand = target.createElement("button")
  brand.type = "button"
  brand.className = "hh-native-vendor-brand"
  const tabs = target.createElement("div")
  tabs.className = "hh-native-vendor-tabs"
  tabs.setAttribute("role", "tablist")
  tabs.setAttribute("aria-label", initial.label)
  tabs.setAttribute("aria-orientation", "vertical")
  const labels = initial.items.map(item => ({ value: item.id, label: item.label }))
  const buttons = labels.map(tab => {
    const button = target.createElement("button")
    button.type = "button"
    button.setAttribute("role", "tab")
    button.dataset.tabValue = tab.value
    button.dataset.tooltip = tab.label
    button.setAttribute("aria-label", tab.label)
    const row = target.createElement("div")
    row.className = "hh-native-vendor-tab-entry"
    row.append(button)
    tabs.append(row)
    return { ...tab, button }
  })
  pill.append(brand, tabs)
  layer.append(pill)
  // A document-root overlay cannot be clipped by the transcript/body stacking context.
  target.documentElement.append(layer)
  let current: ChatUIProps | null = null
  let drag: { pointerId: number; startX: number; startY: number;
    x: number; y: number; moved: boolean; capture: HTMLElement } | null = null
  let suppressClick = false
  let collapsedBrandFirstClickAt = 0
  let accountClickTimer: ReturnType<typeof setTimeout> | null = null
  const send = (action: ChatUIAction) => {
    void dispatch(action).catch(cause => report(cause))
  }
  const svgNS = "http://www.w3.org/2000/svg"
  const svgElements = new Set(["svg", "path", "g", "rect", "circle", "ellipse",
    "line", "polyline", "polygon", "defs", "mask", "filter", "fegaussianblur",
    "clippath"])
  const svgAttributes = new Set(["width", "height", "viewBox", "d", "fill",
    "fill-rule", "clip-rule", "stroke", "stroke-width", "stroke-linecap",
    "stroke-linejoin", "opacity", "transform", "cx", "cy", "rx", "ry",
    "x", "y", "id", "mask", "maskUnits", "filter", "filterUnits",
    "color-interpolation-filters", "stdDeviation"])
  const icons = new Map<string, SVGSVGElement>()
  // The bridge accepts only bounded SVG data URLs. Rebuild approved SVG
  // geometry as DOM nodes so scripts, foreignObject and external references
  // never enter this privileged chat document.
  const svgIcon = (url: string): SVGSVGElement | null => {
    const cached = icons.get(url)
    if (cached) return cached.cloneNode(true) as SVGSVGElement
    if (!/^data:image\/svg\+xml(?:;[^,]{1,48})?,/i.test(url) || url.length > 128 * 1024)
      return null
    try {
      const encoded = url.slice(url.indexOf(",") + 1)
      const xml = /;base64,/i.test(url) ? atob(encoded) : decodeURIComponent(encoded)
      const parsed = new DOMParser().parseFromString(xml, "image/svg+xml")
      if (parsed.documentElement.localName !== "svg"
        || parsed.documentElement.namespaceURI !== svgNS) return null
      let count = 0
      const copy = (source: Element): SVGElement | null => {
        if (++count > 256 || source.namespaceURI !== svgNS
          || !svgElements.has(source.localName.toLowerCase())) return null
        const element = target.createElementNS(svgNS, source.localName)
        for (const attribute of [...source.attributes]) {
          if (attribute.name === "style") {
            if (attribute.value === "mask-type:alpha") element.setAttribute("style", attribute.value)
            continue
          }
          if (!svgAttributes.has(attribute.name)) continue
          if ((attribute.name === "mask" || attribute.name === "filter")
            && !/^url\(#[\w-]+\)$/.test(attribute.value)) continue
          element.setAttribute(attribute.name, attribute.value)
        }
        for (const child of [...source.children]) {
          const copied = copy(child)
          if (copied) element.append(copied)
        }
        return element
      }
      const root = copy(parsed.documentElement) as SVGSVGElement | null
      if (!root) return null
      root.setAttribute("aria-hidden", "true")
      root.setAttribute("focusable", "false")
      icons.set(url, root)
      return root.cloneNode(true) as SVGSVGElement
    } catch { return null }
  }

  const vector = (name: string, attributes: Record<string, string>) => {
    const node = target.createElementNS(svgNS, name)
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value)
    return node
  }
  const accountIcon = (source: string, indicator: NonNullable<ChatUIProps["items"][number]["indicator"]>) => {
    const holder = target.createElement("span")
    holder.className = "hh-native-account-indicator"
    if (indicator.status === "loading") {
      if (indicator.initial) {
        const avatar = target.createElement("span")
        avatar.className = "hh-native-account-avatar"
        avatar.textContent = indicator.initial.charAt(0)
        holder.append(avatar)
      }
      const old = svgIcon(source)
      if (old && !indicator.initial) holder.append(old)
      const dots = vector("svg", { viewBox: "0 0 32 32", class: "hh-native-account-dots", "aria-hidden": "true" })
      for (let index = 0; index < 12; index++) {
        const angle = index * Math.PI / 6
        const dot = vector("circle", {
          cx: String(16 + 13.4 * Math.sin(angle)), cy: String(16 - 13.4 * Math.cos(angle)), r: "1.2",
        })
        ;(dot as SVGCircleElement).style.animationDelay = String(index * -0.085) + "s"
        dots.append(dot)
      }
      holder.append(dots)
      return holder
    }
    const values = indicator.quota ?? []
    if (values.length) {
      const ring = vector("svg", { viewBox: "0 0 32 32", class: "hh-native-account-ring", "aria-hidden": "true" })
      const segment = (name: string, attrs: Record<string, string>, cls: string) =>
        ring.append(vector(name, { ...attrs, class: cls }))
      if (values.length === 1) {
        const circle = { cx: "16", cy: "16", r: "13.4" }
        segment("circle", circle, "hh-native-account-track")
        segment("circle", { ...circle, pathLength: "100", transform: "rotate(-90 16 16)",
          "stroke-dasharray": String(values[0]!.remainingPercent) + " 100" },
          "hh-native-account-progress hh-native-account-progress-first")
      } else {
        const arcs = ["M 4.8 9.014 A 13.2 13.2 0 0 1 27.2 9.014", "M 28.9 13.2 A 13.2 13.2 0 1 1 3.1 13.2"]
        for (let index = 0; index < 2; index++) {
          segment("path", {d: arcs[index]!}, "hh-native-account-track")
          segment("path", {d: arcs[index]!, pathLength: "100",
            "stroke-dasharray": String(values[index]!.remainingPercent) + " 100" },
            "hh-native-account-progress hh-native-account-progress-" + (index ? "second" : "first"))
        }
      }
      holder.append(ring)
    }
    const avatar = target.createElement("span")
    avatar.className = "hh-native-account-avatar"
    avatar.textContent = indicator.initial?.charAt(0) || "?"
    holder.append(avatar)
    values.forEach((entry, index) => {
      const hit = target.createElement("span")
      hit.className = "hh-native-account-hit hh-native-account-hit-" +
        (values.length === 1 ? "full" : index === 0 ? "first" : "second")
      hit.dataset.quotaTooltip = entry.label + ": " + Math.round(entry.remainingPercent) + "% còn lại"
      holder.append(hit)
    })
    return holder
  }

  const clamp = (x: number, y: number) => {
    const width = layer.clientWidth
    const height = layer.clientHeight
    // The WebContentsView starts at 0×0 before Host reports the first real
    // geometry. A snapshot can arrive during that phase: clamping it to the
    // non-existent viewport permanently moves the native mirror to (0, 0).
    // Keep the requested position until the guest acquires its real bounds.
    return {
      x: width > 0 ? Math.max(0, Math.min(x, Math.max(0, width - pill.offsetWidth)))
        : Math.max(0, x),
      y: height > 0 ? Math.max(0, Math.min(y, Math.max(0, height - pill.offsetHeight)))
        : Math.max(0, y),
    }
  }
  const position = (x: number, y: number) => {
    const point = clamp(x, y)
    pill.style.left = point.x + "px"
    pill.style.top = point.y + "px"
    pill.dataset.tooltipSide = point.x < 115 ? "right" : "left"
    return point
  }
  const click = (callback: () => void) => {
    if (suppressClick) { suppressClick = false; return }
    callback()
  }
  brand.addEventListener("click", event => click(() => {
    if (!current) return
    const now = Date.now()
    if (collapsedBrandFirstClickAt > 0 && now - collapsedBrandFirstClickAt <= 500) {
      collapsedBrandFirstClickAt = 0
      send({ action: "account-double-click" })
      return
    }
    collapsedBrandFirstClickAt = !current.expanded && event.detail > 0 ? now : 0
    send({ action: "toggle" })
  }))
  for (const { value, button } of buttons)
    button.addEventListener("click", event => click(() => {
      collapsedBrandFirstClickAt = 0
      if (value === "accounts" && event.detail > 0) {
        if (!accountClickTimer) {
          if (accountClickTimer) clearTimeout(accountClickTimer)
          accountClickTimer = setTimeout(() => {
            accountClickTimer = null
            if (current && current.value !== value) send({ action: "select", value })
          }, 500)
        } else {
          if (accountClickTimer) clearTimeout(accountClickTimer)
          accountClickTimer = null
          if (current) send({ action: "account-double-click" })
        }
        return
      }
      if (current && current.value !== value)
        send({ action: "select", value })
    }))
  tabs.addEventListener("keydown", event => {
    if (!current || !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return
    event.preventDefault()
    const index = labels.findIndex(tab => tab.value === current?.value)
    const next = event.key === "Home" ? 0 : event.key === "End" ? labels.length - 1
      : (index + (event.key === "ArrowDown" ? 1 : -1) + labels.length) % labels.length
    const value = labels[next]!.value
    send({ action: "select", value })
    buttons[next]!.button.focus()
  })
  pill.addEventListener("pointerdown", event => {
    if (event.button !== 0 || !current) return
    suppressClick = false
    // Capturing the outer pill itself retargets pointerup/click away from the
    // nested brand/tab BUTTON. It makes synthetic button.click() pass while a
    // real mouse/touch press cannot toggle/select. Capture the actual button
    // when pressed there, so the browser's native click still reaches it.
    const clicked = event.target instanceof Element
      ? event.target.closest<HTMLElement>("button") : null
    const capture = clicked && pill.contains(clicked) ? clicked : pill
    drag = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
      x: pill.offsetLeft, y: pill.offsetTop, moved: false, capture }
    capture.setPointerCapture(event.pointerId)
  })
  pill.addEventListener("pointermove", event => {
    const value = drag
    if (!value || value.pointerId !== event.pointerId) return
    if (!value.moved && Math.hypot(event.clientX - value.startX,
      event.clientY - value.startY) < 5) return
    value.moved = true
    suppressClick = true
    position(value.x + event.clientX - value.startX,
      value.y + event.clientY - value.startY)
  })
  const pointerEnd = (event: PointerEvent) => {
    if (!drag || drag.pointerId !== event.pointerId) return
    const moved = drag.moved
    const capture = drag.capture
    drag = null
    if (capture.hasPointerCapture(event.pointerId)) capture.releasePointerCapture(event.pointerId)
    if (moved && current) send({
      action: "move",
      x: pill.offsetLeft, y: pill.offsetTop,
    })
  }
  pill.addEventListener("pointerup", pointerEnd)
  pill.addEventListener("pointercancel", pointerEnd)
  const update = (value: ChatUIProps) => {
    current = value
    pill.hidden = value === null
    if (!value) return
    pill.dataset.expanded = String(value.expanded)
    const accounts = value.items.find(item => item.id === "accounts")
    const showCollapsedQuota = !value.expanded && accounts?.indicator?.status === "connected"
    if (showCollapsedQuota) delete brand.dataset.tooltip
    else brand.dataset.tooltip = value.expanded ? "Thu gọn" : "Mở rộng"
    brand.setAttribute("aria-label", value.expanded ? "Thu gọn thanh tiện ích" : "Mở rộng thanh tiện ích")
    brand.setAttribute("aria-expanded", String(value.expanded))
    const brandSvg = value.expanded
      ? svgIcon(value.brandIcon)
      : accounts?.indicator
        ? accountIcon(accounts.icon, accounts.indicator)
        : accounts ? svgIcon(accounts.icon) : svgIcon(value.brandIcon)
    brand.replaceChildren(...(brandSvg ? [brandSvg] : []))
    tabs.hidden = !value.expanded
    for (const item of buttons) {
      const tabSvg = svgIcon(value.items.find(tab => tab.id === item.value)!.icon)
      const indicator = value.items.find(tab => tab.id === item.value)?.indicator
      const node = item.value === "accounts" && indicator
        ? accountIcon(value.items.find(tab => tab.id === item.value)!.icon, indicator) : tabSvg
      item.button.replaceChildren(...(node ? [node] : []))
      if (item.value === "accounts" && indicator?.status === "connected") {
        delete item.button.dataset.tooltip
        item.button.removeAttribute("title")
      } else {
        item.button.dataset.tooltip = item.label
        item.button.removeAttribute("title")
      }
      item.button.setAttribute("aria-selected", String(item.value === value.value))
      item.button.tabIndex = item.value === value.value ? 0 : -1
    }
    if (!drag) position(value.x, value.y)
  }
  update(initial)
  const resize = () => {
    if (!drag && current) position(current.x, current.y)
  }
  // WebContentsView.setBounds does not guarantee a window resize listener
  // will run after the first state snapshot. Observe the actual native layer:
  // the unchanged React owner coordinates are replayed when its size becomes
  // measurable, including after dock width or screen DPI changes.
  const boundsObserver = new ResizeObserver(resize)
  boundsObserver.observe(layer)
  window.addEventListener("resize", resize)
  return { update, dispose() {
    if (accountClickTimer) clearTimeout(accountClickTimer)
    boundsObserver.disconnect()
    window.removeEventListener("resize", resize)
    layer.remove()
    style.remove()
  } }
}

/** One native renderer-local slot set, fed by Host's replay buffer. */
export function installNativeChatUI(
  subscribe: (listener: (snapshots: ChatUISnapshot[]) => void) => () => void,
  dispatch: (event: ChatUIEvent) => Promise<void>, report: (cause: unknown) => void,
  target: Document = document,
): () => void {
  let nextElement = 0
  const mounts = new Map<string, { shape: string; view: ReturnType<typeof mountModePill> }>()
  const stop = subscribe(snapshots => {
    const live = new Set(snapshots.map(entry => entry.instanceId))
    for (const [key, mount] of mounts) if (!live.has(key)) { mount.view.dispose(); mounts.delete(key) }
    for (const entry of snapshots) {
      const shape = JSON.stringify([entry.props.label, entry.props.items.map(item =>
        ({id:item.id,label:item.label,icon:item.icon,closable:item.closable}))])
      let mount = mounts.get(entry.instanceId)
      if (mount && mount.shape !== shape) { mount.view.dispose(); mounts.delete(entry.instanceId); mount = undefined }
      if (mount) mount.view.update(entry.props)
      else mounts.set(entry.instanceId, { shape, view: mountModePill(entry.props,
        intent => dispatch({ id: entry.id, instanceId: entry.instanceId, intent }), target,
        `hh-chat-ui-${++nextElement}`, report) })
    }
  })
  return () => { stop(); for (const mount of mounts.values()) mount.view.dispose(); mounts.clear() }
}
