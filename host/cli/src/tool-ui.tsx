/** @jsxImportSource @opentui/solid */

import { diffLines } from "diff"
import "opentui-spinner/solid"
import { For, Match, Show, Switch, createMemo, createSignal } from "solid-js"

import type { ToolActivity } from "./runtime.js"
import { theme } from "./theme.js"

type Props = { tool: ToolActivity }

function stringValue(value: unknown) {
  return typeof value === "string" ? value : undefined
}

function numberValue(value: unknown) {
  return typeof value === "number" ? value : undefined
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function path(value: unknown) {
  return (stringValue(value) ?? "").replace(/\\/g, "/")
}

function jsonInput(input: Record<string, unknown>, omit: string[] = []) {
  const parts = Object.entries(input)
    .filter(([key, value]) => !omit.includes(key)
      && (typeof value === "string" || typeof value === "number" || typeof value === "boolean"))
    .map(([key, value]) => `${key}=${String(value)}`)
  return parts.length ? ` [${parts.join(", ")}]` : ""
}

function pendingLabel(name: string) {
  switch (name) {
    case "read": return "Reading file..."
    case "write": return "Preparing write..."
    case "edit_file": return "Preparing edit..."
    case "glob": return "Finding files..."
    case "grep": return "Searching content..."
    case "webfetch": return "Fetching from the web..."
    case "todowrite": return "Updating todos..."
    default: return "Running tool..."
  }
}

function Inline(props: {
  tool: ToolActivity
  icon: string
  children: string
  complete?: boolean
  spinner?: boolean
  pending?: string
}) {
  const complete = createMemo(() => props.complete ?? true)
  return (
    <box flexShrink={0} flexDirection="column" paddingLeft={3} marginTop={1}>
      <Switch>
        <Match when={props.tool.status === "running"}>
          <box flexDirection="row" gap={1}>
            <spinner frames={["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]} interval={80} color={theme.text} />
            <text fg={theme.text}>{props.children}</text>
          </box>
        </Match>
        <Match when={props.tool.status === "pending" || !complete()}>
          <text fg={theme.text}>~ {props.pending ?? pendingLabel(props.tool.name)}</text>
        </Match>
        <Match when={true}>
          <text fg={props.tool.status === "error" ? theme.error : theme.muted}>
            {props.icon} {props.children}
          </text>
        </Match>
      </Switch>
      <Show when={props.tool.error}>
        {(error) => <text paddingLeft={3} fg={theme.error}>{error()}</text>}
      </Show>
    </box>
  )
}

function Block(props: { tool: ToolActivity; title: string; children: any }) {
  return (
    <box
      flexShrink={0}
      flexDirection="column"
      border={["left"]}
      borderColor={theme.subtle}
      backgroundColor={theme.panel}
      paddingTop={1}
      paddingBottom={1}
      paddingLeft={2}
      marginTop={1}
      gap={1}
    >
      <text paddingLeft={1} fg={theme.muted}>{props.title}</text>
      {props.children}
      <Show when={props.tool.error}>
        {(error) => <text fg={theme.error}>{error()}</text>}
      </Show>
    </box>
  )
}

function ReadTool(props: Props) {
  const filePath = createMemo(() => path(props.tool.input.filePath))
  const label = createMemo(() => `Read ${filePath() || "file"}${jsonInput(props.tool.input, ["filePath"])}`)
  return <Inline tool={props.tool} icon="→" children={label()} complete={!!filePath()} spinner />
}

function GlobTool(props: Props) {
  const metadata = createMemo(() => props.tool.metadata ?? {})
  const count = createMemo(() => numberValue(metadata().count))
  const label = createMemo(() => {
    const pattern = stringValue(props.tool.input.pattern) ?? ""
    const root = path(props.tool.input.path)
    const suffix = count() === undefined ? "" : ` (${count()} ${count() === 1 ? "match" : "matches"})`
    return `Glob "${pattern}"${root ? ` in ${root}` : ""}${suffix}`
  })
  return <Inline tool={props.tool} icon="✱" children={label()} complete={!!stringValue(props.tool.input.pattern)} />
}

function GrepTool(props: Props) {
  const metadata = createMemo(() => props.tool.metadata ?? {})
  const matches = createMemo(() => numberValue(metadata().matches))
  const label = createMemo(() => {
    const pattern = stringValue(props.tool.input.pattern) ?? ""
    const root = path(props.tool.input.path)
    const suffix = matches() === undefined ? "" : ` (${matches()} ${matches() === 1 ? "match" : "matches"})`
    return `Grep "${pattern}"${root ? ` in ${root}` : ""}${suffix}`
  })
  return <Inline tool={props.tool} icon="✱" children={label()} complete={!!stringValue(props.tool.input.pattern)} />
}

function WebFetchTool(props: Props) {
  const url = createMemo(() => stringValue(props.tool.input.url) ?? "")
  return <Inline tool={props.tool} icon="%" children={`WebFetch ${url()}`} complete={!!url()} />
}

function WriteTool(props: Props) {
  const filePath = createMemo(() => path(props.tool.input.filePath))
  const metadata = createMemo(() => props.tool.metadata ?? {})
  const content = createMemo(() => stringValue(props.tool.input.content) ?? "")
  return (
    <Switch>
      <Match when={metadata().diagnostics !== undefined && content()}>
        <Block tool={props.tool} title={`# Wrote ${filePath()}`}>
          <text fg={theme.text}>{content()}</text>
        </Block>
      </Match>
      <Match when={true}>
        <Inline tool={props.tool} icon="←" children={`Write ${filePath() || "file"}`} complete={!!filePath()} />
      </Match>
    </Switch>
  )
}

function EditTool(props: Props) {
  const [expanded, setExpanded] = createSignal(true)
  const filePath = createMemo(() => path(props.tool.input.path ?? props.tool.input.filePath))
  const metadata = createMemo(() => props.tool.metadata ?? {})
  const editSucceeded = createMemo(() => metadata().edit_succeeded === true && props.tool.status === "completed")
  const applied = createMemo(() => numberValue(metadata().edit_applied) ?? (editSucceeded() ? 1 : 0))
  const oldContent = createMemo(() => stringValue(props.tool.input.old_content))
  const newContent = createMemo(() => stringValue(props.tool.input.new_content))
  const rows = createMemo(() => {
    if (!editSucceeded() || oldContent() === undefined || newContent() === undefined) return []
    return diffLines(oldContent()!, newContent()!, { stripTrailingCr: true })
      .flatMap((change) => {
        const prefix = change.added ? "+" : change.removed ? "-" : " "
        const kind = change.added ? "added" : change.removed ? "removed" : "context"
        const lines = change.value.replace(/\r/g, "").split("\n")
        if (lines[lines.length - 1] === "") lines.pop()
        return lines.map((content) => ({ prefix, content, kind }))
      })
  })
  const canExpand = createMemo(() => editSucceeded() && rows().length > 0)
  const toggle = () => {
    if (canExpand()) setExpanded((value) => !value)
  }
  return (
    <box width="100%" flexShrink={0} flexDirection="column" paddingLeft={3} marginTop={1}>
      <box id={`tool-toggle:${props.tool.callId ?? props.tool.id}`} onMouseUp={toggle} flexDirection="row" gap={1}>
        <Switch>
          <Match when={props.tool.status === "running"}>
            <spinner frames={["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]} interval={80} color={theme.text} />
          </Match>
          <Match when={props.tool.status === "pending"}>
            <text fg={theme.text}>~</text>
          </Match>
          <Match when={canExpand()}>
            <text fg={theme.text}>{expanded() ? "▾" : "▸"}</text>
          </Match>
          <Match when={props.tool.status === "error"}>
            <text fg={theme.error}>×</text>
          </Match>
          <Match when={true}>
            <text fg={theme.muted}>•</text>
          </Match>
        </Switch>
        <text fg={props.tool.status === "error" ? theme.error : props.tool.status === "completed" ? theme.muted : theme.text}>
          Edit({filePath() || "file"})
        </text>
      </box>
      <Show when={editSucceeded()}>
        <text paddingLeft={2} fg={theme.muted}>⎿  applied {applied()} {applied() === 1 ? "edit" : "edits"}</text>
      </Show>
      <Show when={props.tool.error}>
        {(error) => <text paddingLeft={2} fg={theme.error}>⎿  {error()}</text>}
      </Show>
      <Show when={canExpand() && expanded()}>
        <box width="100%" flexDirection="column" paddingLeft={5} marginTop={1}>
          <For each={rows()}>{(row) => (
            <box
              width="100%"
              flexDirection="row"
              backgroundColor={row.kind === "added" ? theme.successSoft : row.kind === "removed" ? theme.errorSoft : undefined}
            >
              <text width={2} flexShrink={0} fg={row.kind === "added" ? theme.success : row.kind === "removed" ? theme.error : theme.subtle}>
                {row.prefix}
              </text>
              <text flexGrow={1} minWidth={0} wrapMode="word" fg={row.kind === "context" ? theme.muted : theme.text}>
                {row.content || " "}
              </text>
            </box>
          )}</For>
        </box>
      </Show>
    </box>
  )
}

function todoIcon(status: string | undefined) {
  if (status === "completed") return "[✓]"
  if (status === "in_progress") return "[•]"
  if (status === "cancelled") return "[×]"
  return "[ ]"
}

function TodoTool(props: Props) {
  const todos = createMemo(() => arrayValue(props.tool.input.todos).flatMap((value) => {
    const item = recordValue(value)
    return item ? [item] : []
  }))
  return (
    <Switch>
      <Match when={props.tool.status === "completed" && todos().length > 0}>
        <Block tool={props.tool} title="# Todos">
          <box flexDirection="column">
            <For each={todos()}>{(todo) => (
              <text fg={theme.text}>
                {todoIcon(stringValue(todo.status))} {stringValue(todo.content) ?? ""}
              </text>
            )}</For>
          </box>
        </Block>
      </Match>
      <Match when={true}>
        <Inline tool={props.tool} icon="⚙" children="Updating todos..." complete={false} pending="Updating todos..." />
      </Match>
    </Switch>
  )
}

function GenericTool(props: Props) {
  return (
    <Inline
      tool={props.tool}
      icon="⚙"
      children={`${props.tool.name}${jsonInput(props.tool.input)}`}
    />
  )
}

function CompactionTool(props: Props) {
  const label = createMemo(() => props.tool.status === "completed"
    ? "Context compacted"
    : props.tool.status === "error" ? "Compaction failed" : "Compacting context")
  return <Inline tool={props.tool} icon="◆" children={label()} />
}

export function ToolView(props: Props) {
  return (
    <Switch>
      <Match when={props.tool.name === "read"}><ReadTool tool={props.tool} /></Match>
      <Match when={props.tool.name === "write"}><WriteTool tool={props.tool} /></Match>
      <Match when={props.tool.name === "edit_file"}><EditTool tool={props.tool} /></Match>
      <Match when={props.tool.name === "glob"}><GlobTool tool={props.tool} /></Match>
      <Match when={props.tool.name === "grep"}><GrepTool tool={props.tool} /></Match>
      <Match when={props.tool.name === "webfetch"}><WebFetchTool tool={props.tool} /></Match>
      <Match when={props.tool.name === "todowrite"}><TodoTool tool={props.tool} /></Match>
      <Match when={props.tool.name === "compaction"}><CompactionTool tool={props.tool} /></Match>
      <Match when={true}><GenericTool tool={props.tool} /></Match>
    </Switch>
  )
}
