type Result = { value: unknown; error: null } | { value: null; error: { message: string } }
type Status = { hasKey: boolean; authenticated: boolean; authKnown: boolean;
  running: boolean; verified: boolean; ownedByPanel: boolean; reason?: string;
  expiresAt?: number | null }
type QuotaWindow = { usedPercent: number; remainingPercent: number; resetsAt: number | null }
type Usage = { fetchedAt: number; plan: string | null; limitReached: boolean;
  fiveHour: QuotaWindow | null; weekly: QuotaWindow | null }
type Action = "status" | "ensure_key" | "start" | "login" | "stop" | "test"
declare global {
  interface Window {
    hostViewRegistry: { register(entry: { extensionId: string; viewIds: string[];
      mount(context: { runtimeId: string; assetBase: string }): () => void }): void }
    desktopNative: {
      extensionSetup(request: { extensionId: string; method: Action }): Promise<Result>
      copyText(value: string): Promise<Result>
    }
  }
}
const pages = [
  ["Cài đặt", "Thêm Codex Extension", "Codex là extension cung cấp model trực tiếp cho Chat Workspace, không phải một model riêng biệt."],
  ["Credential", "Chuẩn bị khóa gateway", "Khóa cục bộ chỉ dùng giữa Harness và Codex Gateway. Đây không phải OpenAI API key và không phải token OAuth."],
  ["Backend", "Khởi chạy Codex Gateway", "Sử dụng cổng localhost 20128. Nếu gateway đang chạy thì giữ nguyên tiến trình."],
  ["OpenAI", "Đăng nhập với OpenAI", "Codex dùng OAuth qua trình duyệt; không cần dán API key hoặc mật khẩu vào Homegrowh."],
  ["Sẵn sàng", "Xác minh và sử dụng", "Chỉ chọn model trong Chat Workspace khi gateway và phiên OAuth đã sẵn sàng."],
] as const
const e = <T extends keyof HTMLElementTagNameMap>(tag: T, cls?: string) => {
  const element = document.createElement(tag)
  if (cls) element.className = cls
  return element
}
function button(label: string, onClick: () => void, cls = "cw-action") {
  const node = e("button", cls); node.type = "button"
  node.textContent = label; node.addEventListener("click", onClick)
  return node
}
function text(message: string, cls?: string) { const node = e("p", cls); node.textContent = message; return node }

function createGuide(root: HTMLElement, assetBase: string) {
  const shell = e("section", "cw-guide")
  root.append(shell)
  let page = 0, renderedPage = -1, pending = false, checking = false, status: Status | null = null
  let notice = "", failed = false, disposed = false
  let activeTab: "setup" | "usage" = "setup", usage: Usage | null = null
  let usageLoading = false, usageError = ""
  const usageAbort = new AbortController()
  const refreshUsage = async () => {
    if (disposed || usageLoading) return
    usageLoading = true; usageError = ""; paint()
    try {
      const response = await fetch(new URL("usage", assetBase), {
        signal: usageAbort.signal, cache: "no-store", credentials: "omit",
      })
      if (!response.ok) throw Error(`Không tải được Usage (HTTP ${response.status}).`)
      const reply = await response.json() as { value: Usage; error: { message: string } | null }
      if (reply.error) throw Error(reply.error.message)
      if (!disposed) usage = reply.value
    } catch (cause) {
      if (!disposed) usageError = cause instanceof Error ? cause.message : "Không tải được quota Codex."
    } finally { usageLoading = false; if (!disposed) paint() }
  }
  const invoke = async (method: Action) => {
    const reply = await window.desktopNative.extensionSetup({ extensionId: "codex-gateway", method })
    if (reply.error) throw Error(reply.error.message)
    return reply.value
  }
  const refresh = async () => {
    if (pending || checking || disposed) return
    checking = true
    try { status = await invoke("status") as Status }
    catch (cause) { failed = true; notice = cause instanceof Error ? cause.message : "Không đọc được trạng thái." }
    finally { checking = false; if (!disposed) patchStatus() }
  }
  const perform = async (action: Exclude<Action, "status">) => {
    if (pending || disposed) return
    pending = true; notice = ""; failed = false; paint()
    try {
      const result = await invoke(action) as Record<string, unknown>
      notice = action === "ensure_key"
        ? result.created ? "Đã tạo khóa gateway an toàn." : "Đã có khóa gateway; không tạo hoặc ghi đè."
        : action === "start"
          ? result.started ? "Gateway đã khởi chạy." : "Gateway đang chạy; giữ nguyên phiên hiện tại."
          : action === "login" ? "Đã mở trang OpenAI. Hoàn tất đăng nhập trong trình duyệt."
          : action === "test" ? String(result.message ?? "Chưa nhận được kết quả xác minh.")
          : result.stopped ? "Đã dừng gateway do panel này khởi chạy." : "Gateway bên ngoài không bị dừng."
      if (action === "test") failed = result.ok !== true
      status = await invoke("status") as Status
    } catch (cause) {
      failed = true; notice = cause instanceof Error ? cause.message : "Không hoàn thành thao tác."
    } finally { pending = false; if (!disposed) paint() }
  }
  const step = (n: string, heading: string, description: string) => {
    const box = e("div", "cw-instruction")
    const marker = e("span", "cw-instruction-number"); marker.textContent = n
    const body = e("div"), title = e("strong"); title.textContent = heading
    body.append(title, text(description)); box.append(marker, body); return box
  }
  const command = (label: string, value: string) => {
    const box = e("div", "cw-copy")
    const title = e("small"); title.textContent = label
    const code = e("code"); code.textContent = value
    const copy = button("Sao chép", () => {
      void window.desktopNative.copyText(value).then(reply => {
        if (reply.error) throw Error(reply.error.message)
        if (copy.isConnected) copy.textContent = "Đã sao chép ✓"
      }).catch(cause => { notice = String(cause); failed = true; paint() })
    }, "cw-copy-button")
    box.append(title, code, copy); return box
  }
  const state = (ok: boolean, value: string, verified = true, kind?: string) => {
    const container = e("div", "cw-status" + (ok && verified ? " cw-status--ok" : ""))
    if (kind) container.dataset.stateKind = kind
    container.append(e("span", "cw-status-dot"), text(value)); return container
  }
  const patchStatus = () => {
    if (disposed) return
    const section = shell.querySelector<HTMLElement>(".cw-page")
    const atBottom = section && section.scrollHeight - section.clientHeight - section.scrollTop <= 2
    const setState = (kind: string, ok: boolean, message: string, verified = true) => {
      const row = shell.querySelector<HTMLElement>(`[data-state-kind="${kind}"]`)
      if (!row) return
      row.classList.toggle("cw-status--ok", ok && verified)
      const content = row.querySelector("p")
      if (content) content.textContent = message
    }
    const headerState = shell.querySelector<HTMLElement>(".cw-header-state")
    if (headerState) {
      const ready = status?.running === true && status?.verified === true && status?.authenticated === true
      headerState.dataset.state = ready ? "ready" : status ? "pending" : "unknown"
      headerState.textContent = ready ? "Sẵn sàng cục bộ" : status ? "Cần thiết lập" : "Chưa kiểm tra"
    }
    setState("key", status?.hasKey === true, status?.hasKey
      ? "Đã có khóa Codex Gateway trong máy." : "Chưa tạo khóa Codex Gateway.")
    setState("gateway", status?.running === true, status?.running
      ? status.verified ? "Codex Gateway đang chạy và đã xác thực."
        : "Cổng gateway có phản hồi, chưa xác minh được danh tính."
      : "Gateway chưa chạy trên 127.0.0.1:20128.", status?.verified === true)
    setState("oauth", status?.authenticated === true, status?.authenticated
      ? "Đã lưu phiên Codex OAuth." : status?.authKnown === false
        ? "Không đọc được phiên OAuth cũ; không tự xóa dữ liệu."
        : "Chưa xác minh Codex OAuth trên máy.")
    const keyAction = shell.querySelector<HTMLButtonElement>(".cw-create-key")
    if (keyAction) {
      keyAction.disabled = pending || status?.hasKey === true
      keyAction.textContent = status?.hasKey ? "Giữ khóa đang có" : "Tạo khóa gateway"
    }
    const startAction = shell.querySelector<HTMLButtonElement>(".cw-start-gateway")
    if (startAction) startAction.disabled = pending || status?.running === true || !status?.hasKey
    const loginAction = shell.querySelector<HTMLButtonElement>(".cw-login-gateway")
    if (loginAction) loginAction.disabled = pending || !status?.ownedByPanel
    const ready = status?.running === true && status?.verified === true && status?.authenticated === true
    const indicator = shell.querySelector<HTMLElement>(".cw-connection")
    if (indicator) {
      indicator.classList.toggle("is-connected", ready)
      const label = indicator.querySelector("strong")
      if (label) label.textContent = ready
        ? "Gateway đã xác minh cục bộ · cần kiểm tra Responses thực tế"
        : "Codex Gateway chưa xác minh đủ điều kiện"
    }
    const test = shell.querySelector<HTMLButtonElement>(".cw-test-gateway")
    if (test) test.disabled = pending || !ready
    if (notice && failed) {
      if (section && !section.querySelector(".cw-feedback"))
        section.append(text(notice, "cw-feedback cw-feedback--error"))
    }
    if (atBottom && section) section.scrollTop = section.scrollHeight - section.clientHeight
  }
  function paint() {
    if (disposed) return
    const old = shell.querySelector<HTMLElement>(".cw-page")
    const scrollTop = old?.scrollTop ?? 0
    const atEnd = old ? old.scrollHeight - old.clientHeight - scrollTop <= 2 : false
    const same = page === renderedPage
    shell.replaceChildren()
    const header = e("header", "cw-header")
    const brand = e("span", "cw-brand-mark")
    brand.textContent = "C"; brand.setAttribute("aria-hidden", "true")
    const identity = e("div", "cw-identity")
    identity.append(text("MODEL PROVIDER", "cw-overline"))
    const name = e("h2", "cw-brand-name"); name.textContent = "Codex Gateway"
    identity.append(name)
    const ready = status?.running === true && status?.verified === true && status?.authenticated === true
    const headerState = e("span", "cw-header-state")
    headerState.dataset.state = ready ? "ready" : status ? "pending" : "unknown"
    headerState.textContent = ready ? "Sẵn sàng cục bộ" : status ? "Cần thiết lập" : "Chưa kiểm tra"
    header.append(brand, identity, headerState)
    const tabs = e("nav", "cw-tabs")
    tabs.setAttribute("role", "tablist")
    tabs.setAttribute("aria-label", "Quản lý Codex Gateway")
    for (const [id, label] of [["setup", "Cài đặt"], ["usage", "Usage"]] as const) {
      const tab = button(label, () => {
        activeTab = id; paint()
        if (id === "usage" && !usage) void refreshUsage()
      }, "cw-tab" + (activeTab === id ? " is-active" : ""))
      tab.setAttribute("role", "tab")
      tab.setAttribute("aria-selected", String(activeTab === id))
      tab.setAttribute("aria-pressed", String(activeTab === id))
      tab.setAttribute("tabindex", activeTab === id ? "0" : "-1")
      // Arrow-key navigation keeps the two tabs usable without a pointer.
      tab.addEventListener("keydown", event => {
        if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return
        event.preventDefault()
        const other = id === "setup" ? "usage" : "setup"
        activeTab = other; paint()
        const target = shell.querySelector<HTMLButtonElement>(".cw-tab.is-active")
        target?.focus()
        if (other === "usage" && !usage) void refreshUsage()
      })
      tabs.append(tab)
    }
    shell.append(header, tabs)
    if (activeTab === "usage") {
      const section = e("main", "cw-page cw-usage")
      section.setAttribute("role", "tabpanel")
      section.setAttribute("aria-busy", String(usageLoading))
      const kicker = text("GIỚI HẠN SỬ DỤNG", "cw-section-eyebrow")
      const title = e("h3"); title.textContent = "Codex Usage"
      const lead = text("Hạn mức của tài khoản Codex OAuth đang lưu trên máy. Chỉ đọc quota, không gửi prompt.", "cw-page-lead")
      const reload = button(usageLoading ? "Đang tải…" : "Tải lại quota", () => { void refreshUsage() }, "cw-action cw-action--primary cw-refresh")
      reload.disabled = usageLoading
      const top = e("div", "cw-usage-heading")
      const introduction = e("div", "cw-usage-intro"); introduction.append(kicker, title)
      top.append(introduction, reload)
      section.append(top, lead)
      if (usage) {
        const meta = e("div", "cw-usage-meta")
        meta.append(text(`Gói ${usage.plan ?? "không rõ"}`, "cw-plan"), text(`Cập nhật ${new Date(usage.fetchedAt).toLocaleString("vi-VN")}`, "cw-updated"))
        section.append(meta)
        if (usage.limitReached) section.append(text("Tài khoản đã chạm hạn mức Codex.", "cw-feedback cw-feedback--error"))
      }
      const quotaList = e("div", "cw-quota-list")
      for (const [label, quota, cycle] of [["5 giờ", usage?.fiveHour, "CỬA SỔ NGẮN"], ["Hằng tuần", usage?.weekly, "CỬA SỔ DÀI"]] as const) {
        const card = e("article", "cw-quota-card")
        const cap = e("div", "cw-quota-cap")
        const heading = e("h4"); heading.textContent = label
        cap.append(heading, text(cycle, "cw-quota-cycle")); card.append(cap)
        if (quota) {
          const percent = (value: number) => `${new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 1 }).format(value)}%`
          const stats = e("div", "cw-quota-stats")
          const remainingValue = e("div", "cw-quota-remaining")
          remainingValue.append(text(`${percent(quota.remainingPercent)} còn lại`, "cw-quota-value"))
          stats.append(remainingValue, text(`${percent(quota.usedPercent)} đã dùng`, "cw-quota-used"))
          card.append(stats)
          const meter = e("progress"); meter.max = 100; meter.value = quota.usedPercent
          meter.setAttribute("aria-label", `${label}: ${percent(quota.usedPercent)} đã dùng`)
          card.append(meter)
          const remaining = quota.resetsAt === null ? null : Math.max(0, Math.ceil((quota.resetsAt - Date.now()) / 60000))
          card.append(text(quota.resetsAt === null ? "Chưa có thời điểm reset." :
            `Reset: ${new Date(quota.resetsAt).toLocaleString("vi-VN")} · ${remaining === 0 ? "đã đến hạn; tải lại để cập nhật" : `còn khoảng ${Math.floor(remaining! / 60)} giờ ${remaining! % 60} phút`}`, "cw-quota-reset"))
        } else {
          const empty = e("div", "cw-quota-empty")
          empty.append(text("—", "cw-quota-empty-mark"),
            text(usageLoading ? "Đang đọc quota…" : "Chưa có dữ liệu hạn mức này.", "cw-quota-empty-text"))
          card.append(empty)
        }
        quotaList.append(card)
      }
      section.append(quotaList)
      if (usageError) {
        const error = text(usageError, "cw-feedback cw-feedback--error"); error.setAttribute("role", "alert"); section.append(error)
        if (usage) section.append(text("Đang hiển thị dữ liệu cũ từ lần tải thành công gần nhất.", "cw-hint"))
      }
      section.append(text("Nếu tài khoản hoặc gói không cung cấp hạn mức 5 giờ / tuần, mục tương ứng sẽ không có dữ liệu. Quota do OpenAI cung cấp và có thể thay đổi.", "cw-hint"))
      shell.append(section)
      return
    }
    const progress = e("div", "cw-progress")
    pages.forEach(([name], i) => {
      const item = button(String(i + 1).padStart(2, "0"), () => {
        page = i; notice = ""; paint()
        if (i >= 1 && !status && !checking && !pending) void refresh()
      }, "cw-progress-step" + (i === page ? " is-active" : i < page ? " is-past" : ""))
      item.title = name; item.setAttribute("aria-label", `Bước ${i + 1}: ${name}`)
      if (page === i) item.setAttribute("aria-current", "step")
      progress.append(item)
    })
    const section = e("main", "cw-page")
    section.setAttribute("role", "tabpanel")
    const [, title, intro] = pages[page]!
    const h3 = e("h3"); h3.textContent = title
    const eyebrow = text(`THIẾT LẬP · BƯỚC ${String(page + 1).padStart(2, "0")} / 05`, "cw-section-eyebrow")
    section.append(eyebrow, h3, text(intro, "cw-page-lead"))
    if (page === 0) {
      section.append(step("01", "Mở Extensions", "Nhấn biểu tượng Extensions ở thanh bên phải của Homegrowh Harness."))
      section.append(step("02", "Cài OpenAI Codex", "Chọn extension OpenAI Codex rồi nhấn Cài đặt. Extension đăng ký 7 model vào RAM qua Host; không thêm model vào settings.toml."))
      section.append(step("03", "Mở panel hướng dẫn", "Nhấn biểu tượng Codex ở thanh Extensions để hoàn tất cấu hình gateway và OAuth."))
    }
    if (page === 1) {
      section.append(step("01", "Tạo khóa gateway cục bộ", "Bấm nút bên dưới. Homegrowh tạo khóa ngẫu nhiên, lưu bằng DPAPI và đồng bộ credential codex-gateway/local. Khóa đã có sẽ được giữ nguyên."))
      section.append(state(status?.hasKey === true,
        status?.hasKey ? "Đã có khóa Codex Gateway trong máy." : "Chưa tạo khóa Codex Gateway.",
        true, "key"))
      const create = button(pending ? "Đang chuẩn bị…" : status?.hasKey ? "Giữ khóa đang có" : "Tạo khóa gateway",
        () => { void perform("ensure_key") }, "cw-action cw-action--primary cw-create-key")
      create.disabled = pending || status?.hasKey === true
      section.append(create)
      section.append(step("02", "Không dùng API key OpenAI", "Codex Gateway đăng nhập bằng OAuth trong bước 4. Không nhập API key vào form hoặc file TOML."))
      section.append(command("Tùy chọn: tạo khóa trong Terminal",
        "node plugins/codex_gateway/src/setup-local-key.mjs --ensure"))
    }
    if (page === 2) {
      section.append(step("01", "Khởi chạy backend", "Chọn Bắt đầu. Nếu cổng 20128 có gateway đang chạy, Homegrowh sẽ giữ nguyên tiến trình, không mở bản thứ hai."))
      section.append(state(status?.running === true, status?.running
        ? status.verified ? "Codex Gateway đang chạy và đã xác thực." : "Cổng gateway có phản hồi, chưa xác minh được danh tính."
        : "Gateway chưa chạy trên 127.0.0.1:20128.", status?.verified === true, "gateway"))
      const start = button(pending ? "Đang kiểm tra…" : "Bắt đầu Gateway", () => { void perform("start") },
        "cw-action cw-action--primary cw-start-gateway")
      start.disabled = pending || status?.running === true || !status?.hasKey
      section.append(start)
      section.append(command("Hoặc chạy bằng Terminal", "node plugins/codex_gateway/src/cli.mjs"))
      if (status?.ownedByPanel) {
        section.append(button("Dừng Gateway do panel khởi chạy", () => { void perform("stop") },
          "cw-action cw-action--danger"))
      } else if (status?.running) {
        section.append(text("Gateway hiện do tiến trình khác quản lý. Panel không tự dừng hoặc khởi động lại.", "cw-hint"))
      }
    }
    if (page === 3) {
      section.append(step("01", "Đăng nhập tài khoản OpenAI", "Bấm Đăng nhập Codex. Trình duyệt sẽ mở trang xác thực OpenAI và quay về callback localhost sau khi hoàn tất."))
      const auth = status?.authenticated === true
      section.append(state(auth, auth ? "Đã lưu phiên Codex OAuth." :
        status?.authKnown === false ? "Không đọc được phiên OAuth cũ; không tự xóa dữ liệu." :
        "Chưa có phiên Codex OAuth trên máy.", true, "oauth"))
      const login = button("Đăng nhập Codex qua OpenAI ↗", () => { void perform("login") },
        "cw-action cw-action--primary cw-login-gateway")
      login.disabled = pending || !status?.ownedByPanel
      section.append(login)
      if (status?.running && !status.ownedByPanel) section.append(text(
        "Gateway do Terminal hoặc ứng dụng khác khởi chạy. Không chiếm quyền phiên OAuth đang dùng; nếu cần đăng nhập lại, hãy thực hiện trên chính tiến trình đã mở gateway.", "cw-hint"))
      section.append(step("02", "Kiểm tra lại", "Sau khi duyệt OAuth thành công, nhấn Kiểm tra lại để xác nhận trạng thái. Không coi model trong menu là bằng chứng đã đăng nhập."))
    }
    if (page === 4) {
      const ready = status?.running === true && status?.verified === true && status?.authenticated === true
      const indicator = e("div", "cw-connection" + (ready ? " is-connected" : ""))
      indicator.append(e("span", "cw-status-dot"))
      const stateText = e("strong")
      stateText.textContent = ready
        ? "Gateway đã xác minh cục bộ · cần kiểm tra Responses thực tế"
        : "Codex Gateway chưa xác minh đủ điều kiện"
      indicator.append(stateText); section.append(indicator)
      section.append(state(status?.running === true,
        status?.running ? "Gateway có phản hồi trên localhost:20128." : "Gateway chưa chạy.",
        status?.verified === true, "gateway"))
      section.append(state(status?.authenticated === true,
        status?.authenticated ? "Đã lưu Codex OAuth." : "Chưa xác minh Codex OAuth.",
        true, "oauth"))
      section.append(step("01", "Chọn model Codex", "Mở menu model của Chat Workspace và chọn một trong 7 model Codex do extension cung cấp."))
      section.append(step("02", "Gửi thử một yêu cầu", "Gửi một câu hỏi ngắn để kiểm tra Responses thực tế. Việc model được liệt kê không đảm bảo tài khoản có quyền sử dụng model đó."))
      section.append(text("Chỉ khi bạn nhấn Chạy thử, panel mới gửi một câu hỏi ngắn bằng model Codex GPT-5.6 Sol; có thể tiêu thụ lượt sử dụng tài khoản.", "cw-hint"))
      const test = button(pending ? "Đang chờ kết quả…" : "Chạy thử Codex Responses",
        () => { void perform("test") }, "cw-action cw-action--primary cw-test-gateway")
      test.disabled = pending || !ready
      section.append(test)
    }
    if (notice) section.append(text(notice, failed ? "cw-feedback cw-feedback--error" : "cw-feedback"))
    const footer = e("footer", "cw-footer")
    const nav = e("div", "cw-navigation")
    const back = button("Quay lại", () => {
      if (page > 0) {
        page--; notice = ""; paint()
        if (page >= 1 && !status && !checking && !pending) void refresh()
      }
    })
    back.disabled = page === 0
    const next = button("Tiếp tục →", () => {
      if (page < 4) {
        page++; notice = ""; paint()
        if (page >= 1 && !status && !checking && !pending) void refresh()
      }
    },
      "cw-action cw-action--primary")
    next.disabled = page === 4
    nav.append(back, next)
    footer.append(text(`Bước ${page + 1} / 5`, "cw-footer-count"), nav)
    shell.append(progress, section, footer)
    section.scrollTop = same
      ? atEnd ? section.scrollHeight - section.clientHeight : scrollTop : 0
    renderedPage = page
  }
  // Page 1 is text only. Do not decrypt OAuth, spawn DPAPI PowerShell, or
  // probe gateway until a stage actually needs live status.
  paint()
  return () => { disposed = true; usageAbort.abort(); root.replaceChildren() }
}
window.hostViewRegistry.register({ extensionId: "codex-gateway",
  viewIds: ["codex-gateway.setup"],
  mount({ runtimeId, assetBase }) {
    const outlet = document.getElementById(runtimeId)
    if (!outlet) throw Error("Codex Gateway panel outlet was not found")
    return createGuide(outlet, assetBase)
  },
})

// Keep Window augmentation valid under isolated TypeScript checking.
export {}
