import { expect, test } from "bun:test"
import { act, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "happy-dom"
import { ToolGroupScroll } from
  "../../../package/chat-ui-react/src/presentation/chat_container/tool_group_scroll.js"
import { renderTool } from "../../../package/chat-ui-react/src/presentation/chat_container/container.public.js"
import { ToolFrame } from "../../../package/chat-ui-react/src/presentation/tools/presentation.shared_leaf.js"
import type { ChatRenderItem } from "../../../package/chat-ui-react/src/presentation/chat_container/types.js"

const tool = (id: string): ChatRenderItem =>
  ({ type: "tool", id, name: "read", payload: { filePath: id } })

async function withDom(run: (fixture: {
  host: HTMLElement
  render(children: ReactNode, sweepActive?: boolean): Promise<void>
  click(selector: string): Promise<void>
  expanded(): boolean
}) => Promise<void>) {
  const win = new Window()
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement", "MutationObserver",
    "ResizeObserver", "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"]
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "window" ? win
      : name === "getComputedStyle" ? win.getComputedStyle.bind(win) : win[name as keyof Window],
  })
  const element = win.document.createElement("div")
  win.document.body.append(element)
  const host = element as unknown as HTMLElement
  const root = createRoot(host)
  try {
    await run({ host,
      async render(children, sweepActive = true) {
        await act(async () => {
          root.render(<ToolGroupScroll rowId="group" items={[tool("a")]}
            sweepActive={sweepActive}>{children}</ToolGroupScroll>)
          await Bun.sleep(5)
        })
      },
      async click(selector) {
        const button = host.querySelector<HTMLButtonElement>(selector)
        expect(button).not.toBeNull()
        await act(async () => { button!.click(); await Bun.sleep(5) })
      },
      expanded: () => host.querySelector(".tool-group__statistics")?.getAttribute("aria-expanded") === "true",
    })
  } finally {
    await act(async () => { root.unmount(); await Bun.sleep(5) })
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    await win.happyDOM.close()
  }
}

const shell = (id: string) => <div key={id} data-test-tool={id}>
  {renderTool("Shell", { command: "echo test", output: "result" })}
</div>

test("tool group stays expanded when tools finish, their inner disclosures close, or the sweep stops", async () => {
  await withDom(async f => {
    const children = <>{shell("one")}{shell("two")}</>
    await f.render(children)
    expect(f.expanded()).toBe(true)
    await f.click('[data-test-tool="one"] .tool-header')
    await f.click('[data-test-tool="two"] .tool-header')
    expect(f.host.querySelector('[data-test-tool="one"] .tool-header')?.getAttribute("aria-expanded")).toBe("true")
    await f.render(children, false)
    expect(f.expanded()).toBe(true)
    await f.click('[data-test-tool="one"] .tool-header')
    await f.click('[data-test-tool="two"] .tool-header')
    expect(f.expanded()).toBe(true)
    expect(f.host.querySelector<HTMLDivElement>(".tool-group__scroll")?.hidden).toBe(false)
  })
})

test("only its statistics header collapses or reopens a tool group; content changes preserve the manual choice", async () => {
  await withDom(async f => {
    await f.render(shell("first"))
    expect(f.expanded()).toBe(true)
    await f.click(".tool-group__statistics")
    expect(f.expanded()).toBe(false)
    expect(f.host.querySelector<HTMLDivElement>(".tool-group__scroll")?.hidden).toBe(true)
    await f.render(<>{shell("first")}{shell("second")}</>, false)
    expect(f.expanded()).toBe(false)
    await f.click(".tool-group__statistics")
    expect(f.expanded()).toBe(true)
    await f.render(<>{shell("first")}{shell("second")}{shell("third")}</>, false)
    expect(f.expanded()).toBe(true)
  })
})

test("tool disclosures and static open previews never auto-collapse the parent group", async () => {
  await withDom(async f => {
    const preview = <ToolFrame title="Static tool" icon="book-open" collapsible={false} initiallyOpen>
      <div data-static-preview="true">Always visible preview</div>
    </ToolFrame>
    await f.render(<>{preview}{renderTool("read", { filePath: "a.ts" })}{renderTool("write", { path: "a.ts" })}</>)
    expect(f.expanded()).toBe(true)
    await f.click(".write-tool__summary")
    expect(f.expanded()).toBe(true)
    await f.click(".write-tool__summary")
    expect(f.expanded()).toBe(true)
    await f.render(preview, false)
    expect(f.expanded()).toBe(true)
  })
})

test("reopening a scrollable tool group restores its saved offset before the expanded frame", async () => {
  await withDom(async f => {
    await f.render(<div style={{ height: 1200 }}>Long tool output</div>)
    const node = f.host.querySelector<HTMLDivElement>(".tool-group__scroll")!
    // happy-dom does not lay out scrollable heights. Model a real 240px
    // nested viewport with overflowing tool output.
    Object.defineProperty(node, "clientHeight", { configurable: true, value: 240 })
    Object.defineProperty(node, "scrollHeight", { configurable: true, value: 1200 })
    await f.render(<div style={{ height: 1200 }}>Long tool output</div>)
    node.dispatchEvent(new (node.ownerDocument.defaultView!.WheelEvent)("wheel",
      { bubbles: true, cancelable: true, deltaY: -65 }))
    node.scrollTop = 153
    node.dispatchEvent(new (node.ownerDocument.defaultView!.Event)("scroll", { bubbles: true }))
    expect(node.scrollTop).toBe(153)
    await f.click(".tool-group__statistics")
    expect(node.hidden).toBe(true)
    // Some Chromium builds clear scrollTop on display:none.
    node.scrollTop = 0
    await f.click(".tool-group__statistics")
    expect(node.hidden).toBe(false)
    expect(node.scrollTop).toBe(153)
  })
})
