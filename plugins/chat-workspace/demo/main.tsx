import { selectionCore } from '../../../package/chat-workspace/src/ui/presentation.public.js'
import { createRoot } from "react-dom/client"
import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { ChatContainer, ChatComposer, ConversationSplitLayout, createConversationNavigationState, createCompactionHandle, createThinkingHandle, createToolHandle, Icon, menuItems } from "@hh/chat-ui-react"
// Validate the new capability against authored SDK source while the demo's
// previously installed file: dependency may still expose older declarations.
import type { ChatContainerOptions as CurrentChatContainerOptions } from "../../../package/chat-ui-react/src/presentation/chat_container/types.contract.js"
import { createChatActivityBuffer, createChatContextUsageBuffer, createChatRenderBuffer } from "../../../package/chat-workspace/src/ui/presentation.public.js"
import type { ChatComposerAddItem, ChatComposerItem, ChatRenderItem, ChatInput, ChatContainerMenuData } from "@hh/chat-ui-react"
import type { ConversationNavigationItem, ConversationNavigationRequestBuffer, NavigationConversation, NavigationRepository } from "@hh/chat-ui-react"
// oxlint-disable-next-line import/no-unassigned-import -- stylesheet side effect bundled into the demo
import "@hh/chat-ui-react/chat.css"
// oxlint-disable-next-line import/no-unassigned-import -- stylesheet side effect bundled into the demo
import "./shell.css"
import { toolFixtures } from "./tool-fixtures.js"
import { scrollFixtures } from "./scroll-fixtures.js"
import { createScrollDemoPaging, SCROLL_PAGE_SIZE } from "./scroll-paging.js"
import { ScrollLab } from "./scroll-lab.js"
import { WorkSessionTimerDemo } from "./work-session-timer.js"
import type { TodoTask } from "@hh/chat-ui-react/tool-types"
import type { WorkspaceAccessApprovalView } from "@hh/chat-ui-react/types"

const architectureConversation: ChatRenderItem[] = [
  { id: "u1", type: "user", content: "Review the project architecture and suggest how to keep tools isolated from the host." },
  { id: "t1", type: "thinking", content: "Inspecting the current module boundaries and public contracts.", seconds: 8 },
  { id: "a1", type: "reply", content: "## Architecture review\n\nYour guiding principle — **libraries never depend; everything else composes** — is a strong fit for the current design.\n\nThe central goal is to keep tools self-contained and let the Session coordinate them through a small contract.\n\n- **Tool registry** owns names and schemas\n- **Session** owns orchestration and lifecycle\n- **Host** owns the user experience and persistence" },
  { id: "tool1", type: "tool", name: "read", payload: { filePath: "package/tools/src/registry/index.ts", offset: 0, limit: 120, output: "export class ToolRegistry {\n  private readonly tools = new Map();\n}", success: true } },
  { id: "tool2", type: "tool", name: "shell", payload: { description: "Verify module boundaries", command: "bun test", output: "✓ 57 tests passed\n0 failures" } },
  { id: "a2", type: "reply", content: "### Recommended boundary\n\nKeep the **MCP client** as its own plugin. It should expose tool definitions and invocation results, while the existing agent loop remains unaware of transport details.\n\n`Session → Tool Registry → MCP adapter`\n\nThis preserves the architecture without introducing new dependencies between libraries." },
  { id: "markdown-preview", type: "reply", content: [
    "## Markdown formatting preview",
    "",
    "**Bold**, *italic*, ++underline++, ~~strikethrough~~, `inline code` and [a link](https://example.com).",
    "",
    "> Blockquotes and **nested formatting** are supported.",
    "",
    "| Feature | Status |",
    "| :--- | :--- |",
    "| Tables | Supported |",
    "| Task lists | Supported |",
    "",
    "- [x] Render GFM task list",
    "- [ ] Add further content",
    "  - Nested list with **bold** text",
    "",
    "```typescript",
    "const markdown: string = 'Ready'",
    "```",
  ].join("\n") },
  { id: "cancel", type: "tool", name: "cancel", payload: { status: "completed" } },
]
const initialDemoId = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("demo") === "todo"
  ? "todo-progress" : "scroll-stress"
const renderBuffer = createChatRenderBuffer(initialDemoId === "scroll-stress" ? scrollFixtures.slice(-SCROLL_PAGE_SIZE) : [])
const pageDelayMs = typeof window === "undefined" ? 0
  : Math.min(1000, Math.max(0, Number(new URLSearchParams(window.location.search).get("pageDelay")) || 0))
const scrollPaging = createScrollDemoPaging(scrollFixtures, renderBuffer, pageDelayMs)
const activityBuffer = createChatActivityBuffer("")
const usageBuffer = createChatContextUsageBuffer({ used: 48260, limit: 200000 })
const menuData: ChatContainerMenuData = {
  models: [
    { model_id: "gpt-6", name: "GPT-6", provider: "OpenAI", context_limit: 128000, reasoning_efforts: ["low", "medium", "high", "xhigh"], reasoning_effort: "high" },
    { model_id: "deepseek-reasoner", name: "DeepSeek R1", provider: "DeepSeek", context_limit: 1000000, reasoning_efforts: ["low", "high"] },
    { model_id: "bonsai-2", name: "Bonsai 2", provider: "Bonsai", context_limit: 64000 },
  ],
  activeModelId: "gpt-6",
  contextUsageBuffer: usageBuffer,
}
/** Caller owns which permissions exist, their labels and the initial choice. */
const composerItems: readonly ChatComposerItem[] = [
  ...menuItems(menuData),
  { kind: "select", placement: "permission", id: "access", label: "Permission", selectedIndex: 0,
    options: [
      { label: "Ask first", description: "Ask before sensitive tools", value: "approval_required" },
      { label: "Full access", description: "Read, write and network", value: "full_access" },
      { label: "Read only", description: "Read only, no network", value: "read_only" },
    ] },
]
/** Demo actions only; real callers supply the list and implement callbacks. */
const addPanelItems: readonly ChatComposerAddItem[] = [
  { id: "upload", icon: "file-plus-2", label: "Thêm ảnh & tệp", description: "Tải lên từ máy tính" },
  { id: "library", icon: "folder-open", label: "Thêm từ thư viện", description: "Duyệt và tìm kiếm các tệp của bạn" },
  { id: "create-image", icon: "file", label: "Tạo ảnh", description: "Trực quan hóa mọi thứ" },
  { id: "web", icon: "globe", label: "Tìm kiếm trên mạng", description: "Tìm thông tin và tin tức theo thời gian thực" },
  { id: "research", icon: "brain", label: "Nghiên cứu sâu", description: "Nhận báo cáo chi tiết" },
  { id: "sketch", icon: "pencil", label: "Phác thảo", description: "Vẽ và đính kèm ảnh" },
  { id: "coding", icon: "command", label: "tool_coding", description: "Đọc, sửa file và chạy lệnh trong workspace local" },
  { id: "gmail", icon: "file", label: "Gmail", description: "Read and manage Gmail" },
  { id: "github", icon: "folder-code", label: "GitHub", description: "Triage PRs, issues, CI, and publish flows" },
]
const primaryRepo = "D:\\homegrowh_harness"
const todoDemoTasks: readonly TodoTask[] = [
  { content: "Xác định yêu cầu và phạm vi", priority: "high", status: "completed" },
  { content: "Thiết kế popup Todo theo renderer của tool", priority: "high", status: "completed" },
  { content: "Kiểm tra các trạng thái công việc", priority: "medium", status: "in_progress" },
  { content: "Kiểm thử và xem trước", priority: "low", status: "pending" },
]
const todoDemoToolId = "todo-popup-demo-tool"
const todoDemoPermissionId = "todo-popup-demo-permission"
const todoDemoApproval: WorkspaceAccessApprovalView = {
  requestId: "todo-demo-approval", conversationId: "todo-progress", sendId: "todo-demo-send",
  toolCallId: "todo-demo-access-call", path: "D:\\demo-external-workspace",
  reason: "Demo giao diện — không cấp quyền cho thư mục thật.",
}
function todoPreviewRows(tasks: readonly TodoTask[]): ChatRenderItem[] {
  return [
    { id: "todo-popup-demo-user", type: "user", content: "Hiển thị Todo tool ngay trên composer và giữ nguyên lịch sử tool." },
    { id: todoDemoToolId, type: "tool", name: "todowrite", payload: { todos: [...tasks], success: true } },
    { id: "todo-popup-demo-reply", type: "reply", content: "Dùng **Bước tiếp** để cập nhật Todo, hoặc **Thử xin quyền** để kiểm tra hai popup xếp chồng." },
  ]
}
if (initialDemoId === "todo-progress") renderBuffer.append(todoPreviewRows(todoDemoTasks))
type DemoRepository = Pick<NavigationRepository, "path" | "name">
type DemoConversation = Omit<NavigationConversation, "kind"> & { repositoryPath: string | null }
const initialRepositories: DemoRepository[] = [
  { path: primaryRepo, name: "homegrowh_harness" },
  { path: "D:\\md_ai", name: "md_ai" },
  { path: "D:\\tools", name: "tools" },
]
const initialConversations: DemoConversation[] = [
  { id: "todo-progress", title: "Todo Tool Popup · demo", repositoryPath: primaryRepo },
  { id: "scroll-stress", title: "Demo scroll · 4.000 rows", repositoryPath: primaryRepo },
  { id: "tool-gallery", title: "Demo hội thoại · đầy đủ tool", repositoryPath: primaryRepo },
  { id: "tool-lifecycle", title: "Demo handle · gradient và kết quả", repositoryPath: primaryRepo },
  { id: "architecture", title: "Kiểm tra kiến trúc Session", repositoryPath: primaryRepo },
  { id: "sandbox", title: "Windows Sandbox - quyền truy cập", repositoryPath: primaryRepo },
  { id: "cancel", title: "Sửa luồng Cancel Session", repositoryPath: primaryRepo },
  { id: "mcp", title: "MCP client và tool registry", repositoryPath: primaryRepo },
  { id: "terminal", title: "TerminalRun / TerminalWrite · live stream", repositoryPath: primaryRepo },
  { id: "compaction", title: "Compaction và event ordering", repositoryPath: primaryRepo },
  { id: "db", title: "Database schema & migration", repositoryPath: primaryRepo },
  { id: "md-reference", title: "Giao diện chat React", repositoryPath: "D:\\md_ai" },
  { id: "md-scroll", title: "Thread scrollbar", repositoryPath: "D:\\md_ai" },
  { id: "tool-check", title: "Run tools", repositoryPath: "D:\\tools" },
  { id: "general", title: "Cuộc trò chuyện chung", repositoryPath: null, createdAtLabel: "Hôm nay" },
  { id: "question", title: "Câu hỏi về MCP", repositoryPath: null, createdAtLabel: "Hôm qua" },
]
function Demo() {
  const [repositories, setRepositories] = useState(initialRepositories)
  const [conversations, setConversations] = useState(initialConversations)
  const [navigationState] = useState(() => createConversationNavigationState(initialDemoId, primaryRepo))
  const [todoTasks, setTodoTasks] = useState<readonly TodoTask[]>(todoDemoTasks)
  const [todoConsentPending, setTodoConsentPending] = useState(false)
  const updateTodoPreview = (tasks: readonly TodoTask[]) => {
    setTodoTasks(tasks)
    renderBuffer.update(todoDemoToolId, {
      id: todoDemoToolId, type: "tool", name: "todowrite", payload: { todos: [...tasks], success: true },
    })
  }
  const advanceTodo = () => {
    const activeIndex = todoTasks.findIndex(task => task.status === "in_progress")
    if (activeIndex < 0) return
    const nextIndex = todoTasks.findIndex((task, index) => index > activeIndex && task.status === "pending")
    updateTodoPreview(todoTasks.map((task, index) =>
      index === activeIndex ? { ...task, status: "completed" }
        : index === nextIndex ? { ...task, status: "in_progress" } : task))
  }
  const previewTodoConsent = () => {
    if (todoConsentPending) return
    const request: ChatRenderItem = {
      id: todoDemoPermissionId, type: "tool", name: "RequestWorkspaceAccess",
      callId: todoDemoApproval.toolCallId,
      payload: { path: todoDemoApproval.path, reason: todoDemoApproval.reason, status: "running" },
    }
    if (!renderBuffer.update(todoDemoPermissionId, request)) renderBuffer.push(request)
    setTodoConsentPending(true)
  }
  const decideTodoConsent = (requestId: string, allow: boolean) => {
    if (requestId !== todoDemoApproval.requestId || !todoConsentPending) return
    setTodoConsentPending(false)
    renderBuffer.update(todoDemoPermissionId, {
      id: todoDemoPermissionId, type: "tool", name: "RequestWorkspaceAccess",
      callId: todoDemoApproval.toolCallId,
      payload: { path: todoDemoApproval.path, status: "completed",
        decision: allow ? "approved" : "denied", success: allow },
    })
  }
  const { conversationId: current, repositoryPath: repoPath } = useSyncExternalStore(
    navigationState.subscribe, navigationState.snapshot, navigationState.snapshot)
  // The demo caller assembles the ordered item tree; the navigation renders it verbatim.
  const navigationItems: ConversationNavigationItem[] = [
    ...repositories.map((repository): NavigationRepository => ({
      kind: "repository", ...repository,
      conversations: conversations.filter((item) => item.repositoryPath === repository.path)
        .map(({ id, title, createdAtLabel }): NavigationConversation =>
          ({ kind: "conversation", id, title, createdAtLabel })),
    })),
    ...conversations.filter((item) => item.repositoryPath === null)
      .map(({ id, title, createdAtLabel }): NavigationConversation =>
        ({ kind: "conversation", id, title, createdAtLabel })),
  ]
  const compactionTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancelTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const terminalStreamTimer = useRef<ReturnType<typeof setInterval> | null>(null)
  const stopCompactionDemo = () => {
    if (compactionTimer.current !== null) clearTimeout(compactionTimer.current)
    compactionTimer.current = null
  }
  const stopCancelDemo = () => {
    if (cancelTimer.current !== null) clearTimeout(cancelTimer.current)
    cancelTimer.current = null
  }
  const stopTerminalStreamDemo = () => {
    if (terminalStreamTimer.current !== null) clearInterval(terminalStreamTimer.current)
    terminalStreamTimer.current = null
  }
  const startTerminalStreamDemo = (
    run: ReturnType<typeof createToolHandle<"TerminalRun">>,
    write: ReturnType<typeof createToolHandle<"TerminalWrite">>,
  ) => {
    stopTerminalStreamDemo()
    let frame = 0
    let runOutput = "\x1b[36m$ bun test --watch\x1b[0m\r\n"
    let writeOutput = "\x1b[33m$ bun run build --watch\x1b[0m\r\n"
    const runMessages = [
      "\x1b[32mPASS\x1b[0m render-tool.test.tsx",
      "\x1b[32mPASS\x1b[0m terminal-stream.test.tsx",
      "\x1b[36mINFO\x1b[0m Watching for changes...",
    ]
    const writeMessages = [
      "\x1b[36mINFO\x1b[0m Compiling TypeScript...",
      "\x1b[32mDONE\x1b[0m Renderer built successfully",
      "\x1b[33mWAIT\x1b[0m Watching source files...",
    ]
    const stream = () => {
      // Retain bounded cumulative ANSI snapshots just like the Host stream contract.
      if (runOutput.length > 24_000 || writeOutput.length > 24_000) {
        runOutput = "\x1b[36m$ bun test --watch\x1b[0m\r\n"
        writeOutput = "\x1b[33m$ bun run build --watch\x1b[0m\r\n"
      }
      runOutput += runMessages[frame % runMessages.length] + "\x1b[90m [" + (frame + 1) + "]\x1b[0m\r\n"
      writeOutput += writeMessages[frame % writeMessages.length] + "\x1b[90m [" + (frame + 1) + "]\x1b[0m\r\n"
      const acceptedRun = run.update({ stream: { ansiBase64: btoa(runOutput), completed: false } })
      const acceptedWrite = write.update({ stream: { ansiBase64: btoa(writeOutput), completed: false } })
      if (!acceptedRun || !acceptedWrite) stopTerminalStreamDemo()
      frame++
    }
    stream()
    terminalStreamTimer.current = setInterval(stream, 900)
  }
  useEffect(() => () => { stopCompactionDemo(); stopCancelDemo(); stopTerminalStreamDemo() }, [])
  const selected = conversations.find((conversation) => conversation.id === current)
  const inputBuffer = { push(input: ChatInput) {
    const append = (item: ChatRenderItem) => {
      if (current === "scroll-stress") scrollPaging.appendLatest(item)
      else renderBuffer.push(item)
    }
    if (input.text.trim() === "/cancel") {
      stopCancelDemo()
      const handle = createToolHandle(current === "scroll-stress" ? scrollPaging.toolBuffer : renderBuffer, {
        id: input.id, type: "tool", name: "cancel", payload: { status: "running" },
      })
      activityBuffer.set("")
      cancelTimer.current = setTimeout(() => {
        handle.finish()
        cancelTimer.current = null
      }, 1100)
      return
    }
    append({ id: input.id, type: "user", content: input.text })
    const thinkingHandle = createThinkingHandle(current === "scroll-stress" ? scrollPaging.toolBuffer : renderBuffer,
      input.id + "-thinking")
    thinkingHandle.update("Processing the request in the standalone UI demo.")
    activityBuffer.set("")
    setTimeout(() => {
      thinkingHandle.finish("Finished processing the demo request.")
      append({ id: input.id + "-reply", type: "reply", content: "This is a **standalone UI demonstration**. Your message was handled locally in the renderer; no Host, model or backend was called." })
      activityBuffer.set("")
    }, 2200)
  } }
  const select = (id: string) => {
    const target = conversations.find((conversation) => conversation.id === id)
    if (!target) return
    stopCompactionDemo()
    stopCancelDemo()
    stopTerminalStreamDemo()
    navigationState.open(id, target.repositoryPath)
    activityBuffer.set("")
    if (id === "scroll-stress") {
      scrollPaging.reset()
      return
    }
    renderBuffer.clear()
    setTodoConsentPending(false)
    if (id === "todo-progress") {
      setTodoTasks(todoDemoTasks)
      renderBuffer.append(todoPreviewRows(todoDemoTasks))
      return
    }
    if (id === "terminal") {
      renderBuffer.push({ id: "terminal-live-user", type: "user",
        content: "Preview TerminalRun and TerminalWrite streaming ANSI output while both remain running." })
      const run = createToolHandle(renderBuffer, {
        id: "terminal-live-run", type: "tool", name: "TerminalRun",
        payload: { action: "run", arguments: { command: "bun test --watch" },
          result: { terminalId: "demo-terminal-run", commandId: 1 }, success: true },
      })
      const write = createToolHandle(renderBuffer, {
        id: "terminal-live-write", type: "tool", name: "TerminalWrite",
        payload: { action: "write", arguments: { terminalId: "demo-terminal-write", command: "bun run build --watch" },
          result: { terminalId: "demo-terminal-write", commandId: 2 }, success: true },
      })
      startTerminalStreamDemo(run, write)
      return
    }
    if (id === "tool-lifecycle") {
      renderBuffer.push({ id: "lifecycle-user", type: "user", content: "Chạy tool: giữ nguyên mỗi dòng từ running đến result." })
      const thinkingHandle = createThinkingHandle(renderBuffer, "lifecycle-thinking")
      thinkingHandle.update("Inspecting tools and the local UI lifecycle.")
      const read = createToolHandle(renderBuffer, {
        id: "lifecycle-read", type: "tool", name: "read",
        payload: { path: "src/chat_container/types.ts", start: 1, offset: 0, limit: 120, status: "running" },
      })
      const edit = createToolHandle(renderBuffer, {
        id: "lifecycle-edit", type: "tool", name: "edit",
        payload: { path: "src/example.ts" },
      })
      const write = createToolHandle(renderBuffer, {
        id: "lifecycle-write", type: "tool", name: "write",
        payload: { path: "src/new-file.ts" },
      })
      const shell = createToolHandle(renderBuffer, {
        id: "lifecycle-shell", type: "tool", name: "Shell",
        payload: { command: "bun test --watch", output: "\u001b[36mWatching for changes...\u001b[0m\n" },
      })
      const terminalRun = createToolHandle(renderBuffer, {
        id: "lifecycle-run", type: "tool", name: "TerminalRun",
        payload: { action: "run", arguments: { command: "bun test" }, result: null, success: true },
      })
      const terminalWrite = createToolHandle(renderBuffer, {
        id: "lifecycle-terminal-write", type: "tool", name: "TerminalWrite",
        payload: { action: "write", arguments: { command: "bun run build", terminalId: "demo-terminal" }, result: null, success: true },
      })
      startTerminalStreamDemo(terminalRun, terminalWrite)
      const glob = createToolHandle(renderBuffer, {
        id: "lifecycle-glob", type: "tool", name: "glob",
        payload: { pattern: "**/*.ts", path: "src", success: true, result: null },
      })
      const summary = createToolHandle(renderBuffer, {
        id: "lifecycle-summary", type: "tool", name: "summary", payload: { status: "running" },
      })
      compactionTimer.current = setTimeout(() => {
        thinkingHandle.finish("Finished inspecting the lifecycle of each tool.")
        read.finish({ status: "completed" })
        edit.finish({ oldContent: "const count = 1", newContent: "const count = 2", startLine: 1, context: 0, success: true })
        write.finish({ content: "export const ready = true\n", success: true })
        shell.finish({ output: "\u001b[32m72 pass\u001b[0m\n0 fail\n" })
        glob.finish({ result: { title: "Files", metadata: { count: 2, truncated: false }, output: "src/main.ts\nsrc/index.ts" } })
        summary.finish()
        compactionTimer.current = null
      }, 3200)
      return
    }
    if (id === "tool-gallery" || id === "compaction") {
      // Fixtures retain distinct state cases for tests, but the actual demo uses one cancel handle.
      let galleryCancel: ReturnType<typeof createToolHandle<"cancel">> | undefined
      if (id === "tool-gallery") {
        let galleryRun: ReturnType<typeof createToolHandle<"TerminalRun">> | undefined
        let galleryWrite: ReturnType<typeof createToolHandle<"TerminalWrite">> | undefined
        const pending: ChatRenderItem[] = []
        const flush = () => {
          if (pending.length) renderBuffer.append(pending.splice(0))
        }
        for (const item of toolFixtures) {
          if (item.id === "demo-summary" || item.id === "demo-cancel") continue
          if (item.type === "tool" && item.name === "TerminalRun" && item.id === "demo-terminal-run") {
            flush()
            galleryRun = createToolHandle(renderBuffer, {
              id: item.id, type: "tool", name: "TerminalRun",
              payload: { ...item.payload, seconds: undefined, result: { terminalId: "term-demo-01", commandId: 1 } },
            })
          } else if (item.type === "tool" && item.name === "TerminalWrite" && item.id === "demo-terminal-write") {
            flush()
            galleryWrite = createToolHandle(renderBuffer, {
              id: item.id, type: "tool", name: "TerminalWrite",
              payload: { ...item.payload, seconds: undefined, result: { terminalId: "term-demo-01", commandId: 2 } },
            })
          } else if (item.id === "demo-cancel-running") {
            flush()
            galleryCancel = createToolHandle(renderBuffer, {
              id: item.id, type: "tool", name: "cancel", payload: { status: "running" },
            })
          } else pending.push(item)
        }
        flush()
        if (!galleryRun || !galleryWrite) throw new Error("Terminal demo fixtures missing")
        startTerminalStreamDemo(galleryRun, galleryWrite)
      } else renderBuffer.append([{ id: "compaction-user", type: "user", content: "Theo dõi compaction trên cùng một dòng." }])
      const handle = createCompactionHandle(renderBuffer,
        id === "tool-gallery" ? "demo-summary-running" : "compaction-live")
      compactionTimer.current = setTimeout(() => {
        handle.finish({ seconds: 4 })
        galleryCancel?.finish()
        compactionTimer.current = null
      }, 1600)
      return
    }
    if (id === "cancel") {
      renderBuffer.push({ id: "cancel-preview-user", type: "user", content: "Dừng phiên hiện tại." })
      const handle = createToolHandle(renderBuffer, {
        id: "cancel-preview", type: "tool", name: "cancel", payload: { status: "running" },
      })
      cancelTimer.current = setTimeout(() => {
        handle.finish()
        cancelTimer.current = null
      }, 1100)
      return
    }
    renderBuffer.append(id === "architecture" ? architectureConversation : [
      { id: id + "-u", type: "user", content: "Kiểm tra giúp tôi phần " + target.title },
      { id: id + "-a", type: "reply", content: "## " + target.title + "\n\nĐây là nội dung **mẫu giao diện** nhằm kiểm tra vùng conversation. Không có kết nối đến Host hoặc Session." },
    ])
  }
  const newChat = (repositoryPath: string | null) => {
    stopCompactionDemo()
    stopCancelDemo()
    stopTerminalStreamDemo()
    const id = "demo-conversation-" + (conversations.length + 1)
    setConversations((items) => [{ id, title: "Đoạn chat mới", repositoryPath, createdAtLabel: "Bây giờ" }, ...items])
    navigationState.open(id, repositoryPath)
    renderBuffer.clear()
    setTodoConsentPending(false)
    activityBuffer.set("")
  }
  const addRepository = () => {
    const name = window.prompt("Nhập đường dẫn repository (chỉ lưu trong bản demo)")
    if (!name?.trim()) return
    const path = name.trim()
    setRepositories((items) => items.some((item) => item.path.toLowerCase() === path.toLowerCase())
      ? items : [...items, { path, name: path.split(/[\\/]/).filter(Boolean).at(-1) ?? path }])
  }
  const navigationRequests: ConversationNavigationRequestBuffer = { push(request) {
    switch (request.type) {
      case "select_conversation": select(request.conversationId); return
      case "new_conversation":
      case "create_conversation": newChat(request.repositoryPath); return
      case "rename_conversation":
         setConversations(items => items.map(item => item.id === request.conversationId
           ? { ...item, title: request.title } : item))
         return
       case "copy_conversation_title": {
         const conversation = conversations.find(item => item.id === request.conversationId)
         if (conversation) void navigator.clipboard?.writeText(conversation.title)
         return
       }
       case "add_repo": addRepository(); return
    }
  } }
  return <div className="hh-ui md-ai-demo">
    <main className="md-demo-main">
      {current === "scroll-stress" && <ScrollLab/>}
      {current === "todo-progress" && <header className="md-demo-header">
        <span className="md-demo-header-icon"><Icon name="list-todo" size={17}/></span>
        <strong className="md-demo-title">Điều khiển Todo demo</strong>
        <div className="md-demo-todo-actions" aria-label="Mô phỏng Todo tool">
          <button type="button" onClick={advanceTodo}
            disabled={!todoTasks.some(task => task.status === "in_progress")}>Bước tiếp</button>
          <button type="button" onClick={() => updateTodoPreview(todoDemoTasks)}>Đặt lại</button>
          <button type="button" onClick={previewTodoConsent} disabled={todoConsentPending}>Thử xin quyền</button>
        </div>
      </header>}
      <div className="md-demo-chat">
        <ConversationSplitLayout navigation={{ items: navigationItems, state: navigationState, requestBuffer: navigationRequests }}>
        <ChatContainer {...({ composerComponent: ChatComposer } satisfies Pick<CurrentChatContainerOptions, "composerComponent">)} selectionCore={selectionCore} key={current ?? "new"} renderBuffer={renderBuffer} inputBuffer={inputBuffer} scrollMode="tui"
          conversationId={current ?? undefined} conversationTitle={selected?.title ?? "Đoạn chat mới"} canSend={current !== null}
          workspacePath={repoPath ?? undefined}
          requestBuffer={current === "scroll-stress" ? scrollPaging.requestBuffer : undefined}
          composerItems={composerItems} addPanelItems={addPanelItems}
           pendingWorkspaceAccess={current === "todo-progress" && todoConsentPending ? [todoDemoApproval] : []}
           onWorkspaceAccessDecision={current === "todo-progress" ? decideTodoConsent : undefined}
          onAddPanelSelect={(id) => {
            const item = addPanelItems.find((entry) => entry.id === id)
            if (!item) return
            const notice: ChatRenderItem = {
              id: `demo-add-${Date.now()}`, type: "reply",
              content: `**${item.label}** was selected. The demo only sends the item ID to its caller; no external action is connected.`,
            }
            if (current === "scroll-stress") scrollPaging.appendLatest(notice)
            else renderBuffer.push(notice)
          }}
          activityBuffer={activityBuffer}
          placeholder="Nhập yêu cầu hoặc dùng / để chọn lệnh…"/>
        </ConversationSplitLayout>
      </div>
    </main>
  </div>
}
createRoot(document.getElementById("root")!).render(
  ["work-duration", "work-duration-sdk"].includes(
    new URLSearchParams(window.location.search).get("demo") ?? "")
    ? <WorkSessionTimerDemo/> : <Demo/>)
