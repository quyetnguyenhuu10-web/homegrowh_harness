/** @jsxImportSource @opentui/solid */

import type { JSX } from "@opentui/solid"

import { thinking } from "../status_response/thinking.js"
import { renderTool } from "../tool_renderer.js"
import type { ChatRenderItem } from "./types.js"
import { renderMarkdown } from "./markdown.js"

const MESSAGE_THEME = {
  panel: "#15181d",
  text: "#f0f1f2",
  accent: "#7c86ff",
} as const

function renderUser(content: string): JSX.Element {
  return (
    <box
      width="100%"
      border={["left"]}
      borderColor={MESSAGE_THEME.accent}
      marginTop={1}
      flexShrink={0}
    >
      <box
        width="100%"
        paddingTop={1}
        paddingBottom={1}
        paddingLeft={2}
        backgroundColor={MESSAGE_THEME.panel}
        flexShrink={0}
      >
        <text width="100%" wrapMode="word" fg={MESSAGE_THEME.text}>{content}</text>
      </box>
    </box>
  )
}

function renderReply(content: string, id?: string): JSX.Element {
  return (
    <box width="100%" paddingLeft={3} marginTop={1} flexShrink={0}>
      {renderMarkdown(content, id)}
    </box>
  )
}

export function renderChatItem(item: ChatRenderItem): JSX.Element {
  switch (item.type) {
    case "user":
      return renderUser(item.content)
    case "tool":
      return renderTool(item.name, item.payload)
    case "thinking":
      return thinking(item.content, item.seconds)
    case "reply":
      return renderReply(item.content, item.id)
  }
}
