/** Port of md_ai's safe HEX swatch presentation to the Chat Workspace pipeline.
 * A rehype transform (after Streamdown sanitization), not a text replacement:
 * fenced code, links, and inline content must not be reparsed as HTML.
 * Only six-digit literal CSS colours produce style attributes.
 */
type Node = {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: Node[]
}

const hexColour = /(^|[^#0-9A-Za-z_])(#[0-9A-Fa-f]{6})(?![0-9A-Za-z_])/gu
const inlineColour = /^#[0-9A-Fa-f]{6}$/u
const blocked = new Set(["a", "pre", "script", "style", "svg", "math"])

function swatch(colour: string): Node {
  return { type: "element", tagName: "span", properties: {
    className: ["markdown-color-swatch"], "aria-hidden": "true",
    style: `background-color:${colour}`,
  }, children: [] }
}

function text(value: string): Node { return { type: "text", value } }

function splitText(value: string): Node[] {
  const pattern = new RegExp(hexColour.source, hexColour.flags)
  const result: Node[] = []
  let cursor = 0
  for (const match of value.matchAll(pattern)) {
    const colour = match[2]
    if (!colour || match.index === undefined) continue
    const start = match.index + (match[1]?.length ?? 0)
    if (start > cursor) result.push(text(value.slice(cursor, start)))
    result.push({ type: "element", tagName: "span",
      properties: { className: ["markdown-color-token"], title: colour },
      children: [swatch(colour), { type: "element", tagName: "span",
        properties: { className: ["markdown-color-code"] }, children: [text(colour)] }] })
    cursor = start + colour.length
  }
  if (cursor < value.length) result.push(text(value.slice(cursor)))
  return result.length ? result : [text(value)]
}

function visit(node: Node): void {
  if (!node.children || blocked.has(node.tagName ?? "")) return
  if (node.tagName === "code") {
    const only = node.children.length === 1 ? node.children[0] : undefined
    if (only?.type === "text" && inlineColour.test(only.value ?? "")) {
      const colour = only.value!
      node.properties = { ...node.properties, className: [
        ...(Array.isArray(node.properties?.className) ? node.properties.className : []),
        "markdown-inline-color-code",
      ] }
      node.children = [swatch(colour), only]
    }
    return
  }
  node.children = node.children.flatMap(child => {
    if (child.type === "text" && typeof child.value === "string")
      return splitText(child.value)
    visit(child)
    return [child]
  })
}

export function mdAiColorSwatchPlugin() {
  return (tree: Node) => { visit(tree) }
}

/** Markdown file references share md_ai's line-suffix presentation; the host
 * still owns navigation and permission checks. This never opens a local path.
 */
export function mdAiFileLinePlugin() {
  return (tree: Node) => {
    const traverse = (node: Node) => {
      if (node.type === "element" && node.tagName === "a") {
        const href = node.properties?.href
        const lines = typeof href === "string" ? /#L([1-9]\d*)(?:-L([1-9]\d*))?$/u.exec(href) : null
        if (lines) {
          const last = node.children?.at(-1)
          const formatted = lines[2] ? `(Line ${lines[1]} - ${lines[2]})` : `(Line ${lines[1]})`
          if (last?.type === "text" && typeof last.value === "string") {
            const suffix = lines[2] ? new RegExp(`:\\s*${lines[1]}\\s*[-–—]\\s*${lines[2]}\\s*$`, "u")
              : new RegExp(`:\\s*${lines[1]}\\s*$`, "u")
            if (suffix.test(last.value)) last.value = last.value.replace(suffix, ` ${formatted}`)
          }
          node.properties = { ...node.properties,
            className: ["markdown-file-line-link"] }
        }
      }
      for (const child of node.children ?? []) traverse(child)
    }
    traverse(tree)
  }
}
