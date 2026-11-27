import type { Accounts as AccountsShape, Usage, QuotaWindow, ResetDetails,
  Result as ResultShape } from "../protocol.contract.js"
import { createQuotaSweep } from "./quota_sweep.js"

type HHError = { source: string; operation: string; type: string; message: string;
  data: unknown[]; causes: HHError[] }
type ErrorPort = {
  normalizeError(cause: unknown, context: { source: string; operation: string }): HHError
  isError(value: unknown): value is HHError
}
type Accounts = AccountsShape<HHError>
type Result<T> = ResultShape<T, HHError>

/** Serialize/deserialize only: preserve backend HHError; never replace it with Error(message). */
export function createPanelTransport(assetBase: string, signal: AbortSignal, errors: ErrorPort) {
  const { normalizeError: normalize_error, isError: is_hh_error } = errors
  return async <T,>(path: string, options: RequestInit = {}): Promise<T> => {
    const operation = path.split("?")[0] || "request"
    const failure = (type: string, message: string, data: unknown[] = [], causes: HHError[] = []): HHError =>
      ({ source: "codex_gateway.ui", operation, type, message, data, causes })
    try {
      const response = await fetch(new URL(path, assetBase), {
        ...options, credentials: "omit", cache: "no-store", signal,
      })
      const body = await response.text()
      let reply: unknown
      try { reply = JSON.parse(body) }
      catch (cause) {
        throw failure(response.ok ? "protocol_error" : "http_error", "Không đọc được phản hồi Codex panel.",
          [{ status_code: response.status, body }],
          [normalize_error(cause, { source: "codex_gateway.ui", operation: "parse_reply" })])
      }
      if (typeof reply !== "object" || reply === null || !("error" in reply) || !("value" in reply))
        throw failure("protocol_error", "Codex panel trả Result không hợp lệ.", [{ status_code: response.status, reply }])
      const result = reply as Result<T>
      if (is_hh_error(result.error) && result.value === null) throw result.error
      if (result.error !== null || !response.ok)
        throw failure(response.ok ? "protocol_error" : "http_error", "Codex panel HTTP " + response.status,
          [{ status_code: response.status, reply }])
      return result.value as T
    } catch (cause) {
      throw normalize_error(cause, { source: "codex_gateway.ui", operation })
    }
  }
}
// Codex owns its banner DOM and icons. No Chat Workspace UI dependency.
type IconName = "alert" | "down" | "up" | "copy" | "check" | "close" | "quotaRefresh" | "logIn" | "trash2" | "bankReset"
const svgNamespace = "http://www.w3.org/2000/svg"
const paths: Record<IconName, readonly string[]> = {
  alert: ["circle|12|12|9", "M12 8v5", "M12 16h.01"],
  down: ["m6 9 6 6 6-6"],
  up: ["m18 15-6-6-6 6"],
  copy: ["rect|8|8|14|14|2", "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"],
  check: ["M20 6 9 17l-5-5"],
  close: ["M18 6 6 18", "m6 6 12 12"],
  bankReset: ["M3 11a9 9 0 1 1 2.7 6.4", "M3 4v7h7", "M12 8v4l3 2"],
  // Lucide log-in and trash-2 (ISC license), kept local like the other panel SVGs.
  logIn: ["M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4", "m10 17 5-5-5-5", "M15 12H3"],
  trash2: ["M3 6h18", "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6", "M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2", "M10 11v6", "M14 11v6"],
  quotaRefresh: ["M21 8a9 9 0 0 0-15-3L3 8m0-5v5h5", "M3 16a9 9 0 0 0 15 3l3-3m0 5v-5h-5", "circle|12|12|4", "M13.2 10.2h-1.8a.9.9 0 0 0 0 1.8h1.2a.9.9 0 0 1 0 1.8h-1.8M12 9.3v5.4"],
}
function icon(name: IconName, size: number): SVGSVGElement {
  const svg = document.createElementNS(svgNamespace, "svg")
  for (const [key, value] of Object.entries({ width: size, height: size, viewBox: "0 0 24 24",
    fill: "none", stroke: "currentColor", "stroke-width": 1.8,
    "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" }))
    svg.setAttribute(key, String(value))
  for (const shape of paths[name]) {
    const [tag, ...values] = shape.split("|")
    const element = document.createElementNS(svgNamespace, tag === "circle" || tag === "rect" ? tag : "path")
    if (tag === "circle") {
      const [cx, cy, r] = values
      element.setAttribute("cx", cx); element.setAttribute("cy", cy); element.setAttribute("r", r)
    } else if (tag === "rect") {
      const [x, y, width, height, rx] = values
      for (const [key, value] of Object.entries({ x, y, width, height, rx })) element.setAttribute(key, value)
    } else element.setAttribute("d", shape)
    svg.append(element)
  }
  return svg
}

/** Bounded persistent errors, rendered as Chat Workspace-style floating notices. */
function createErrorBanner(root: HTMLElement) {
  let disposed = false, nextId = 0
  const notices: { id: number; key: string; node: HTMLElement }[] = []
  root.className = "cw-error-stack"
  root.setAttribute("role", "region")
  root.setAttribute("aria-label", "Thông báo lỗi")
  const render = () => root.replaceChildren(...notices.map(notice => notice.node))
  return {
    show(error: HHError, context = "") {
      if (disposed) return
      const raw = JSON.stringify(error, null, 2), key = context + raw
      if (notices.some(notice => notice.key === key)) return
      const id = ++nextId, detailsId = `codex-gateway-error-details-${id}`
      const node = document.createElement("article")
      node.className = "cw-error-banner"; node.setAttribute("role", "alert")
      const statusIcon = document.createElement("span")
      statusIcon.className = "cw-error-banner__status-icon"
      statusIcon.setAttribute("aria-hidden", "true"); statusIcon.append(icon("alert", 18))
      const body = document.createElement("div")
      body.className = "cw-error-banner__body"
      const summary = document.createElement("div")
      summary.className = "cw-error-banner__summary"
      summary.textContent = (context ? context + ": " : "") + error.message
      body.append(summary)
      const details = document.createElement("pre")
      details.className = "cw-error-banner__details"; details.id = detailsId
      details.textContent = raw; details.tabIndex = 0
      let expanded = false
      const button = (className: string, label: string, action: () => void) => {
        const element = document.createElement("button")
        element.type = "button"; element.className = className
        element.title = label; element.setAttribute("aria-label", label)
        element.addEventListener("click", action)
        return element
      }
      const detail = button("cw-error-banner__detail-button", "Xem chi tiết lỗi", () => {
        expanded = !expanded
        detail.replaceChildren(icon(expanded ? "up" : "down", 16))
        detail.title = expanded ? "Ẩn chi tiết lỗi" : "Xem chi tiết lỗi"
        detail.setAttribute("aria-label", detail.title)
        detail.setAttribute("aria-expanded", String(expanded))
        if (expanded) body.append(details)
        else body.replaceChildren(summary)
      })
      detail.setAttribute("aria-expanded", "false")
      detail.setAttribute("aria-controls", detailsId)
      detail.append(icon("down", 16))
      const copyStatus = document.createElement("span")
      copyStatus.className = "cw-error-banner__copy-status"; copyStatus.setAttribute("role", "status")
      const copy = button("cw-error-banner__copy-button", "Sao chép lỗi", () => {
        if (copy.disabled) return
        copy.disabled = true
        void (async () => {
          try {
            if (!navigator.clipboard?.writeText) throw Error("Clipboard unavailable")
            await navigator.clipboard.writeText(raw)
            if (disposed || !notices.some(notice => notice.id === id)) return
            copy.className = "cw-error-banner__copy-button is-copied"
            copy.replaceChildren(icon("check", 15))
            copy.setAttribute("aria-label", "Đã sao chép lỗi")
            copy.title = "Đã sao chép"
            copyStatus.textContent = ""
          } catch {
            if (disposed || !notices.some(notice => notice.id === id)) return
            copyStatus.textContent = "Không thể sao chép lỗi"
            body.append(copyStatus)
          } finally {
            if (!disposed) copy.disabled = false
          }
        })()
      })
      copy.append(icon("copy", 15))
      const dismiss = button("cw-error-banner__dismiss-button", "Đóng thông báo lỗi", () => {
        const index = notices.findIndex(notice => notice.id === id)
        if (index >= 0) notices.splice(index, 1)
        render()
      })
      dismiss.append(icon("close", 16))
      node.append(statusIcon, body, detail, copy, dismiss)
      notices.push({ id, key, node })
      if (notices.length > 5) notices.shift()
      render()
    },
    dispose() { disposed = true; notices.length = 0; root.replaceChildren() },
  }
}

const e = <T extends keyof HTMLElementTagNameMap>(tag: T, cls = "") => {
  const node = document.createElement(tag); node.className = cls; return node
}
const text = (message: string, cls = "") => {
  const node = e("p", cls); node.textContent = message; return node
}
function button(label: string, fn: () => void, cls = "cw-action") {
  const node = e("button", cls); node.type = "button"
  node.textContent = label; node.addEventListener("click", fn); return node
}
export function createGuide(root: HTMLElement, assetBase: string, errors: ErrorPort,
  onIndicator?: (value: {status: 'loading' | 'connected'; initial?: string;
    quota?: {label: string; remainingPercent: number}[]} | null) => void) {
  const { normalizeError: normalize_error } = errors
  const shell = e("section", "cw-guide")
  root.append(shell)
  const abort = new AbortController()
  let disposed = false, busy = false, refreshing = false, notice = "", accountsStale = false
  let editingId: string | null = null, renameDraft = "", pendingRemoval: string | null = null
  let oauthUrl: string | null = null, oauthLaunch: "requested" | "failed" | null = null
  let openMenu: string | null = null
  let resetPanel: { accountId: string; details: ResetDetails; selected: string | null; attempted: boolean } | null = null
  let resetRequestRevision = 0
  const readingQuotas = new Set<string>()
  const pendingQuotas = new Set<string>()
  const settledQuotas = new Set<string>()
  const quotaValues = new Map<string, { node: HTMLElement; sweep: ReturnType<typeof createQuotaSweep>; refreshing: boolean }>()
  let visibleQuotaValues = new Set<string>()
  const bannerRoot = e("div")
  const banner = createErrorBanner(bannerRoot)
  const report = (cause: unknown, operation: string, context = "") => {
    const error = normalize_error(cause, { source: "codex_gateway.ui", operation })
    if (!disposed) banner.show(error, context)
    return error
  }
  let accounts: Accounts = { accounts: [], selectedAccountId: null,
    running: false, verified: false, ownedByPanel: false }
  let known = false
  const quotas = new Map<string, Usage>()
  const quotaErrors = new Map<string, HHError>()
  const request = createPanelTransport(assetBase, abort.signal, errors)
  const action = () => request<{ authorize_url: string }>("action", { method: "POST",
    headers: { "Content-Type": "text/plain;charset=UTF-8" }, body: JSON.stringify({ method: "add_account" }) })
  const readQuota = async (accountId: string, label: string, showError = true) => {
    if (readingQuotas.has(accountId) || disposed) return
    readingQuotas.add(accountId); paint()
    try {
      const usage = await request<Usage>("usage?accountId=" + encodeURIComponent(accountId))
      if (!disposed && accounts.accounts.some(account => account.id === accountId)) {
        quotas.set(accountId, usage); quotaErrors.delete(accountId)
      }
    } catch (cause) {
      if (!disposed && accounts.accounts.some(account => account.id === accountId)) {
        const error = normalize_error(cause, { source: "codex_gateway.ui", operation: "read_usage" })
        quotaErrors.set(accountId, error)
        if (showError) report(error, "read_usage", label)
      }
    } finally {
      readingQuotas.delete(accountId)
      pendingQuotas.delete(accountId)
      if (!disposed) { settledQuotas.add(accountId); paint() }
    }
  }
  const ensureUsageGateway = async () => {
    if (accounts.running && accounts.verified) return
    // Starting the local credential owner does NOT select a model account.
    // Each usage request supplies its own accountId to the gateway.
    await request("action", { method: "POST",
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      body: JSON.stringify({ method: "start" }) })
    const updated = await request<Accounts>("accounts")
    if (!updated.running || !updated.verified)
      throw Error("Gateway chưa sẵn sàng để đọc hạn mức.")
    accounts = updated
    if (!disposed) paint()
  }
  const reload = async (loadQuota = false, showQuotaErrors = false) => {
    if (disposed || refreshing) return
    // A user-initiated Refresh All starts the text sweep at click time,
    // not after the account-list request finishes.
    if (loadQuota) {
      for (const account of accounts.accounts) pendingQuotas.add(account.id)
    }
    refreshing = true; paint()
    try {
      const next = await request<Accounts>("accounts")
      if (disposed) return
      accounts = next; known = true; accountsStale = false
      for (const error of next.errors || []) report(error, "list_accounts")
      const ids = new Set(next.accounts.map(account => account.id))
      for (const id of quotas.keys()) if (!ids.has(id)) quotas.delete(id)
      for (const id of quotaErrors.keys()) if (!ids.has(id)) quotaErrors.delete(id)
      for (const id of pendingQuotas) if (!ids.has(id)) pendingQuotas.delete(id)
      if (openMenu !== "header" && openMenu && !ids.has(openMenu)) openMenu = null
      if (editingId && !ids.has(editingId)) editingId = null
      if (pendingRemoval && !ids.has(pendingRemoval)) pendingRemoval = null
      if (!loadQuota) return
      for (const account of next.accounts) pendingQuotas.add(account.id)
      paint()
      if (!next.accounts.length) return
      try {
        await ensureUsageGateway()
      } catch (cause) {
        const error = normalize_error(cause, { source: "codex_gateway.ui", operation: "prepare_usage" })
        if (!disposed) {
          for (const account of next.accounts) quotaErrors.set(account.id, error)
          if (showQuotaErrors) report(error, "prepare_usage")
        }
        return
      }
      // Intentionally sequential: show each card as soon as its own quota is read.
      for (const account of next.accounts) {
        if (disposed) break
        await readQuota(account.id, account.label, showQuotaErrors)
      }
    } catch (cause) {
      if (!disposed) { accountsStale = true; onIndicator?.(null); report(cause, "list_accounts") }
    } finally {
      pendingQuotas.clear()
      refreshing = false
      if (!disposed) paint()
    }
  }
  const refreshAccountQuota = async (accountId: string, showErrors = true) => {
    if (busy || refreshing || disposed || !!oauthUrl) return
    const account = accounts.accounts.find(item => item.id === accountId)
    if (!account) return
    // Keep the previous percentage visible but animate it immediately from
    // the user's click, including while preparing a stopped gateway.
    pendingQuotas.add(account.id); paint()
    try {
      if (!accounts.running || !accounts.verified) {
        try { await ensureUsageGateway() }
        catch (cause) {
          const error = showErrors ? report(cause, "prepare_usage", account.label)
            : normalize_error(cause, {source: "codex_gateway.ui", operation: "prepare_usage"})
          quotaErrors.set(account.id, error); paint()
          return
        }
      }
      await readQuota(account.id, account.label, showErrors)
    } finally {
      pendingQuotas.delete(account.id)
      if (!disposed) paint()
    }
  }
  const openResets = async (accountId: string) => {
    if (busy || refreshing || disposed || oauthUrl) return
    const requestRevision = ++resetRequestRevision
    busy = true; resetPanel = null; pendingRemoval = null; openMenu = null; notice = "Đang đọc lượt đặt lại hạn mức…"; paint()
    try {
      await ensureUsageGateway()
      const details = await request<ResetDetails>("resets?accountId=" + encodeURIComponent(accountId))
      if (!disposed && requestRevision === resetRequestRevision) {
        resetPanel = { accountId, details, selected: null, attempted: false }
        notice = ""
      }
    } catch (cause) {
      if (!disposed && requestRevision === resetRequestRevision) {
        notice = ""; report(cause, "read_banked_resets")
      }
    }
    finally { busy = false; if (!disposed) paint() }
  }
  const consumeReset = async () => {
    const panel = resetPanel
    if (!panel || !panel.selected || panel.attempted || busy || disposed) return
    panel.attempted = true; busy = true; notice = "Đang dùng lượt đặt lại hạn mức…"; paint()
    try {
      const result = await request<{ code: string }>("consume_reset?accountId=" + encodeURIComponent(panel.accountId), {
        method: "POST", headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body: JSON.stringify({ requestId: panel.details.requestId, creditId: panel.selected }),
      })
      if (disposed) return
      const messages: Record<string, string> = { reset: "Đã dùng một lượt đặt lại hạn mức.",
        already_redeemed: "Lượt đặt lại này đã được xử lý trước đó.",
        nothing_to_reset: "Không có hạn mức nào đủ điều kiện đặt lại.", no_credit: "Không còn lượt đặt lại khả dụng." }
      if (!messages[result.code]) throw Error("Kết quả đặt lại hạn mức không hợp lệ.")
      notice = messages[result.code]!
      resetPanel = null
      await readQuota(panel.accountId, accounts.accounts.find(item => item.id === panel.accountId)?.label || "Codex")
    } catch (cause) {
      if (!disposed) {
        notice = "Chưa xác nhận được kết quả. Không tự thử lại; hãy đóng bảng và kiểm tra lại hạn mức/lượt còn lại."
        report(cause, "consume_banked_reset")
      }
    } finally { busy = false; if (!disposed) paint() }
  }
  const addAccount = async () => {
    if (busy || disposed) return
    busy = true; notice = "Đang tạo liên kết OAuth cho tài khoản mới…"
    oauthUrl = null; oauthLaunch = null; paint()
    try {
      const result = await action()
      if (disposed) return
      const url = new URL(result.authorize_url)
      if (url.protocol !== "https:" || url.hostname !== "auth.openai.com" ||
        url.pathname !== "/oauth/authorize" || url.username || url.password ||
        !url.searchParams.get("state") || !url.searchParams.get("code_challenge"))
        throw Error("Backend trả URL OAuth không hợp lệ")
      oauthUrl = url.href
      if (document.body?.hasAttribute("data-hh-direct")) {
        notice = "Liên kết OAuth đã sẵn sàng. Nhấn Mở trình duyệt để đăng nhập."
        return
      }
      try {
        if (!window.hostViewRegistry?.openExternalUrl) throw Error("External browser port is unavailable; copy the authorization URL")
        await window.hostViewRegistry.openExternalUrl("codex-gateway", url.href)
        oauthLaunch = "requested"
        notice = "Đã yêu cầu hệ điều hành mở trình duyệt. Nếu cửa sổ không xuất hiện, sao chép liên kết bên dưới."
      } catch (cause) {
        oauthLaunch = "failed"
        notice = "Không mở được trình duyệt. Sao chép liên kết bên dưới vào Chrome hoặc Edge."
        report(cause, "open_oauth_browser")
      }
      // Deliberately do NOT call reload(): Add Account never requests quota.
    } catch (cause) {
      if (!disposed) { notice = ""; report(cause, "add_account") }
    } finally { busy = false; if (!disposed) paint() }
  }
  const selectAccount = async (accountId: string) => {
    if (busy || disposed) return
    busy = true; notice = "Đang chọn tài khoản…"; paint()
    try {
      await request<{ selectedAccountId: string }>("select", { method: "POST",
        headers: { "Content-Type": "text/plain;charset=UTF-8" }, body: accountId })
      if (disposed) return
      notice = "Đã chọn tài khoản Codex. Chọn model Codex trong Chat Workspace để sử dụng."
      await reload()
    } catch (cause) {
      if (!disposed) { notice = ""; report(cause, "select_account"); await reload() }
    } finally { busy = false; if (!disposed) paint() }
  }
  const clearSelection = async () => {
    if (busy || disposed) return
    busy = true; paint()
    try {
      await request("clear-selection", { method: "POST",
        headers: { "Content-Type": "text/plain;charset=UTF-8" }, body: "" })
      notice = "Đã bỏ chọn tài khoản. Thông tin đăng nhập vẫn được lưu để chọn lại."
      await reload()
    } catch (cause) { if (!disposed) { report(cause, "clear_selection"); await reload() } }
    finally { busy = false; if (!disposed) paint() }
  }
  const renameAccount = async (accountId: string) => {
    if (busy || disposed || !renameDraft.trim() || renameDraft.trim().length > 80) return
    busy = true; paint()
    try {
      await request("rename", { method: "POST", headers: { "Content-Type": "text/plain;charset=UTF-8" },
        body: JSON.stringify({ id: accountId, label: renameDraft.trim() }) })
      editingId = null; notice = "Đã đổi tên hiển thị tài khoản."
      await reload()
    } catch (cause) { if (!disposed) report(cause, "rename_account") }
    finally { busy = false; if (!disposed) paint() }
  }
  const removeAccount = async (accountId: string) => {
    if (busy || disposed || pendingRemoval !== accountId) return
    busy = true; paint()
    try {
      await request("remove", { method: "POST", headers: { "Content-Type": "text/plain;charset=UTF-8" }, body: accountId })
      pendingRemoval = null; notice = "Đã xóa thông tin đăng nhập của tài khoản khỏi plugin."
      quotas.delete(accountId); quotaErrors.delete(accountId)
      await reload()
    } catch (cause) { if (!disposed) report(cause, "remove_account") }
    finally { busy = false; if (!disposed) paint() }
  }
  const percent = (n: number) => new Intl.NumberFormat("vi-VN", {
    maximumFractionDigits: 1,
  }).format(n) + "%"
  const quotaPeriodLabel = (seconds: number) => {
    if (seconds === 604800) return "Hằng tuần"
    if (seconds % 86400 === 0) return seconds / 86400 + " ngày"
    if (seconds % 3600 === 0) return seconds / 3600 + " giờ"
    if (seconds % 60 === 0) return seconds / 60 + " phút"
    return seconds + " giây"
  }
  const quotaLine = (accountId: string, key: string, label: string, value: QuotaWindow, refreshingValue = false) => {
    const card = e("div", "cw-quota-card")
    const cap = e("div", "cw-quota-cap")
    const title = e("h4"); title.textContent = label; cap.append(title); card.append(cap)
    const id = accountId + ":" + key
    visibleQuotaValues.add(id)
    let entry = quotaValues.get(id)
    if (!entry) {
      const node = text("", "cw-quota-value")
      entry = { node, sweep: createQuotaSweep(node), refreshing: false }
      quotaValues.set(id, entry)
    }
    const labelText = percent(value.remainingPercent) + " còn lại"
    if (entry.node.textContent !== labelText) entry.node.textContent = labelText
    if (refreshingValue) entry.sweep.start()
    else if (entry.refreshing || settledQuotas.has(accountId)) entry.sweep.finish()
    entry.refreshing = refreshingValue
    card.append(entry.node)
    return card
  }
  const menu = (id: string, ariaLabel: string, items: {
    label: string; disabled?: boolean; run(): void
  }[]) => {
    const container = e("div", "cw-menu")
    const toggle = button("⋯", () => {
      openMenu = openMenu === id ? null : id; paint()
    }, "cw-menu-toggle")
    toggle.setAttribute("aria-label", ariaLabel)
    toggle.setAttribute("aria-haspopup", "menu")
    toggle.setAttribute("aria-expanded", String(openMenu === id))
    container.append(toggle)
    if (openMenu === id) {
      const popup = e("div", "cw-menu-popup")
      popup.setAttribute("role", "menu")
      for (const item of items) {
        const entry = button(item.label, () => {
          openMenu = null; paint(); item.run()
        }, "cw-menu-item")
        entry.setAttribute("role", "menuitem")
        entry.disabled = !!item.disabled
        popup.append(entry)
      }
      container.append(popup)
    }
    container.addEventListener("keydown", event => {
      if ((event as KeyboardEvent).key === "Escape") {
        openMenu = null; paint()
      }
    })
    return container
  }
  const outsideMenu = (event: Event) => {
    const target = event.target
    if (openMenu && target instanceof Element && !target.closest(".cw-menu")) {
      openMenu = null; paint()
    }
  }
  // Close after outside controls receive their own click; repainting on
  // pointerdown would detach those controls before their click handler runs.
  root.addEventListener("click", outsideMenu)
  const publishIndicator = () => {
    if (!onIndicator || !known || disposed) return;
    const active = accounts.accounts.find(account =>
      account.id === accounts.selectedAccountId && account.selected);
    if (!active) { onIndicator(null); return; }
    if (!active.hasCredentials) {
      if (refreshing || pendingQuotas.has(active.id) || readingQuotas.has(active.id)) return;
      onIndicator(null); return;
    }
    const usage = quotas.get(active.id);
    // Account identity may arrive before quota; keep the twelve dots until
    // the active account's first successful quota response has arrived.
    if (!usage) {
      onIndicator({status: 'loading', initial: Array.from(active.label.trim())[0]?.toUpperCase() || '?'});
      return;
    }
    // Some gateway responses expose only the 7-day entry in windows while
    // still reporting a valid fiveHour field. Merge rather than choosing one
    // representation, and keep at most one window per real duration.
    const actual = (usage?.windows ?? []).map(item => ({
      seconds: item.durationSeconds, remainingPercent: item.remainingPercent,
    }));
    if (usage?.fiveHour && !actual.some(item => item.seconds === 18000))
      actual.push({seconds: 18000, remainingPercent: usage.fiveHour.remainingPercent});
    if (usage?.weekly && !actual.some(item => item.seconds === 604800))
      actual.push({seconds: 604800, remainingPercent: usage.weekly.remainingPercent});
    const windows = [18000, 604800, 2592000].flatMap(seconds => {
      const item = actual.find(candidate => candidate.seconds === seconds);
      if (!item || !Number.isFinite(item.remainingPercent)) return [];
      return [{label: seconds === 18000 ? '5 giờ' : seconds === 604800 ? '7 ngày' : '30 ngày',
        remainingPercent: Math.min(100, Math.max(0, item.remainingPercent))}];
    }).slice(0, 2);
    onIndicator({status: 'connected', initial: Array.from(active.label.trim())[0]?.toUpperCase() || '?',
      quota: windows});
  };
  function paint() {
    if (disposed) return
    publishIndicator()
    visibleQuotaValues = new Set<string>()
    shell.replaceChildren()
    const header = e("header", "cw-header")
    const identity = e("div", "cw-identity")
    const hasSelection = !!accounts.selectedAccountId
    const activeAccount = hasSelection
      ? accounts.accounts.find(account => account.id === accounts.selectedAccountId) : null
    if (!known && !accountsStale) {
      const placeholder = e("span", "cw-skeleton cw-skeleton--heading")
      placeholder.setAttribute("aria-hidden", "true")
      identity.append(placeholder)
    } else {
      const heading = e("h2", "cw-brand-name")
      heading.textContent = activeAccount?.label ?? "Chưa chọn tài khoản"
      identity.append(heading)
    }
    header.append(identity, menu("header", "Tùy chọn Codex", [
      { label: busy ? "Đang thực hiện…" : "Thêm tài khoản",
        disabled: busy || refreshing, run: () => { void addAccount() } },
      { label: refreshing ? "Đang tải…" : "Làm mới",
        disabled: refreshing || busy, run: () => { void reload() } },
      { label: refreshing ? "Đang đọc hạn mức…" : "Đọc lại tất cả hạn mức",
        disabled: refreshing || busy || !!oauthUrl || !accounts.accounts.length,
        run: () => { void reload(true, true) } },
    ]))
    shell.append(header, bannerRoot)
    const main = e("main", "cw-page")
    if (oauthUrl) {
      const login = e("section", "cw-oauth-link")
      login.append(text("Liên kết đăng nhập tài khoản mới", "cw-oauth-heading"),
        text("Liên kết OAuth được cấp riêng cho lần đăng nhập này. Mở nó trong Chrome/Edge và hoàn tất đăng nhập, sau đó nhấn Làm mới.", "cw-hint"))
      const field = e("input", "cw-oauth-url")
      field.type = "text"; field.readOnly = true; field.value = oauthUrl
      field.setAttribute("aria-label", "Liên kết đăng nhập OAuth")
      login.append(field)
      const copy = button("Sao chép liên kết", () => {
        if (!oauthUrl) return
        void (async () => {
          try {
            await navigator.clipboard.writeText(oauthUrl!)
            if (!disposed) copy.textContent = "Đã sao chép"
          } catch {
            field.focus?.(); field.select?.()
            copy.textContent = "Đã chọn liên kết — nhấn Ctrl+C"
          }
        })()
      }, "cw-action cw-action--primary")
      if (document.body?.hasAttribute("data-hh-direct")) {
        const link = e("a", "cw-action cw-action--primary")
        link.href = oauthUrl; link.target = "_blank"; link.rel = "noopener noreferrer"; link.textContent = "Mở trình duyệt"
        login.append(link)
      }
      login.append(copy, button("Đóng liên kết", () => {
        oauthUrl = null; oauthLaunch = null; notice = ""; openMenu = null; paint()
      }))
      if (oauthLaunch === "failed") login.append(text("Lệnh mở trình duyệt của Windows đã thất bại; hãy sao chép URL để mở thủ công.", "cw-hint"))
      main.append(login)
    }
    if (accountsStale) main.append(text("Danh sách tài khoản chưa cập nhật; dữ liệu đang hiển thị có thể đã cũ.", "cw-hint"))
    if (known && accounts.accounts.length === 0) main.append(
      text("Chưa có tài khoản Codex. Mở menu ba chấm ở header và chọn Thêm tài khoản để đăng nhập OAuth.", "cw-hint"))
    const grid = e("div", "cw-accounts-grid")
    if (!known && !accountsStale) {
      grid.setAttribute("aria-busy", "true")
      for (let i = 0; i < 2; i++) {
        const card = e("div", "cw-account-card cw-skeleton-card")
        card.setAttribute("aria-hidden", "true")
        card.append(e("div", "cw-skeleton cw-skeleton--name"),
          e("div", "cw-skeleton cw-skeleton--plan"),
          e("div", "cw-skeleton cw-skeleton--quota"),
          e("div", "cw-skeleton cw-skeleton--quota cw-skeleton--short"))
        grid.append(card)
      }
    }
    for (const account of accounts.accounts) {
      const box = e("article", "cw-account-card")
      const row = e("div", "cw-account-header")
      const info = e("div", "cw-account-info")
      const label = e("h4"); label.textContent = account.label
      const labelRow = e("div", "cw-account-name-row")
      labelRow.append(label)
      if (account.selected) {
        const tick = e("span", "cw-account-tick")
        tick.textContent = "✓"
        tick.setAttribute("aria-label", "Tài khoản đang sử dụng")
        labelRow.append(tick)
      }
      info.append(labelRow)
      if (account.expiresAt && account.expiresAt <= Date.now())
        info.append(text("Access token đã hết hạn; extension sẽ làm mới thông tin xác thực khi cần.", "cw-hint"))
      row.append(info, menu(account.id, "Tùy chọn tài khoản", [

        { label: "Bỏ chọn", disabled: busy || refreshing || !(account.selected && hasSelection),
          run: () => { void clearSelection() } },
        { label: "Đổi tên", disabled: busy || refreshing,
          run: () => {
            editingId = account.id; renameDraft = account.label
            pendingRemoval = null; paint()
          } },

      ]))
      box.append(row)
      const usage = quotas.get(account.id)
      const refreshingValue = readingQuotas.has(account.id) || pendingQuotas.has(account.id)
      // The account card is a compact usage panel: source and actual limits only.
      // Never invent 5h/week windows or unrelated Credits/Manage usage rows.
      if (!oauthUrl && usage) {
        box.append(text(usage.plan ? "Nguồn hạn mức: Gói " + usage.plan[0]!.toUpperCase() + usage.plan.slice(1) :
          "Nguồn hạn mức: Chưa xác định", "cw-plan"))
        if (usage.limitReached) box.append(text("Hạn mức sử dụng model của tài khoản này đã hết.", "cw-hint"))
        const stats = e("div", "cw-account-quotas")
        // Newer gateways carry the real API window durations (e.g. Free: 30 days).
        // Older deployments only have the two legacy fields; retain their values.
        if (Array.isArray(usage.windows)) {
          for (const [index, window] of usage.windows.entries())
            stats.append(quotaLine(account.id, `window:${index}:${window.durationSeconds}`,
              quotaPeriodLabel(window.durationSeconds), window, refreshingValue))
        } else {
          if (usage.fiveHour) stats.append(quotaLine(account.id, "fiveHour", "5 giờ", usage.fiveHour, refreshingValue))
          if (usage.weekly) stats.append(quotaLine(account.id, "weekly", "Hằng tuần", usage.weekly, refreshingValue))
        }
        if (!stats.children.length) stats.append(text("API chưa cung cấp chu kỳ quota cho tài khoản này.", "cw-hint"))
        const resets = e("div", "cw-quota-card cw-reset-summary")
        const resetTitle = e("h4"); resetTitle.textContent = "Lượt đặt lại"
        const count = usage.resetAvailableCount
        const resetValue = text(typeof count === "number" && Number.isSafeInteger(count) && count >= 0
          ? count + " lượt còn lại" : "Chưa xác định", "cw-reset-value")
        resets.append(resetTitle, resetValue)
        stats.append(resets)
        box.append(stats)
      } else if (!oauthUrl && pendingQuotas.has(account.id)) {
        const placeholder = e("div", "cw-quota-skeleton")
        placeholder.setAttribute("aria-label", "Đang đọc quota")
        placeholder.append(e("div", "cw-skeleton cw-skeleton--plan"),
          e("div", "cw-skeleton cw-skeleton--quota"))
        box.append(placeholder)
      } else if (!oauthUrl) box.append(text(quotaErrors.has(account.id) ?
        "Không đọc được hạn mức" : "Chưa đọc hạn mức", "cw-hint cw-quota-placeholder"))
      if (!oauthUrl && quotaErrors.has(account.id)) box.append(
        text("Không đọc được quota tài khoản này; dữ liệu lần trước (nếu có) có thể đã cũ: " + quotaErrors.get(account.id)?.message, "cw-hint"))
      const quotaActions = e("div", "cw-quota-actions")
      const refreshLabel = refreshingValue ? "Đang đọc quota…" : "Đọc lại quota"
      const refreshQuota = button("", () => { void refreshAccountQuota(account.id) }, "cw-quota-refresh")
      refreshQuota.title = refreshLabel
      refreshQuota.setAttribute("aria-label", refreshLabel)
      refreshQuota.setAttribute("aria-busy", String(refreshingValue))
      refreshQuota.disabled = busy || refreshing || refreshingValue || !!oauthUrl
      refreshQuota.append(icon("quotaRefresh", 18))
      const connect = button("", () => { void selectAccount(account.id) }, "cw-quota-refresh cw-account-connect")
      connect.title = "Chọn tài khoản"
      connect.setAttribute("aria-label", "Chọn tài khoản")
      connect.disabled = busy || refreshing || !account.hasCredentials ||
        (account.selected && hasSelection && accounts.authorizationSynced !== false)
      connect.append(icon("logIn", 18))
      const removeIcon = button("", () => {
        pendingRemoval = account.id; resetPanel = null; openMenu = null; editingId = null; paint()
      }, "cw-quota-refresh cw-account-delete")
      removeIcon.title = "Xóa"
      removeIcon.setAttribute("aria-label", "Xóa")
      removeIcon.disabled = busy || refreshing
      removeIcon.append(icon("trash2", 18))
      const resetIcon = button("", () => { void openResets(account.id) }, "cw-quota-refresh cw-account-reset")
      resetIcon.title = "Lượt đặt lại hạn mức"
      resetIcon.setAttribute("aria-label", "Lượt đặt lại hạn mức")
      resetIcon.disabled = busy || refreshing || refreshingValue || !!oauthUrl
      resetIcon.append(icon("bankReset", 18))
      quotaActions.append(connect, refreshQuota, resetIcon, removeIcon)
      if (editingId === account.id) {
        const controls = e("div", "cw-account-controls")
        if (editingId === account.id) {
          const field = e("input", "cw-account-name")
          field.type = "text"; field.maxLength = 80; field.value = renameDraft
          field.setAttribute("aria-label", "Tên hiển thị tài khoản")
          field.addEventListener("input", () => { renameDraft = field.value })
          const save = button("Lưu tên", () => { void renameAccount(account.id) })
          save.disabled = busy || refreshing
          controls.append(field, save, button("Hủy đổi tên", () => {
            editingId = null; paint()
          }))
        }
        box.append(controls)
      }
      box.append(quotaActions)
      grid.append(box)
    }
    main.append(grid)
    if (notice) {
      const message = text(notice, "cw-feedback")
      message.setAttribute("role", "status"); main.append(message)
    }
    shell.append(main)
    const dialogAccount = accounts.accounts.find(account => account.id === (pendingRemoval || resetPanel?.accountId))
    if (dialogAccount) {
      // Keep confirmations inside this extension surface. A native modal dialog
      // enters Chromium's document-wide top layer, even under a hidden tab.
      const overlay = e("div", "cw-confirm-overlay")
      const dialog = e("dialog", "cw-confirm-dialog")
      dialog.setAttribute("aria-modal", "false")
      dialog.setAttribute("role", "dialog")
      const title = e("h3"); title.id = "cw-confirm-title"
      title.textContent = pendingRemoval ? "Xóa tài khoản?" : "Dùng lượt đặt lại hạn mức?"
      dialog.setAttribute("aria-labelledby", title.id)
      const description = text("Tài khoản: " + dialogAccount.label, "cw-dialog-account")
      description.id = "cw-confirm-description"
      dialog.setAttribute("aria-describedby", description.id)
      dialog.append(title, description)
      const close = () => {
        if (busy) return
        pendingRemoval = null; resetPanel = null; paint()
      }
      dialog.addEventListener("cancel", event => { event.preventDefault(); close() })
      dialog.addEventListener("keydown", event => {
        if (event.key !== "Escape") return
        event.preventDefault(); event.stopPropagation(); close()
      })
      let safeFocus: HTMLButtonElement | undefined
      if (pendingRemoval) {
        dialog.append(text("Xóa phiên đăng nhập đã lưu của tài khoản này? Thao tác không thể hoàn tác.", "cw-hint"))
        const actions = e("div", "cw-dialog-actions")
        const cancel = button("Hủy xóa", close)
        cancel.disabled = busy; safeFocus = cancel
        const remove = button("Xác nhận xóa", () => { void removeAccount(dialogAccount.id) }, "cw-action cw-action--danger")
        remove.disabled = busy || refreshing
        actions.append(cancel, remove); dialog.append(actions)
      } else if (resetPanel) {
        const panel = resetPanel
        const controls = e("div", "cw-account-controls cw-reset-controls")
        controls.append(text("Lượt đặt lại hạn mức còn lại: " + panel.details.availableCount, "cw-hint"))
        controls.append(text("Chọn một lượt để đặt lại các chu kỳ đủ điều kiện trên Codex server. Thao tác sẽ tiêu hao lượt và không thể hoàn tác.", "cw-hint"))
        for (const credit of panel.details.credits) {
          const choice = button(credit.title + " — Hết hạn: " + (credit.expiresAt ? new Date(credit.expiresAt).toLocaleString("vi-VN") : "Chưa xác định"), () => {
            panel.selected = credit.id; paint()
          })
          choice.setAttribute("aria-pressed", String(panel.selected === credit.id))
          choice.disabled = busy || panel.attempted || panel.details.availableCount === 0
          controls.append(choice)
        }
        if (!panel.details.credits.length) controls.append(text("Không có lượt đặt lại khả dụng.", "cw-hint"))
        const actions = e("div", "cw-dialog-actions")
        const cancel = button("Đóng lượt đặt lại", close)
        cancel.disabled = busy; safeFocus = cancel
        const confirm = button("Xác nhận dùng một lượt", () => { void consumeReset() }, "cw-action cw-action--primary")
        confirm.disabled = busy || !panel.selected || panel.attempted || panel.details.availableCount === 0
        actions.append(cancel, confirm)
        dialog.append(controls, actions)
        if (panel.attempted && !busy) dialog.append(text("Chưa xác nhận được kết quả. Hãy đóng bảng và kiểm tra lại hạn mức trước khi tiếp tục.", "cw-hint"))
      }
      overlay.append(dialog)
      shell.append(overlay)
      dialog.show()
      safeFocus?.focus?.()
    }
    settledQuotas.clear()
    for (const [id, value] of quotaValues) if (!visibleQuotaValues.has(id)) {
      value.sweep.dispose()
      quotaValues.delete(id)
    }
  }
  paint()
  void reload(true, false)
  // Refresh usage display only; no model inference or token-refresh polling.
  const quotaPoll = setInterval(() => {
    if (disposed || refreshing || busy || !!oauthUrl) return
    const active = accounts.accounts.find(account =>
      account.id === accounts.selectedAccountId && account.selected && account.hasCredentials)
    if (!active || readingQuotas.has(active.id) || pendingQuotas.has(active.id)) return
    void refreshAccountQuota(active.id, false)
  }, 60_000)
  return {
    dismissTransient() {
      ++resetRequestRevision
      const loadingResets = notice === "Đang đọc lượt đặt lại hạn mức…"
      if (!openMenu && !pendingRemoval && !resetPanel && !loadingResets) return
      openMenu = null; pendingRemoval = null; resetPanel = null
      if (loadingResets) notice = ""
      if (!disposed) paint()
    },
    dispose() {
      clearInterval(quotaPoll)
      disposed = true; abort.abort(); banner.dispose()
      for (const value of quotaValues.values()) value.sweep.dispose()
      quotaValues.clear(); settledQuotas.clear()
      root.removeEventListener("click", outsideMenu)
      root.replaceChildren()
    },
  }
}
