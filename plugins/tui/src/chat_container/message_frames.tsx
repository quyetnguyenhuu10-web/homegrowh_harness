/** @jsxImportSource @opentui/solid */

import type { JSX } from "@opentui/solid"

const MESSAGE_THEME = {
  panel: "#15181d",
  text: "#f0f1f2",
  accent: "#7c86ff",
} as const

export function renderUser(content: string): JSX.Element {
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

export function renderReply(body: JSX.Element): JSX.Element {
  return (
    <box width="100%" paddingLeft={3} marginTop={1} flexShrink={0}>
      {body}
    </box>
  )
}
