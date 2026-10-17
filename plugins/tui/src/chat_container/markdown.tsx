/** @jsxImportSource @opentui/solid */

import { SyntaxStyle, getTreeSitterClient } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import type { JSX } from "@opentui/solid"
import { marked, type Token } from "marked"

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

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isToken = (value: unknown): value is Token =>
  object(value) && typeof value.type === "string" && typeof value.raw === "string"

const isTokenList = (value: unknown): value is Token[] =>
  Array.isArray(value) && value.every(isToken)

const childTokens = (token: Token): Token[] =>
  "tokens" in token && isTokenList(token.tokens) ? token.tokens : []

const tokenText = (token: Token): string =>
  "text" in token && typeof token.text === "string" ? token.text : token.raw

const tokenHref = (token: Token): string =>
  "href" in token && typeof token.href === "string" ? token.href : ""

const isTableCell = (value: unknown): value is { tokens: Token[] } =>
  object(value) && isTokenList(value.tokens)

const isListItem = (value: unknown): value is {
  task: boolean; checked?: boolean; tokens: Token[]
} => object(value) && typeof value.task === "boolean"
  && (value.checked === undefined || typeof value.checked === "boolean")
  && isTokenList(value.tokens)

function inline(tokens: readonly Token[]): JSX.Element[] {
  return tokens.flatMap((token): JSX.Element[] => {
    switch (token.type) {
      case "text": {
        const children = childTokens(token)
        return children.length > 0 ? inline(children) : [tokenText(token)]
      }
      case "escape":
        return [tokenText(token)]
      case "strong":
        return [<b>{inline(childTokens(token))}</b>]
      case "em":
        return [<i>{inline(childTokens(token))}</i>]
      case "del":
        return inline(childTokens(token))
      case "codespan":
        return [<u>{tokenText(token)}</u>]
      case "link": {
        return [<a href={tokenHref(token)}>{inline(childTokens(token))}</a>]
      }
      case "image": {
        const href = tokenHref(token)
        return [<a href={href}>{tokenText(token) || href}</a>]
      }
      case "br":
        return ["\n"]
      case "checkbox":
        return ["checked" in token && token.checked === true ? "[x]" : "[ ]"]
      case "html":
        return [tokenText(token)]
      default: {
        const nested = childTokens(token)
        return nested.length > 0 ? inline(nested) : [tokenText(token)]
      }
    }
  })
}

function textBlock(tokens: readonly Token[], bold = false): JSX.Element {
  const content = inline(tokens)
  return bold ? <text width="100%" wrapMode="word"><b>{content}</b></text> : <text width="100%" wrapMode="word">{content}</text>
}

function renderTable(value: Token, path: string): JSX.Element {
  const header: unknown = "header" in value ? value.header : []
  const rawRows: unknown = "rows" in value ? value.rows : []
  const rows: unknown[] = [header]
  if (Array.isArray(rawRows)) {
    for (const row of rawRows) rows.push(row)
  }
  return (
    <box width="100%" flexDirection="column" flexShrink={0} marginBottom={1}>
      {rows.map((rawRow, rowIndex) => (
        <box id={`${path}-row-${rowIndex}`} width="100%" flexDirection="row" flexShrink={0}>
          {(Array.isArray(rawRow) ? rawRow.filter(isTableCell) : []).map((cell, cellIndex) => (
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

function renderList(value: Token, path: string): JSX.Element {
  const start = "start" in value && typeof value.start === "number" ? value.start : 1
  const ordered = "ordered" in value && value.ordered === true
  const rawItems: unknown = "items" in value ? value.items : []
  const items = Array.isArray(rawItems) ? rawItems.filter(isListItem) : []
  return (
    <box width="100%" flexDirection="column" flexShrink={0} marginBottom={1}>
      {items.map((item, index) => {
        const marker = item.task
          ? item.checked ? "[x]" : "[ ]"
          : ordered ? `${start + index}.` : "•"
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
      const depth = "depth" in token && typeof token.depth === "number" ? token.depth : 1
      return (
        <text
          width="100%"
          wrapMode="word"
          flexShrink={0}
          marginTop={depth <= 2 ? 1 : 0}
          marginBottom={1}
          fg={depth <= 2 ? theme.accent : theme.text}
        >
          <b>{inline(childTokens(token))}</b>
        </text>
      )
    }
    case "paragraph": {
      return <box width="100%" flexShrink={0} marginBottom={1}>{textBlock(childTokens(token))}</box>
    }
    case "text": {
      const children = childTokens(token)
      return <box width="100%" flexShrink={0}>{textBlock(children.length > 0 ? children : [token])}</box>
    }
    case "code": {
      const lang = "lang" in token && typeof token.lang === "string" ? token.lang : undefined
      const language = lang?.trim().split(/\s+/)[0] || undefined
      return (
        <box width="100%" flexShrink={0} marginBottom={1} paddingLeft={1} border={["left"]} borderColor={theme.border}>
          <code
            id={`${path}-code`}
            width="100%"
            content={tokenText(token)}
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
      return renderList(token, path)
    case "blockquote": {
      return (
        <box width="100%" flexDirection="column" flexShrink={0} marginBottom={1} paddingLeft={1} border={["left"]} borderColor={theme.muted}>
          {renderBlocks(childTokens(token), `${path}-quote`)}
        </box>
      )
    }
    case "hr":
      return <text width="100%" flexShrink={0} marginBottom={1} fg={theme.muted}>────────────────────────────────────────</text>
    case "table":
      return renderTable(token, path)
    case "html":
      return <text width="100%" wrapMode="word" flexShrink={0} marginBottom={1}>{tokenText(token)}</text>
    default: {
      const nested = childTokens(token)
      if (nested.length > 0) return <box width="100%" flexDirection="column">{renderBlocks(nested, `${path}-nested`)}</box>
      return <text width="100%" wrapMode="word" flexShrink={0}>{tokenText(token)}</text>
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
