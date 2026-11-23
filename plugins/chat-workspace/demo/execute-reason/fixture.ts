/** Native-like arguments and results for Tool Status, never executed. */
export type ReasonTool =
  | { id: string; name: "read"; data: { filePath: string; offset: number; limit: number }; value: { output: string } }
  | { id: string; name: "grep"; data: {
      pattern: string; path: string; include: string[]
    }; value: { title: string; metadata: { matches: number; truncated: boolean }; output: string } }
  | { id: string; name: "shell"; data: { command: string }; value: { output: string } }
  | { id: string; name: "write"; data: { path: string; content: string }; value: { results: { filePath: string; ok: boolean }[] } }

export type ReasonBatch = {
  id: string
  statusMessage: string
  children: readonly ReasonTool[]
}

export const batches: readonly ReasonBatch[] = [
  {
    id: "execute-a",
    statusMessage: "Đang đọc hợp đồng Tool Status và tìm vị trí renderer xử lý các tool con.",
    children: [
      { id: "a-read", name: "read", data: {
        filePath: "lib/tool-status/src/tool_status.public.ts", offset: 345, limit: 42,
      }, value: { output: "<path>lib/tool-status/src/tool_status.public.ts</path>\n<type>file</type>\n" } },
      { id: "a-grep", name: "grep", data: {
        pattern: "renderTool", path: "package/chat-ui-react/src", include: ["*.tsx"],
      }, value: {
          title: "Tìm thấy 3 vị trí", metadata: { matches: 3, truncated: false },
          output: "container.public.tsx:726: export function renderTool(...)\ncontainer.public.tsx:899: return renderTool(...)\ncontainer.public.tsx:1123: content = renderTool(...)",
      } },
    ],
  },
  {
    id: "execute-b",
    statusMessage: "Đang kiểm tra cách trình bày statusMessage mà không thay đổi calls[].",
    children: [
      { id: "b-read", name: "read", data: {
        filePath: "plugins/chat-workspace/demo/execute-reason/main.tsx", offset: 1, limit: 90,
      }, value: { output: "<path>plugins/chat-workspace/demo/execute-reason/main.tsx</path>\n<type>file</type>\n" } },
      { id: "b-write", name: "write", data: {
        path: "docs/EXECUTE_REASON_PRESENTATION_SCOPE.md",
        content: "# Execute reason — UI-only\n\nGiữ nguyên Session và Tool Executor.",
      }, value: { results: [{ filePath: "docs/EXECUTE_REASON_PRESENTATION_SCOPE.md", ok: true }] } },
      { id: "b-shell", name: "shell", data: {
        command: "npm --prefix lib/tool-status test",
      }, value: {
        output: "Demo output (không chạy lệnh thật)\n✓ Tool Status projection\n✓ Reason tree layout",
      } },
    ],
  },
  {
    id: "execute-c",
    // Deliberately identical to Execute A: the SDK must reuse A's header.
    statusMessage: "Đang đọc hợp đồng Tool Status và tìm vị trí renderer xử lý các tool con.",
    children: [
      { id: "c-read", name: "read", data: {
        filePath: "package/chat-ui-react/src/presentation/chat_container/execute_reason_group.ts",
        offset: 1, limit: 55,
      }, value: { output: "Grouped with Execute A — one status header, distinct parent call ID." } },
    ],
  },
]

export function toolCounts(groups: readonly ReasonBatch[]) {
  const counts = new Map<ReasonTool["name"], number>()
  for (const batch of groups) for (const child of batch.children)
    counts.set(child.name, (counts.get(child.name) ?? 0) + 1)
  return [...counts].map(([name, count]) => ({ name, count }))
}
