/** @jsxImportSource @opentui/solid */

import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { createSignal } from "solid-js"

import {
  createChatContainer,
  createChatRenderBuffer,
  type ChatInput,
  type ChatInputBuffer,
  type ChatPageRequest,
  type ChatRenderItem,
  type ChatRequestBuffer,
} from "../src/index.js"

// Headless regression: never bind the test runner's real stdin.
test("chat-container fixture renders and releases its owned renderer", async () => {
  const INITIAL_HISTORY_SIZE = 4_000
  const PAGE_SIZE = 120
  const MAX_RENDER_PAGES = 2
  const MAX_RENDER_ITEMS = PAGE_SIZE * MAX_RENDER_PAGES
  const INITIAL_WINDOW_START = INITIAL_HISTORY_SIZE - PAGE_SIZE
  let windowStart = INITIAL_WINDOW_START
  let windowEnd = INITIAL_HISTORY_SIZE

  const historyItem = (id: number): ChatRenderItem => {
    if (id === INITIAL_WINDOW_START) {
      return {
        id: `history-${id}`,
        type: "user",
        content: "ChatContainer render những type nào?",
      }
    }
    if (id === INITIAL_WINDOW_START + 1) {
      return {
        id: `history-${id}`,
        type: "thinking",
        content: "Đọc ChatRenderItem và mapping renderer.",
        seconds: 3,
      }
    }
    if (id === INITIAL_WINDOW_START + 2) {
      return {
        id: `history-${id}`,
        type: "tool",
        name: "read",
        payload: {
          filePath: "D:/homegrowh_harness/plugins/tui/src/chat_container/index.tsx",
          offset: 16,
          limit: 4,
          output: "",
          success: false,
          failureMessage: "Demo tool render: read payload",
        },
      }
    }
    if (id === INITIAL_WINDOW_START + 3) {
      return {
        id: `history-${id}`,
        type: "reply",
        content: "Có 4 type: user, thinking, tool và reply.",
      }
    }
    return {
      id: `history-${id}`,
      type: "reply",
      content: `${String(id).padStart(2, "0")} · render-buffer item ${id}`,
    }
  }

  const history: ChatRenderItem[] = Array.from(
    { length: INITIAL_HISTORY_SIZE },
    (_, index) => historyItem(index),
  )

  const renderBuffer = createChatRenderBuffer(history.slice(windowStart, windowEnd))

  const [payloadJson, setPayloadJson] = createSignal(
    JSON.stringify({ message: "Chưa có payload. Hãy gửi một message ở panel bên trái." }, null, 2),
  )
  const [requestJson, setRequestJson] = createSignal(
    JSON.stringify({ message: "Scroll tới biên để ChatContainer phát page request." }, null, 2),
  )

  const inputBuffer: ChatInputBuffer = {
    push(input: ChatInput) {
      setPayloadJson(JSON.stringify(input, null, 2))

      // Caller is the canonical owner of the new user message.
      const userItem: ChatRenderItem = {
        id: input.id,
        type: "user",
        content: input.text,
      }
      history.push(userItem)

      // Sending always moves the caller-owned render window back to latest.
      windowEnd = history.length
      windowStart = Math.max(0, windowEnd - PAGE_SIZE)
      renderBuffer.batch([
        { type: "clear" },
        { type: "append", items: history.slice(windowStart, windowEnd) },
      ])
    },
  }

  const requestBuffer: ChatRequestBuffer = {
    push(request: ChatPageRequest) {
      setRequestJson(JSON.stringify(request, null, 2))

      if (request.direction === "older") {
        const nextStart = Math.max(0, windowStart - PAGE_SIZE)
        const rows = Array.from(
          { length: windowStart - nextStart },
          (_, index) => history[nextStart + index]!,
        )
        windowStart = nextStart
        const overflow = Math.max(0, renderBuffer.snapshot().length + rows.length - MAX_RENDER_ITEMS)
        const mutations = [
          { type: "prepend" as const, items: rows },
          ...(overflow > 0 ? [{ type: "trim_end" as const, count: overflow }] : []),
        ]
        if (overflow > 0) windowEnd -= overflow
        renderBuffer.batch(mutations, "older", {
          requestId: request.requestId,
          hasMore: windowStart > 0,
          hasOlder: windowStart > 0,
          hasNewer: windowEnd < history.length,
        })
        return
      }

      const nextEnd = Math.min(history.length, windowEnd + PAGE_SIZE)
      const rows = Array.from(
        { length: nextEnd - windowEnd },
        (_, index) => history[windowEnd + index]!,
      )
      windowEnd = nextEnd
      const overflow = Math.max(0, renderBuffer.snapshot().length + rows.length - MAX_RENDER_ITEMS)
      const mutations = [
        { type: "append" as const, items: rows },
        ...(overflow > 0 ? [{ type: "trim_start" as const, count: overflow }] : []),
      ]
      if (overflow > 0) windowStart += overflow
      renderBuffer.batch(mutations, "newer", {
        requestId: request.requestId,
        hasMore: windowEnd < history.length,
        hasOlder: windowStart > 0,
        hasNewer: windowEnd < history.length,
      })
    },
  }

  const ui = await testRender(
    () => (
      <box
        width="100%"
        height="100%"
        flexDirection="row"
        gap={1}
      >
        <box
          title="ChatContainer"
          border={true}
          flexGrow={1}
          flexBasis={0}
          minWidth={0}
          height="100%"
          padding={1}
        >
          {createChatContainer({
            renderBuffer,
            inputBuffer,
            requestBuffer,
            placeholder: "Nhập message...",
            composerItems: [
              {
                id: "model_id",
                label: "Model",
                selectedIndex: 0,
                options: [
                  {
                    label: "GPT-5.6",
                    description: "OpenAI test model",
                    value: "gpt-5.6",
                  },
                  {
                    label: "DeepSeek",
                    description: "DeepSeek test model",
                    value: "deepseek",
                  },
                  {
                    label: "Bonsai",
                    description: "Bonsai test model",
                    value: "bonsai",
                  },
                ],
              },
              {
                id: "access",
                label: "Access",
                selectedIndex: 0,
                options: [
                  {
                    label: "Approval",
                    description: "read_write + no network",
                    value: "approval_required",
                  },
                  {
                    label: "Full",
                    description: "read_write + internet_client",
                    value: "full_access",
                  },
                  {
                    label: "Read only",
                    description: "read_only + no network",
                    value: "read_only",
                  },
                ],
              },
              {
                kind: "context_window",
                usageBuffer: {
                  value: () => ({ used: 48231, limit: 128000 }),
                  subscribe: () => () => {},
                },
              },
            ],
          })}
        </box>

        <box
          title="Payload JSON"
          border={true}
          flexGrow={1}
          flexBasis={0}
          minWidth={0}
          height="100%"
          padding={1}
        >
          <scrollbox
            width="100%"
            height="100%"
            scrollX={true}
            scrollY={true}
          >
            <box flexDirection="column" width="100%">
              <text>SEND</text>
              <text>{payloadJson()}</text>
              <box height={1} />
              <text>PAGE REQUEST</text>
              <text>{requestJson()}</text>
            </box>
          </scrollbox>
        </box>
      </box>
    ),
    { width: 140, height: 60 },
  )

  try {
    await ui.renderOnce()
    await ui.renderOnce()
    const frame = ui.captureCharFrame()
    expect(frame).toContain("ChatContainer")
    expect(frame).toContain("Payload JSON")
    expect(frame).toContain("SEND")
    expect(frame).toContain("PAGE REQUEST")
  } finally {
    ui.renderer.destroy()
  }
})
