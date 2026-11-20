import { createServer } from "node:http"
import { normalize_error } from "@hh/error-contract"
import { isRequest } from "@hh/desktop-protocol"
import { createWorkspaceServerOwner } from "./server.shared_leaf.js"
import type { ChatWorkspaceServer as ServerPort } from "./server.contract.js"
import type { HostEvent } from "@hh/desktop-protocol/types"
import type { ReadonlyFolderEvent } from "./readonly_folder_event.js"

/** Stable authored Public HTTP API. Compose the real Node listener, trusted
 * request validator and canonical six-field error primitive exactly once. */
export const { openChatWorkspaceServer } =
  createWorkspaceServerOwner({ createServer, normalize_error, isRequest })
export type ChatWorkspaceServer = ServerPort<HostEvent | ReadonlyFolderEvent>
export type { CustomFont, CustomFontsPort } from "./backend/custom_fonts.contract.js"
