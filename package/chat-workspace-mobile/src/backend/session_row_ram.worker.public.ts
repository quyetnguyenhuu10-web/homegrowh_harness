import { createConversationTimeline } from "@hh/conversation-timeline/timeline"
import { normalize_error } from "@hh/error-contract"
import { installSessionRowWorker } from "./session_row_ram.worker.js"

/** Real worker_threads executable composition. Exactly four native Workers
 * independently instantiate the sole canonical Timeline SDK; all rows stay
 * inside their assigned worker. The Public owner is not loaded in Host RAM. */
installSessionRowWorker({
  createConversationTimeline, normalizeError: normalize_error,
})
