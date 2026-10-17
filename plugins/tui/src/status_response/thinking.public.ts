import type { JSX } from "@opentui/solid"
import { jsx } from "@opentui/solid/jsx-runtime"
import { setProp } from "@opentui/solid"
import { createEffect, createSignal } from "solid-js"
import { createThinkingNodes } from "./thinking_nodes.js"

export function thinking(content: string, seconds?: number): JSX.Element {
  const [expanded, setExpanded] = createSignal(true)
  const { root, header, body } = createThinkingNodes(content, seconds, expanded)
  setProp(header, "onMouseUp", () => setExpanded((value) => !value))

  createEffect(() => {
    const open = expanded()
    const visible = open && content.length > 0
    setProp(body, "visible", visible)
    setProp(body, "height", visible ? "auto" : 0)
  })

  return jsx(() => root)
}
