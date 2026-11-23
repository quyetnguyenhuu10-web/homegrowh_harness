import { pathToFileURL } from "node:url"
import { resolve } from "node:path"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { runEndpointWorkspace } from "./workspace-endpoint-cli.mjs"

export async function runWorkspaceBackendService(args = process.argv.slice(2)) {
  if (args.length !== 2 || args[0] !== "--root-url")
    throw {
      source: "chat_workspace", operation: "configuration", type: "validation_error",
      message: "Expected --root-url followed by the configured Root API origin",
      data: [], causes: [],
    }
  await runEndpointWorkspace(args[1])
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void runWorkspaceBackendService().catch(cause => {
    const issue = is_hh_error(cause) ? cause : normalize_error(cause,
      { source: "chat_workspace", operation: "service" })
    process.stderr.write(JSON.stringify(issue) + "\n")
    process.exitCode = 1
  })
}
