import { selectionCore } from '../../../package/chat-workspace/src/ui/presentation.js'
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { Window } from "happy-dom"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { ChatComposer } from "../../../package/chat-ui-react/src/presentation/chat_container/composer.public.js"
import { editPrompt, insertPromptReference, recoverPrompt, updatePrompt, promptText, PROMPT_REFERENCE_GAP } from "../../../package/chat-ui-react/src/presentation/chat_container/composer_prompt.js"
import { ComposerAddPanel } from "../../../package/chat-ui-react/src/presentation/chat_container/composer_add_panel.js"
import { sessionCurrentFromInput } from "../../../backend/src/backend/session_current_from_input.js"
import { attachMcpReferences } from "../../../package/chat-client/src/send.public.js"
import type { ChatInput, ChatComposerMcp } from "../../../package/chat-ui-react/src/presentation/chat_container/types.js"

const gap = PROMPT_REFERENCE_GAP
const server = { serverId: "code-graph", name: "Code graph" }
const css = (name: string) => readFileSync(new URL(
  `../../../package/chat-ui-react/src/presentation/chat_container/${name}`, import.meta.url), "utf8")

test("composer is borderless and shares the effective corner radius of the permission panel", () => {
  const source = css("composer.css")
  const composer = source.match(/\.hh-chat-container \.chat-composer\s*\{([^}]+)\}/)?.[1]
  const focus = source.match(/\.hh-chat-container \.chat-composer:focus-within\s*\{([^}]+)\}/)?.[1]
  const accessRules = [...source.matchAll(/\.hh-chat-container \.composer-popover\.composer-popover--access\s*\{([^}]+)\}/g)]
  const permission = accessRules.at(-1)?.[1]
  expect(composer).toContain("border: 0;")
  expect(composer).toMatch(/border-radius:\s*20px;/)
  expect(permission).toMatch(/border-radius:\s*20px;/)
  expect(focus).not.toContain("border-color:")
  expect(composer).not.toContain("inset 0 1px")
  expect(focus).not.toContain("inset 0 1px")
})

test("MCP menu entries use the same neutral row, font and icon layout as Attach image", () => {
  const html = renderToStaticMarkup(<ComposerAddPanel items={[{ id: "image", label: "Attach image", icon: "image" }]}
    onSelect={() => {}} mcpServers={[server]} onMcpSelect={() => {}}/>)
  expect(html.match(/class="composer-add-panel__item"/g)).toHaveLength(2)
  expect(html.match(/class="composer-add-panel__icon"/g)).toHaveLength(2)
  expect(html).not.toContain("mcp-chip")
  expect(html).not.toContain("item--mcp")
  expect(css("composer_add_panel.css")).not.toContain("#6ea8ff")
  const referenceStyle = css("composer.css").match(/\.chat-composer__mcp-reference\s*\{([^}]+)\}/)?.[1]
  expect(referenceStyle).toContain("color: #6ea8ff;")
  expect(referenceStyle).toContain("padding: 0;")
  expect(referenceStyle).toContain("border: 0;")
  expect(referenceStyle).toContain("background: transparent;")
})

test("MCP names are inserted inline at the caret, without a separate row or controls; failed Send retains the prompt", async () => {
  const window = new Window()
  const keys = ["window", "document", "navigator", "Node", "Element", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"]
  const originals = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true,
    value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : key === "window" ? window
      : window[key as keyof Window] })
  const mount = window.document.createElement("div")
  window.document.body.append(mount)
  const root = createRoot(mount as unknown as HTMLElement)
  const sent: ChatInput[] = []
  let accept = false, opens = 0
  const render = async (servers: readonly ChatComposerMcp[]) => {
    await act(async () => { root.render(<ChatComposer selectionCore={selectionCore} composerItems={[]} pinToBottom={() => {}}
      connectedMcpServers={servers} onAddPanelOpen={() => { opens++ }}
      recoveredSend={{ revision: 1, input: { id: "restored", conversationId: "test", text: "Before  after" } }}
      inputBuffer={{ push(input) { sent.push(input); return accept } }}/>) })
  }
  const click = async (selector: string) => {
    const button = mount.querySelector<HTMLButtonElement>(selector)
    expect(button).not.toBeNull()
    await act(async () => { button!.click() })
  }
  try {
    await render([])
    const textarea = mount.querySelector<HTMLTextAreaElement>("textarea")!
    textarea.setSelectionRange(7, 7)
    await click(".chat-composer__add")
    expect(opens).toBe(1)
    expect(mount.textContent).toContain("Chưa có MCP nào kết nối")
    // Create is disconnected; only a confirmed connection enters this catalog.
    await render([server])
    expect(mount.querySelector("textarea")).toBe(textarea)
    expect(mount.querySelector(".composer-add-panel")?.textContent).toContain(server.name)
    await click('.composer-add-panel button[role="menuitem"]')
    expect(mount.querySelector(".composer-add-panel")).toBeNull()
    expect(textarea.value).toBe("Before " + gap + "Code graph" + gap + " after")
    expect(textarea.selectionStart).toBe(19)
    expect(textarea.selectionEnd).toBe(19)
    expect(window.document.activeElement).toBe(textarea)
    const mirror = mount.querySelector<HTMLDivElement>(".chat-composer__prompt-highlight")!
    const label = mirror.querySelector(".chat-composer__mcp-reference")!
    expect(label.textContent).toBe(server.name)
    expect(mirror.textContent).toBe(textarea.value)
    expect(mirror.querySelector("svg, button")).toBeNull()
    expect(mount.querySelector(".chat-composer__mcp-attachments")).toBeNull()
    expect(mount.querySelector(".chat-composer__mcp-chip")).toBeNull()
    expect(label.closest(".chat-composer__prompt")?.querySelector("textarea")).toBe(textarea)
    textarea.scrollTop = 32
    await act(async () => { textarea.dispatchEvent(new window.Event("scroll", { bubbles: true })) })
    expect(mirror.scrollTop).toBe(32)
    // A disconnect removes the available entry, never silently changes the draft.
    await click(".chat-composer__add")
    await render([])
    expect(mount.querySelectorAll('.composer-add-panel button[role="menuitem"]')).toHaveLength(0)
    expect(mount.querySelectorAll(".chat-composer__mcp-reference")).toHaveLength(1)
    await click(".chat-composer__add")
    await click(".chat-composer__send")
    expect(sent[0]).toMatchObject({ text: "Before Code graph after", mcpMentions: [server] })
    expect(mount.querySelectorAll(".chat-composer__mcp-reference")).toHaveLength(1)
    accept = true
    await click(".chat-composer__send")
    expect(sent).toHaveLength(2)
    expect(textarea.value).toBe("")
    expect(mount.querySelectorAll(".chat-composer__mcp-reference")).toHaveLength(0)
  } finally {
    await act(async () => { root.unmount() })
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    await window.happyDOM.close()
  }
})

test("inline reference offsets follow typing, selection replacement, newlines and deletion without attaching ordinary names", () => {
  const empty = { text: "Before  after", references: [] }
  const inserted = insertPromptReference(empty, server, 7, 7)
  expect(promptText(inserted)).toBe("Before Code graph after")
  expect(inserted.references[0]).toMatchObject({ start: 8, end: 18, server })
  const prefixed = updatePrompt(inserted, "X " + inserted.text)
  expect(prefixed.references[0]).toMatchObject({ start: 10, end: 20 })
  const newline = editPrompt(prefixed, 0, 0, "\n")
  expect(newline.references[0]).toMatchObject({ start: 11, end: 21 })
  const deleted = editPrompt(inserted, 7, 17, "")
  expect(deleted).toEqual(empty)
  expect(editPrompt(inserted, 12, 13, "").references).toEqual([])
  expect(updatePrompt(inserted, "").references).toEqual([])
  expect(updatePrompt(empty, server.name).references).toEqual([])
  expect(promptText(insertPromptReference(empty, server, 0, 6))).toBe("Code graph  after")
  const restored = recoverPrompt({ text: "", references: [] }, promptText(inserted), [server])
  expect(restored).toEqual(inserted)
  expect(recoverPrompt(restored, promptText(inserted), [server])).toEqual(restored)
  expect(promptText(recoverPrompt({ text: "", references: [] }, "Old draft", [server]))).toBe("Old draft Code graph")
  const duplicate = insertPromptReference(inserted, server, inserted.text.length, inserted.text.length)
  expect(duplicate.references).toHaveLength(2)
  expect(new Set(duplicate.references.map(reference => reference.server.serverId)).size).toBe(1)
})

test("MCP references reach the provider by name and ID, including image and reference-only prompts", () => {
  const text = attachMcpReferences("Inspect", [server])
  expect(text).toContain('name: "Code graph"; server_id: "code-graph"')
  const input: ChatInput = { type: "send", id: "input", text: "Inspect", items: { model_id: "model" }, mcpMentions: [server] }
  expect(sessionCurrentFromInput(input, "openai", attachMcpReferences).messages[0]?.content).toBe(text)
  const image = { id: "a".repeat(64), mime: "image/png" as const, size: 1 }
  expect(sessionCurrentFromInput({ ...input, text: "", images: [image] }, "openai", attachMcpReferences).messages[0]?.content)
    .toEqual([{ type: "input_text", text: attachMcpReferences("", [server]) },
      { type: "input_image", image_url: `hhasset:${image.id}.png` }])
  expect(input.text).toBe("Inspect")
})
