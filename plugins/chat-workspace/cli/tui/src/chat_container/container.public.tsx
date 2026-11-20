/** @jsxImportSource @opentui/solid */
import { deserialize, serialize } from "node:v8"

import { cancelTool, cancelStatusText } from "../tools/cancel/render_cancel.js"

import { edit } from "../tools/edit/render_edit.js"
import { glob } from "../tools/glob/render_glob.js"
import { grep } from "../tools/grep/render_grep.js"
import { read } from "../tools/read/render_read.js"
import { shell } from "../tools/shell/render_shell.js"
import { terminal } from "../tools/terminal/render_terminal.js"
import { summaryTool } from "../tools/summary/render_summary.js"
import { todoWriteTool, todoWriteSidebar } from "../tools/todo_write/render_todo_write.js"
import { web } from "../tools/web/render_web.js"
import { write } from "../tools/write/render_write.js"
import { viewImage } from "../tools/view_image/render_view_image.js"
import { computerUseTool } from "../tools/computer_use/render_computer_use.js"
import type {
  RenderToolName, RenderToolPayloadMap,
} from "../tool_renderer.types.js"
import {
  isComputerActionName, isTerminalPayload, isSummaryPayload, matchesToolPayload,
} from "../tool_renderer/validate_payload.js"


import { createCliRenderer } from "@opentui/core"
import { render } from "@opentui/solid"
import { HubChannel } from "@hh/message-hub/channel"
import {
  createChatActivityBuffer, createChatContextUsageBuffer,
  createChatRenderBuffer as createCoreBuffer,
} from "@hh/chat-presentation-core"
import { createChatRenderBuffer as configureRenderBuffer } from "./buffers.js"
import type { ChatContextUsage, ChatInput, ChatPageRequest, ChatRequestBuffer } from "./types.js"
import type { TuiBootstrapInit, TuiHubConnection, TuiHubMessage, TuiHubRuntime } from "../host_cli_hub.types.js"
import { isTuiBootstrapInit } from "../host_cli_hub/validate_init.js"
import { isRenderChange } from "../host_cli_hub/validate_render_change.js"
import { applyRenderChange } from "../host_cli_hub/apply_render_change.js"
import { diffRenderChange } from "../host_cli_hub/diff_render_change.js"
import { isTuiContext } from "../host_cli_hub/validate_context.js"



import type { ScrollBoxRenderable } from "@opentui/core"
import type { JSX } from "@opentui/solid"
import { randomUUID } from "node:crypto"
import { For, Show, createSignal, onCleanup, onMount } from "solid-js"

import type {
  ChatContainerOptions, ChatRenderItem,
} from "./types.js"
import { createErrorBanner } from "../error_banner/store.js"
import { renderErrorBanner } from "../error_banner/banner.view.js"
import { copyClipboardText } from "../error_banner/clipboard.js"
import type { ErrorBannerApi } from "../error_banner/store.contract.js"
import type { ChatComposerModelMenuRequest, ChatComposerProps } from "./composer.contract.js"
import { renderChatComposer } from "./composer-view.js"
import { choicesAt, initialSelection, selectOption, selectedItems, validateComposerItems } from "@hh/composer-selection-core"
import { searchModels } from "@hh/composer-selection-core"
import { renderModelMenu } from "../menu_model/model-menu-view.js"
import type { ModelMenuProps } from "../menu_model/model-menu.contract.js"
import { validateModels } from "../menu_model/validate_models.js"
import { createChatScrollController } from "./scroll_controller.js"
import { menuItems } from "./menu_data.js"
import { renderUser, renderReply } from "./message_frames.js"
import { renderMarkdown } from "./markdown.js"
import { thinking } from "../status_response/thinking.js"
import { ACTIVITY_SPINNER, CHAT_THEME } from "./theme.js"
import { tuiError } from "../error.shared_leaf.js"

function ValidatedModelMenu(props: ModelMenuProps): JSX.Element {
  validateModels(props.models)
  return renderModelMenu(props, searchModels)
}

function ChatErrorBanner(props: { banner: ErrorBannerApi }): JSX.Element {
  return renderErrorBanner(props, CHAT_THEME, copyClipboardText)
}

function ContainerChatComposer(props: ChatComposerProps): JSX.Element {
  validateComposerItems(props.composerItems ?? [], { allowEmptyModels: false })
  return renderChatComposer(props, {
    randomUUID, CHAT_THEME, tuiError, choicesAt, initialSelection, selectOption, selectedItems,
  })
}

/** Composition root: the transcript and composer own their respective behaviors. */
export function createChatContainer(options: ChatContainerOptions): JSX.Element {
  if (options.menuData && options.composerItems) {
    throw tuiError("create_chat_container", "Provide menuData or composerItems, not both")
  }
  const composerItems = options.menuData ? menuItems(options.menuData) : options.composerItems
  const transcript = createChatScrollController(options)
  const banner = options.errorBanner ?? createErrorBanner()
  const unsubscribeBanner = options.renderBuffer.subscribe((change) => {
    if (change.type !== "error_banner") return
    const { summary, raw, status } = change.item
    banner.show(summary, raw, status)
  })
  onCleanup(() => {
    unsubscribeBanner()
    if (options.errorBanner === undefined) banner.dispose()
  })
  const [activity, setActivity] = createSignal(options.activityBuffer?.value() ?? "")
  const [activityFrame, setActivityFrame] = createSignal(0)
  const [modelMenu, setModelMenu] = createSignal<ChatComposerModelMenuRequest | null>(null)

  onMount(() => {
    const timer = setInterval(() => {
      setActivityFrame((current) => (current + 1) % ACTIVITY_SPINNER.length)
    }, 80)
    onCleanup(() => clearInterval(timer))
  })
  const unsubscribeActivity = options.activityBuffer?.subscribe(setActivity)
  onCleanup(() => unsubscribeActivity?.())

  const renderItem = (item: ChatRenderItem): JSX.Element => {
    switch (item.type) {
      case "user": return renderUser(item.content)
      case "tool": return renderTool(item.name, item.payload)
      case "thinking": return thinking(item.content, item.seconds)
      case "reply": return renderReply(renderMarkdown(item.content, item.id))
    }
    throw tuiError("render_chat_item", "Unknown transcript item")
  }

  return (
    <box
      flexDirection="column"
      width="100%"
      height="100%"
      backgroundColor={CHAT_THEME.background}
    >
      <scrollbox
        id="chat-scroll"
        ref={(value: ScrollBoxRenderable) => transcript.setScroll(value)}
        flexGrow={1}
        width="100%"
        scrollX={false}
        scrollY={true}
        stickyScroll={true}
        stickyStart="bottom"
        contentOptions={{
          flexDirection: "column",
          width: "100%",
        }}
        onMouseScroll={transcript.onMouseScroll}
        onSizeChange={function(this: ScrollBoxRenderable) {
          transcript.onSizeChange(this)
        }}
      >
        <For each={transcript.renderItems()}>
          {(item) => (
            <box
              id={transcript.renderRowId(item)}
              width="100%"
              flexShrink={0}
              flexDirection="column"
            >
              {renderItem(item)}
            </box>
          )}
        </For>
        <Show when={!transcript.hasNewer()}>
          <box
            id="chat-activity-row"
            width="100%"
            height={1}
            flexShrink={0}
            paddingLeft={3}
          >
            <text fg={CHAT_THEME.muted}>
              {activity().length === 0
                ? ""
                : `${ACTIVITY_SPINNER[activityFrame()]} ${activity()}`}
            </text>
          </box>
        </Show>
      </scrollbox>

      <box width="100%" height={2} flexShrink={0} />

      <ContainerChatComposer
        composerItems={composerItems}
        placeholder={options.placeholder}
        inputBuffer={options.inputBuffer}
        pinToBottom={() => transcript.pinToBottom()}
        onPageUp={transcript.pageUp}
        onPageDown={transcript.pageDown}
        onModelMenuChange={setModelMenu}
      />
      <Show when={modelMenu()}>
        {(menu) => (
          <box
            id="chat-model-overlay"
            position="absolute"
            bottom={9}
            left={2}
            width="75%"
            maxWidth={76}
            zIndex={100}
            shouldFill={false}
          >
            <ValidatedModelMenu
              models={menu().models}
              selectedModelId={menu().selectedModelId}
              onSelect={(model) => menu().select(model.model_id)}
              onClose={() => menu().close()}
            />
          </box>
        )}
      </Show>
      <ChatErrorBanner banner={banner} />
    </box>
  )
}

export const chatContainer = createChatContainer

export { createChatScrollController } from './scroll_controller.js'
export type { ChatScrollOptions } from './scroll_controller.js'

// TUI Hub runtime and its actual process bootstrap share the UI composition owner.
export type { TuiBootstrapInit, TuiHubConnection, TuiHubRuntime } from "../host_cli_hub.types.js";

const createChatRenderBuffer = () => configureRenderBuffer(createCoreBuffer)



const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Public boundary: reject invalid frames before any UI state is mutated. */
export function parseTuiInit(value: unknown): TuiBootstrapInit {
  if (!isTuiBootstrapInit(value)) throw new Error("Invalid TUI bootstrap init payload")
  return value
}

export function applyHostRenderChange(
  buffer: ReturnType<typeof createChatRenderBuffer>, value: unknown,
): void {
  if (!isRenderChange(value)) throw new Error("Invalid render change")
  if (value.type === "error_banner") {
    applyRenderChange(buffer, value)
    return
  }
  const host = hostRenderBuffers.get(buffer) ?? createChatRenderBuffer()
  hostRenderBuffers.set(buffer, host)
  applyRenderChange(host, value)
  const mutations = diffRenderChange(buffer.snapshot(), host.snapshot(),
    value.type === "clear" || value.type === "batch"
      && value.mutations.some(mutation => mutation.type === "clear"))
  const direction = value.type === "batch" ? value.direction
    : value.type === "prepend" ? "older" : value.type === "append" ? "newer" : undefined
  const response = "response" in value ? value.response : undefined
  if (mutations.length || response)
    buffer.batch(mutations, direction, response)
}

const hostRenderBuffers = new WeakMap<ReturnType<typeof createChatRenderBuffer>,
  ReturnType<typeof createChatRenderBuffer>>()

export function parseTuiContext(value: unknown): ChatContextUsage {
  if (!isTuiContext(value)) throw new Error("Invalid context usage")
  return { used: value.used, limit: value.limit }
}

/** ChatContainer is the only owner of UI buffers and outward UI requests. */
export function createTuiHubRuntime(connection: TuiHubConnection, conversationId: string): TuiHubRuntime {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(conversationId)) throw new Error("Invalid TUI conversation ID")
  const prefix = `tui.${conversationId}`
  const host = `host.${conversationId}`
  const renderBuffer = createChatRenderBuffer()
  const activityBuffer = createChatActivityBuffer()
  const contextUsageBuffer = createChatContextUsageBuffer({ used: null, limit: 0 })
  let alive = true
  const handles = new Map<string, string>()

  const banner = (operation: string, detail: unknown) => {
    if (!alive) return
    const raw = detail instanceof Error ? `${detail.name}: ${detail.message}`
      : typeof detail === "string" ? detail : JSON.stringify(detail)
    renderBuffer.push({ type: "error_banner", summary: `TUI ${operation} failed`,
      raw: raw ?? "Unknown Message Hub error", status: "error" })
  }

  // Send/Scroll each has its own reply address. Hub receipts describe
  // transport delivery; they must not be interpreted as business responses.
  const dispatch = async (route: "send" | "page", value: unknown) => {
    if (!alive) return
    const address = `${prefix}.${route}.reply`
    try {
      await connection.send(`${host}.${route}`, serialize(value), address)
    } catch (error) { banner(route, error) }
  }

  const ordered = (route: "send" | "page") => {
    let tail = Promise.resolve()
    return (value: unknown) => {
      tail = tail.then(() => dispatch(route, value)).catch(error => banner(route, error))
    }
  }
  const sendOrdered = ordered("send")
  const pageOrdered = ordered("page")

  const inputBuffer = { push(input: ChatInput) {
    // The TUI owns the first visible row; DB will later assign its durable ID.
    // /cancel is a control request and must never be echoed as a chat message.
    if (input.text.trim() !== "/cancel")
      renderBuffer.push({ id: `pending-user-${input.id}`, type: "user",
        inputId: input.id, content: input.text })
    // /cancel is never delayed behind queued model submissions.
    if (input.text.trim() === "/cancel") void dispatch("send", input)
    else sendOrdered(input)
  } }
  const requestBuffer: ChatRequestBuffer = { push(request: ChatPageRequest) { pageOrdered(request) } }

  const receive = async (address: string, handle: string, onData: (payload: unknown) => void) => {
    for (;;) {
      if (!alive) break
      try {
        const message: TuiHubMessage = await connection.receive(handle)
        if (!alive) break
        if (message.kind === "receipt") {
          if (message.status === "failed" || message.status === "unconfirmed")
            banner(address, { message_id: message.message_id, status: message.status })
          continue
        }
        onData(deserialize(Buffer.from(message.payload)))
      } catch (error) {
        if (alive) banner(address, error)
        // A failed read means the dedicated Hub client is no longer a usable receiver.
        break
      }
    }
  }

  const ready = (async () => {
    for (const address of ["init", "render", "activity", "context",
      "send.reply", "page.reply"]) {
      handles.set(address, await connection.register(`${prefix}.${address}`))
    }
    const registered = (address: string) => {
      const handle = handles.get(address)
      if (!handle) throw new Error(`Missing TUI Hub registration: ${address}`)
      return handle
    }
    await connection.send(`${host}.ui.ready`, serialize({ type: "ready", conversationId }))
    let init: TuiBootstrapInit
    for (;;) {
      const message = await connection.receive(registered("init"))
      if (message.kind === "receipt") {
        if (message.status === "failed" || message.status === "unconfirmed")
          throw new Error(`Init delivery receipt: ${message.status}`)
        continue
      }
      init = parseTuiInit(deserialize(Buffer.from(message.payload)))
      // ChatComposer validates its context menu synchronously on first mount.
      // At bootstrap there may be no Session usage event yet; seed the known
      // model context window before the renderer is allowed to mount.
      const activeModel = init.models.find(model => model.model_id === init.activeModelId)
      const modelLimit = activeModel?.context_limit
      contextUsageBuffer.set({ used: null,
        limit: modelLimit !== undefined && Number.isFinite(modelLimit) && modelLimit > 0
          ? modelLimit : 1 })
      break
    }
    void receive("render", registered("render"), value => {
      applyHostRenderChange(renderBuffer, value)
    })
    void receive("activity", registered("activity"), value => {
      if (!object(value) || typeof value.value !== "string") throw new Error("Invalid activity")
      activityBuffer.set(value.value)
    })
    void receive("context", registered("context"), value => contextUsageBuffer.set(parseTuiContext(value)))
    for (const route of ["send", "page"] as const)
      void receive(route, registered(`${route}.reply`), () => {})
    return init
  })()

  return {
    ready, renderBuffer, activityBuffer, contextUsageBuffer, inputBuffer, requestBuffer,
    stop() { if (!alive) return; alive = false; connection.close() },
  }
}

async function bootstrap() {
  const endpoint = process.env.HH_TUI_HUB_ENDPOINT
  const executable = process.env.HH_TUI_HUB_EXECUTABLE
  const conversationId = process.env.HH_TUI_CONVERSATION_ID
  if (!endpoint || !executable || !conversationId)
    throw new Error("TUI requires HH_TUI_HUB_ENDPOINT, HH_TUI_HUB_EXECUTABLE, HH_TUI_CONVERSATION_ID")

  const connection: TuiHubConnection = await HubChannel.connect(endpoint, executable)
  const ui = createTuiHubRuntime(connection, conversationId)
  let renderer: Awaited<ReturnType<typeof createCliRenderer>> | undefined
  try {
    // Every address is registered before readiness is announced to the Host.
    // Only the Host-supplied init may decide the model/access selections.
    const init = await ui.ready
    renderer = await createCliRenderer({
      targetFps: 30,
      gatherStats: false,
      exitOnCtrlC: true,
      clearOnShutdown: true,
      useMouse: true,
      backgroundColor: "#0b0d10",
      // A Solid render failure must be visible instead of leaving a black TUI.
      openConsoleOnError: true,
    })
    renderer.on("destroy", () => {
      ui.stop()
    })
    await render(() => createChatContainer({
        renderBuffer: ui.renderBuffer,
        inputBuffer: ui.inputBuffer,
        requestBuffer: ui.requestBuffer,
        activityBuffer: ui.activityBuffer,
        placeholder: init.placeholder ?? "Nhập message...",
        menuData: {
          models: init.models,
          activeModelId: init.activeModelId,
          accessOptions: init.accessOptions,
          activeAccessId: init.activeAccessId,
          contextUsageBuffer: ui.contextUsageBuffer,
        },
    }), renderer)
  } catch (error) {
    // Restore the terminal before reporting the original exception to stderr.
    renderer?.destroy()
    ui.stop()
    throw error
  }
}

/** The Hub Public owner now also owns the actual Bun TUI entry. Imports of
 * its Hub client API do not allocate a renderer or connect another client. */
if (import.meta.main) {
  try {
    await bootstrap()
  } catch (error) {
    console.error("TUI bootstrap failed:", error)
    process.exitCode = 1
  }
}

// Tool dispatch belongs to the real ChatContainer/Hub rendering owner.
export type { RenderToolName, RenderToolPayloadMap } from "../tool_renderer.types.js";
// One public TUI rendering owner supplies both unified dispatch and the
// preexisting per-tool exports used by TUI consumers and tests.
export {
  cancelTool, cancelStatusText, computerUseTool, edit, glob, grep, read,
  shell, terminal, summaryTool, todoWriteTool, todoWriteSidebar, web,
  write, viewImage,
};
export type { CancelRenderPayload } from "../tools/cancel/types.js";
export type { GlobResult } from "../tools/glob/types.js";
export type { GrepResult } from "../tools/grep/types.js";
export type { TodoStatus, TodoPriority, TodoTask } from "../tools/todo_write/types.js";
export type { ViewImageRenderPayload } from "../tools/view_image/types.js";
export type {
  WebSearchEngine, ConcreteWebSearchEngine, WebFetchFormat, WebAction,
  WebSearchResult, WebSearchResponse, WebLink, WebFetchResponse, WebResult,
} from "../tools/web/types.js";
export { parseTerminalOutput } from "../tools/_shared/ansi.shared_leaf.js";

export function renderTool<K extends RenderToolName>(
  toolName: K,
  payload: RenderToolPayloadMap[K],
): JSX.Element {
  if (isComputerActionName(toolName)) {
    return matchesToolPayload(toolName, payload)
      ? computerUseTool(toolName, payload)
      : <text>Invalid Computer Use payload</text>
  }
  switch (toolName) {
    case "ComputerRegisterSession": return matchesToolPayload("ComputerRegisterSession", payload)
      ? computerUseTool("ComputerRegisterSession", payload) : <text>Invalid Computer Session payload</text>
    case "ComputerCancelSession": return matchesToolPayload("ComputerCancelSession", payload)
      ? computerUseTool("ComputerCancelSession", payload) : <text>Invalid Computer Session payload</text>
    case "ComputerListElements": return matchesToolPayload("ComputerListElements", payload)
      ? computerUseTool("ComputerListElements", payload) : <text>Invalid List Elements payload</text>
    case "ComputerScreenshotWindow": return matchesToolPayload("ComputerScreenshotWindow", payload)
      ? computerUseTool("ComputerScreenshotWindow", payload) : <text>Invalid Screenshot payload</text>
    case "ComputerGetWindow": return matchesToolPayload("ComputerGetWindow", payload)
      ? computerUseTool("ComputerGetWindow", payload) : <text>Invalid Get Window payload</text>
    case "ComputerScanWindows": return matchesToolPayload("ComputerScanWindows", payload)
      ? computerUseTool("ComputerScanWindows", payload) : <text>Invalid Scan Windows payload</text>
    case "view_image":
      return matchesToolPayload("view_image", payload)
        ? viewImage(payload) : <text>Invalid View Image payload</text>
    case "cancel":
      return "status" in payload && (payload.status === "running" || payload.status === "completed"
        || (payload.status === "failed" && "error" in payload))
        ? cancelTool(payload) : <text>Invalid Cancel payload</text>
    case "Terminal":
    case "TerminalRun":
    case "TerminalWrite":
    case "TerminalManager":
    case "TerminalStatus":
    case "TerminalList":
    case "TerminalKill":
      return isTerminalPayload(payload) ? terminal(payload) : <text>Invalid Terminal payload</text>
    case "shell":
    case "Shell": {
      if ("command" in payload && "output" in payload && "description" in payload) {
        return shell(payload.command, payload.output, payload.description)
      }
      return <text>Invalid Shell payload</text>
    }
    case "read": {
      if (!matchesToolPayload("read", payload)) return <text>Invalid Read payload</text>
      const value = payload
      return read(
        value.filePath,
        value.offset,
        value.limit,
        value.output,
        value.success,
        value.failureMessage,
      )
    }
    case "write": {
      if (!matchesToolPayload("write", payload)) return <text>Invalid Write payload</text>
      const value = payload
      return write(value.content, value.path, value.success, value.failureMessage)
    }
    case "edit":
    case "edit_file": {
      if (!matchesToolPayload("edit", payload)) return <text>Invalid Edit payload</text>
      const value = payload
      return edit(
        value.oldContent,
        value.newContent,
        value.path,
        value.success,
        value.startLine,
        value.context,
        value.failureMessage,
      )
    }
    case "glob": {
      if (!matchesToolPayload("glob", payload)) return <text>Invalid Glob payload</text>
      const value = payload
      return glob(
        value.pattern,
        value.path,
        value.success,
        value.result,
        value.failureMessage,
      )
    }
    case "grep": {
      if (!matchesToolPayload("grep", payload)) return <text>Invalid Grep payload</text>
      const value = payload
      return grep(
        value.pattern,
        value.path,
        value.include,
        value.success,
        value.result,
        value.failureMessage,
      )
    }
    case "web":
    case "webfetch": {
      if (!matchesToolPayload("web", payload)) return <text>Invalid Web payload</text>
      const value = payload
      return web(
        value.action,
        value.target,
        value.success,
        value.result,
        value.failureMessage,
      )
    }
    case "todo_write":
    case "todowrite": {
      if (!matchesToolPayload("todo_write", payload)) return <text>Invalid Todo payload</text>
      const value = payload
      return todoWriteTool(value.todos, value.success, value.failureMessage)
    }
    case "summary":
      return isSummaryPayload(payload) ? summaryTool(payload) : <text>Invalid Summary payload</text>
  }
  return <text>Unsupported tool payload</text>
}
