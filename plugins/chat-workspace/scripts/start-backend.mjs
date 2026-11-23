/** Standalone Workspace service launcher; the Root URL is supplied by caller. */
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { runWorkspaceBackendService } from "../dist/backend/workspace_service.mjs"

void runWorkspaceBackendService().catch(cause => {
  const error = is_hh_error(cause) ? cause
    : normalize_error(cause, { source: "chat_workspace", operation: "workspace_bootstrap" })
  process.stderr.write(JSON.stringify(error) + "\n")
  process.exitCode = 1
})
