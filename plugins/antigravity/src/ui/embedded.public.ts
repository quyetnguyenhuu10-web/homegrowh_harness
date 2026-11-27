import { createConversationNavigationUI } from "@hh/vendor-tab-ui/canvas"
import { normalize_error } from "@hh/error-contract"
import type { VendorConversationAPI } from "@hh/desktop-protocol/types"
import { connectVendorChat, type EmbeddingProjection } from "../../../vendor-projection-ui.js"
type LocalVendorAPI = Omit<VendorConversationAPI,"ui"|"create"|"open"|"close"|"setPresentation"> & Partial<Pick<VendorConversationAPI,"ui"|"create"|"open"|"close">> & {
  setPresentation(mode:"chat"|"overlay",conversationId?:string):void
  requestOpen?(conversationId:string):void
  requestCreate?(repositoryPath:string):void
  requestClose?(conversationId:string):void
  subscribeEmbeddings?(listener:(projection:EmbeddingProjection)=>void):()=>void
}
import type { VendorTabValue, VendorChatTab, MountedVendorTabs } from "@hh/vendor-tab-ui/types"
import { createVendorConversationTabTitle } from "@hh/desktop-protocol/vendor-title"
type HHError = { source: string; operation: string; type: string; message: string;
  data: unknown[]; causes: HHError[] }
type Account = { id: string; label: string; email?: string; selected?: boolean; hasCredentials?: boolean }
type QuotaEntry = { key: string; name: string; category: "weekly" | "session" | "model";
  remainingPercent: number; resetAt: string | null }
type Quota = { plan: string | null; entries: QuotaEntry[]; warnings: HHError[] }
type State = { accounts?: Account[]; selectedAccountId?: string | null;
  hasCredentials?: boolean; login_pending?: boolean; pendingLogin?: boolean;
  authorizationSynced?: boolean; authorizationError?: HHError | null;
  running?: boolean; verified?: boolean; lastLoginError?: HHError | null;
  externallyManaged?: boolean }
type Reply<T> = { value: T | null; error: HHError | null }
type PanelContext = { runtimeId: string; assetBase: string; conversations?: LocalVendorAPI }
type Action = "login" | "select" | "clear-selection" | "remove"
type AccountPanelDispose = (() => void) & { dismissTransient(): void }
type Icon = "more" | "refresh" | "login" | "logout" | "trash" | "quotaRefresh" | "copy" |
  "check" | "close" | "alert" | "chevron"

declare global {
  interface Window {
    hostViewRegistry: {
      openExternalUrl(extensionId: string, url: string): Promise<void>
      register(entry: { extensionId: string; viewIds: string[];
        mount(context: PanelContext): () => void }): void
    }
  }
}

const SVG_NS = "http://www.w3.org/2000/svg"
const iconPaths: Record<Icon, string[]> = {
  more: ["circle|5|12|1", "circle|12|12|1", "circle|19|12|1"],
  refresh: ["M20 11a8 8 0 0 0-14.1-5.1L3 9", "M3 3v6h6",
    "M4 13a8 8 0 0 0 14.1 5.1L21 15", "M21 21v-6h-6"],
  quotaRefresh: ["M21 8a9 9 0 0 0-15-3L3 8m0-5v5h5",
    "M3 16a9 9 0 0 0 15 3l3-3m0 5v-5h-5",
    "circle|12|12|4", "M13.2 10.2h-1.8a.9.9 0 0 0 0 1.8h1.2a.9.9 0 0 1 0 1.8h-1.8M12 9.3v5.4"],
  login: ["M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4",
    "m10 17 5-5-5-5", "M15 12H3"],
  logout: ["M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4",
    "m16 17 5-5-5-5", "M21 12H9"],
  trash: ["M3 6h18", "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6",
    "M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2", "M10 11v6", "M14 11v6"],
  copy: ["rect|8|8|14|14|2", "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"],
  check: ["M20 6 9 17l-5-5"],
  close: ["M18 6 6 18", "m6 6 12 12"],
  alert: ["circle|12|12|9", "M12 8v5", "M12 16h.01"],
  chevron: ["m6 9 6 6 6-6"],
}
function icon(name: Icon, size = 18): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg")
  for (const [key, value] of Object.entries({ width: size, height: size, viewBox: "0 0 24 24",
    fill: "none", stroke: "currentColor", "stroke-width": 1.8,
    "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" }))
    svg.setAttribute(key, String(value))
  for (const shape of iconPaths[name]) {
    const [tag, ...parts] = shape.split("|")
    const element = document.createElementNS(SVG_NS,
      tag === "circle" || tag === "rect" ? tag : "path")
    if (tag === "circle") {
      for (const [key, value] of Object.entries({ cx: parts[0], cy: parts[1], r: parts[2] }))
        element.setAttribute(key, value)
    } else if (tag === "rect") {
      for (const [key, value] of Object.entries({
        x: parts[0], y: parts[1], width: parts[2], height: parts[3], rx: parts[4],
      })) element.setAttribute(key, value)
    } else element.setAttribute("d", shape)
    svg.append(element)
  }
  return svg
}
function element<K extends keyof HTMLElementTagNameMap>(
  tag: K, className = "", content?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  el.className = className
  if (content !== undefined) el.textContent = content
  return el
}
function button(label: string, action: () => void, className = "ag-action") {
  const el = element("button", className, label)
  el.type = "button"
  el.addEventListener("click", action)
  return el
}
function iconButton(name: Icon, label: string, action: () => void, className = "ag-icon-action") {
  const el = button("", action, className)
  el.title = label
  el.setAttribute("aria-label", label)
  el.append(icon(name))
  return el
}
function asError(value: unknown, operation: string): HHError {
  if (typeof value === "object" && value !== null) {
    const item = value as Partial<HHError>
    if (typeof item.source === "string" && typeof item.operation === "string" &&
      typeof item.type === "string" && typeof item.message === "string" &&
      Array.isArray(item.data) && Array.isArray(item.causes)) return item as HHError
  }
  return { source: "antigravity.ui", operation, type: "dependency_error",
    message: value instanceof Error ? value.message : "Không thực hiện được thao tác Antigravity",
    data: [], causes: [] }
}
function validateOAuth(input: unknown): string {
  if (typeof input !== "string") throw Error("Backend không trả URL OAuth")
  const url = new URL(input)
  if (url.protocol !== "https:" || url.hostname !== "accounts.google.com" ||
    url.pathname !== "/o/oauth2/v2/auth" || url.username || url.password ||
    !url.searchParams.get("state") || !url.searchParams.get("code_challenge"))
    throw Error("Liên kết OAuth của Antigravity không hợp lệ")
  return url.href
}

export function createAntigravityPanel(outlet: HTMLElement, assetBase: string,
  onIndicator?: (value: {status: 'loading' | 'connected'; initial?: string;
    quota?: {label: string; remainingPercent: number}[]} | null) => void): AccountPanelDispose {
  const abort = new AbortController()
  const shell = element("section", "ag-guide")
  shell.setAttribute("aria-label", "Antigravity · Tài khoản")
  const errorStack = element("section", "ag-error-stack")
  errorStack.setAttribute("aria-label", "Thông báo lỗi")
  outlet.append(shell)
  let disposed = false, busy = false, refreshing = false, known = false
  let state: State = { accounts: [] }
  let openMenu: string | null = null, pendingRemoval: string | null = null
  let oauthUrl: string | null = null
  let oauthLaunchFailed = false, oauthBefore: Set<string> | null = null
  let lastLoginError = ""
  let lastAuthorizationError = ""
  let nextErrorId = 0
  const errors: { id: number; error: HHError; context: string }[] = []
  const quotas = new Map<string, Quota>()
  const quotaErrors = new Map<string, HHError>()
  const readingQuotas = new Set<string>()
  let readingAll = false

  async function request<T>(path: string, payload?: unknown): Promise<T> {
    const response = await fetch(new URL(path, assetBase), {
      method: payload === undefined ? "GET" : "POST",
      headers: payload === undefined ? undefined : { "Content-Type": "text/plain; charset=utf-8" },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      cache: "no-store", credentials: "omit", signal: abort.signal,
    })
    const body = await response.text()
    let parsed: Reply<T>
    try { parsed = JSON.parse(body) as Reply<T> }
    catch { throw { source: "antigravity.ui", operation: path, type: "protocol_error",
      message: "Panel trả về JSON không hợp lệ", data: [{ status_code: response.status }], causes: [] } }
    if (!parsed || typeof parsed !== "object" || !("error" in parsed) || !("value" in parsed))
      throw { source: "antigravity.ui", operation: path, type: "protocol_error",
        message: "Panel trả về Result không hợp lệ", data: [{ status_code: response.status }], causes: [] }
    if (parsed.error) throw parsed.error
    if (!response.ok || parsed.value === null)
      throw { source: "antigravity.ui", operation: path, type: "http_error",
        message: "Panel trả về HTTP " + response.status,
        data: [{ status_code: response.status }], causes: [] }
    return parsed.value
  }
  function report(cause: unknown, operation: string, context = "") {
    if (disposed || abort.signal.aborted) return
    errors.push({ id: ++nextErrorId, error: asError(cause, operation), context })
    if (errors.length > 5) errors.shift()
    renderErrors()
  }
  function renderErrors() {
    const notices = errors.map(entry => {
      const box = element("article", "ag-error-banner")
      box.setAttribute("role", "alert")
      box.append(icon("alert", 18))
      const body = element("div", "ag-error-body")
      body.append(element("p", "", (entry.context ? entry.context + ": " : "") + entry.error.message))
      const raw = JSON.stringify(entry.error, null, 2)
      const detail = element("pre", "ag-error-details", raw)
      const expand = iconButton("chevron", "Xem chi tiết lỗi", () => {
        const expanded = box.classList.toggle("is-expanded")
        expand.setAttribute("aria-expanded", String(expanded))
        expand.title = expanded ? "Ẩn chi tiết lỗi" : "Xem chi tiết lỗi"
        if (expanded) body.append(detail)
        else detail.remove()
      }, "ag-error-control")
      expand.setAttribute("aria-expanded", "false")
      const copy = iconButton("copy", "Sao chép lỗi", () => {
        void navigator.clipboard.writeText(raw).then(() => {
          copy.replaceChildren(icon("check", 15))
          copy.title = "Đã sao chép"
        }).catch(() => {
          report({ source: "antigravity.ui", operation: "copy_error",
            type: "dependency_error", message: "Không sao chép được lỗi",
            data: [], causes: [] }, "copy_error")
        })
      }, "ag-error-control")
      const close = iconButton("close", "Đóng thông báo lỗi", () => {
        const index = errors.findIndex(item => item.id === entry.id)
        if (index >= 0) errors.splice(index, 1)
        renderErrors()
      }, "ag-error-control")
      box.append(body, expand, copy, close)
      return box
    })
    errorStack.replaceChildren(...notices)
  }
  function acceptState(next: State) {
    if (!next || !Array.isArray(next.accounts))
      throw { source: "antigravity.ui", operation: "read_state", type: "protocol_error",
        message: "Phản hồi tài khoản Antigravity không hợp lệ", data: [], causes: [] }
    state = next
    known = true
    const ids = new Set(next.accounts.map(account => account.id))
    for (const id of quotas.keys()) if (!ids.has(id)) quotas.delete(id)
    for (const id of quotaErrors.keys()) if (!ids.has(id)) quotaErrors.delete(id)
    if (next.lastLoginError) {
      const serial = JSON.stringify(next.lastLoginError)
      if (serial !== lastLoginError) {
        lastLoginError = serial
        report(next.lastLoginError, "oauth_callback", "Đăng nhập Google")
      }
    } else lastLoginError = ""
    if (next.authorizationError) {
      const serial = JSON.stringify(next.authorizationError)
      if (serial !== lastAuthorizationError) {
        lastAuthorizationError = serial
        report(next.authorizationError, "sync_authorization", "Đồng bộ Vendor")
      }
    } else lastAuthorizationError = ""
    if (oauthBefore && !next.login_pending && !next.pendingLogin) {
      oauthBefore = null
      oauthUrl = null
      oauthLaunchFailed = false
    }
  }
  async function readQuota(id: string, force = false, reportError = false) {
    if (disposed || readingQuotas.has(id)) return
    readingQuotas.add(id)
    paint()
    try {
      const quota = await request<Quota>("quota", { id, force })
      if (!disposed && (state.accounts || []).some(account => account.id === id)) {
        if (!quota || !Array.isArray(quota.entries))
          throw { source: "antigravity.ui", operation: "read_quota",
            type: "protocol_error", message: "Dữ liệu hạn mức không hợp lệ",
            data: [], causes: [] }
        quotas.set(id, quota)
        quotaErrors.delete(id)
      }
    } catch (cause) {
      if (!disposed && !abort.signal.aborted &&
          (state.accounts || []).some(account => account.id === id)) {
        const error = asError(cause, "read_quota")
        quotaErrors.set(id, error)
        if (reportError) report(error, "read_quota", "Hạn mức")
      }
    } finally {
      readingQuotas.delete(id)
      if (!disposed) paint()
    }
  }
  async function readAllQuotas(force = false, reportError = false) {
    if (disposed || readingAll) return
    readingAll = true
    try {
      for (const account of state.accounts || []) {
        if (disposed) break
        if (!force && (quotas.has(account.id) || quotaErrors.has(account.id))) continue
        await readQuota(account.id, force, reportError)
      }
    } finally {
      readingAll = false
      // OAuth may add a new account while the previous account list is being
      // read. Never leave the newly added card without a quota request.
      if (!disposed && (state.accounts || []).some(account =>
          !quotas.has(account.id) && !quotaErrors.has(account.id) &&
          !readingQuotas.has(account.id))) void readAllQuotas()
    }
  }
  async function refresh(forceQuota = false) {
    if (disposed || refreshing) return
    refreshing = true
    paint()
    try {
      acceptState(await request<State>("state"))
      if (!disposed) void readAllQuotas(forceQuota, forceQuota)
    }
    catch (cause) {
      if (!abort.signal.aborted) { onIndicator?.(null); report(cause, "read_state", "Làm mới tài khoản") }
    } finally {
      refreshing = false
      if (!disposed) paint()
    }
  }
  async function action(method: Action, id?: string) {
    if (disposed || busy) return
    busy = true
    openMenu = null
    paint()
    try {
      const result = await request<Record<string, unknown>>("action",
        { method, ...(id ? { id } : {}) })
      if (disposed) return
      if (method === "login") {
        const url = validateOAuth(result.authorize_url)
        oauthUrl = url
        oauthLaunchFailed = false
        oauthBefore = new Set((state.accounts || []).map(account => account.id))
        if (!document.body?.hasAttribute("data-hh-direct")) try {
          if (!window.hostViewRegistry?.openExternalUrl) throw Error("External browser port is unavailable; copy the authorization URL")
          await window.hostViewRegistry.openExternalUrl("antigravity", url)
        } catch {
          oauthLaunchFailed = true
        }
      }
      acceptState(await request<State>("state"))
      if (method === "remove" && id) {
        quotas.delete(id)
        quotaErrors.delete(id)
      }
      if (!disposed) void readAllQuotas()
      if (method === "remove") pendingRemoval = null
    } catch (cause) {
      if (!abort.signal.aborted) {
        report(cause, method, "Thao tác tài khoản")
        try { acceptState(await request<State>("state")) } catch { /* retain original error */ }
      }
    } finally {
      busy = false
      if (!disposed) paint()
    }
  }
  function menu(id: string, label: string, options: {
    label: string; disabled?: boolean; run(): void
  }[]) {
    const wrapper = element("div", "ag-menu")
    const toggle = button("⋯", () => {
      openMenu = openMenu === id ? null : id
      paint()
    }, "ag-menu-toggle")
    toggle.setAttribute("aria-label", label)
    toggle.setAttribute("aria-haspopup", "menu")
    toggle.setAttribute("aria-expanded", String(openMenu === id))
    wrapper.append(toggle)
    if (openMenu === id) {
      const popup = element("div", "ag-menu-popup")
      popup.setAttribute("role", "menu")
      for (const option of options) {
        const item = button(option.label, () => {
          openMenu = null
          paint()
          option.run()
        }, "ag-menu-item")
        item.setAttribute("role", "menuitem")
        item.disabled = Boolean(option.disabled)
        popup.append(item)
      }
      wrapper.append(popup)
    }
    wrapper.addEventListener("keydown", event => {
      if (event.key === "Escape") {
        openMenu = null
        event.preventDefault()
        paint()
      }
    })
    return wrapper
  }
  const outsideMenu = (event: Event) => {
    if (!openMenu || !(event.target instanceof Element) ||
      event.target.closest(".ag-menu")) return
    openMenu = null
    paint()
  }
  // The account UI owns its listeners; it must not intercept Host or canvas clicks.
  outlet.addEventListener("click", outsideMenu)
  function oauthPanel() {
    const box = element("section", "ag-oauth-link")
    box.append(element("p", "ag-oauth-heading", "Liên kết đăng nhập Google"),
      element("p", "ag-hint",
        "Hoàn tất OAuth trên trình duyệt. Tài khoản sẽ được lưu riêng trong plugin và cần được chọn để sử dụng."))
    const field = element("input", "ag-oauth-url")
    field.type = "text"
    field.readOnly = true
    field.value = oauthUrl!
    field.setAttribute("aria-label", "Liên kết OAuth")
    box.append(field)
    const controls = element("div", "ag-oauth-actions")
    const copy = button("Sao chép liên kết", () => {
      void Promise.resolve().then(()=>navigator.clipboard.writeText(oauthUrl!)).then(() => {
        if (!disposed) copy.textContent = "Đã sao chép"
      }).catch(() => {
        field.focus()
        field.select()
        copy.textContent = "Đã chọn URL — nhấn Ctrl+C"
      })
    }, "ag-action ag-action--primary")
    if (document.body?.hasAttribute("data-hh-direct")) {
      const link = element("a", "ag-action ag-action--primary", "Mở trình duyệt")
      link.href=oauthUrl!;link.target="_blank";link.rel="noopener noreferrer";controls.append(link)
    }
    controls.append(copy, button("Đóng liên kết", () => {
      oauthUrl = null
      oauthBefore = null
      oauthLaunchFailed = false
      paint()
    }))
    box.append(controls)
    if (oauthLaunchFailed)
      box.append(element("p", "ag-hint",
        "Hệ điều hành không mở được trình duyệt. Sử dụng liên kết sao chép ở trên."))
    return box
  }
  function accountCard(account: Account) {
    const card = element("article", "ag-account-card")
    const head = element("div", "ag-account-header")
    const info = element("div", "ag-account-info")
    const row = element("div", "ag-account-name-row")
    row.append(element("h4", "", account.label || account.email || account.id.slice(0, 8)))
    const selected = account.id === state.selectedAccountId && Boolean(account.hasCredentials)
    if (selected) {
      const check = element("span", "ag-account-tick", "✓")
      check.setAttribute("aria-label", "Tài khoản đang sử dụng")
      row.append(check)
    }
    info.append(row)
    head.append(info, menu(account.id, "Tùy chọn tài khoản", [
      { label: "Bỏ chọn", disabled: busy || !selected,
        run: () => { void action("clear-selection") } },
    ]))
    card.append(head)
    const quota = quotas.get(account.id)
    const quotaError = quotaErrors.get(account.id)
    const isReading = readingQuotas.has(account.id)
    const percent = (value: number) =>
      new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 1 }).format(value) + "%"
    const quotaLine = (item: QuotaEntry) => {
      const box = element("div", "ag-quota-card")
      const cap = element("div", "ag-quota-cap")
      cap.append(element("h4", "", item.name))
      box.append(cap, element("p", "ag-quota-value", percent(item.remainingPercent) + " còn lại"))
      return box
    }
    if (!oauthUrl && quota) {
      card.append(element("p", "ag-plan", quota.plan
        ? "Nguồn hạn mức: Gói " + quota.plan : "Nguồn hạn mức: Chưa xác định"))
      const stats = element("div", "ag-account-quotas")
      const windows = quota.entries.filter(item => item.category !== "model")
      // The Codex card renders only actual quota windows as compact left/right
      // rows. When the summary has no windows, fall back to real model values.
      const visible = windows.length ? windows
        : quota.entries.filter(item => item.category === "model")
      for (const item of visible) stats.append(quotaLine(item))
      if (!stats.children.length) stats.append(element("p", "ag-hint",
        "API chưa cung cấp chu kỳ quota cho tài khoản này."))
      card.append(stats)
    } else if (!oauthUrl && isReading) {
      const skeleton = element("div", "ag-quota-skeleton")
      skeleton.setAttribute("aria-label", "Đang đọc quota")
      skeleton.append(element("div", "ag-skeleton ag-skeleton--plan"),
        element("div", "ag-skeleton ag-skeleton--quota"))
      card.append(skeleton)
    } else if (!oauthUrl) card.append(element("p", "ag-hint ag-quota-placeholder",
      quotaError ? "Không đọc được hạn mức" : "Chưa đọc hạn mức"))
    if (!oauthUrl && quotaError) card.append(element("p", "ag-hint",
      "Không đọc được quota tài khoản này; dữ liệu lần trước (nếu có) có thể đã cũ: " +
      quotaError.message))
    const controls = element("div", "ag-quota-actions")
    const connect = iconButton("login", selected ? "Chọn lại tài khoản" : "Chọn tài khoản", () => {
      void action("select", account.id)
    }, "ag-quota-refresh ag-account-connect")
    connect.disabled = busy || refreshing || !account.hasCredentials
    controls.append(connect)
    const reload = iconButton("quotaRefresh", "Đọc lại quota", () => {
      void readQuota(account.id, true, true)
    }, "ag-quota-refresh")
    reload.disabled = busy || refreshing || isReading || !!oauthUrl
    controls.append(reload)
    const remove = iconButton("trash", "Xóa tài khoản", () => {
      pendingRemoval = account.id
      paint()
    }, "ag-quota-refresh ag-account-delete")
    remove.disabled = busy || refreshing
    controls.append(remove)
    card.append(controls)
    return card
  }
  const publishIndicator = () => {
    if (!onIndicator || !known || disposed) return;
    const active = (state.accounts || []).find(account =>
      account.id === state.selectedAccountId && account.hasCredentials);
    if (!active) { onIndicator(null); return; }
    const usage = quotas.get(active.id);
    // Identity can be ready before quota; keep twelve dots until the
    // active account's quota has actually been fetched.
    if (!usage) {
      onIndicator({status: 'loading',
        initial: Array.from((active.label || active.email || '?').trim())[0]?.toUpperCase() || '?'});
      return;
    }
    const allEntries = usage.entries;
    // The API can return several model families for the same quota window.
    // Selecting the first two entries would accidentally show two 5h windows
    // and drop the 7-day window. Select one per real period instead.
    const fiveHour = allEntries.find(item => item.category === 'session');
    const weekly = allEntries.find(item => item.category === 'weekly');
    const month = allEntries.find(item => /30\s*(?:ngày|days?)|month/i.test(item.name));
    const windows = [
      ...(fiveHour ? [{label: '5 giờ', remainingPercent: fiveHour.remainingPercent}] : []),
      ...(weekly ? [{label: '7 ngày', remainingPercent: weekly.remainingPercent}] : []),
      ...(!fiveHour && !weekly && month
        ? [{label: '30 ngày', remainingPercent: month.remainingPercent}] : []),
    ].filter(item => Number.isFinite(item.remainingPercent))
      .map(item => ({...item, remainingPercent: Math.max(0, Math.min(100, item.remainingPercent))}));
    onIndicator({status: 'connected', initial: Array.from((active.label || active.email || '?').trim())[0]?.toUpperCase() || '?',
      quota: windows});
  };
  function paint() {
    if (disposed) return
    publishIndicator()
    const header = element("header", "ag-header")
    const identity = element("div", "ag-identity")
    const active = (state.accounts || []).find(account =>
      account.id === state.selectedAccountId && account.hasCredentials)
    if (known) identity.append(element("h2", "ag-brand-name",
      active?.label || "Chưa chọn tài khoản"))
    else identity.append(element("span", "ag-skeleton ag-skeleton--heading"))
    header.append(identity, menu("header", "Tùy chọn Antigravity", [
      { label: "Thêm tài khoản", disabled: busy || refreshing,
        run: () => { void action("login") } },
      { label: "Làm mới", disabled: busy || refreshing,
        run: () => { void refresh() } },
      { label: "Đọc lại tất cả hạn mức",
        disabled: busy || refreshing || !!oauthUrl || !(state.accounts || []).length,
        run: () => { void refresh(true) } },
    ]))
    const main = element("main", "ag-page")
    if (oauthUrl) main.append(oauthPanel())
    if (known && !(state.accounts?.length))
      main.append(element("p", "ag-hint ag-empty",
        "Chưa có tài khoản Antigravity. Mở menu ba chấm và chọn Thêm tài khoản để đăng nhập Google."))
    const grid = element("div", "ag-accounts-grid")
    if (!known) {
      grid.setAttribute("aria-busy", "true")
      for (let i = 0; i < 2; i++) {
        const card = element("div", "ag-account-card ag-skeleton-card")
        card.setAttribute("aria-hidden", "true")
        card.append(element("div", "ag-skeleton ag-skeleton--name"),
          element("div", "ag-skeleton ag-skeleton--plan"),
          element("div", "ag-skeleton ag-skeleton--quota"),
          element("div", "ag-skeleton ag-skeleton--quota ag-skeleton--short"))
        grid.append(card)
      }
    } else for (const account of state.accounts || []) grid.append(accountCard(account))
    main.append(grid)
    shell.replaceChildren(header, errorStack, main)
    if (pendingRemoval) {
      const account = (state.accounts || []).find(item => item.id === pendingRemoval)
      if (!account) { pendingRemoval = null; return }
      // Native showModal() enters the document top layer and can escape the
      // hidden Accounts tab when a background quota refresh repaints this UI.
      const overlay = element("div", "ag-confirm-overlay")
      const dialog = element("section", "ag-confirm-dialog")
      dialog.setAttribute("role", "dialog")
      dialog.setAttribute("aria-modal", "true")
      const heading = element("h3", "", "Xóa tài khoản?")
      heading.id = "ag-confirm-account-" + account.id
      dialog.setAttribute("aria-labelledby", heading.id)
      dialog.append(heading,
        element("p", "ag-dialog-name", account.label || account.email || account.id),
        element("p", "ag-hint",
          "Xóa thông tin đăng nhập đã lưu của tài khoản này khỏi Antigravity. Thao tác không thể hoàn tác."))
      const actions = element("div", "ag-dialog-actions")
      const cancel = button("Hủy xóa", () => { pendingRemoval = null; paint() })
      cancel.disabled = busy
      const confirm = button("Xác nhận xóa", () => { void action("remove", account.id) },
        "ag-action ag-action--danger")
      confirm.disabled = busy
      actions.append(cancel, confirm)
      dialog.append(actions)
      overlay.addEventListener("keydown", event => {
        if (event.key === "Escape" && !busy) {
          event.preventDefault()
          pendingRemoval = null
          paint()
        } else if (event.key === "Tab") {
          // Keep focus within the extension-local confirmation.
          const first = event.shiftKey ? confirm : cancel
          const last = event.shiftKey ? cancel : confirm
          if (document.activeElement === last) {
            event.preventDefault()
            first.focus()
          }
        }
      })
      header.setAttribute("inert", "")
      main.setAttribute("inert", "")
      errorStack.setAttribute("inert", "")
      overlay.append(dialog)
      shell.append(overlay)
      cancel.focus()
    }
  }
  paint()
  void refresh()
  const timer = setInterval(() => {
    if (!busy && (state.login_pending || state.pendingLogin)) void refresh()
  }, 2500)
  const quotaPoll = setInterval(() => {
    if (disposed || busy || refreshing || readingAll || state.login_pending || state.pendingLogin) return
    const active = (state.accounts || []).find(account =>
      account.id === state.selectedAccountId && account.hasCredentials)
    if (!active || readingQuotas.has(active.id)) return
    void readQuota(active.id, true, false)
  }, 60_000)
  const dispose = () => {
    disposed = true
    clearInterval(timer)
    clearInterval(quotaPoll)
    outlet.removeEventListener("click", outsideMenu)
    abort.abort()
    shell.remove()
    errors.length = 0
  }
  return Object.assign(dispose, {
    dismissTransient() {
      if (!openMenu && !pendingRemoval) return
      openMenu = null
      pendingRemoval = null
      paint()
    },
  })
}

const contribution: Parameters<Window["hostViewRegistry"]["register"]>[0] = {
  extensionId: "antigravity",
  viewIds: ["antigravity.setup"],
  mount({ runtimeId, assetBase, conversations }) {
    const outlet = document.getElementById(runtimeId)
    if (!outlet) throw { source: "antigravity.ui", operation: "mount", type: "state_error",
      message: "Antigravity panel outlet not found", data: [{ runtimeId }], causes: [] }
    // Standalone/older Hosts still use the existing account surface.
    if (!conversations) {
      return createAntigravityPanel(outlet, assetBase)
    }
    // Web grants a single shared ChatContainer, not a vendor-owned chat panel.
    // Native Desktop continues to use its existing extension_panel workflow.
    const webOpen = conversations.web?.openInPrimaryChat
    const canvasConversations = webOpen
      ? { ...conversations, open: ({ conversationId }: {conversationId:string}) => webOpen({ conversationId }) }
      : conversations
    outlet.classList.add("ag-vendor-panel")
    const launcher = document.createElement("section")
    launcher.className = "ag-conversation-launcher"
    const title = document.createElement("h2"); title.textContent = "Google Antigravity"
    const status = document.createElement("pre"); status.setAttribute("role", "status")
    const openButton = document.createElement("button"); openButton.type = "button"; openButton.textContent = "Mở hội thoại"
    launcher.append(title, openButton, status); outlet.append(launcher)
    // This extension's floating pill is independent of the Host's outer tabs.
    const tabs = document.createElement("div"); tabs.className = "ag-vendor-tabs"
    outlet.append(tabs)
    const accountPanel = document.createElement("section"); accountPanel.className = "ag-account-tab"
    accountPanel.hidden = true; accountPanel.setAttribute("role", "tabpanel")
    accountPanel.setAttribute("aria-label", "Antigravity · Quản lý tài khoản")
    const content = document.createElement("div"); content.className = "ag-account-dialog__content"
    accountPanel.append(content); outlet.append(accountPanel)
    let disposed = false, busy = false, activeTab: VendorTabValue = "navigation"
    let astryxTabs: MountedVendorTabs | undefined
    let tabRevision = 0
    let openSelectionRevision = 0
    let nativeOpenQueue: Promise<void> = Promise.resolve()
    let openChats: VendorChatTab[] = []
    let pendingLocalChat: string | undefined
    let knownTitles = new Map<string, string>()
    let knownRepositoryPaths = new Map<string, string>()
    let repositoryPaths = new Set<string>()
    let repositoriesReady = false
    launcher.hidden = true
    let disposeAccounts: ReturnType<typeof createAntigravityPanel> | undefined
    const releaseAccounts = () => { disposeAccounts?.(); disposeAccounts = undefined; content.replaceChildren() }
    const reflectIndicator = (indicator: {status: 'loading' | 'connected'; initial?: string;
      quota?: {label: string; remainingPercent: number}[]} | null) => {
      if (disposed) return
      astryxTabs?.setAccountIndicator(indicator ?? undefined)
    }
    const startAccounts = () => {
      if (disposed || disposeAccounts) return
      astryxTabs?.setAccountIndicator({status: "loading"})
      disposeAccounts = createAntigravityPanel(content, assetBase, reflectIndicator)
    }
    // The title adapter uses only getTitle/subscribeTitles, not the legacy native UI lease.
    const tabTitle = createVendorConversationTabTitle(conversations as VendorConversationAPI, cause => {
      if (!disposed) { status.setAttribute("role", "alert"); status.textContent =
        JSON.stringify(asError(cause, "conversation_title"), null, 2) }
    })
    const navigation = createConversationNavigationUI(outlet, canvasConversations, {
      vendorId: "antigravity", prefix: "ag", label: "Antigravity", onOpen(id) {
        if (!webOpen) { if(conversations.requestOpen)pendingLocalChat=id;showChat(id) }
      },
      onHide() {
        if (activeTab === "navigation" && openChats.length) selectTab(`chat:${openChats.at(-1)!.id}`)
      },
      reportError(cause) { return normalize_error(cause, {
        source: "antigravity.ui", operation: "conversation_navigation",
      }) },
    })
    const activateTab = (next: VendorTabValue) => {
      if (disposed) return
      const previous = activeTab
      if (previous !== next) { ++tabRevision; ++openSelectionRevision }
      activeTab = next
      if (previous === "navigation" && next !== "navigation") navigation.hide()
      // The account controller lives for this mount, including navigation and chat tabs.
      launcher.hidden = true
      accountPanel.hidden = next !== "accounts"
      if (accountPanel.hidden) disposeAccounts?.dismissTransient()
      astryxTabs?.setState(next, openChats)
      conversations.setPresentation(next.startsWith("chat:") ? "chat" : "overlay",next.startsWith("chat:")?next.slice(5):undefined)
      if (next === "accounts") startAccounts()
      if (next === "navigation") void navigation.show()
    }
    const showChat = (id: string) => {
      if (disposed) return
      if (!openChats.some(chat => chat.id === id))
        openChats = [...openChats, { id, title: knownTitles.get(id) ?? "Hội thoại" }]
      activateTab(`chat:${id}`)
      tabTitle.select(id)
    }
    const reportChat = (cause: unknown) => {
      if (disposed) return
      status.setAttribute("role", "alert")
      status.textContent = JSON.stringify(asError(cause, "vendor_tab"), null, 2)
    }
    const selectTab = (next: VendorTabValue) => {
      if (disposed) return
      if (!next.startsWith("chat:") || next === activeTab) { activateTab(next); return }
      const id = next.slice("chat:".length)
      if (!openChats.some(chat => chat.id === id)) return
      if (conversations.requestOpen) { pendingLocalChat=id;showChat(id);conversations.requestOpen(id);return }
      if (!conversations.open) return
      // Serialize native rebinds. A stale completion cannot steal another tab.
      const intent = ++openSelectionRevision
      nativeOpenQueue = nativeOpenQueue.catch(() => {}).then(async () => {
        if (disposed || intent !== openSelectionRevision) return
        await conversations.open!({ conversationId: id, target: "extension_panel" })
        if (!disposed && intent === openSelectionRevision) showChat(id)
      })
      void nativeOpenQueue.catch(reportChat)
    }
    // Tab membership is derived exclusively from the live Workspace catalogs.
    // Removing a conversation or its repository removes its tab automatically.
    const reconcileTabs = () => {
      if (disposed || conversations.subscribeEmbeddings) return
      const updated = openChats.filter(chat => knownTitles.has(chat.id) &&
        (!repositoriesReady || repositoryPaths.has(knownRepositoryPaths.get(chat.id) ?? "")))
        .map(chat => ({ ...chat, title: knownTitles.get(chat.id)! }))
      if (updated.length === openChats.length && updated.every((chat, i) =>
        chat.id === openChats[i]?.id && chat.title === openChats[i]?.title)) return
      openChats = updated
      if (activeTab.startsWith("chat:") &&
        !openChats.some(chat => "chat:" + chat.id === activeTab)) activateTab("navigation")
      else astryxTabs?.setState(activeTab, openChats)
    }
    const stopChats = conversations.subscribeConversations(values => {
      if (disposed) return
      knownTitles = new Map(values.map(chat => [chat.id, chat.title]))
      knownRepositoryPaths = new Map(values.map(chat => [chat.id, chat.repositoryPath]))
      reconcileTabs()
    })
    const stopRepositories = conversations.subscribeRepositories(values => {
      if (disposed) return
      repositoryPaths = new Set(values.map(repo => repo.path))
      repositoriesReady = true
      reconcileTabs()
    })
    if (!window.hhVendorAstryxTabList)
      throw new Error("Meta Astryx TabList asset was not loaded for Antigravity")
    const inspectAccounts = () => selectTab("accounts")
    astryxTabs = window.hhVendorAstryxTabList.mount(tabs, {
      value:"navigation", chats:[], label:"Antigravity · Chế độ hiển thị", extensionId:"antigravity",
      onAccountDoubleClick: inspectAccounts,
      nativeUI: conversations.ui ? (props, onAction) => conversations.ui!.mount({
        id: "mode-switcher", placement: "chat.overlay", component: "mode-pill", props, onAction,
      }) : undefined, onChange: selectTab,
    })
    const openChat = async () => {
      if (disposed || busy || !conversations.open) return
      if (webOpen) return // This extension never mounts a second Web chat viewport.
      const initialTabRevision = tabRevision
      busy = true; openButton.disabled = true
      try {
        const id = conversations.initialConversationId
        if (!id) { selectTab("navigation"); return }
        await conversations.open({ conversationId: id, target: "extension_panel" })
        if (!disposed) {
          if (tabRevision === initialTabRevision) showChat(id)
          else {
            if (!openChats.some(chat => chat.id === id))
              openChats = [...openChats, { id, title: knownTitles.get(id) ?? "Hội thoại" }]
            astryxTabs?.setState(activeTab, openChats)
          }
          // An asynchronous initial open must not steal focus from an
          // account/navigation tab the user selected while it was loading.
          // Explicit Host navigation can race with a local tab selection.
          tabTitle.select(id)
          status.setAttribute("role", "status"); status.textContent = "Hội thoại do Chat Workspace quản lý."
        }
      } catch (cause) {
        if (!disposed) { status.setAttribute("role", "alert"); status.textContent = JSON.stringify(asError(cause, "open_conversation"), null, 2) }
      } finally { busy = false; if (!disposed) openButton.disabled = false }
    }
    openButton.addEventListener("click", () => selectTab("navigation"))
    // The empty extension always opens its navigation canvas first.
    activateTab("navigation")
    // Restore saved credentials and quota on mount, even while Accounts stays hidden.
    startAccounts()
    // Desktop is the conversation owner. Its presentation snapshot is the
    // only source of local Chat tabs and confirmed Chat selection.
    let lastSelectionRevision = -1
    const stopEmbeddings = conversations.subscribeEmbeddings?.(projection => {
      if (disposed) return
      const pending=pendingLocalChat
      if(projection.error || (pending && pending===projection.selectedConversationId && projection.conversationIds.includes(pending)))pendingLocalChat=undefined
      const ids=[...projection.conversationIds]
      if(pendingLocalChat&&!ids.includes(pendingLocalChat))ids.push(pendingLocalChat)
      openChats=ids.map(id=>({id,title:knownTitles.get(id)??"Hội thoại"}))
      const changed=lastSelectionRevision!==projection.selectionRevision
      lastSelectionRevision=projection.selectionRevision
      const selected=projection.selectedConversationId
      // A delayed receipt must not steal focus from a later local click.
      if (changed && selected && !pending && projection.conversationIds.includes(selected)) showChat(selected)
      else if (activeTab.startsWith("chat:") && !openChats.some(chat=>"chat:"+chat.id===activeTab)) activateTab("navigation")
      else if (changed && !selected && !pendingLocalChat && activeTab.startsWith("chat:")) activateTab("navigation")
      else astryxTabs?.setState(activeTab,openChats)
    })
    if (conversations.initialConversationId) void openChat()
    return () => {
      disposed = true; stopChats(); stopRepositories(); stopEmbeddings?.(); tabTitle.dispose(); navigation.dispose()
      releaseAccounts(); astryxTabs?.dispose()
      accountPanel.remove(); tabs.remove(); launcher.remove(); outlet.classList.remove("ag-vendor-panel")
    }
  },
}
if (document.body?.hasAttribute("data-hh-direct")) {
  const outlet=document.getElementById("hh-extension-view")!
  const assetBase=new URL("./",location.href).href
  let disposed=false,release:(()=>void)|undefined
  window.addEventListener("pagehide",()=>{disposed=true;release?.()},{once:true})
  void connectVendorChat(outlet,assetBase).then(local=>{
    if(disposed){local?.dispose();return}
    try {
      const dispose=contribution.mount({runtimeId:"hh-extension-view",assetBase,conversations:local?.api})
      release=()=>{dispose();local?.dispose()}
    } catch(cause){local?.dispose();throw cause}
  }).catch(cause=>{if(!disposed){const notice=document.createElement("div");notice.className="hh-vendor-chat-warning";notice.setAttribute("role","alert");notice.textContent=String(cause?.message??cause);outlet.append(notice)}})
} else window.hostViewRegistry?.register(contribution)
