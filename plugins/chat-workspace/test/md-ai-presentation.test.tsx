import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { StreamdownReply } from "../../../package/chat-ui-react/src/presentation/chat_container/streamdown_renderer.js"
import { getCodeLanguageLabel, resolveShikiLanguage } from "../../../package/chat-ui-react/src/presentation/chat_container/md_ai_code_language.js"

const render = (content: string, streaming = false) => renderToStaticMarkup(
  <StreamdownReply content={content} streaming={streaming}/>)

test("md_ai HEX swatches decorate prose but never fenced code or links", () => {
  const html = render("Accent #AABBCC and `#FF8800`.\n\n```css\ncolor: #112233;\n```\n\n[link #445566](https://example.com)")
  expect(html).toContain("markdown-color-token")
  expect(html).toContain("markdown-inline-color-code")
  expect(html).toContain("background-color:#AABBCC")
  expect(html).toContain("background-color:#FF8800")
  expect(html).not.toContain("background-color:#112233")
  expect(html).not.toContain("background-color:#445566")
  expect(html).toContain('data-streamdown="code-block"')
})

test("md_ai file line presentation does not rewrite unrelated links", () => {
  const html = render("[source:12-18](https://example.com/file.ts#L12-L18) and [docs](https://example.com/docs)")
  expect(html).toContain("markdown-file-line-link")
  expect(html).toContain("(Line 12 - 18)")
  expect(html).toContain('data-streamdown="link"')
  expect(html).toContain('>docs</button>')
  expect((html.match(/markdown-file-line-link/g) ?? [])).toHaveLength(1)
  expect(html).not.toContain("javascript:")
})

test("the exact md_ai language table is used by code and Mermaid headers", () => {
  expect(getCodeLanguageLabel("cpp")).toBe("C++")
  expect(getCodeLanguageLabel("csharp")).toBe("C#")
  expect(getCodeLanguageLabel("typescript")).toBe("TypeScript")
  expect(getCodeLanguageLabel("powershell")).toBe("PowerShell")
  expect(getCodeLanguageLabel("mermaid")).toBe("Mermaid")
  expect(resolveShikiLanguage("c++")).toBe("cpp")
  expect(resolveShikiLanguage("ps1")).toBe("powershell")
})

test("Mermaid preserves Streamdown loading behaviour and safe fallback", () => {
  const html = render("```mermaid\nflowchart LR\n A --> B\n```", true)
  expect(html).toContain('data-markdown-features="md-ai-hybrid"')
  expect(html).toContain("animate-spin")
  expect(html).not.toContain("onerror=")
})
