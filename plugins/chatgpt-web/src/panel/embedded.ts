type Check = { ok: boolean; message: string; [key: string]: unknown }
type Connection = { connected: boolean; hasKey: boolean; processRunning: boolean;
  healthy: boolean; ready: boolean; secretId: string }
type Snapshot = { extension: Check; control: Check; provider: Check; tunnel: Check;
  connection: Connection; ready: boolean }
type Reply = { value: unknown; error: null } | { value: null; error: { message: string } }
type Contribution = { extensionId: string; viewIds: string[];
  mount(context: { runtimeId: string }): () => void }

declare global {
  interface Window {
    hostViewRegistry: { register(view: Contribution): void }
    desktopNative: {
      extensionSetup(input: { extensionId: string;
        method: "status" | "test" | "connect" | "disconnect";
        tunnelId?: string; apiKey?: string }): Promise<Reply>
      copyText(value: string): Promise<Reply>
      openSetupLink(url: string): Promise<Reply>
      openSetupFolder(): Promise<Reply>
    }
  }
}

const steps = [
  { label: "Extension", title: "Thêm extension vào Chrome",
    summary: "Chỉ cần cài tiện ích Homegrowh Web Bridge một lần. Ghép nối với backend sẽ diễn ra tự động." },
  { label: "OpenAI", title: "Tạo Tunnel ID và API key",
    summary: "Tạo hai thông tin thuộc tài khoản OpenAI của chính bạn. Không dùng khóa hoặc tunnel của người khác." },
  { label: "ChatGPT", title: "Thêm plugin trong ChatGPT",
    summary: "Đăng ký Homegrowh Harness làm custom MCP server bằng Tunnel ID vừa tạo." },
  { label: "Backend", title: "Chuẩn bị backend",
    summary: "Có thể chạy lệnh bằng tay, hoặc bỏ qua bước chạy lệnh và để nút Kết nối ở trang cuối khởi động giúp bạn." },
  { label: "Kết nối", title: "Kết nối Homegrowh Harness",
    summary: "Dán Tunnel ID và API key, rồi chọn Kết nối. Trạng thái sẽ phản ánh kết quả thật của tunnel-client." },
] as const
const el = <T extends keyof HTMLElementTagNameMap>(name: T, className?: string) => {
  const node = document.createElement(name)
  if (className) node.className = className
  return node
}
function button(label: string, action: () => void, cls = "cw-action") {
  const b = el("button", cls)
  b.type = "button"
  b.textContent = label
  b.addEventListener("click", action)
  return b
}
function paragraph(message: string, cls?: string) {
  const p = el("p", cls); p.textContent = message; return p
}

function createPanel(root: HTMLElement) {
  let page = 0, snapshot: Snapshot | null = null
  let checking = false, submitting = false, testing = false, disposed = false
  let feedback = "", feedbackFailed = false, test: Check | null = null
  let renderedPage = -1
  const shell = el("section", "cw-guide")
  shell.setAttribute("aria-label", "Hướng dẫn thiết lập ChatGPT Web")
  root.append(shell)
  const send = async (method: "status" | "test" | "connect" | "disconnect",
    args: { tunnelId?: string; apiKey?: string } = {}) => {
    const response = await window.desktopNative.extensionSetup({
      extensionId: "chatgpt-web", method, ...args,
    })
    if (response.error) throw Error(response.error.message)
    return response.value
  }
  const open = async (url: string) => {
    try {
      const res = await window.desktopNative.openSetupLink(url)
      if (res.error) throw Error(res.error.message)
    } catch (cause) { showError(cause) }
  }
  const showError = (cause: unknown) => {
    // Host/runtime should never echo credentials; retain only a concise error.
    feedback = cause instanceof Error ? cause.message : "Thao tác chưa thành công."
    feedbackFailed = true
    draw()
  }
  const copy = async (value: string, action: HTMLButtonElement) => {
    try {
      const res = await window.desktopNative.copyText(value)
      if (res.error) throw Error(res.error.message)
      // Do not rerender the page for a copy operation. Replacing the scroll
      // container merely to show a toast made long instructions jump to top.
      if (!disposed && action.isConnected) action.textContent = "Đã sao chép ✓"
    } catch (cause) { showError(cause) }
  }
  const refresh = async () => {
    if (disposed || checking) return
    checking = true
    try { snapshot = await send("status") as Snapshot }
    catch (cause) { showError(cause) }
    finally { checking = false; if (!disposed) patchStatus() }
  }
  const submit = async (method: "connect" | "disconnect", tunnelId = "", apiKey = "") => {
    if (disposed || submitting) return
    submitting = true; feedback = ""; feedbackFailed = false
    draw()
    try {
      const result = await send(method, method === "connect" ? { tunnelId, apiKey } : {}) as Check
      feedback = result.message ?? (method === "connect" ? "Đã gửi yêu cầu kết nối." : "Đã ngắt kết nối.")
      feedbackFailed = false
      await refresh()
    } catch (cause) { showError(cause) }
    finally { submitting = false; if (!disposed) draw() }
  }
  const runTest = async () => {
    if (disposed || testing) return
    testing = true; test = null; draw()
    try { test = await send("test") as Check }
    catch (cause) { test = { ok: false, message: cause instanceof Error ? cause.message : String(cause) } }
    finally { testing = false; if (!disposed) draw() }
  }
  const block = (index: string, title: string, body: string) => {
    const row = el("div", "cw-instruction")
    const num = el("span", "cw-instruction-number"); num.textContent = index
    const content = el("div"); const heading = el("strong"); heading.textContent = title
    content.append(heading, paragraph(body)); row.append(num, content)
    return row
  }
  const site = (label: string, url: string) => button(label + " ↗", () => {
    void open(url)
  }, "cw-action cw-site")
  const copyRow = (label: string, value: string) => {
    const row = el("div", "cw-copy")
    const text = el("small"); text.textContent = label
    const code = el("code"); code.textContent = value
    const action = button("Sao chép", () => { void copy(value, action) }, "cw-copy-button")
    row.append(text, code, action)
    return row
  }
  const statusLine = (item: Check | undefined, pending = false) => {
    const row = el("div", "cw-status" +
      (item?.ok && item.verified !== false ? " cw-status--ok" : ""))
    const dot = el("span", "cw-status-dot")
    const caption = paragraph(pending ? "Đang kiểm tra…" : item?.message ?? "Chưa kiểm tra.")
    row.append(dot, caption); return row
  }
  // Live diagnostics are small text updates. Never replace the wizard
  // document on a background status response: it drops click targets,
  // caret/focus and scroll state on slower machines.
  const patchStatus = () => {
    if (disposed) return
    const section = shell.querySelector<HTMLElement>(".cw-page")
    const atBottom = section && section.scrollHeight - section.clientHeight - section.scrollTop <= 2
    if (page !== 4) {
      if (atBottom && section) section.scrollTop = section.scrollHeight - section.clientHeight
      return
    }
    const connected = snapshot?.connection?.connected === true
    const indicator = shell.querySelector<HTMLElement>(".cw-connection")
    if (indicator) {
      indicator.classList.toggle("is-connected", connected)
      const label = indicator.querySelector("strong")
      if (label) label.textContent = connected ? "MCP Tunnel đang kết nối" : "MCP Tunnel chưa kết nối"
    }
    const connect = shell.querySelector<HTMLButtonElement>(".cw-connect-actions .cw-action--primary")
    const disconnect = shell.querySelector<HTMLButtonElement>(".cw-connect-actions .cw-action--danger")
    if (connect) connect.disabled = submitting || checking || connected
    if (disconnect) disconnect.disabled = submitting || checking ||
      !snapshot?.connection?.processRunning
    const hint = shell.querySelector<HTMLElement>(".cw-key-hint")
    if (hint) hint.textContent = snapshot?.connection?.hasKey
      ? "API key đã được lưu trong lib/secrets (hh/chatgpt_web). Có thể để trống ô khóa khi kết nối lại."
      : "API key được lưu an toàn bằng lib/secrets với tên hh/chatgpt_web khi bạn bấm Kết nối."
    const testButton = shell.querySelector<HTMLButtonElement>(".cw-test-response")
    if (testButton) testButton.hidden = !connected
    if (atBottom && section) section.scrollTop = section.scrollHeight - section.clientHeight
  }
  const field = (label: string, placeholder: string, type = "text") => {
    const container = el("label", "cw-field")
    const text = el("span"); text.textContent = label
    const input = el("input"); input.type = type; input.placeholder = placeholder
    input.autocomplete = "off"; input.spellcheck = false
    input.autocapitalize = "off"
    container.append(text, input)
    return { container, input }
  }
  // Keep the original input nodes between status updates. Apart from scroll
  // resets, rebuilding these nodes cleared the Tunnel ID typed by the user.
  // The password stays only in its input element until explicit submission.
  const tunnelIdField = field("Tunnel ID", "tunnel_…")
  tunnelIdField.input.maxLength = 96
  const apiKeyField = field("OpenAI Restricted API key", "Dán API key tại đây", "password")
  apiKeyField.input.maxLength = 4096
  const stage = (section: HTMLElement) => {
    if (page === 0) {
      section.append(block("01", "Mở trang Extensions của Chrome",
        "Gõ chrome://extensions vào thanh địa chỉ của Chrome rồi bật Developer mode (Chế độ nhà phát triển)."))
      section.append(block("02", "Chọn Load unpacked",
        "Nhấn Load unpacked (Tải tiện ích đã giải nén), rồi chọn thư mục Chrome extension của Homegrowh."))
      section.append(button("Mở thư mục extension ↗", () => {
        void window.desktopNative.openSetupFolder().then(res => {
          if (res.error) showError(Error(res.error.message))
        }).catch(showError)
      }, "cw-action cw-site"))
      section.append(block("03", "Mở ChatGPT trong Chrome",
        "Đăng nhập vào chatgpt.com. Homegrowh Web Bridge tự ghép nối với ứng dụng qua cổng 20133; không cần dán mã token."))
    }
    if (page === 1) {
      section.append(block("01", "Tạo OpenAI Secure MCP Tunnel",
        "Mở OpenAI Platform → Tunnels, chọn tổ chức của bạn và tạo một tunnel mới. Sao chép Tunnel ID để dùng ở hai bước tiếp theo."))
      section.append(site("Mở trang OpenAI Tunnels", "https://platform.openai.com/settings/organization/tunnels"))
      section.append(block("02", "Tạo Restricted API key",
        "Mở API keys → Create new secret key → Restricted. Bật quyền Tunnels: Read và Tunnels: Use. Sao chép khóa mới; OpenAI chỉ hiển thị đầy đủ khóa khi tạo."))
      section.append(site("Mở trang API keys", "https://platform.openai.com/settings/organization/api-keys"))
      section.append(paragraph("Giữ kín API key. Không gửi cho người khác hoặc dán vào mã nguồn, settings.toml và hội thoại.", "cw-hint"))
    }
    if (page === 2) {
      section.append(block("01", "Mở quản lý Plugins trong ChatGPT",
        "Trên ChatGPT, chọn Plugins → dấu + (Add) → Add custom MCP server. Nếu không thấy tính năng này, kiểm tra quyền của tài khoản hoặc workspace."))
      section.append(site("Mở ChatGPT Plugins", "https://chatgpt.com/plugins"))
      section.append(block("02", "Chọn kết nối Tunnel",
        "Ở Connection, chọn Tunnel rồi chọn tunnel đã tạo ở bước 2 hoặc dán Tunnel ID của chính bạn. Không sử dụng địa chỉ localhost."))
      section.append(block("03", "Tạo plugin Homegrowh Harness",
        "Đặt tên Homegrowh Harness, chọn Authentication: No authentication, đọc và xác nhận cảnh báo rồi bấm Create as a plugin."))
      section.append(block("04", "Bật plugin cho cuộc hội thoại",
        "Khi dùng ChatGPT với Homegrowh, bật plugin vừa tạo. Nếu các công cụ chưa hiện, dùng Refresh trên trang plugin."))
      section.append(paragraph("Nếu ChatGPT yêu cầu tunnel phải trực tuyến trước khi tạo plugin, hãy hoàn tất bước 5 rồi quay lại trang Plugins để tạo hoặc làm mới.", "cw-hint"))
    }
    if (page === 3) {
      section.append(block("01", "Cách 1 — kết nối bằng Terminal",
        "Mở Terminal tại thư mục Homegrowh Harness, thay TUNNEL_ID bằng ID vừa tạo ở bước 2 rồi chạy lệnh dưới đây. Homegrowh sẽ hỏi API key ở dòng tiếp theo (dán khóa; nội dung nhập được ẩn). Một lệnh này khởi động cả backend và MCP Tunnel."))
      section.append(copyRow("Lệnh kết nối đầy đủ",
        "node plugins/chatgpt-web/src/setup-cli.mjs connect TUNNEL_ID"))
      section.append(block("02", "Nhập API key và xác nhận",
        "Khi Terminal hiện OpenAI API key, dán khóa từ OpenAI Platform rồi nhấn Enter. Khóa được lưu trong lib/secrets với tên hh/chatgpt_web, không cần viết vào câu lệnh. Nếu đã lưu khóa, chỉ cần nhấn Enter."))
      section.append(copyRow("Xem trạng thái", "node plugins/chatgpt-web/src/setup-cli.mjs status"))
      section.append(copyRow("Ngắt kết nối nếu cần", "node plugins/chatgpt-web/src/setup-cli.mjs disconnect"))
      section.append(block("03", "Cách 2 — dùng giao diện, không cần Terminal",
        "Chuyển sang bước 5, dán Tunnel ID và API key vào hai ô rồi bấm Kết nối. Cách này gọi đúng cùng một backend kết nối như CLI ở trên."))
      section.append(block("04", "Giữ phiên đang xử lý",
        "Không tắt backend hoặc thay Tunnel ID giữa một lượt ChatGPT đang gọi công cụ. Nếu Chrome extension vừa được cập nhật, bấm Reload tại chrome://extensions khi không còn lượt đang xử lý."))
    }
    if (page === 4) {
      const connected = snapshot?.connection?.connected === true
      const connection = el("div", "cw-connection" + (connected ? " is-connected" : ""))
      const dot = el("span", "cw-status-dot")
      const label = el("strong")
      label.textContent = connected ? "MCP Tunnel đang kết nối" : "MCP Tunnel chưa kết nối"
      connection.append(dot, label)
      section.append(connection)
      section.append(paragraph("Tunnel ID và API key không được điền sẵn bằng dữ liệu của bất kỳ người dùng nào.", "cw-hint"))
      section.append(tunnelIdField.container, apiKeyField.container)
      section.append(paragraph(snapshot?.connection?.hasKey
        ? "API key đã được lưu trong lib/secrets (hh/chatgpt_web). Có thể để trống ô khóa khi kết nối lại."
        : "API key được lưu an toàn bằng lib/secrets với tên hh/chatgpt_web khi bạn bấm Kết nối.",
      "cw-hint cw-key-hint"))
      const actions = el("div", "cw-connect-actions")
      const connect = button(submitting ? "Đang kết nối…" : "Kết nối", () => {
        const tunnelId = tunnelIdField.input.value.trim(), apiKey = apiKeyField.input.value.trim()
        // The renderer keeps no retained copy of this secret after submission.
        apiKeyField.input.value = ""
        void submit("connect", tunnelId, apiKey)
      }, "cw-action cw-action--primary")
      const disconnect = button("Ngắt kết nối", () => { void submit("disconnect") },
        "cw-action cw-action--danger")
      connect.disabled = submitting || connected || checking
      disconnect.disabled = submitting || checking || !snapshot?.connection?.processRunning
      actions.append(connect, disconnect)
      section.append(actions)
      section.append(paragraph("Khi tunnel đã healthy/ready, hãy bật plugin ChatGPT ở bước 3 và kiểm tra một lượt gọi tool.", "cw-hint"))
      const testButton = button(testing ? "Đang kiểm tra…" : "Chạy thử phản hồi thực tế",
        () => { void runTest() }, "cw-action cw-test-response")
      testButton.disabled = testing || submitting
      testButton.hidden = !connected
      section.append(testButton)
      if (test) section.append(statusLine(test))
      if (feedback) section.append(paragraph(feedback, feedbackFailed ? "cw-feedback cw-feedback--error" : "cw-feedback"))
    }
  }
  const draw = () => {
    if (disposed) return
    const previousSection = shell.querySelector<HTMLElement>(".cw-page")
    const currentScroll = previousSection?.scrollTop ?? 0
    const pinnedToBottom = previousSection
      ? previousSection.scrollHeight - previousSection.clientHeight - currentScroll <= 2
      : false
    const samePage = renderedPage === page
    const focused = root.ownerDocument.activeElement
    const restoreFocus = samePage && (focused === tunnelIdField.input || focused === apiKeyField.input)
      ? focused : null
    const cursor = restoreFocus instanceof HTMLInputElement
      ? { start: restoreFocus.selectionStart, end: restoreFocus.selectionEnd } : null
    shell.replaceChildren()
    const progress = el("div", "cw-progress")
    steps.forEach((step, index) => {
      const b = button(String(index + 1).padStart(2, "0"), () => {
        if (submitting) return
        page = index; feedback = ""; draw()
        if (index >= 3 && !snapshot && !checking) void refresh()
      }, "cw-progress-step" + (index === page ? " is-active" : "") + (index < page ? " is-past" : ""))
      b.title = step.label
      b.setAttribute("aria-label", `Bước ${index + 1}: ${step.label}`)
      if (index === page) b.setAttribute("aria-current", "step")
      progress.append(b)
    })
    const step = steps[page]!
    const section = el("main", "cw-page")
    const heading = el("h3"); heading.textContent = step.title
    section.append(heading, paragraph(step.summary, "cw-page-lead"))
    stage(section)
    const footer = el("footer", "cw-footer")
    const navigation = el("div", "cw-navigation")
    const back = button("Quay lại", () => {
      page--; draw()
      if (page >= 3 && !snapshot && !checking) void refresh()
    })
    back.disabled = page === 0 || submitting
    const next = button("Tiếp tục →", () => {
      page++; draw()
      if (page >= 3 && !snapshot && !checking) void refresh()
    },
      "cw-action cw-action--primary")
    next.disabled = page === 4 || submitting
    navigation.append(back, next)
    footer.append(navigation)
    shell.append(progress, section, footer)
    // Synchronize scroll before the next browser paint so status refresh,
    // confirmations and errors do not visibly jump to the start of a page.
    section.scrollTop = samePage
      ? pinnedToBottom ? section.scrollHeight - section.clientHeight : currentScroll
      : 0
    renderedPage = page
    if (restoreFocus instanceof HTMLInputElement) {
      restoreFocus.focus({ preventScroll: true })
      if (cursor?.start !== null && cursor?.start !== undefined
        && cursor.end !== null && cursor.end !== undefined)
        restoreFocus.setSelectionRange(cursor.start, cursor.end)
    }
  }
  // A static instruction page must not start PowerShell/tunnel diagnostics
  // merely because the user opened it. Diagnostics load when the relevant
  // connection stage is reached or when the user explicitly requests them.
  draw()
  return () => { disposed = true; root.replaceChildren() }
}

window.hostViewRegistry.register({
  extensionId: "chatgpt-web",
  viewIds: ["chatgpt-web.setup"],
  mount({ runtimeId }) {
    const target = document.getElementById(runtimeId)
    if (!target) throw Error("ChatGPT Web extension outlet is missing")
    return createPanel(target)
  },
})
