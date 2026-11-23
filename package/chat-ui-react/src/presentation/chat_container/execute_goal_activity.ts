import type { ChatRenderItem } from "./types.contract.js"
import { isExecuteReasonRow } from "./execute_reason_group.js"

/** Only the last Execute status in the current, uninterrupted tool run may
 * animate. An AI reply/thinking event ends that run immediately (even if the
 * preceding Execute result itself is still mounted).
 *
 * This is presentation state, not Native or tool lifecycle authority.
 * A persisted transcript that finishes in a reply stays completely static.
 */
export function latestAnimatedExecuteCallId(
  rows: readonly ChatRenderItem[],
): string | null {
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index]!
    if (row.type === "reply" || row.type === "thinking" || row.type === "user"
      || row.type === "session_duration" || row.type === "generated_image") return null
    if (isExecuteReasonRow(row)) return row.callId ?? null
  }
  return null
}
