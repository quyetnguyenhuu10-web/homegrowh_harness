import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "happy-dom"
// Exercise the installed artifact used by the application, not SDK source aliases.
import { renderTool } from "@hh/chat-ui-react"
import { getLocale, setLocale } from "@hh/chat-ui-react/locale"

async function withDom(run: (f: {
  host: HTMLElement; render(node: ReactNode): Promise<void>; toggle(): Promise<void>
}) => Promise<void>) {
  const win = new Window(), before = getLocale()
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement", "MutationObserver", "IS_REACT_ACT_ENVIRONMENT"]
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "window" ? win : win[name as keyof Window] })
  const element = win.document.createElement("div")
  win.document.body.append(element)
  const host = element as unknown as HTMLElement, root = createRoot(host)
  setLocale("vi")
  try {
    await run({ host,
      async render(node) { await act(async () => { root.render(node); await Bun.sleep(5) }) },
      async toggle() { await act(async () => { host.querySelector<HTMLButtonElement>(".tool-header")!.click(); await Bun.sleep(5) }) },
    })
  } finally {
    await act(async () => { root.unmount(); await Bun.sleep(5) })
    setLocale(before)
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    await win.happyDOM.close()
  }
}

test("installed SendMessage previews one ellipsized row and opens a full terminal-style message bubble", async () => {
  await withDom(async f => {
    const payload = { conversationId: "agent-b", text: "First line\n<script>not executable</script>" }
    await f.render(renderTool("SendMessage", payload, undefined, "running"))
    expect(f.host.querySelector(".tool-title")?.textContent).toBe("Đang gửi tin nhắn cho hội thoại agent-b")
    expect(f.host.querySelector('[data-tool-icon="bots"] svg')).not.toBeNull()
    expect(f.host.querySelectorAll('[data-tool-icon="bots"] svg rect')).toHaveLength(2)
    expect(f.host.querySelector(".send-message__preview")?.textContent).toBe(payload.text)
    expect(f.host.querySelector(".shell-tool__chevron")).not.toBeNull()
    expect(f.host.querySelector(".tool-header")?.getAttribute("aria-expanded")).toBe("false")
    expect(f.host.querySelector(".send-message__bubble")).toBeNull()
    await f.toggle()
    expect(f.host.querySelector(".send-message__preview")).toBeNull()
    expect(f.host.querySelector(".shell-tool__bubble.send-message__details")).not.toBeNull()
    expect(f.host.querySelector(".send-message__bubble")?.textContent).toBe(payload.text)
    expect(f.host.querySelector("script")).toBeNull()
    await f.toggle()
    await f.render(renderTool("SendMessage", { ...payload, success: true }, undefined, "completed"))
    expect(f.host.querySelector(".tool-title")?.textContent).toBe("Đã gửi tin nhắn cho hội thoại agent-b")
    expect(f.host.querySelector(".send-message__preview")?.textContent).toBe(payload.text)
    await f.toggle()
    expect(f.host.querySelector(".send-message__bubble")?.textContent).toBe(payload.text)
    await f.toggle()
    expect(f.host.querySelector(".send-message__bubble")).toBeNull()
  })
})

test("installed SendMessage failure never claims sent and exposes the original error", async () => {
  await withDom(async f => {
    await f.render(renderTool("SendMessage", { conversationId: "agent-b", text: "Task", success: false,
      failureMessage: "Target conversation must belong to the same repository" }, undefined, "completed"))
    expect(f.host.textContent).not.toContain("Đã gửi")
    await f.toggle()
    expect(f.host.querySelector('[role="alert"]')?.textContent).toContain("same repository")
  })
})

test("installed SendMessage multi-target keeps each partial delivery and failure visible", async () => {
  await withDom(async f => {
    await f.render(renderTool("SendMessage", { conversationIds: ["a", "b"], text: "Task", success: true,
      deliveries: [
        { conversationId: "a", value: { conversationId: "a", delivery: "send" }, error: null },
        { conversationId: "b", value: null, error: { message: "Repo mismatch" } },
      ] }, undefined, "completed"))
    expect(f.host.textContent).toContain("1/2")
    await f.toggle()
    expect(f.host.querySelector('[data-delivery-status="sent"]')?.textContent).toContain("hội thoại a")
    expect(f.host.querySelector('[data-delivery-status="failed"]')?.textContent).toContain("Repo mismatch")
    expect(f.host.querySelector('[data-delivery-status="failed"]')?.textContent).not.toContain("Đã gửi")
  })
})

test("installed SendMessage all-target failure does not claim sent", async () => {
  await withDom(async f => {
    await f.render(renderTool("SendMessage", { conversationIds: ["b"], text: "Task", success: true,
      deliveries: [{ conversationId: "b", value: null, error: { message: "Rejected" } }] }, undefined, "completed"))
    expect(f.host.textContent).not.toContain("Đã gửi")
  })
})

test("SendMessage keeps very long text intact, ellipsizes only the preview, and never creates a nested scroller", async () => {
  const longText = "Message " + "rất dài ".repeat(1200) + "\nSecond line\n" + "x".repeat(4000)
  await withDom(async f => {
    await f.render(renderTool("SendMessage", { conversationId: "agent-long", text: longText,
      success: true }, undefined, "completed"))
    expect(f.host.querySelector(".send-message__preview")?.textContent).toBe(longText)
    expect(f.host.querySelector(".send-message__bubble")).toBeNull()
    await f.toggle()
    expect(f.host.querySelector(".send-message__preview")).toBeNull()
    expect(f.host.querySelector(".send-message__bubble")?.textContent).toBe(longText)
    expect(f.host.querySelector(".shell-tool__bubble.send-message__details")).not.toBeNull()
    await f.toggle()
    expect(f.host.querySelector(".send-message__bubble")).toBeNull()
  })
  const css = readFileSync(new URL("../../../package/chat-ui-react/src/presentation/tools/send_message/styles.css", import.meta.url), "utf8")
  expect(css).toMatch(/\.send-message__preview\s*\{[^}]*white-space:\s*nowrap;[^}]*text-overflow:\s*ellipsis;/s)
  expect(css).toMatch(/\.send-message__details\s*\{[^}]*max-height:\s*none;[^}]*overflow:\s*clip;/s)
  expect(css).toMatch(/\.send-message__bubble\s*\{[^}]*max-height:\s*none;[^}]*white-space:\s*pre-wrap;[^}]*overflow-wrap:\s*anywhere;/s)
  expect(css).not.toContain("overflow-y: auto")
  expect(css).not.toContain("overflow: auto")
})

test("installed ListConversations shows robot group and expandable table with real statuses", async () => {
  await withDom(async f => {
    await f.render(renderTool("ListConversations", {}, undefined, "running"))
    expect(f.host.querySelector('[data-tool-icon="bots"] svg')).not.toBeNull()
    expect(f.host.textContent).toContain("Đang")
    expect(f.host.querySelector("table")).toBeNull()
    await f.render(renderTool("ListConversations", { success: true, currentConversationId: "a", conversations: [
      { id: "a", title: "Agent A", status: "active" }, { id: "b", title: "Agent B", status: "idle" },
    ] }, undefined, "completed"))
    expect(f.host.querySelector(".tool-disclosure")).not.toBeNull()
    await f.toggle()
    expect([...f.host.querySelectorAll("th")].map(node => node.textContent)).toEqual(["ID", "Tiêu đề", "Trạng thái"])
    expect(f.host.querySelector('[data-session-status="active"]')?.textContent).toBe("Đang có phiên")
    expect(f.host.querySelector('[data-session-status="idle"]')?.textContent).toBe("Rảnh")
    expect(f.host.textContent).toContain("Agent B")
    const caller = f.host.querySelector('[data-current-conversation="true"]')
    expect(caller?.textContent).toContain("Agent A")
    expect(caller?.textContent).toContain("Hội thoại đang gọi")
    expect(f.host.querySelectorAll(".conversation-list__caller")).toHaveLength(1)
    await f.toggle()
    expect(f.host.querySelector("table")).toBeNull()
  })
})

test("extension result bubble starts collapsed and keeps a trailing chevron visible for long IDs", async () => {
  const extensionId = "my.long.extension." + "abcdef0123456789".repeat(12)
  const cases = [
    { name: "ExtensionOpen" as const, payload: { extensionId, success: true, hostResult: { ok: true } } },
    { name: "ExtensionDeploy" as const, payload: { extensionId, install: true, success: true, hostResult: { installed: true } } },
    { name: "ExtensionList" as const, payload: { success: true, hostResult: [{ id: "test" }] } },
  ]
  for (const item of cases) {
    await withDom(async f => {
      await f.render(renderTool(item.name, item.payload, undefined, "running"))
      expect(f.host.querySelector(".extension-tool .tool-disclosure")).toBeNull()
      expect(f.host.querySelector(".extension-tool__result")).toBeNull()
      await f.render(renderTool(item.name, item.payload, undefined, "completed"))
      const header = f.host.querySelector<HTMLButtonElement>(".extension-tool .tool-header")!
      expect(header.getAttribute("aria-expanded")).toBe("false")
      expect(f.host.querySelector(".extension-tool__result")).toBeNull()
      const chevron = header.querySelector("svg.tool-disclosure")!
      expect(chevron).not.toBeNull()
      expect(header.lastElementChild).toBe(chevron)
      expect(header.querySelector(".tool-subject")?.textContent).toBe(
        item.name === "ExtensionList" ? undefined : extensionId)
      await f.toggle()
      expect(header.getAttribute("aria-expanded")).toBe("true")
      expect(f.host.querySelector(".extension-tool__result")?.textContent).toContain("{")
      expect(header.querySelector("svg.tool-disclosure.is-open")).not.toBeNull()
      await f.toggle()
      expect(header.getAttribute("aria-expanded")).toBe("false")
      expect(f.host.querySelector(".extension-tool__result")).toBeNull()
    })
  }
  const css = readFileSync(new URL("../../../package/chat-ui-react/src/presentation/tools/extension/styles.css", import.meta.url), "utf8")
  expect(css).toMatch(/\.extension-tool \.tool-header\s*\{[^}]*width:\s*fit-content;[^}]*max-width:\s*100%;/s)
  expect(css).toMatch(/\.extension-tool \.tool-header \.tool-subject\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/s)
  expect(css).toMatch(/\.extension-tool \.tool-header > \.tool-disclosure\s*\{[^}]*flex:\s*none;/s)
})
