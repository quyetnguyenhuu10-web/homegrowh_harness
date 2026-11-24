import { createToolEventDispatcher as createDispatcher } from "../dist/dispatcher.public.js"
import { rootSessionJournal } from "../../../../session-persistence/dist/session_commit_journal.mjs"

// Exercise the real Root-owned journal through the explicit database-owner
// capability. Chat presentation in production receives no such capability.
export function createToolEventDispatcher(options) {
  return createDispatcher({ ...options, journal: rootSessionJournal })
}
export { createSessionEventQueue } from "../dist/dispatcher.public.js"
