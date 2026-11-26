import { selectionCore } from '../../../workspace-frontend/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "happy-dom"
import { ChatComposer } from "../../../package/chat-ui-react/src/presentation/chat_container/composer.public.js"
import { applyPromptEdit, deletePromptReference, editPrompt, inputPrompt, insertPromptReference, promptSelection, promptText, PROMPT_REFERENCE_GAP } from
  "../../../package/chat-ui-react/src/presentation/chat_container/composer_prompt.js"
import type { ChatInput } from "../../../package/chat-ui-react/src/presentation/chat_container/types.js"

const server = { serverId: "code-graph", name: "Code graph" }
const tagged = () => insertPromptReference({ text: "Before  after", references: [] }, server, 7, 7)

const gap = PROMPT_REFERENCE_GAP
const guarded = (name = server.name) => gap + name + gap

function expectProtected(prompt: ReturnType<typeof tagged>) {
  for (const reference of prompt.references) {
    expect(prompt.text[reference.start - 1]).toBe(gap)
    expect(prompt.text[reference.end]).toBe(gap)
    expect(prompt.text.slice(reference.start, reference.end)).toBe(reference.server.name)
  }
}

test("MCP labels inserted inside ordinary words receive hard boundaries at the caret", () => {
  const prompt = insertPromptReference({ text: "BeforeAfter", references: [] }, server, 6, 6)
  expect(prompt.text).toBe("Before" + guarded() + "After")
  expect(promptText(prompt)).toBe("Before Code graph After")
  expectProtected(prompt)
  const replaced = insertPromptReference(prompt, { serverId: "other", name: "Other" }, 10, 12)
  expect(promptText(replaced)).toBe("Before Other After")
  expect(replaced.references).toHaveLength(1)
  expectProtected(replaced)
})

test("one Backspace/Delete removes a whole tag and its hard gaps, including partially selected names", () => {
  const prompt = tagged(), reference = prompt.references[0]!
  for (const caret of [reference.start, reference.start + 3, reference.end, reference.end + 1]) {
    const next = deletePromptReference(prompt, caret, caret, "backward")!
    expect(next.prompt).toEqual({ text: "Before  after", references: [] })
    expect(next.caret).toBe(7)
  }
  for (const caret of [reference.start - 1, reference.start, reference.start + 3, reference.end]) {
    const next = deletePromptReference(prompt, caret, caret, "forward")!
    expect(next.prompt).toEqual({ text: "Before  after", references: [] })
  }
  expect(deletePromptReference(prompt, 10, 12, "backward")?.prompt).toEqual({ text: "Before  after", references: [] })
  expect(deletePromptReference(prompt, 2, 2, "backward")).toBeNull()
  expect(deletePromptReference(prompt, prompt.text.length, prompt.text.length, "forward")).toBeNull()
})

test("selection, cut and paste include the complete tag without leaking hard gaps into clipboard text", () => {
  const prompt = tagged(), reference = prompt.references[0]!
  const bounds = { start: reference.start - 1, end: reference.end + 1 }
  expect(promptSelection(prompt, 10, 10)).toEqual(bounds)
  expect(promptSelection(prompt, 0, 10)).toEqual({ start: 0, end: bounds.end })
  expect(promptText(prompt, bounds.start, bounds.end)).toBe(server.name)
  expect(editPrompt(prompt, 10, 12, "replacement")).toEqual({ text: "Before replacement after", references: [] })
  expect(editPrompt(prompt, 12, 13, "")).toEqual({ text: "Before  after", references: [] })
  const two = insertPromptReference(prompt, { serverId: "second", name: "Second" }, prompt.text.length, prompt.text.length)
  const selection = deletePromptReference(two, 10, two.references[1]!.end - 2, "forward")!
  expect(selection.prompt.references).toEqual([])
  expect(selection.prompt.text).toBe("Before ")
})

test("typing against either hard gap keeps the label intact and the caret outside the tag", () => {
  const prompt = tagged(), reference = prompt.references[0]!
  for (const text of ["C", "h", "hello", "tiếng Việt", "😀"]) {
    const after = applyPromptEdit(prompt, reference.end, reference.end, text)
    expect(promptText(after.prompt)).toBe("Before Code graph " + text + " after")
    expectProtected(after.prompt)
    expect(after.caret).toBe(after.prompt.references[0]!.end + 1 + text.length)
    const before = applyPromptEdit(prompt, reference.start, reference.start, text)
    expect(promptText(before.prompt)).toBe("Before " + text + " Code graph after")
    expectProtected(before.prompt)
    expect(before.caret).toBe(before.prompt.references[0]!.start - 1)
    const nativeText = prompt.text.slice(0, reference.start) + text + prompt.text.slice(reference.start)
    const native = inputPrompt(prompt, nativeText, reference.start + text.length)
    expectProtected(native.prompt)
    expect(promptText(native.prompt)).toBe("Before " + text + " Code graph after")
  }
  const nativeText = prompt.text.slice(0, reference.end - 1) + prompt.text.slice(reference.end)
  const mobile = inputPrompt(prompt, nativeText, reference.end - 1)
  expect(mobile.prompt).toEqual({ text: "Before  after", references: [] })
  expect(mobile.caret).toBe(7)
})

test("UTF-16/emoji offsets and duplicate labels preserve independent tag identities", () => {
  const prompt = insertPromptReference({ text: "😀  tail", references: [] }, server, 3, 3)
  expectProtected(prompt)
  expect(prompt.references[0]).toMatchObject({ start: 4, end: 14 })
  const duplicate = insertPromptReference(prompt, server, prompt.text.length, prompt.text.length)
  expect(duplicate.references).toHaveLength(2)
  const first = duplicate.references[0]!
  const next = deletePromptReference(duplicate, first.end + 1, first.end + 1, "backward")!
  expect(next.prompt.references).toHaveLength(1)
  expectProtected(next.prompt)
  expect(next.prompt.references[0]!.server).toBe(server)
})

async function withComposer(text: string, mentioned: boolean, run: (f: {
  window: Window; mount: HTMLDivElement; input: HTMLTextAreaElement; sent: ChatInput[]
  click(selector: string): Promise<void>
  key(key: string, extra?: KeyboardEventInit): Promise<KeyboardEvent>
}) => Promise<void>) {
  const win = new Window()
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"]
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "window" ? win : win[name as keyof Window],
  })
  const element = win.document.createElement("div")
  win.document.body.append(element)
  const mount = element as unknown as HTMLDivElement
  const root = createRoot(mount)
  const sent: ChatInput[] = []
  try {
    await act(async () => { root.render(<ChatComposer selectionCore={selectionCore} composerItems={[]} pinToBottom={() => {}}
      connectedMcpServers={[server]} recoveredSend={{ revision: 1, input: {
        id: "draft", text, ...(mentioned ? { mcpMentions: [server] } : {}),
      } }} inputBuffer={{ push(input) { sent.push(input); return true } }}/>) })
    const input = mount.querySelector<HTMLTextAreaElement>("textarea")!
    await run({ window: win, mount, input, sent,
      async click(selector) {
        const button = mount.querySelector<HTMLButtonElement>(selector)
        expect(button).not.toBeNull()
        await act(async () => { button!.click() })
      },
      async key(key, extra = {}) {
        const event = new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra })
        await act(async () => { input.dispatchEvent(event as unknown as Event) })
        return event as unknown as KeyboardEvent
      },
    })
  } finally {
    await act(async () => { root.unmount() })
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    await win.happyDOM.close()
  }
}

test("composer inserts a background-free label at the caret; one Backspace removes its entire text and Send metadata", async () => {
  await withComposer("BeforeAfter", false, async f => {
    f.input.setSelectionRange(6, 6)
    await f.click(".chat-composer__add")
    await f.click('.composer-add-panel button[role="menuitem"]')
    expect(f.input.value).toBe("Before" + guarded() + "After")
    expect(f.input.selectionStart).toBe(18)
    const label = f.mount.querySelector('.chat-composer__mcp-reference[data-mcp-server-id="code-graph"]')!
    expect(label.textContent).toBe(server.name)
    expect(label.querySelector("button, svg")).toBeNull()
    expect(label.getAttribute("style")).toBeNull()
    const deleted = await f.key("Backspace")
    expect(deleted.defaultPrevented).toBe(true)
    expect(f.input.value).toBe("BeforeAfter")
    expect(f.input.selectionStart).toBe(6)
    expect(f.mount.querySelector(".chat-composer__mcp-reference")).toBeNull()
    await f.click(".chat-composer__send")
    expect(f.sent[0]?.text).toBe("BeforeAfter")
    expect(f.sent[0]).not.toHaveProperty("mcpMentions")
  })
})

test("composer keyboard navigation skips the label, and Delete also removes a partially selected tag in one press", async () => {
  await withComposer("Before Code graph after", true, async f => {
    f.input.setSelectionRange(19, 19)
    expect((await f.key("ArrowLeft")).defaultPrevented).toBe(true)
    expect(f.input.selectionStart).toBe(7)
    expect((await f.key("ArrowRight")).defaultPrevented).toBe(true)
    expect(f.input.selectionStart).toBe(19)
    f.input.setSelectionRange(10, 13)
    expect((await f.key("Delete")).defaultPrevented).toBe(true)
    expect(f.input.value).toBe("Before  after")
    expect(f.input.selectionStart).toBe(7)
    expect(f.mount.querySelector(".chat-composer__mcp-reference")).toBeNull()
  })
})

test("native mobile beforeinput deletes the whole tag, but composition events do not destroy it", async () => {
  await withComposer("Before Code graph after", true, async f => {
    f.input.setSelectionRange(7, 7)
    const composition = new f.window.InputEvent("beforeinput", { inputType: "deleteContentForward",
      isComposing: true, bubbles: true, cancelable: true })
    await act(async () => { f.input.dispatchEvent(composition as unknown as Event) })
    expect(composition.defaultPrevented).toBe(false)
    expect(f.input.value).toBe("Before " + guarded() + " after")
    const deletion = new f.window.InputEvent("beforeinput", { inputType: "deleteContentForward", bubbles: true, cancelable: true })
    await act(async () => { f.input.dispatchEvent(deletion as unknown as Event) })
    expect(deletion.defaultPrevented).toBe(true)
    expect(f.input.value).toBe("Before  after")
    expect(f.input.selectionStart).toBe(7)
    expect(f.mount.querySelector(".chat-composer__mcp-reference")).toBeNull()
  })
})


test("typing a replacement with the same name prefix replaces the selected tag rather than extending it", async () => {
  await withComposer("Before Code graph after", true, async f => {
    f.input.setSelectionRange(8, 18)
    const input = new f.window.InputEvent("beforeinput", { inputType: "insertText", data: "Code graphs",
      bubbles: true, cancelable: true })
    await act(async () => { f.input.dispatchEvent(input as unknown as Event) })
    expect(input.defaultPrevented).toBe(true)
    expect(f.input.value).toBe("Before Code graphs after")
    expect(f.input.selectionStart).toBe(18)
    expect(f.mount.querySelector(".chat-composer__mcp-reference")).toBeNull()
  })
})

test("pasting over part of a tag replaces the whole tag, even if the pasted label is identical", async () => {
  await withComposer("Before Code graph after", true, async f => {
    f.input.setSelectionRange(10, 13)
    const clipboard = new f.window.DataTransfer()
    clipboard.setData("text/plain", server.name)
    const paste = new f.window.ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true })
    await act(async () => { f.input.dispatchEvent(paste as unknown as Event) })
    expect(paste.defaultPrevented).toBe(true)
    expect(f.input.value).toBe("Before Code graph after")
    expect(f.input.selectionStart).toBe(17)
    expect(f.mount.querySelector(".chat-composer__mcp-reference")).toBeNull()
    await f.click(".chat-composer__send")
    expect(f.sent[0]).not.toHaveProperty("mcpMentions")
  })
})

test("cutting a partial label puts the whole label on the clipboard and removes the complete tag", async () => {
  await withComposer("Before Code graph after", true, async f => {
    f.input.setSelectionRange(10, 13)
    const clipboard = new f.window.DataTransfer()
    const cut = new f.window.ClipboardEvent("cut", { clipboardData: clipboard, bubbles: true, cancelable: true })
    await act(async () => { f.input.dispatchEvent(cut as unknown as Event) })
    expect(cut.defaultPrevented).toBe(true)
    expect(clipboard.getData("text/plain")).toBe(server.name)
    expect(f.input.value).toBe("Before  after")
    expect(f.input.selectionStart).toBe(7)
    expect(f.mount.querySelector(".chat-composer__mcp-reference")).toBeNull()
  })
})


test("hard gaps repair attempts to delete only their spacing, while whole-tag deletion stays atomic", () => {
  const prompt = tagged(), reference = prompt.references[0]!
  const left = applyPromptEdit(prompt, reference.start - 1, reference.start, "")
  expect(left.prompt).toEqual(prompt)
  expectProtected(left.prompt)
  const right = applyPromptEdit(prompt, reference.end, reference.end + 1, "")
  expect(right.prompt).toEqual(prompt)
  expectProtected(right.prompt)
  const sent = promptText(right.prompt)
  expect(sent).toBe("Before Code graph after")
  expect(sent).not.toContain(gap)
})

test("typing matching letters/accents immediately beside either tag edge never deforms its label or mirror", async () => {
  await withComposer(server.name, true, async f => {
    for (const side of ["before", "after"]) for (const char of ["C", "o", "h", "ấ", "😀"]) {
      const start = f.input.value.indexOf(guarded())
      expect(start).toBeGreaterThanOrEqual(0)
      const caret = side === "before" ? start : start + guarded().length
      f.input.setSelectionRange(caret, caret)
      const typed = new f.window.InputEvent("beforeinput", { inputType: "insertText", data: char,
        bubbles: true, cancelable: true })
      await act(async () => { f.input.dispatchEvent(typed as unknown as Event) })
      expect(typed.defaultPrevented).toBe(true)
      expect(f.mount.querySelector(".chat-composer__mcp-reference")?.textContent).toBe(server.name)
      expect(f.input.value).toContain(guarded())
      expect(f.mount.querySelector(".chat-composer__prompt-highlight")?.textContent).toBe(f.input.value)
      expect(f.input.selectionStart).toBe(f.input.selectionEnd)
      const labelStart = f.input.value.indexOf(guarded()) + 1
      expect(f.input.selectionStart < labelStart || f.input.selectionStart > labelStart + server.name.length).toBe(true)
    }
    await f.click(".chat-composer__send")
    // Each after-side insertion deliberately returns to the same tag edge.
    expect(f.sent[0]?.text).toBe("Cohấ😀 Code graph 😀ấhoC")
    expect(f.sent[0]?.text).not.toContain(gap)
    expect(f.sent[0]?.mcpMentions).toEqual([server])
  })
})

test("copying the draft exports ordinary spaces, never the editor's protected tag guards", async () => {
  await withComposer("Before Code graph after", true, async f => {
    f.input.setSelectionRange(0, f.input.value.length)
    const clipboard = new f.window.DataTransfer()
    const copied = new f.window.ClipboardEvent("copy", { clipboardData: clipboard, bubbles: true, cancelable: true })
    await act(async () => { f.input.dispatchEvent(copied as unknown as Event) })
    expect(copied.defaultPrevented).toBe(true)
    expect(clipboard.getData("text/plain")).toBe("Before Code graph after")
    expect(clipboard.getData("text/plain")).not.toContain(gap)
    expect(f.mount.querySelector(".chat-composer__mcp-reference")?.textContent).toBe(server.name)
  })
})


test("ordinary sequential typing keeps a fixed gap and advances the caret normally on either side", () => {
  for (const side of ["before", "after"]) {
    let prompt = insertPromptReference({ text: "", references: [] }, server, 0, 0)
    let caret = side === "before" ? 0 : prompt.text.length
    for (const char of ["C", "o", "h", "ấ", "😀"]) {
      const native = prompt.text.slice(0, caret) + char + prompt.text.slice(caret)
      const next = inputPrompt(prompt, native, caret + char.length)
      prompt = next.prompt; caret = next.caret
      expectProtected(prompt)
      const reference = prompt.references[0]!
      expect(caret < reference.start || caret > reference.end).toBe(true)
    }
    expect(promptText(prompt)).toBe(side === "before" ? "Cohấ😀 Code graph" : "Code graph Cohấ😀")
  }
})
