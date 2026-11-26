import { selectionCore } from '../../../workspace-frontend/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "happy-dom"
import { ChatComposer } from "../../../package/chat-ui-react/src/presentation/chat_container/composer.public.js"
import { menuItems } from "../../../package/chat-ui-react/src/presentation/chat_container/menu_data.js"
import type { ChatInput } from "../../../package/chat-ui-react/src/presentation/chat_container/types.js"

const models = ["a", "b"].map(id => ({ model_id: id, name: `Model ${id.toUpperCase()}`, provider: "fixture",
  context_limit: 8000, reasoning_efforts: ["low", "high"], reasoning_effort: "low" }))
const usageValue = { used: null, limit: 8000 }
const usage = { value: () => usageValue, subscribe: () => () => {} }
type Selection = { model_id: string; reasoning_effort?: string }

async function fixture(run: (f: {
  host: HTMLElement; sent: ChatInput[]
  render(selection?: Selection, catalog?: typeof models): Promise<void>
  click(selector: string): Promise<void>
}) => Promise<void>) {
  const win = new Window()
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement", "HTMLButtonElement",
    "HTMLInputElement", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"]
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "window" ? win
      : ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"].includes(name)
        ? (win[name as keyof Window] as (...args: unknown[]) => unknown).bind(win) : win[name as keyof Window],
  })
  const element = win.document.createElement("div")
  win.document.body.append(element)
  const host = element as unknown as HTMLElement
  const root = createRoot(host)
  const sent: ChatInput[] = []
  try {
    await run({ host, sent,
      async render(selection, catalog = models) {
        const props = { restoredModelSelection: selection,
          composerItems: menuItems({ models: catalog, activeModelId: "a", contextUsageBuffer: usage }),
          pinToBottom() {}, inputBuffer: { push(input: ChatInput) { sent.push(input); return true } },
          recoveredSend: { revision: 1, input: { id: "draft", text: "Keep this draft" } },
        }
        await act(async () => { root.render(<ChatComposer selectionCore={selectionCore} {...props}/>) })
      },
      async click(selector) {
        const button = host.querySelector<HTMLButtonElement>(selector)
        expect(button).not.toBeNull()
        await act(async () => { button!.click() })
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

const label = (host: HTMLElement) => host.querySelector(".chat-composer__model")?.textContent

test("late disk restore overrides initial RAM defaults even when only reasoning changes, without remounting the draft", async () => {
  await fixture(async f => {
    await f.render()
    const textarea = f.host.querySelector<HTMLTextAreaElement>("textarea")!
    expect(label(f.host)).toBe("Model ALow")
    await f.render({ model_id: "a", reasoning_effort: "high" })
    expect(label(f.host)).toBe("Model AHigh")
    expect(f.host.querySelector("textarea")).toBe(textarea)
    expect(textarea.value).toBe("Keep this draft")
    await f.click(".chat-composer__send")
    expect(f.sent[0]).toMatchObject({ text: "Keep this draft", items: { model_id: "a", reasoning_effort: "high" } })
  })
})

test("a new disk snapshot replaces an unsent RAM model choice; later ordinary renders do not reset local choices", async () => {
  await fixture(async f => {
    const first = { model_id: "a", reasoning_effort: "low" }
    await f.render(first)
    await f.click(".chat-composer__model")
    for (let i = 0; i < 30 && !f.host.querySelector('[data-model-id="b"]'); i++)
      await act(async () => { await Bun.sleep(10) })
    await f.click('[data-model-id="b"]')
    expect(label(f.host)).toBe("Model BLow")
    await f.render(first)
    expect(label(f.host)).toBe("Model BLow")
    const disk = { model_id: "a", reasoning_effort: "high" }
    await f.render(disk)
    expect(label(f.host)).toBe("Model AHigh")
    await f.click('[data-model-id="b"]')
    expect(label(f.host)).toBe("Model BLow")
    await f.render(disk)
    expect(label(f.host)).toBe("Model BLow")
    // Opening the conversation again supplies a fresh read, even if the values
    // are unchanged. That read must win over the local model B interaction.
    await f.render({ ...disk })
    expect(label(f.host)).toBe("Model AHigh")
    expect(f.host.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("Keep this draft")
  })
})

test("restoration waits for a late catalog model, then applies both model and effort", async () => {
  await fixture(async f => {
    const disk = { model_id: "b", reasoning_effort: "high" }
    await f.render(disk, models.slice(0, 1))
    expect(label(f.host)).toBe("Model ALow")
    await f.render(disk)
    expect(label(f.host)).toBe("Model BHigh")
    await f.click(".chat-composer__send")
    expect(f.sent[0]?.items).toMatchObject({ model_id: "b", reasoning_effort: "high" })
  })
})


test("a pending disk effort applies when an unchanged model ID gains its late reasoning options", async () => {
  await fixture(async f => {
    const disk = { model_id: "b", reasoning_effort: "high" }
    await f.render(disk, models.map(model => ({ ...model, reasoning_efforts: ["low"] })))
    expect(label(f.host)).toBe("Model ALow")
    await f.render(disk)
    expect(label(f.host)).toBe("Model BHigh")
  })
})
