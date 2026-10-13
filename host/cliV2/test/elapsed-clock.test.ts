import { expect, test } from "bun:test"

import { createChatRenderBuffer } from "../../../plugins/tui/src/index.js"
import { createElapsedClock } from "../src/package/elapsed-clock.js"

test("host clock restores actual elapsed seconds and stops at summary snapshot", () => {
  let timestamp = 20000
  const renderBuffer = createChatRenderBuffer([{
    id: "db-row-2",
    type: "tool",
    name: "summary",
    payload: { status: "running", startedAtMs: 16500, seconds: 0 },
  }])
  const clock = createElapsedClock(renderBuffer, () => timestamp)

  try {
    expect(renderBuffer.snapshot()[0]).toMatchObject({ payload: { status: "running", seconds: 3 } })
    timestamp = 21900
    clock.refresh()
    expect(renderBuffer.snapshot()[0]).toMatchObject({ payload: { status: "running", seconds: 5 } })

    renderBuffer.update("db-row-2", {
      id: "db-row-2",
      type: "tool",
      name: "summary",
      payload: { status: "completed", seconds: 5 },
    })
    timestamp += 10000
    clock.refresh()
    expect(renderBuffer.snapshot()[0]).toMatchObject({ payload: { status: "completed", seconds: 5 } })
  } finally {
    clock.dispose()
  }
})
