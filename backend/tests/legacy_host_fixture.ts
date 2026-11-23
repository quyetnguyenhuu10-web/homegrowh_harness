/** Old grouped-repository test fixtures explicitly compose the compatibility
 * owner. Production injects only the new split workspace store instead. */
import { createDesktopHost as createRootHost } from "../src/backend/host.public.js"
import { createLegacyWorkspaceCatalog } from "../../package/chat-workspace/src/backend/legacy_catalog.public.js"
import { addRepo } from "../../package/chat-workspace/src/backend/legacy_manager.public.js"
import * as modelPolicy from "../../package/chat-workspace/src/backend/legacy_model.public.js"
import { createHostModels as createWorkspaceModelCatalog } from "../../package/chat-workspace/src/backend/model_catalog.public.js"
import { readWorkspacePermissionOptions } from "../../package/chat-workspace/src/backend/permission_catalog.public.js"
import { error, object, filesystemModes } from "@hh/desktop-protocol"
import { normalize_error } from "@hh/error-contract"
import { createNativeFileLockClient, isFileLockContention } from "@hh/native-file-lock"
import type { DesktopRequest } from "@hh/desktop-protocol"

type ChatModelRequest = Extract<DesktopRequest, {
  method: "models_reserve" | "models_register" | "models_unregister" | "models_refresh"
}>

export function createDesktopHost(config: Parameters<typeof createRootHost>[0],
  registry: Parameters<typeof createRootHost>[1], emit: Parameters<typeof createRootHost>[2],
  terminal?: Parameters<typeof createRootHost>[3], _legacyMcp?: unknown,
  onReadonlyFolderEvent?: Parameters<typeof createRootHost>[4], hostGrant?: string) {
  const catalog = createLegacyWorkspaceCatalog({ error, object, filesystemModes,
    normalizeError: normalize_error, createNativeFileLockClient, isFileLockContention })
  let chatModels: Awaited<ReturnType<typeof createWorkspaceModelCatalog>> | undefined
  const root = createRootHost(config, registry, emit, terminal, onReadonlyFolderEvent,
    undefined, {
      // Legacy-only fixture emulates the Chat authorization boundary.
      async authorizeHostRequest(authorization, operation) {
        if (!hostGrant || authorization !== hostGrant)
          throw error(operation, "Chat Host capability is missing or invalid")
      },
      // This fixture never opens split indices. The real atomic adapter is
      // injected by the production composition entrypoint and tested in Node.
      async deleteIndexedConversationPair() { throw Error("Legacy fixture cannot delete split indices") },
      readPermissionOptions: readWorkspacePermissionOptions,
      createModelCatalog: async (config, model, protocols, emit, validation, store) => {
        if (!model) throw error("bootstrap", "Legacy test fixture requires session.model")
        chatModels = await createWorkspaceModelCatalog(config, model, protocols, emit, validation, store, modelPolicy)
        return chatModels
      },
      legacy: { catalog, addRepo },
    })
  // This test fixture models the independent Chat API. Production calls the
  // actual Chat-owned HTTP listener instead of adding these routes to Root.
  return root.then(host => Object.assign(host, {
    async chatModelRequest(request: ChatModelRequest) {
      if (!hostGrant || request.hostAuthorization !== hostGrant)
        throw error("host_authorize", "Chat Host capability is missing or invalid")
      if (!chatModels) throw error("host_models", "Chat model catalog is unavailable")
      if (request.method === "models_reserve")
        return chatModels.reserveNamespaces(request.namespaces)
      if (request.method === "models_register")
        return chatModels.registerExtension(request.extensionId, request.models, request.prefixes)
      if (request.method === "models_refresh") return chatModels.refreshCatalog()
      const status = await host.request({ method: "activity_snapshot" }) as { status: string }[]
      return chatModels.unregisterExtension(request.extensionId, () =>
        status.some(item => item.status === "running"))
    },
  }))
}
