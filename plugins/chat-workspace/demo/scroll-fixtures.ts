import type { ChatRenderItem } from "../../../package/chat-workspace/src/presentation/chat_container/types.js"

/** Long, varied transcript for manual scrollbar/anchor testing. No tools are executed. */
// Four rows per turn: user, thinking, one tool and assistant reply.
export const SCROLL_TURNS = 1_000
export const SCROLL_ROW_COUNT = SCROLL_TURNS * 4

function sampleTool(turn: number): ChatRenderItem {
  const id = `scroll-${turn}-tool`
  const path = `plugins/ui/src/chat_container/part-${turn}.tsx`
  switch (turn % 7) {
    case 0:
      return { id, type: "tool", name: "read", payload: {
        filePath: path, offset: 0, limit: 80, success: true,
        output: `// Turn ${turn}\nexport const renderRow = (id: string) => ({ id, visible: true })\nexport const testAnchor = "scroll-${turn}"`,
      } }
    case 1:
      return { id, type: "tool", name: "grep", payload: {
        pattern: "scrollTop", path: "plugins/ui/src", include: ["*.ts", "*.tsx"], success: true,
        result: { title: "Matches", metadata: { matches: 2, truncated: false },
          output: `scroll_controller.ts:${turn}: scrollTop = viewport.scrollTop\nscroll_controller.ts:${turn + 1}: anchor = capture()` },
      } }
    case 2:
      return { id, type: "tool", name: "shell", payload: {
        command: "bun test plugins/ui/test", description: `Kiểm tra test tại lượt ${turn}`,
        output: `test run #${turn}\n(pass) render buffer\n(pass) transcript scroll\n2 pass\n0 fail`,
      } }
    case 3:
      return { id, type: "tool", name: "TerminalManager", payload: {
        action: "manager", arguments: { terminalId: "scroll-preview-terminal" },
        result: { terminalId: "scroll-preview-terminal", commands: [
          { commandId: "000001", command: `bun test #${turn}`, status: "completed",
            finishReason: null, logPath: `terminal_logs/scroll-preview-terminal/000001.log` },
        ] }, success: true,
      } }
    case 4:
      return { id, type: "tool", name: "web", payload: {
        action: "search", target: `React scroll anchoring test ${turn}`, success: true,
        result: { action: "search", query: `React scroll anchoring test ${turn}`, engine: "bing", engines: ["bing"], results: [
          { title: "React documentation", url: "https://react.dev", snippet: "UI documentation (sample data)", engine: "bing" },
        ] },
      } }
    case 5:
      return { id, type: "tool", name: "edit", payload: {
        path, oldContent: `const current = ${turn - 1}`, newContent: `const current = ${turn}`,
        startLine: 8, context: 2, success: true, failureMessage: "",
      } }
    default:
      return { id, type: "tool", name: "todo_write", payload: {
        todos: [
          { content: `Đọc transcript tại mốc ${turn}`, status: "completed", priority: "high" },
          { content: "Kiểm tra khoảng cách giữa các hàng", status: "in_progress", priority: "medium" },
          { content: "Cuộn về cuối", status: "pending", priority: "low" },
        ], success: true,
      } }
  }
}

function replyContent(turn: number): string {
  if (turn % 100 === 0) return `### Mốc cuộn ${turn}/${SCROLL_TURNS} — phản hồi dài

Đây là đoạn kiểm tra **nhiều dòng** và **thay đổi chiều cao**. Cuộn qua vùng này để quan sát cách transcript giữ vị trí khi đi từ một dòng ngắn sang một dòng dài.

- Lượt hội thoại: **${turn}**
- Tool đã chạy: dữ liệu giả lập, không thao tác với filesystem
- Mục tiêu: kiểm tra anchor, scrollbar, padding, các row dài và ngắn xen kẽ

\`scrollTop\` và \`scrollHeight\` phải thay đổi tự nhiên khi nội dung có chiều cao khác nhau.

\`\`\`ts
const checkpoint = ${turn}
const state = {
  anchor: "scroll-${turn}",
  pinnedToBottom: false,
  rowCount: ${turn * 4},
}
console.log(checkpoint, state)
\`\`\`

**Mốc ${turn} hoàn tất.** Đối chiếu vị trí này sau khi cuộn lên rồi trở xuống.`
  if (turn % 3 === 0) return `### Lượt ${turn}: kết quả nhiều đoạn

Tôi đã phân tích dữ liệu của lượt này. Kết quả hiển thị ở nhiều đoạn để tạo ra các row cao hơn bình thường.

- Kiểm tra nội dung user và thinking.
- Kiểm tra output của tool có thể mở rộng.
- Kiểm tra khoảng cách giữa những phản hồi dài.

Giữ đoạn chat mở và thử **Page Up / Page Down**, thanh cuộn và cuộn chuột để đối chiếu mốc ${turn}.`
  return `**Lượt ${turn}/${SCROLL_TURNS}:** Đã ghi nhận kết quả mẫu. Scroll lên hoặc xuống để tìm lại mốc ${turn}.`
}

function buildScrollFixtures(): ChatRenderItem[] {
  const rows: ChatRenderItem[] = []

  for (let turn = 1; turn <= SCROLL_TURNS; turn++) {
    const label = String(turn).padStart(4, "0")
    rows.push({
      id: `scroll-${turn}-user`, type: "user",
      content: turn === 1
        ? `[${label}/${SCROLL_TURNS}] BẮT ĐẦU · SCROLL STRESS TEST. Lịch sử gồm đúng ${SCROLL_ROW_COUNT} row, hiển thị theo trang 120 row, giữ tối đa 240 row như demo TUI. Cuộn lên để xem các mốc 100, 200, … 1000.`
        : turn % 7 === 0
        ? `[${label}/${SCROLL_TURNS}] Hãy kiểm tra vùng cuộn khi đoạn yêu cầu dài. Tôi muốn xem các hàng user có xuống dòng chính xác, không đẩy composer ra khỏi màn hình, không che hàng liền kề và không làm lệch scrollbar. Lượt thử nghiệm này cũng đánh dấu vị trí ${turn}.`
        : `[${label}/${SCROLL_TURNS}] Kiểm tra scroll và vị trí row ở lượt ${turn}.`,
    })
    rows.push({
      id: `scroll-${turn}-thinking`, type: "thinking",
      content: `Đang kiểm tra trình tự hiển thị, chiều cao dòng và mốc cuộn ${turn}.`, seconds: turn % 17 + 1,
    })
    rows.push(sampleTool(turn))
    rows.push({ id: `scroll-${turn}-reply`, type: "reply", content: turn === SCROLL_TURNS
      ? `${replyContent(turn)}\n\n**KẾT THÚC · 4.000 ROW.** Cuộn ngược lên tới đầu cuộc trò chuyện rồi trở lại cuối để kiểm tra các page request và vị trí cuộn.`
      : replyContent(turn) })
  }
  return rows
}

export const scrollFixtures: ChatRenderItem[] = buildScrollFixtures()
