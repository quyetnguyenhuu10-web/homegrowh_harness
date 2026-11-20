import type {
  ActiveModelSelection, Bootstrap, ChatRenderItem, Conversation, DesktopBridge,
  DesktopRequest, HostEvent, Result, McpServer, QueuedUserMessage,
} from "@hh/desktop-protocol/types"

/** Browser-only imitation of the Electron boundary. Never used by the Desktop application. */
const project = "D:\\homegrowh_harness"
const conversations: Conversation[] = [
  { id: "mcp-integration", repositoryPath: project, title: "Tạo giao diện kết nối MCP" },
  { id: "session-runtime", repositoryPath: project, title: "Kiến trúc Session Runtime V2" },
  { id: "streaming", repositoryPath: project, title: "Kiểm tra streaming và scroll" },
  { id: "tools", repositoryPath: project, title: "Terminal, shell và công cụ" },
  { id: "sandbox", repositoryPath: project, title: "Quyền truy cập Sandbox" },
  { id: "database", repositoryPath: project, title: "Cơ chế lưu lịch sử hội thoại" },
  { id: "design", repositoryPath: project, title: "Thiết kế ChatContainer" },
  { id: "github", repositoryPath: "D:\\md_ai", title: "Giao diện ứng dụng desktop" },
  { id: "readme", repositoryPath: "D:\\tools", title: "Kiểm tra cấu trúc công cụ" },
]

const models: Bootstrap["models"] = [
  { model_id: "gpt-6", name: "GPT-6", provider: "OpenAI", context_limit: 200000,
    reasoning_efforts: ["low", "medium", "high", "xhigh"], reasoning_effort: "high" },
  { model_id: "gpt-5.6", name: "GPT-5.6", provider: "OpenAI", context_limit: 200000,
    reasoning_efforts: ["low", "medium", "high"] },
  { model_id: "deepseek-reasoner", name: "DeepSeek R1", provider: "DeepSeek", context_limit: 128000,
    reasoning_efforts: ["low", "high"] },
  { model_id: "bonsai-2", name: "Bonsai 2", provider: "Bonsai", context_limit: 1000000,
    reasoning_efforts: [] },
]

const bootstrap: Bootstrap = {
  conversations,
  models,
  accessOptions: [
    { id: "none", filesystem_access: "read_write", network_access: "none" },
    { id: "internet_client", filesystem_access: "read_write", network_access: "internet_client" },
  ],
  selectedId: new URLSearchParams(window.location.search).get("preview") === "sandbox"
    ? "sandbox" : "mcp-integration",
  activeModelId: "gpt-6",
  activeSends: [], pendingWorkspaceAccess: [],
  uiPreferences: { locale: "vi", showTodoList: true, userBubbleColor: "#212225" },
}

// The actual production ChatContainer/ToolGroupScroll/WorkspaceAccessInline
// render these rows. This isolated bridge simulates only the Session/Host data
// and cannot change real filesystem permissions.
const sandboxToolCallId = "sandbox-demo-call-1"
const sandboxToolRowId = "sandbox-demo-tool-1"
const sandboxTodoRowId = "sandbox-demo-todo-1"
const sandboxApproval = {
  requestId: "sandbox-demo-request-1", conversationId: "sandbox",
  sendId: "sandbox-demo-send-1", toolCallId: sandboxToolCallId,
  path: "D:\\outside-workspace\\shared-project",
  reason: "Cần chỉnh sửa các tệp trong workspace khác.",
}
// Keep the Sandbox consent pending even when the user opens that conversation
// through navigation instead of the ?preview=sandbox deep link.
bootstrap.pendingWorkspaceAccess = [sandboxApproval]
bootstrap.activeSends = [{ conversationId: "sandbox", sendId: sandboxApproval.sendId, status: "running",
  startedAtMs: Date.now() - 18000, prompt: "Hãy xin quyền ghi vào workspace khác để sửa các tệp dự án." }]

const mcpRows: ChatRenderItem[] = [
  { id: "mcp-u1", type: "user", content: "Bạn đọc MCP Client Runtime và xem cách kết nối một MCP server public." },
  { id: "mcp-thinking", type: "thinking", content: "Đã kiểm tra cấu trúc MCP client và luồng khởi tạo kết nối.", seconds: 6,
    lifecycle: { status: "completed", startedAtMs: 1729230000000, finishedAtMs: 1729230006000 } },
  { id: "mcp-a1", type: "reply", content: "## MCP Client Runtime\n\nHomegrowth Harness tách **giao diện**, **Session** và **MCP client** thành những ranh giới độc lập. Panel chỉ phát request, không tự sở hữu Message Hub.\n\n- **Panel MCP:** nhập cấu hình và phát yêu cầu.\n- **Session:** điều phối kết nối sau khi nhận request.\n- **MCP client:** xử lý giao thức và gọi công cụ." },
  { id: "mcp-u2", type: "user", content: "Bỏ OAuth, để Không xác thực và thêm lựa chọn phiên bản giao thức 2025-11-25, 2026-07-28." },
  { id: "mcp-a2", type: "reply", content: "Đã cập nhật giao diện nhập cấu hình MCP. Request được xây dựng với `authentication: \"none\"` và `protocolVersion` lấy từ lựa chọn trên panel.\n\n```json\n{\n  \"type\": \"create_mcp\",\n  \"name\": \"GitHub MCP\",\n  \"connection\": { \"kind\": \"server_url\", \"url\": \"https://example.com/mcp\" },\n  \"authentication\": \"none\",\n  \"protocolVersion\": \"2026-07-28\"\n}\n```\n\n**Đây là giao diện demo.** Chưa thực hiện kết nối tới MCP server." },
]

const sessionRows: ChatRenderItem[] = [
  { id: "session-u1", type: "user", content: "Kiểm tra cách phân tách các lớp của Session Runtime V2." },
  { id: "session-t1", type: "thinking", content: "Reviewing module ownership and public APIs.", seconds: 8,
    lifecycle: { status: "completed", startedAtMs: 1729230000000, finishedAtMs: 1729230008000 } },
  { id: "session-r1", type: "tool", name: "read", payload: { path: "package/sessions_v2/src/session.public.cpp", start: 1, limit: 80,
    output: "// Public API orchestrates independent leaf operations.\n// Session owns the tool loop and request lifecycle." } },
  { id: "session-a1", type: "reply", content: "### Kiến trúc hiện tại\n\n**Libraries never depend. Everything else composes.**\n\nPublic API là nơi điều phối trực tiếp các leaf độc lập. Mỗi leaf chỉ đảm nhận một trách nhiệm và trả lỗi gốc.\n\n```text\nSession Public\n  ├── Provider request\n  ├── Tool dispatch\n  └── Event stream\n```\n\nCác công cụ và UI giao tiếp qua hợp đồng rõ ràng, không tạo đường phụ thuộc ngược." },
]

const streamingRows: ChatRenderItem[] = [
  { id: "stream-u1", type: "user", content: "Kiểm tra streaming khi chuyển cửa sổ và quay lại ứng dụng." },
  { id: "stream-a1", type: "reply", content: "Trình hiển thị giữ các row đang có, nhận snapshot và delta qua buffer. Khi quay lại cửa sổ, giao diện tiếp tục hiển thị dữ liệu mới nhất do owner gửi tới.\n\nCác mục cần kiểm tra:\n\n- Giữ nguyên row ID khi streaming.\n- Không tự cuộn nếu người dùng đang đọc tin cũ.\n- Chỉ cập nhật những row thay đổi." },
  { id: "stream-t1", type: "tool", name: "grep", payload: { pattern: "renderBuffer", path: "plugins/ui/src", output: "Found matches in chat_container and desktop runtime." } },
]

const terminalRows: ChatRenderItem[] = [
  { id: "term-u1", type: "user", content: "Kiểm tra shell và terminal trong ứng dụng desktop." },
  { id: "term-t1", type: "tool", name: "shell", payload: { command: "bun run typecheck", description: "Kiểm tra TypeScript",
    output: "$ bun run typecheck\n$ tsc --noEmit\n\n0 errors" } },
  { id: "term-a1", type: "reply", content: "Các công cụ giữ nguyên vùng hiển thị và trạng thái theo từng command. Kết quả từ tool sẽ cập nhật đúng row tương ứng." },
]

const rows = new Map<string, ChatRenderItem[]>([
  ["mcp-integration", mcpRows], ["session-runtime", sessionRows], ["streaming", streamingRows],
  ["tools", terminalRows],
  ["sandbox", [{ id: "sb-u", type: "user", inputId: sandboxApproval.sendId,
    content: "Hãy xin quyền ghi vào workspace khác để sửa các tệp dự án." },
    { id: sandboxTodoRowId, type: "tool", name: "todowrite", payload: { success: true, todos: [
      { content: "Kiểm tra quyền trong workspace", priority: "high", status: "completed" },
      { content: "Xin quyền sửa thư mục khác", priority: "high", status: "in_progress" },
      { content: "Kiểm thử sau khi có quyền", priority: "medium", status: "pending" },
    ] } },
    { id: sandboxToolRowId, type: "tool", name: "RequestWorkspaceAccess", callId: sandboxToolCallId,
      payload: { path: sandboxApproval.path, reason: sandboxApproval.reason, status: "running" },
      lifecycle: { status: "running", startedAtMs: Date.now() } }]],
  ["database", [{ id: "db-u", type: "user", content: "Phục hồi các sự kiện hội thoại từ database." },
    { id: "db-a", type: "reply", content: "Snapshot, tool call và tool result đều gắn danh tính rõ ràng để có thể khôi phục đúng trình tự." }]],
  ["design", [{ id: "design-u", type: "user", content: "Thiết kế ChatContainer gọn và thống nhất." },
    { id: "design-a", type: "reply", content: "ChatContainer chỉ trình bày nội dung và nhận thao tác. **RenderBuffer** nằm ở giao diện; nghiệp vụ được giữ tại owner tương ứng." }]],
  ["github", [{ id: "ui-u", type: "user", content: "Thiết kế cửa sổ ứng dụng React trong Electron." },
    { id: "ui-a", type: "reply", content: "Giữ ngôn ngữ thiết kế tối giản, ưu tiên khoảng cách và tương phản dễ đọc khi sử dụng lâu." }]],
  ["readme", [{ id: "tools-u", type: "user", content: "Các công cụ chạy độc lập như thế nào?" },
    { id: "tools-a", type: "reply", content: "Tool runner và Session trao đổi bằng contract, không phụ thuộc vào component giao diện." }]],
])

const selections = new Map<string, ActiveModelSelection>()
const permissions = new Map<string, string>()
const filesystemPermissions = new Map<string, string>([["sandbox", "workspace_rw_ask"]])
const hostLoopbackPermissions = new Map<string, boolean>()
const readOnlyFolders = new Map<string, string[]>()
const views = new Map<string, string>()
const listeners = new Set<(event: HostEvent) => void>()
const running = new Map<string, { sendId: string; timers: number[] }>()
let conversationSequence = 0
const mockMcpServers: McpServer[] = []
let mockMcpRevision = 0
/** Demo-only snapshots; no actual Session, database or model receives these. */
const previewDrafts = new Map<string, QueuedUserMessage[]>([["sandbox", [
  "Kiểm tra thứ tự cập nhật row sau khi tool hoàn thành; đối chiếu dữ liệu được khôi phục từ bộ nhớ phiên và từ DB để chắc chắn không có bất kỳ thay đổi nào làm mất trạng thái, đảo thứ tự sự kiện hoặc hiển thị nhầm đầu ra của một command sang command khác trong giao diện.",
  "Đối chiếu trạng thái terminal với commandId native.",
  "Kiểm tra hiển thị output khi chuyển hội thoại.",
  "Chạy lại test giao diện khi khôi phục từ DB.\nXác nhận mỗi command giữ đúng danh tính riêng.\nKiểm tra panel Tin nhắn chờ hiển thị được toàn bộ tin nhắn nhiều dòng trong cửa sổ chi tiết.",
  "Giữ nguyên metadata gốc và chỉ hiển thị output thật.",
  "Kiểm tra tốc độ cuộn trong danh sách tin nhắn chờ.",
  "Ghi chú các lỗi khác trong phiên đang chạy.",
  "Kiểm tra quyền truy cập workspace.",
  "Đối chiếu trạng thái đang gửi của một tin nhắn.",
  "Kiểm tra thứ tự xác nhận gửi từng mục.",
  "Đánh giá giao diện pill chia ba trên màn hình hẹp.",
  "Kiểm tra panel không làm composer thay đổi chiều cao.",
].map((text, index) => ({
  type: "intervention" as const, id: `demo-draft-${index + 1}`, conversationId: "sandbox",
  text, status: "queued" as const,
}))]])

const ok = <T>(value: T): Result<T> => ({ value, error: null })
const emit = (event: HostEvent) => { for (const listener of listeners) listener(event) }
const render = (conversationId: string, change: Extract<HostEvent, { type: "render" }>["change"]) => {
  const viewId = views.get(conversationId)
  if (viewId) emit({ type: "render", conversationId, viewId, change })
}
const finish = (conversationId: string, status: "completed" | "failed") => {
  const job = running.get(conversationId)
  if (!job) return
  for (const timer of job.timers) clearTimeout(timer)
  running.delete(conversationId)
  emit({ type: "status", conversationId, text: "" })
  emit({ type: "activity", activity: { conversationId, sendId: job.sendId, status } })
}

function send(input: Extract<DesktopRequest, { method: "send" }>["input"]) {
  const conversationId = input.conversationId
  if (!conversationId || running.has(conversationId)) return
  if (typeof input.items.model_id === "string") {
    selections.set(conversationId, { model_id: input.items.model_id,
      ...(typeof input.items.reasoning_effort === "string" ? { reasoning_effort: input.items.reasoning_effort } : {}) })
  }
  const history = rows.get(conversationId) ?? []
  const user: ChatRenderItem = { type: "user", id: input.id, inputId: input.id, content: input.text }
  history.push(user)
  rows.set(conversationId, history)
  render(conversationId, { type: "append", items: [user] })
  emit({ type: "activity", activity: { conversationId, sendId: input.id, status: "running",
    startedAtMs: Date.now(), prompt: input.text } })
  emit({ type: "status", conversationId, text: "Đang gọi mô hình" })
  const thinkingId = `${input.id}-thinking`
  const replyId = `${input.id}-reply`
  const startedAtMs = Date.now()
  const job = { sendId: input.id, timers: [] as number[] }
  running.set(conversationId, job)
  const later = (ms: number, action: () => void) => {
    job.timers.push(window.setTimeout(() => { if (running.get(conversationId) === job) action() }, ms))
  }
  later(600, () => {
    const thinking: ChatRenderItem = { type: "thinking", id: thinkingId, content: "Đang xử lý yêu cầu mô phỏng...",
      lifecycle: { status: "running", startedAtMs } }
    history.push(thinking)
    render(conversationId, { type: "append", items: [thinking] })
  })
  later(1550, () => {
    const index = history.findIndex(item => item.id === thinkingId)
    if (index !== -1) {
      const next: ChatRenderItem = { type: "thinking", id: thinkingId,
        content: "Đã hoàn thành xử lý mô phỏng.", seconds: 2,
        lifecycle: { status: "completed", startedAtMs, finishedAtMs: Date.now() } }
      history[index] = next
      render(conversationId, { type: "update", id: thinkingId, item: next })
    }
    const reply: ChatRenderItem = { type: "reply", id: replyId, content: "" }
    history.push(reply)
    render(conversationId, { type: "append", items: [reply] })
    emit({ type: "status", conversationId, text: "Đang trả lời" })
  })
  const answer = `Đây là **bản xem trước giao diện production** của Homegrowth Harness.\n\nBạn vừa nhập: “${input.text.trim().slice(0, 220)}”.\n\nCác menu, vùng hội thoại và hiệu ứng mô phỏng hoạt động trực tiếp trên web. Không có lệnh nào được gửi tới mô hình, Host hoặc công cụ thật.`
  later(2400, () => {
    const index = history.findIndex(item => item.id === replyId)
    if (index !== -1) {
      const item: ChatRenderItem = { type: "reply", id: replyId, content: answer }
      history[index] = item
      render(conversationId, { type: "update", id: replyId, item })
    }
    emit({ type: "context_usage", conversationId, usage: { used: 26340 + history.length * 125, limit: 200000 } })
    finish(conversationId, "completed")
  })
}

const desktop: DesktopBridge = {
  subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  async chooseRepository() {
    const name = window.prompt("Tên dự án mô phỏng (không truy cập ổ đĩa)", "new-project")?.trim()
    return name ? `D:\\${name.replace(/[\\/:*?"<>|]/g, "-")}` : null
  },
  async copyText(value) {
    await navigator.clipboard.writeText(value)
    return ok(true)
  },
  async openRepository(path) {
    return { value: null, error: { source: "ui_preview", operation: "open_repository",
      type: "state_error", message: "Local repository access is unavailable in the UI preview",
      data: [{ path }], causes: [] } }
  },
  async request(request) {
    switch (request.method) {
      case "panel_context": {
        const conversation = conversations.find(item => item.id === request.conversationId)
        return conversation ? ok({ repositoryPath: conversation.repositoryPath }) :
          { value: null, error: { source: "ui_preview", operation: "panel_context",
            type: "validation_error", message: "Unknown conversation",
            data: [], causes: [] } }
      }
      case "bootstrap": return ok({ ...bootstrap, conversations: [...conversations] })
      case "set_ui_preferences":
        bootstrap.uiPreferences = { ...request.preferences }
        return ok(bootstrap.uiPreferences)
      case "draft_queue_list": return ok([...(previewDrafts.get(request.conversationId) ?? [])])
      case "queue_draft": {
        const conversationId = request.input.conversationId
        if (!conversationId || !conversations.some(item => item.id === conversationId)
          || (!running.has(conversationId) && !bootstrap.activeSends.some(activity =>
            activity.conversationId === conversationId && activity.status === "running")))
          return { value: null, error: { source: "ui_preview", operation: request.method,
            type: "state_error", message: "Không có phiên đang chạy để nhận tin nhắn chờ",
            data: [], causes: [] } }
        const drafts = previewDrafts.get(conversationId) ?? []
        if (drafts.some(item => item.id === request.input.id))
          return { value: null, error: { source: "ui_preview", operation: request.method,
            type: "validation_error", message: "Tin nhắn chờ đã tồn tại", data: [], causes: [] } }
        const draft: QueuedUserMessage = { ...request.input, type: "intervention",
          conversationId, status: "queued" }
        const next = [...drafts, draft]
        previewDrafts.set(conversationId, next)
        emit({ type: "draft_queue", conversationId, drafts: next })
        return ok(draft)
      }
      case "remove_draft": {
        const drafts = previewDrafts.get(request.conversationId) ?? []
        const draft = drafts.find(item => item.id === request.draftId)
        if (!draft || draft.status !== "queued") return { value: null, error: {
          source: "ui_preview", operation: request.method, type: "state_error",
          message: "Tin nhắn không còn ở trạng thái chờ", data: [], causes: [],
        } }
        const next = drafts.filter(item => item.id !== request.draftId)
        previewDrafts.set(request.conversationId, next)
        emit({ type: "draft_queue", conversationId: request.conversationId, drafts: next })
        return ok({ removed: true })
      }
      case "edit_draft": {
        const drafts = previewDrafts.get(request.conversationId) ?? []
        const draft = drafts.find(item => item.id === request.draftId)
        if (!draft || draft.status !== "queued") return { value: null, error: {
          source: "ui_preview", operation: request.method, type: "state_error",
          message: "Tin nhắn không còn có thể sửa", data: [], causes: [],
        } }
        const updated = { ...draft, text: request.text }
        const next = drafts.map(item => item.id === draft.id ? updated : item)
        previewDrafts.set(request.conversationId, next)
        emit({ type: "draft_queue", conversationId: request.conversationId, drafts: next })
        return ok(updated)
      }
      case "confirm_draft": {
        const drafts = previewDrafts.get(request.conversationId) ?? []
        const draft = drafts.find(item => item.id === request.draftId)
        if (!draft) return { value: null, error: {
          source: "ui_preview", operation: request.method, type: "validation_error",
          message: "Không tìm thấy tin nhắn chờ mẫu", data: [], causes: [],
        } }
        if (draft.status === "submitting") return ok({ accepted: true, draftId: draft.id })
        // Follow the production protocol's UI sequence: queued -> submitting ->
        // native inclusion proof. Only the proof creates the user bubble.
        const submitting = drafts.map(item => item.id === draft.id
          ? { ...item, status: "submitting" as const } : item)
        previewDrafts.set(request.conversationId, submitting)
        emit({ type: "draft_queue", conversationId: request.conversationId, drafts: submitting })
        window.setTimeout(() => {
          const current = previewDrafts.get(request.conversationId) ?? []
          if (!current.some(item => item.id === draft.id && item.status === "submitting")) return
          const history = rows.get(request.conversationId) ?? []
          if (!history.some(item => item.type === "user" && item.inputId === draft.id)) {
            const user: ChatRenderItem = { type: "user", id: draft.id, inputId: draft.id,
              content: draft.text }
            history.push(user)
            rows.set(request.conversationId, history)
            render(request.conversationId, { type: "append", items: [user] })
          }
          const remaining = current.filter(item => item.id !== draft.id)
          previewDrafts.set(request.conversationId, remaining)
          emit({ type: "draft_queue", conversationId: request.conversationId, drafts: remaining })
          emit({ type: "draft_confirmed", conversationId: request.conversationId,
            draft: { id: draft.id, conversationId: request.conversationId,
              text: draft.text } })
        }, 900)
        return ok({ accepted: true, draftId: draft.id })
      }
      case "mcp_list": return ok({ servers: [...mockMcpServers], revision: mockMcpRevision })
      case "mcp_create": {
        mockMcpServers.push({ id: crypto.randomUUID(), name: request.server.name, description: request.server.description, connected: false })
        mockMcpRevision++
        const catalog = { servers: [...mockMcpServers], revision: mockMcpRevision }
        emit({ type: "mcp_catalog", ...catalog }); return ok(catalog)
      }
      case "mcp_connect": {
        const server = mockMcpServers.find(item => item.id === request.mcpId)
        if (!server) return { value: null, error: { source: "ui_preview", operation: "mcp_connect", type: "validation_error", message: "MCP preview entry is missing", data: [], causes: [] } }
        server.connected = request.connected; mockMcpRevision++
        const catalog = { servers: mockMcpServers.map(item => ({ ...item })), revision: mockMcpRevision }
        emit({ type: "mcp_catalog", ...catalog }); return ok(catalog)
      }
      case "open": {
        views.set(request.conversationId, request.viewId)
        render(request.conversationId, { type: "batch", mutations: [
          { type: "clear" }, { type: "append", items: [...(rows.get(request.conversationId) ?? [])] },
        ] })
        emit({ type: "context_usage", conversationId: request.conversationId,
          usage: { used: 25340 + (rows.get(request.conversationId)?.length ?? 0) * 125, limit: 200000 } })
        return ok(selections.get(request.conversationId) ?? { model_id: "gpt-6", reasoning_effort: "high" })
      }
      case "resync": return ok({ conversationId: request.conversationId, viewId: request.viewId,
        atTail: true, rows: [...(rows.get(request.conversationId) ?? [])],
        activities: [], status: running.has(request.conversationId) ? "Đang trả lời" : "",
        conversations: [...conversations] })
      case "create": {
        conversationSequence++
        const conversation: Conversation = { id: `preview-${conversationSequence}`, repositoryPath: request.repositoryPath,
          title: "Cuộc trò chuyện mới" }
        conversations.unshift(conversation)
        rows.set(conversation.id, [])
        selections.set(conversation.id, { model_id: "gpt-6", reasoning_effort: "high" })
        emit({ type: "catalog", conversations: [...conversations] })
        return ok(conversation)
      }
      case "get_conversation_database_path": {
        const conversation = conversations.find(item => item.id === request.conversationId)
        if (!conversation) return { value: null, error: { source: "ui_preview",
          operation: "get_conversation_database_path", type: "state_error",
          message: "Unknown conversation", data: [], causes: [] } }
        return ok({ conversationId: conversation.id,
          databasePath: `C:\\preview\\${conversation.id}\\conversation.db` })
      }
      case "rename_conversation": {
         const conversation = conversations.find(item => item.id === request.conversationId)
         const title = request.title.trim()
         if (!conversation || !title) return { value: null, error: {
           source: "ui_preview", operation: "rename_conversation", type: "validation_error",
           message: !conversation ? "Unknown conversation" : "Conversation title is empty", data: [], causes: [],
         } }
         conversation.title = title
         emit({ type: "catalog", conversations: [...conversations] })
         return ok({ renamedId: conversation.id, title, conversations: [...conversations] })
       }
       case "delete_conversation": {
        const index = conversations.findIndex(item => item.id === request.conversationId)
        if (index < 0 || running.has(request.conversationId)) return { value: null, error: {
          source: "ui_preview", operation: "delete_conversation", type: "state_error",
          message: index < 0 ? "Unknown conversation" : "Conversation is running", data: [], causes: [],
        } }
        conversations.splice(index, 1)
        rows.delete(request.conversationId)
        selections.delete(request.conversationId)
        permissions.delete(request.conversationId)
        filesystemPermissions.delete(request.conversationId)
        hostLoopbackPermissions.delete(request.conversationId)
        readOnlyFolders.delete(request.conversationId)
        views.delete(request.conversationId)
        if (bootstrap.selectedId === request.conversationId) bootstrap.selectedId = conversations[0]?.id ?? ""
        emit({ type: "catalog", conversations: [...conversations] })
        return ok({ deletedId: request.conversationId, conversations: [...conversations],
          selectedId: bootstrap.selectedId || null })
      }
      case "get_access": return ok(permissions.get(request.conversationId) ?? "none")
      case "set_access": permissions.set(request.conversationId, request.access); return ok(true)
      case "get_filesystem_mode": return ok(filesystemPermissions.get(request.conversationId) ?? "workspace_rw_deny")
      case "set_filesystem_mode": filesystemPermissions.set(request.conversationId, request.mode); return ok(true)
      case "get_read_only_folders": return ok(readOnlyFolders.get(request.conversationId) ?? [])
      case "set_read_only_folders": readOnlyFolders.set(request.conversationId, request.paths); return ok(request.paths)
      case "get_host_loopback": return ok(hostLoopbackPermissions.get(request.conversationId) ?? false)
      case "set_host_loopback": hostLoopbackPermissions.set(request.conversationId, request.enabled); return ok(true)
      case "workspace_access_pending": return ok([...bootstrap.pendingWorkspaceAccess])
      case "workspace_access_decision": {
        const approval = bootstrap.pendingWorkspaceAccess.find(item =>
          item.requestId === request.requestId && item.conversationId === request.conversationId)
        if (!approval) return { value: null, error: { source: "ui_preview",
          operation: "workspace_access_decision", type: "state_error",
          message: "No matching pending demo approval", data: [], causes: [] } }
        const history = rows.get(approval.conversationId) ?? []
        const index = history.findIndex(item => item.type === "tool"
          && item.callId === approval.toolCallId)
        if (index !== -1) {
          const previous = history[index]!
          const resolved: ChatRenderItem = { ...previous, type: "tool",
            name: "RequestWorkspaceAccess", callId: approval.toolCallId,
            payload: { path: approval.path, status: "completed",
              decision: request.allow ? "approved" : "denied", success: request.allow },
            lifecycle: { status: "completed", startedAtMs: Date.now() - 5000,
              finishedAtMs: Date.now() } }
          history[index] = resolved
          render(approval.conversationId, { type: "update", id: sandboxToolRowId, item: resolved })
        }
        bootstrap.pendingWorkspaceAccess = bootstrap.pendingWorkspaceAccess.filter(item =>
          item.requestId !== request.requestId)
        bootstrap.activeSends = bootstrap.activeSends.filter(item => item.conversationId !== approval.conversationId)
        emit({ type: "workspace_access_resolved", conversationId: approval.conversationId,
          requestId: approval.requestId })
        emit({ type: "activity", activity: { conversationId: approval.conversationId,
          sendId: approval.sendId, status: "completed" } })
        return ok(true)
      }
      case "send": send(request.input); return ok(true)
      case "cancel": finish(request.conversationId, "completed"); return ok(true)
      case "page":
        render(request.conversationId, { type: "batch", mutations: [], direction: request.page.direction,
          response: { requestId: request.page.requestId, hasMore: false, hasOlder: false, hasNewer: false } })
        return ok(true)
      case "shutdown": return ok(true)
    }
    return { value: null, error: { source: "ui_preview", operation: "request",
      type: "validation_error", message: "Unsupported request in UI preview", data: [], causes: [] } }
  },
}

// The production runtime normally replaces window.desktop with its private
// localhost transport. In this isolated browser preview, keep the exact same
// React renderer but route requests/events through our in-memory mock.
Object.defineProperty(window, "desktop", {
  configurable: true, enumerable: true, get: () => desktop,
  set: () => undefined,
})

Object.defineProperty(window, "desktopNative", { configurable: true, value: {
  shellReady: async () => undefined,
  setLayoutState: () => undefined,
  extensionConversation: () => undefined,
  activeRepository: () => undefined,
  navigationVisit: () => undefined,
  navigationForgetConversation: () => undefined,
  setNavigationHandler: () => () => undefined,
  chooseRepository: () => desktop.chooseRepository(),
  openRepository: (path: string) => desktop.openRepository(path),
  copyText: (text: string) => desktop.copyText(text),
} })

// Mount precisely the bundled production Chat Workspace into a minimal Host
// outlet. Only Host IPC and the backend are mocked; no chat/tool UI is copied.
document.addEventListener("DOMContentLoaded", () => {
  const root = document.getElementById("root")
  if (!root) return
  const topbar = document.createElement("div")
  topbar.id = "hh-host-workspace-topbar"
  topbar.className = "hh-workspace-topbar-outlet"
  document.querySelector(".desktop-titlebar")?.append(topbar)
  const shell = document.createElement("div")
  shell.id = "hh-host-shell"
  shell.innerHTML = '<main class="hh-workspace-outlet" id="hh-host-workspace"></main>'
  root.append(shell)
  const outlet = shell.querySelector<HTMLElement>("#hh-host-workspace")!
  outlet.innerHTML = '<div class="hh-chat-embedded"><div id="hh-chat-plugin-root"></div></div>'
  const frame = outlet.querySelector<HTMLElement>(".hh-chat-embedded")!
  const styles = document.createElement("link")
  styles.rel = "stylesheet"
  styles.href = "./runtime.public.css"
  document.head.append(styles)
  const script = document.createElement("script")
  script.type = "module"
  script.src = "./runtime.public.js"
  script.addEventListener("load", () => {
    const runtime = (window as typeof window & { hhChatWorkspaceRuntime?: {
      mount(frame: HTMLElement, context: {
        runtimeId: string; slotIds: { topbar: string }; assetBase: string
      }, ready: () => void): () => void
    } }).hhChatWorkspaceRuntime
    if (!runtime) throw Error("Production Chat Workspace runtime did not register")
    runtime.mount(frame, { runtimeId: "hh-host-workspace",
      slotIds: { topbar: "hh-host-workspace-topbar" },
      assetBase: new URL("./", location.href).href }, () => undefined)
  }, { once: true })
  document.head.append(script)
}, { once: true })
