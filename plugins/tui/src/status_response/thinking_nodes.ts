import { createElement, insert, insertNode, setProp } from "@opentui/solid"

/** Creates the presentation nodes; expanded state and lifecycle belong to thinking.public. */
export function createThinkingNodes(content: string, seconds: number | undefined, expanded: () => boolean) {
  const theme = { title: "#e8ecf4", content: "#9ca3b0" } as const
  const root = createElement("box")
  setProp(root, "width", "100%")
  setProp(root, "flexShrink", 0)
  setProp(root, "flexDirection", "column")
  setProp(root, "paddingLeft", 3)
  setProp(root, "marginTop", 1)

  const header = createElement("box")
  setProp(header, "flexDirection", "row")
  setProp(header, "gap", 1)

  const chevron = createElement("text")
  setProp(chevron, "fg", theme.title)
  insert(chevron, () => expanded() ? "▾" : "▸")
  const title = createElement("text")
  setProp(title, "fg", theme.title)
  insert(title, seconds === undefined ? "Thinking" : `Thinking for ${seconds}s`)
  insertNode(header, chevron)
  insertNode(header, title)

  const body = createElement("box")
  setProp(body, "width", "100%")
  setProp(body, "paddingLeft", 2)
  const bodyText = createElement("text")
  setProp(bodyText, "fg", theme.content)
  setProp(bodyText, "wrapMode", "word")
  insert(bodyText, content)
  insertNode(body, bodyText)

  insertNode(root, header)
  insertNode(root, body)
  return { root, header, body }
}
