/** @jsxImportSource @opentui/solid */

import { SyntaxStyle, getTreeSitterClient } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import type { JSX } from "@opentui/solid"
import { marked, type Token, type Tokens } from "marked"

const theme = {
  text: "#f0f1f2",
  muted: "#777d87",
  accent: "#7c86ff",
  code: "#c6cad2",
  border: "#2a3038",
} as const

const CODE_STYLES = {
  default: { fg: theme.code },
  comment: { fg: theme.muted, italic: true },
  keyword: { fg: theme.accent },
  string: { fg: "#a8c7a0" },
  number: { fg: "#d7b77a" },
  boolean: { fg: "#d7b77a" },
  type: { fg: "#9fc5e8" },
  function: { fg: "#d8b4fe" },
  constructor: { fg: "#9fc5e8" },
  variable: { fg: theme.code },
  property: { fg: theme.code },
  constant: { fg: "#d7b77a" },
  operator: { fg: theme.muted },
  punctuation: { fg: theme.muted },
  tag: { fg: theme.accent },
} as const
const codeStyles = new WeakMap<object, SyntaxStyle>()
function currentCodeStyle(): SyntaxStyle {
  const owner = useRenderer().nativeScene
  let style = codeStyles.get(owner)
  if (!style) {
    style = SyntaxStyle.fromStyles(CODE_STYLES, owner)
    codeStyles.set(owner, style)
  }
  return style
}

function inline(tokens: readonly Token[]): JSX.Element[] {
  return tokens.flatMap((token): JSX.Element[] => {
    switch (token.type) {
      case "text": {
        const value = token as Tokens.Text
        return value.tokens && value.tokens.length > 0 ? inline(value.tokens) : [value.text]
      }
      case "escape":
        return [(token as Tokens.Escape).text]
      case "strong":
        return [<b>{inline((token as Tokens.Strong).tokens)}</b>]
      case "em":
        return [<i>{inline((token as Tokens.Em).tokens)}</i>]
      case "del":
        return inline((token as Tokens.Del).tokens)
      case "codespan":
        return [<u>{(token as Tokens.Codespan).text}</u>]
      case "link": {
        const value = token as Tokens.Link
        return [<a href={value.href}>{inline(value.tokens)}</a>]
      }
      case "image": {
        const value = token as Tokens.Image
        return [<a href={value.href}>{value.text || value.href}</a>]
      }
      case "br":
        return ["\n"]
      case "checkbox":
        return [(token as Tokens.Checkbox).checked ? "[x]" : "[ ]"]
      case "html":
        return [(token as Tokens.HTML).text]
      default: {
        const nested = "tokens" in token && Array.isArray(token.tokens) ? token.tokens : undefined
        if (nested && nested.length > 0) return inline(nested)
        const text = "text" in token && typeof token.text === "string" ? token.text : token.raw
        return [text]
      }
    }
  })
}

function textBlock(tokens: readonly Token[], bold = false): JSX.Element {
  const content = inline(tokens)
  return bold ? <text width="100%" wrapMode="word"><b>{content}</b></text> : <text width="100%" wrapMode="word">{content}</text>
}

function renderTable(value: Tokens.Table, path: string): JSX.Element {
  const rows = [value.header, ...value.rows]
  return (
    <box width="100%" flexDirection="column" flexShrink={0} marginBottom={1}>
      {rows.map((row, rowIndex) => (
        <box id={`${path}-row-${rowIndex}`} width="100%" flexDirection="row" flexShrink={0}>
          {row.map((cell, cellIndex) => (
            <box
              id={`${path}-row-${rowIndex}-cell-${cellIndex}`}
              flexGrow={1}
              flexBasis={0}
              minWidth={0}
              paddingLeft={cellIndex === 0 ? 0 : 1}
              paddingRight={1}
              border={cellIndex === 0 ? [] : ["left"]}
              borderColor={theme.border}
            >
              {textBlock(cell.tokens, rowIndex === 0)}
            </box>
          ))}
        </box>
      ))}
    </box>
  )
}

function renderList(value: Tokens.List, path: string): JSX.Element {
  const start = typeof value.start === "number" ? value.start : 1
  return (
    <box width="100%" flexDirection="column" flexShrink={0} marginBottom={1}>
      {value.items.map((item, index) => {
        const marker = item.task
          ? item.checked ? "[x]" : "[ ]"
          : value.ordered ? `${start + index}.` : "•"
        return (
          <box id={`${path}-item-${index}`} width="100%" flexDirection="row" flexShrink={0}>
            <text width={Math.max(2, marker.length + 1)} flexShrink={0} fg={theme.muted}>{marker} </text>
            <box flexGrow={1} minWidth={0} flexDirection="column">
              {renderBlocks(item.tokens, `${path}-item-${index}`)}
            </box>
          </box>
        )
      })}
    </box>
  )
}

function renderBlock(token: Token, path: string): JSX.Element | null {
  switch (token.type) {
    case "space":
    case "def":
      return null
    case "heading": {
      const value = token as Tokens.Heading
      return (
        <text
          width="100%"
          wrapMode="word"
          flexShrink={0}
          marginTop={value.depth <= 2 ? 1 : 0}
          marginBottom={1}
          fg={value.depth <= 2 ? theme.accent : theme.text}
        >
          <b>{inline(value.tokens)}</b>
        </text>
      )
    }
    case "paragraph": {
      const value = token as Tokens.Paragraph
      return <box width="100%" flexShrink={0} marginBottom={1}>{textBlock(value.tokens)}</box>
    }
    case "text": {
      const value = token as Tokens.Text
      return <box width="100%" flexShrink={0}>{textBlock(value.tokens ?? [value])}</box>
    }
    case "code": {
      const value = token as Tokens.Code
      const language = value.lang?.trim().split(/\s+/)[0] || undefined
      return (
        <box width="100%" flexShrink={0} marginBottom={1} paddingLeft={1} border={["left"]} borderColor={theme.border}>
          <code
            id={`${path}-code`}
            width="100%"
            content={value.text}
            syntaxStyle={currentCodeStyle()}
            treeSitterClient={getTreeSitterClient()}
            {...(language === undefined ? {} : { filetype: language })}
            drawUnstyledText={true}
            conceal={false}
          />
        </box>
      )
    }
    case "list":
      return renderList(token as Tokens.List, path)
    case "blockquote": {
      const value = token as Tokens.Blockquote
      return (
        <box width="100%" flexDirection="column" flexShrink={0} marginBottom={1} paddingLeft={1} border={["left"]} borderColor={theme.muted}>
          {renderBlocks(value.tokens, `${path}-quote`)}
        </box>
      )
    }
    case "hr":
      return <text width="100%" flexShrink={0} marginBottom={1} fg={theme.muted}>────────────────────────────────────────</text>
    case "table":
      return renderTable(token as Tokens.Table, path)
    case "html":
      return <text width="100%" wrapMode="word" flexShrink={0} marginBottom={1}>{(token as Tokens.HTML).text}</text>
    default: {
      const nested = "tokens" in token && Array.isArray(token.tokens) ? token.tokens : undefined
      if (nested && nested.length > 0) return <box width="100%" flexDirection="column">{renderBlocks(nested, `${path}-nested`)}</box>
      const text = "text" in token && typeof token.text === "string" ? token.text : token.raw
      return <text width="100%" wrapMode="word" flexShrink={0}>{text}</text>
    }
  }
}

function renderBlocks(tokens: readonly Token[], prefix: string): JSX.Element[] {
  return tokens.flatMap((token, index) => {
    const rendered = renderBlock(token, `${prefix}-block-${index}`)
    return rendered === null ? [] : [rendered]
  })
}

export function renderMarkdown(content: string, id?: string): JSX.Element {
  const tokens = marked.lexer(content, { gfm: true, breaks: true })
  const prefix = id === undefined ? "chat-markdown" : `chat-markdown-${id}`
  return (
    <box id={prefix} width="100%" flexDirection="column" flexShrink={0}>
      {renderBlocks(tokens, prefix)}
    </box>
  )
}
