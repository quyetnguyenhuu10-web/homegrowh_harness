/** @jsxImportSource @opentui/solid */

import { Show, createSignal } from "solid-js"
import { theme } from "./theme.js"

const splitBorder = {
  topLeft: "", bottomLeft: "", vertical: "┃", topRight: "", bottomRight: "",
  horizontal: " ", bottomT: "", topT: "", cross: "", leftT: "", rightT: "",
}

export function UserBubble(props: { content: string; first?: boolean }) {
  const [hover, setHover] = createSignal(false)
  return (
    <box width="100%" border={["left"]} borderColor={theme.accent} customBorderChars={splitBorder}
      marginTop={props.first ? 0 : 1} flexShrink={0}>
      <box width="100%" onMouseOver={() => setHover(true)} onMouseOut={() => setHover(false)}
        paddingTop={1} paddingBottom={1} paddingLeft={2}
        backgroundColor={hover() ? theme.panelFocus : theme.panel} flexShrink={0}>
        <text width="100%" wrapMode="word" fg={theme.text}>{props.content}</text>
      </box>
    </box>
  )
}

export function AssistantBubble(props: { content: string }) {
  return (
    <box width="100%" paddingLeft={3} marginTop={1} flexShrink={0}>
      <text width="100%" wrapMode="word" fg={theme.text}>{props.content}</text>
    </box>
  )
}

export function ThoughtBubble(props: { content: string; durationMs?: number }) {
  return (
    <Show when={props.content}>
      <box width="100%" paddingLeft={3} marginTop={1} flexShrink={0}>
        <text width="100%" wrapMode="word" fg={theme.muted}>{props.content}</text>
      </box>
    </Show>
  )
}
