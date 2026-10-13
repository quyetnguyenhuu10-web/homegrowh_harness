import { createRoot } from "react-dom/client"
import { useState } from "react"
import { ChatContainer, ConversationNavigation, createChatActivityBuffer, createChatContextUsageBuffer, createChatRenderBuffer, Icon } from "../src/index.js"
import type { ChatRenderItem, ChatInput, ChatContainerMenuData } from "../src/index.js"
import type { NavigationConversation, NavigationRepository } from "../src/index.js"
import "../src/chat_container/styles.css"
import "./shell.css"
import { toolFixtures } from "./tool-fixtures.js"
import { scrollFixtures } from "./scroll-fixtures.js"
import { createScrollDemoPaging, SCROLL_PAGE_SIZE } from "./scroll-paging.js"

const conversation: ChatRenderItem[] = [
  { id: "u1", type: "user", content: "Review the project architecture and suggest how to keep tools isolated from the host." },
  { id: "t1", type: "thinking", content: "Inspecting the current module boundaries and public contracts.", seconds: 8 },
  { id: "a1", type: "reply", content: "## Architecture review\n\nYour guiding principle — **libraries never depend; everything else composes** — is a strong fit for the current design.\n\nThe central goal is to keep tools self-contained and let the Session coordinate them through a small contract.\n\n- **Tool registry** owns names and schemas\n- **Session** owns orchestration and lifecycle\n- **Host** owns the user experience and persistence" },
  { id: "tool1", type: "tool", name: "read", payload: { filePath: "package/tools/src/registry/index.ts", offset: 0, limit: 120, output: "export class ToolRegistry {\n  private readonly tools = new Map();\n}", success: true } },
  { id: "tool2", type: "tool", name: "shell", payload: { description: "Verify module boundaries", command: "bun test", output: "✓ 57 tests passed\n0 failures" } },
  { id: "a2", type: "reply", content: "### Recommended boundary\n\nKeep the **MCP client** as its own plugin. It should expose tool definitions and invocation results, while the existing agent loop remains unaware of transport details.\n\n\`Session → Tool Registry → MCP adapter\`\n\nThis preserves the architecture without introducing new dependencies between libraries." },
  { id: "cancel", type: "tool", name: "cancel", payload: { status: "completed" } },
]
const renderBuffer = createChatRenderBuffer(scrollFixtures.slice(-SCROLL_PAGE_SIZE))
const scrollPaging = createScrollDemoPaging(scrollFixtures, renderBuffer)
const activityBuffer = createChatActivityBuffer("")
const usageBuffer = createChatContextUsageBuffer({ used: 48260, limit: 200000 })
const menuData: ChatContainerMenuData = {
  models: [
    { model_id: "gpt-6", name: "GPT-6", provider: "OpenAI", reasoning_efforts: ["low", "medium", "high", "xhigh"], reasoning_effort: "high" },
    { model_id: "deepseek-reasoner", name: "DeepSeek R1", provider: "DeepSeek", reasoning_efforts: ["low", "high"] },
    { model_id: "bonsai-2", name: "Bonsai 2", provider: "Bonsai" },
  ],
  activeModelId: "gpt-6",
  accessOptions: [
    { id: "approval_required", description: "Ask before using sensitive tools" },
    { id: "full_access", description: "Read, write and network allowed" },
    { id: "read_only", description: "Read only, network disabled" },
  ],
  activeAccessId: "approval_required",
  contextUsageBuffer: usageBuffer,
}
const primaryRepo = "D:\\homegrowh_harness"
const initialRepositories: NavigationRepository[] = [
  { path: primaryRepo, name: "homegrowh_harness" },
  { path: "D:\\md_ai", name: "md_ai" },
  { path: "D:\\tools", name: "tools" },
]
const initialConversations: NavigationConversation[] = [
  { id: "scroll-stress", title: "Demo scroll · 4.000 rows", repositoryPath: primaryRepo },
  { id: "tool-gallery", title: "Demo hội thoại · đầy đủ tool", repositoryPath: primaryRepo },
  { id: "architecture", title: "Kiểm tra kiến trúc Session", repositoryPath: primaryRepo },
  { id: "sandbox", title: "Windows Sandbox - quyền truy cập", repositoryPath: primaryRepo },
  { id: "cancel", title: "Sửa luồng Cancel Session", repositoryPath: primaryRepo },
  { id: "mcp", title: "MCP client và tool registry", repositoryPath: primaryRepo },
  { id: "terminal", title: "Terminal tool, stdin và Ctrl+C", repositoryPath: primaryRepo },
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
  const [current, setCurrent] = useState<string | null>("scroll-stress")
  const [repoPath, setRepoPath] = useState<string | null>(primaryRepo)
  const [rightPane, setRightPane] = useState<string | null>(null)
  const selected = conversations.find((conversation) => conversation.id === current)
  const inputBuffer = { push(input: ChatInput) {
    const append = (item: ChatRenderItem) => {
      if (current === "scroll-stress") scrollPaging.appendLatest(item)
      else renderBuffer.push(item)
    }
    if (input.text.trim() === "/cancel") {
      append({ id: input.id, type: "tool", name: "cancel", payload: { status: "running" } })
      activityBuffer.set("Đang đóng phiên")
      setTimeout(() => {
        renderBuffer.update(input.id, { id: input.id, type: "tool", name: "cancel", payload: { status: "completed" } })
        activityBuffer.set("")
      }, 1100)
      return
    }
    append({ id: input.id, type: "user", content: input.text })
    activityBuffer.set("Thinking")
    setTimeout(() => {
      append({ id: input.id + "-reply", type: "reply", content: "This is a **standalone UI demonstration**. Your message was handled locally in the renderer; no Host, model or backend was called." })
      activityBuffer.set("")
    }, 650)
  } }
  const select = (id: string) => {
    const target = conversations.find((conversation) => conversation.id === id)
    if (!target) return
    setCurrent(id)
    setRepoPath(target.repositoryPath)
    activityBuffer.set("")
    if (id === "scroll-stress") {
      scrollPaging.reset()
      return
    }
    renderBuffer.clear()
    renderBuffer.append(id === "architecture" ? conversation : id === "tool-gallery" ? toolFixtures : [
      { id: id + "-u", type: "user", content: "Kiểm tra giúp tôi phần " + target.title },
      { id: id + "-a", type: "reply", content: "## " + target.title + "\n\nĐây là nội dung **mẫu giao diện** nhằm kiểm tra vùng conversation. Không có kết nối đến Host hoặc Session." },
    ])
  }
  const newChat = (repositoryPath: string | null) => {
    const id = "demo-conversation-" + (conversations.length + 1)
    setConversations((items) => [{ id, title: "Đoạn chat mới", repositoryPath, createdAtLabel: "Bây giờ" }, ...items])
    setCurrent(id)
    setRepoPath(repositoryPath)
    renderBuffer.clear()
    activityBuffer.set("")
  }
  const addRepository = () => {
    const name = window.prompt("Nhập đường dẫn repository (chỉ lưu trong bản demo)")
    if (!name?.trim()) return
    const path = name.trim()
    setRepositories((items) => items.some((item) => item.path.toLowerCase() === path.toLowerCase())
      ? items : [...items, { path, name: path.split(/[\\/]/).filter(Boolean).at(-1) ?? path }])
  }
  return <div className="hh-ui md-ai-demo">
    <ConversationNavigation repositories={repositories} conversations={conversations}
      activeConversationId={current} activeRepositoryPath={repoPath}
      onSelectConversation={select} onNewConversation={newChat} onAddRepository={addRepository}
      onExploreRepository={(path) => setRightPane("Explorer: " + path)}
      onOpenLibrary={() => setRightPane("Thư viện · UI preview")}
      onOpenSettings={() => setRightPane("Cài đặt · UI preview")}/>
    <main className="md-demo-main">
      <header className="md-demo-header">
        <span className="md-demo-header-icon"><Icon name={repoPath ? "folder-code" : "messages-square"} size={17}/></span>
        <strong className="md-demo-title">{selected?.title ?? "Đoạn chat mới"}</strong>
        <div className="md-demo-header-actions">
          <button type="button" className="md-demo-header-btn" title="Explorer"
            onClick={() => setRightPane(rightPane ? null : "Explorer: " + (repoPath ?? "Workspace"))}>
            <Icon name="compass" size={16}/>
          </button>
          <button type="button" className="md-demo-header-btn" title="Terminal"
            onClick={() => setRightPane(rightPane ? null : "Terminal · UI preview")}>
            <Icon name="command" size={16}/>
          </button>
          <button type="button" className="md-demo-header-btn" title="Đóng/mở bảng bên phải"
            onClick={() => setRightPane(rightPane ? null : "Bảng bên phải · UI preview")}>
            <Icon name="panel" size={17}/>
          </button>
        </div>
      </header>
      <div className="md-demo-chat">
        <ChatContainer key={current ?? "new"} renderBuffer={renderBuffer} inputBuffer={inputBuffer}
          workspacePath={repoPath ?? undefined}
          requestBuffer={current === "scroll-stress" ? scrollPaging.requestBuffer : undefined}
          menuData={menuData} activityBuffer={activityBuffer}
          placeholder="Nhập yêu cầu hoặc dùng / để chọn lệnh…"/>
      </div>
    </main>
    {rightPane && <aside className="md-demo-right" aria-label="Preview panel">
      <header><strong>{rightPane}</strong><button type="button" title="Đóng" onClick={() => setRightPane(null)}><Icon name="close" size={16}/></button></header>
      <div>Panel minh họa giao diện. Chưa nối vào ứng dụng.</div>
    </aside>}
  </div>
}
createRoot(document.getElementById("root")!).render(<Demo/>)
