import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createDatabaseApi } from "../src/lib/database-api.js"
import { startPluginHubService } from "../src/lib/plugin-hub-client.js"
import { HubChannel } from "../src/package/hub-channel.js"

const executable = resolve(import.meta.dir, "../../../executable/homegrowth_harness.exe")

test.skipIf(process.platform !== "win32" || !existsSync(executable))(
  "Database Worker request/response and bigint rows cross registered Message Hub addresses",
  async () => {
    const endpoint = `\\\\.\\pipe\\hh-test-db-${randomUUID()}`
    const hub = await HubChannel.own(endpoint, executable)
    const directory = await mkdtemp(join(tmpdir(), "hh-db-hub-"))
    const pluginService = await startPluginHubService(hub)
    let database: Awaited<ReturnType<typeof createDatabaseApi>> | undefined
    try {
      database = await createDatabaseApi(hub)
      const timestamp = BigInt(Date.now())
      const event = {
        kind: "event" as const, sequence: timestamp, timestamp_ms: timestamp,
        source: "host_cli", level: 2, type: "user_message",
        references: [{ type: "conversation_id", value: "db-hub-integration" }],
        data: { content: "Database through Message Hub", provider: "fixture", model_id: "fixture" },
      }
      const inserted = await database.appendUser(directory, "conversation.db", event)
      expect(typeof inserted.row_position).toBe("bigint")
      const page = await database.page(directory, "conversation.db", undefined, 10)
      expect(page.events.some(value => value.type === "user_message")).toBe(true)
    } finally {
      try { await database?.close?.() }
      finally {
        try { await pluginService.close() } finally { hub.close() }
      }
      // Windows briefly retains SQLite handles after Worker termination.
      await Bun.sleep(700)
      await rm(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 })
    }
  },
  30000,
)
