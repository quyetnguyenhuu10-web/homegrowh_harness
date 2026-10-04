/** @jsxImportSource @opentui/solid */

import "opentui-spinner/solid"

import type { ChatMessage } from "./runtime.js"
import { theme } from "./theme.js"
import { Match, Show, Switch, createMemo, createSignal } from "solid-js"

const splitBorder = {
  topLeft: "",
  bottomLeft: "",
  vertical: "┃",
  topRight: "",
  bottomRight: "",
  horizontal: " ",
  bottomT: "",
  topT: "",
  cross: "",
  leftT: "",
  rightT: "",
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

function reasoningTitle(text: string) {
  const match = text.trimStart().match(/^\*\*([^*\n]+)\*\*/)
  return match ? match[1]!.trim() : null
}

function reasoningDuration(start?: number, end?: number) {
  if (start === undefined || end === undefined) return ""
  const ms = Math.max(0, end - start)
  if (ms < 1000) return `${ms}ms`
  const seconds = ms / 1000
  return `${seconds < 10 ? seconds.toFixed(1).replace(/\.0$/, "") : Math.round(seconds)}s`
}

function ThinkingBubble(props: {
  content: string
  done: boolean
  startedAt?: number
  endedAt?: number
}) {
  const [expanded, setExpanded] = createSignal(false)
  const content = createMemo(() => props.content.replace("[REDACTED]", "").trim())
  const title = createMemo(() => reasoningTitle(content()))
  const duration = createMemo(() => reasoningDuration(props.startedAt, props.endedAt))

  const toggle = () => setExpanded((value) => !value)

  return (
    <Show when={content()}>
      <Switch>
        <Match when={expanded()}>
          <box width="100%" paddingLeft={3} marginTop={1} flexDirection="column" flexShrink={0} onMouseUp={toggle}>
            <text width="100%" wrapMode="word" fg={theme.muted}>
              {props.done ? "- Thought: " : "- Thinking: "}{content()}
            </text>
          </box>
        </Match>
        <Match when={props.done}>
          <box width="100%" paddingLeft={3} marginTop={1} flexShrink={0} onMouseUp={toggle}>
            <text fg={theme.warning} wrapMode="none">
              {title() ? `+ Thought: ${title()}${duration() ? ` · ${duration()}` : ""}` : `+ Thought${duration() ? `: ${duration()}` : ""}`}
            </text>
          </box>
        </Match>
        <Match when={true}>
          <box width="100%" paddingLeft={3} marginTop={1} flexDirection="row" gap={1} flexShrink={0} onMouseUp={toggle}>
            <spinner frames={SPINNER_FRAMES} interval={80} color={theme.muted} />
            <text fg={theme.muted}>{title() ? `Thinking: ${title()}` : "Thinking"}</text>
          </box>
        </Match>
      </Switch>
    </Show>
  )
}

export function MessageView(props: {
  role: ChatMessage["role"]
  content: string
  first: boolean
  pending: boolean
  activityLabel?: string
  reasoning?: string
  reasoningDone?: boolean
  reasoningStartedAt?: number
  reasoningEndedAt?: number
}) {
  const [hover, setHover] = createSignal(false)

  if (props.role === "user") {
    return (
      <box
        width="100%"
        border={["left"]}
        borderColor={theme.accent}
        customBorderChars={splitBorder}
        marginTop={props.first ? 0 : 1}
        flexShrink={0}
      >
        <box
          width="100%"
          onMouseOver={() => setHover(true)}
          onMouseOut={() => setHover(false)}
          paddingTop={1}
          paddingBottom={1}
          paddingLeft={2}
          backgroundColor={hover() ? theme.panelFocus : theme.panel}
          flexShrink={0}
        >
          <text width="100%" wrapMode="word" fg={theme.text}>{props.content}</text>
        </box>
      </box>
    )
  }

  const content = () => props.content || (props.pending && !props.reasoning && !props.activityLabel ? "…" : "")

  return (
    <>
      <Show when={!props.reasoning && !props.content ? props.activityLabel : undefined}>
        {(label) => (
          <box width="100%" paddingLeft={3} marginTop={1} flexDirection="row" gap={1} flexShrink={0}>
            <spinner frames={SPINNER_FRAMES} interval={80} color={theme.muted} />
            <text fg={theme.muted}>{label()}</text>
          </box>
        )}
      </Show>
      <Show when={props.reasoning}>
        {(reasoning) => (
          <ThinkingBubble
            content={reasoning()}
            done={props.reasoningDone ?? false}
            startedAt={props.reasoningStartedAt}
            endedAt={props.reasoningEndedAt}
          />
        )}
      </Show>
      <Show when={content()}>
        {(text) => (
          <box width="100%" paddingLeft={3} marginTop={1} flexShrink={0}>
            <text width="100%" wrapMode="word" fg={theme.text}>{text()}</text>
          </box>
        )}
      </Show>
    </>
  )
}
