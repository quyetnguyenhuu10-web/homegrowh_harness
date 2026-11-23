import type { ReasonBatch, ReasonTool } from "./fixture.js"

/** Deterministic mock only: no backend calls or real filesystem operations. */
export const FIRST_TOOL_MS = 550
export const TOOL_START_INTERVAL_MS = 1500
export const TOOL_RESULT_DELAY_MS = 1000
export const STREAM_SETTLE_MS = 450

export function describeTool(tool: ReasonTool): string {
  switch (tool.name) {
    case "read": {
      const filename = tool.data.filePath.split(/[\\/]/).at(-1) ?? tool.data.filePath
      return `Đọc ${filename} dòng ${tool.data.offset}–${tool.data.offset + tool.data.limit - 1}`
    }
    case "grep":
      return `Grep ${tool.data.pattern} trong ${tool.data.path} (${tool.value.metadata.matches} khớp)`
    case "write":
      return `Ghi tệp ${tool.data.path}`
    case "shell":
      return `Chạy lệnh ${tool.data.command}`
  }
}

export function scheduleToolStream(groups: readonly ReasonBatch[]) {
  return groups.flatMap(batch => batch.children.map(child => ({ batchId: batch.id, child })))
    .map(({ batchId, child }, index) => {
      const startMs = FIRST_TOOL_MS + index * TOOL_START_INTERVAL_MS
      return {
        batchId, childId: child.id, callId: `${batchId}/child/${child.id}`,
        label: describeTool(child),
        startMs, finishMs: startMs + TOOL_RESULT_DELAY_MS,
      }
    })
}

export function streamEndMs(groups: readonly ReasonBatch[]): number {
  const timeline = scheduleToolStream(groups)
  return (timeline.at(-1)?.finishMs ?? 0) + STREAM_SETTLE_MS
}
