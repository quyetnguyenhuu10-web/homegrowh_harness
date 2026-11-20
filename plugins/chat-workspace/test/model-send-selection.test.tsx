import { selectionCore } from '../../../package/chat-workspace/src/ui/presentation.js'
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "happy-dom"
import { ChatComposer } from "../../../package/chat-ui-react/src/presentation/chat_container/composer.public.js"
import type { ChatInput } from "../../../package/chat-ui-react/src/presentation/chat_container/types.js"

test("model and reasoning stay in the mounted composer until Send carries both values", async () => {
  const win = new Window()
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement", "HTMLButtonElement",
    "HTMLInputElement", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"]
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, {
    configurable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "window" ? win
      : ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"].includes(name)
        ? (win[name as keyof Window] as (...args: unknown[]) => unknown).bind(win) : win[name as keyof Window],
  })
  const host = win.document.createElement("div")
  win.document.body.append(host)
  const root = createRoot(host as unknown as HTMLElement)
  const recorded: ChatInput[] = []
  const props = {
    composerItems: [
      { kind: "model" as const, id: "model_id", label: "Model", models: [
        { model_id: "alpha", name: "Alpha", provider: "fixture", context_limit: 8000 },
        { model_id: "beta", name: "Beta", provider: "fixture", context_limit: 16000 },
      ] },
      { id: "reasoning_effort", label: "Reasoning", options: [
        { label: "Low", value: "low" }, { label: "High", value: "high" },
      ] },
    ],
    pinToBottom() {},
    inputBuffer: { push(input: ChatInput) { recorded.push(input); return true } },
    recoveredSend: { revision: 1, input: { id: "draft", text: "Test selection" } },
  }
  const click = async (selector: string) => {
    const button = host.querySelector<HTMLButtonElement>(selector)
    expect(button).not.toBeNull()
    await act(async () => { button!.click() })
  }
  try {
    await act(async () => { root.render(<ChatComposer selectionCore={selectionCore} {...props}/>) })
    await click(".chat-composer__model")
    for (let i = 0; i < 30 && !host.querySelector('[data-model-id="beta"]'); i++)
      await act(async () => { await Bun.sleep(10) })
    await click('[data-model-id="beta"]')
    await click('.model-dropup__reasoning-node[title="High"]')
    expect(recorded).toEqual([])
    expect(host.querySelector(".chat-composer__model")?.textContent).toContain("BetaHigh")
    // Unrelated parent renders must not reset unsent local interaction state.
    await act(async () => { root.render(<ChatComposer selectionCore={selectionCore} {...props}/>) })
    expect(host.querySelector(".chat-composer__model")?.textContent).toContain("BetaHigh")
    await click(".chat-composer__send")
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ text: "Test selection", items: { model_id: "beta", reasoning_effort: "high" } })
    expect(host.querySelector(".chat-composer__model")?.textContent).toContain("BetaHigh")
    // The production runtime does not turn selection notifications into writes.
    const runtime = readFileSync(new URL("../../../package/chat-workspace/src/ui/runtime.public.tsx", import.meta.url), "utf8")
    expect(runtime).not.toContain('method: "set_model"')
    expect(runtime).not.toContain("onModelSelectionChange=")
  } finally {
    await act(async () => { root.unmount() })
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    await win.happyDOM.close()
  }
})
