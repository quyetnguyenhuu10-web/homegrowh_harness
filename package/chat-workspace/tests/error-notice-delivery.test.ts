import { expect, test } from "bun:test"
import { deliverHostErrorOnce } from "../src/ui/error_notice_delivery.js"

test("lost SSE failure is recovered from resync, with no duplicate banner on replay", () => {
  const seen = new Set<string>()
  const notices: unknown[] = []
  const report = (cause: unknown) => { notices.push(cause) }
  const failure = { source: "model_protocol", operation: "receive_model_event", type: "provider_error",
    message: "Codex WebSocket closed during response (1000)", data: [], causes: [] }

  // No SSE notification arrives. The later resync still owns the failure.
  deliverHostErrorOnce(failure, "host-notice-1", seen, report)
  expect(notices).toEqual([failure])
  // Reconnects, focus and a delayed SSE event cannot duplicate the notice.
  deliverHostErrorOnce(failure, "host-notice-1", seen, report)
  deliverHostErrorOnce(failure, "host-notice-1", seen, report)
  expect(notices).toEqual([failure])

  const next = { ...failure, message: "Second failure" }
  deliverHostErrorOnce(next, "host-notice-2", seen, report)
  expect(notices).toEqual([failure, next])
})
