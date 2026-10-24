import { normalize_error } from "@hh/error-contract"
import { runChatWorkspace } from "../../../../package/chat-workspace/src/runtime.public.js"

/** Embedded plugin entry. Process lifecycle and composition belong to package/chat-workspace. */
if (import.meta.main) {
  await runChatWorkspace().catch(cause => {
    const issue = normalize_error(cause, { source: "chat_workspace", operation: "bootstrap" })
    process.stderr.write(`${JSON.stringify(issue)}\n`)
    process.exitCode = 1
  })
}
