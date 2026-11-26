import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { inlineTypographyNames, readInlineOptionalFontSize, readInlinePixelSize,
  readInlineTypography } from "../../../package/chat-ui-react/src/presentation/inline_typography.js"

const root = resolve(import.meta.dir, "../../../plugins/chat-workspace")
const cssPath = resolve(root, "../../package/chat-ui-react/src/presentation/chat_container/theme.css")

describe("Chat Workspace direct CSS typography", () => {
  test("inline text and font settings live in editable CSS source, not JSON", () => {
    const css = readFileSync(cssPath, "utf8")
    for (const name of Object.values(inlineTypographyNames)) {
      expect(css).toContain(`${name}:`)
    }
    expect(existsSync(resolve(root, "typography.json"))).toBe(false)
  })

  test("desktop and demo builds no longer enforce typography inventories", () => {
    for (const name of ["build.ts", "build-desktop.ts"]) {
      const script = readFileSync(resolve(root, "scripts", name), "utf8")
      expect(script).not.toContain("materializeTypographyCss")
      expect(script).not.toContain("readTypographyConfig")
      expect(script).not.toContain("typography.json")
    }
  })

  test("readers continue to support missing DOM and computed CSS properties", () => {
    const textName = inlineTypographyNames.mermaidPrimaryText
    const sizeName = inlineTypographyNames.terminalFontSize
    expect(readInlineTypography(null, textName, "#ededed")).toBe("#ededed")
    expect(readInlinePixelSize(null, sizeName, 14)).toBe(14)
    expect(readInlineOptionalFontSize(null, inlineTypographyNames.chartPieTooltipFontSize)).toBeUndefined()
    const previous = Object.getOwnPropertyDescriptor(globalThis, "window")
    try {
      Object.defineProperty(globalThis, "window", { configurable: true,
        value: { getComputedStyle: () => ({ getPropertyValue: (name: string) => ({
          [textName]: "#e7c3ef",
          [sizeName]: "16.5px",
          [inlineTypographyNames.chartPieTooltipFontSize]: "13px",
        } as Record<string, string>)[name] ?? "" }) } })
      const element = {} as Element
      expect(readInlineTypography(element, textName, "#ededed")).toBe("#e7c3ef")
      expect(readInlinePixelSize(element, sizeName, 14)).toBe(16.5)
      expect(readInlineOptionalFontSize(element, inlineTypographyNames.chartPieTooltipFontSize)).toBe("13px")
    } finally {
      if (previous) Object.defineProperty(globalThis, "window", previous)
      else Reflect.deleteProperty(globalThis, "window")
    }
  })
})
