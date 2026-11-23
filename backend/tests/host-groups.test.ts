import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHostModels } from "../../package/chat-workspace/src/backend/model_catalog.public.js"
import * as legacyModelPolicy from "../../package/chat-workspace/src/backend/legacy_model.public.js"
import { createHostHistory } from "../src/backend/host.history.support_public.js"
import { createDisplayProjectionOwner } from "../src/backend/display_projection.js"
import { createToolStatusParser, parseRetryEvent } from "@hh/tool-status"
import { toolRowId } from "@hh/root-session-persistence"
import { createUiState } from "../src/backend/ui_state.js"
import type { ConversationOwner } from "../../package/chat-workspace/src/backend/legacy_catalog.public.js"
import type { HostEvent, Model } from "../../package/chat-workspace/src/protocol.public.js"
import { error, object, isRenderItem } from "@hh/desktop-protocol"
import { normalize_error } from "@hh/error-contract"

test("model group retains isolated snapshots, live revision getters and explicit refresh", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-host-models-"))
  try {
    const catalog: Model[] = [{ model_id: "a", name: "A", provider: "test", reasoning_efforts: [] }]
    let reads = 0
    const events: HostEvent[] = []
    const models = await createHostModels({ root: directory, workspace: directory, databaseRoot: directory,
      runtimePath: "runtime", protocolPath: "protocol", nativeExecutable: "native", conversationId: "new",
      context: () => "" }, { async invoke(name) {
        if (name === "list_models") reads++
        return { value: name === "list_models" ? catalog : catalog[0], error: null }
      } }, {}, event => events.push(event), { error, object, normalizeError: normalize_error },
      undefined, legacyModelPolicy)
    const token = models.modelCatalogToken
    catalog[0]!.name = "Changed upstream"
    await models.reloadModels()
    expect(models.models[0]!.name).toBe("A")
    expect(reads).toBe(1)
    expect(models.modelCatalogToken).toBe(token)
    await models.reloadModels(true)
    expect(reads).toBe(2)
    expect(models.models[0]!.name).toBe("Changed upstream")
    expect(models.modelRevision).toBe(1)
    expect(models.modelCatalogToken).not.toBe(token)
    expect(events).toEqual([{ type: "model_catalog", models: models.models, revision: 1,
      modelCatalogToken: models.modelCatalogToken }])
    const original = { source: "test", operation: "registration", type: "state_error",
      message: "rejected", data: [{ code: 5 }], causes: [] }
    const order: string[] = []
    const first = models.modelConfig(async () => { order.push("first"); throw original })
    const next = models.modelConfig(async () => { order.push("next"); return 42 })
    await expect(first).rejects.toBe(original)
    expect(await next).toBe(42)
    expect(order).toEqual(["first", "next"])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("history group coalesces same-owner checkpoints, restores into existing RAM and preserves errors", async () => {
  const owner: ConversationOwner = { id: "owner", directory: "directory", databaseFile: "data.db",
    repositoryPath: "repository", repositoryFile: "repo.json", title: "Title" }
  const ids = new Set<string>()
  const restored: unknown[] = []
  let checkpoints = 0
  const original = { source: "database", operation: "read_display_cache_delta", type: "system_error",
    message: "original", data: [{ code: 5, path: "data.db" }], causes: [] }
  let fail = false
  const sdkCalls: unknown[][] = []
  const durable = { rows: [{ id: "row", ordinal: "3",
    row: { id: "row", type: "reply", content: "persisted" } }],
    hasOld: false, hasNew: false, caughtUp: true }
  const history = createHostHistory({ database: { async invoke(name) {
    if (name === "read_display_cache_delta") {
      checkpoints++
      await Promise.resolve()
      if (fail) return { value: null, error: original }
      return { error: null, value: { events: [], terminals: [], mode: "delta", cached_position: "0",
        latest_position: "0", mutation_epoch: "0", cached_terminal_revision: "0", terminal_revision: "0",
        cached_revision: "0", source_revision: "0" } }
    }
    return { error: null, value: {} }
  } }, toolDocument: {}, payloadTypes: [], locationFor: () => ({ directory: "directory", file: "data.db" }),
    dbRoot: "example-root", repoFor: () => "example-repo",
    loadLatestPage: async (...args) => { sdkCalls.push(["latest", ...args]); return durable },
    loadPage: async (...args) => { sdkCalls.push(["adjacent", ...args]); return durable },
    idsFor: () => ids, sessionRows: { isActive: () => false, async restoreRows(...args) { restored.push(args) } },
    display: createDisplayProjectionOwner({ createToolStatusParser, parseRetryEvent, toolRowId,
      error, object, isRenderItem }),
    validation: { error, object, isRenderItem } })
  const pages = await Promise.all([history.readDisplayPage(owner, "latest"), history.readDisplayPage(owner, "older")])
  expect(checkpoints).toBe(1)
  expect(pages[0]!.rows[0]!.id).toBe("row")
  expect(sdkCalls[0]).toEqual(["latest", "owner", "example-repo", "example-root"])
  expect(restored).toHaveLength(2)
  expect(ids.has("row")).toBe(true)
  expect(history.displaySyncs.size).toBe(0)
  fail = true
  await expect(history.readDisplayPage(owner, "newer")).rejects.toBe(original)
  expect(history.displaySyncs.size).toBe(0)
  expect(restored).toHaveLength(2)
})
