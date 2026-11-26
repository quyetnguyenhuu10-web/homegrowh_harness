import { expect, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "happy-dom"
import { ChatComposer } from "../../../package/chat-ui-react/src/presentation/chat_container/composer.public.js"
import { menuItems } from "../../../package/chat-ui-react/src/presentation/chat_container/menu_data.js"
import { selectionCore } from "../../../workspace-frontend/src/ui/presentation.public.js"

async function fixture(run: (host: HTMLElement, root: ReturnType<typeof createRoot>, window: Window) => Promise<void>) {
  const win = new Window()
  const keys = ["window", "document", "navigator", "Node", "Element", "HTMLElement", "HTMLButtonElement",
    "HTMLInputElement", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"]
  const previous = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, value:
    key === "IS_REACT_ACT_ENVIRONMENT" ? true : key === "window" ? win
      : ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"].includes(key)
        ? (win[key as keyof Window] as (...args: unknown[]) => unknown).bind(win) : win[key as keyof Window] })
  const host = win.document.createElement("div") as unknown as HTMLElement
  win.document.body.append(host)
  const root = createRoot(host)
  try { await run(host, root, win) }
  finally {
    await act(async () => root.unmount())
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    await win.happyDOM.close()
  }
}

test("missing saved model keeps its label and requires an explicit selection, including the first model", async () => {
  await fixture(async (host, root) => {
    const models = [{ model_id: "vendor/one", name: "Vendor One", provider: "vendor", reasoning_efforts: [] }]
    const snapshot = { used: null, limit: 10000 }
    const usage = { value: () => snapshot, subscribe: () => () => {} }
    let chosen = ""
    await act(async () => root.render(<ChatComposer selectionCore={selectionCore}
      composerItems={menuItems({ models, activeModelId: "vendor/deleted", contextUsageBuffer: usage })}
      restoredModelSelection={{ model_id: "vendor/deleted", reasoning_effort: "high" }} unavailableModelId="vendor/deleted"
      canSend={false} inputBuffer={{ push() { throw Error("Unavailable model must not send") } }} pinToBottom={() => {}}
      onModelSelectionChange={selection => { chosen = selection.model_id }}/>) )
    expect(host.querySelector(".chat-composer__model-label")?.textContent).toContain("vendor/deleted")
    expect(host.querySelector(".chat-composer__model-label")?.textContent).toContain("unavailable")
    expect(host.querySelector(".chat-composer__reasoning-label")?.textContent).toBe("High")
    await act(async () => host.querySelector<HTMLButtonElement>(".chat-composer__model")!.click())
    for (let i = 0; i < 50 && !host.querySelector('[data-model-id="vendor/one"]'); i++)
      await act(async () => { await Bun.sleep(10) })
    const option = host.querySelector<HTMLButtonElement>('[data-model-id="vendor/one"]')
    expect(option).not.toBeNull()
    await act(async () => option!.click())
    expect(chosen).toBe("vendor/one")
  })
})
