import { isTextAppearance } from "@hh/desktop-protocol"
import { expect, test } from "bun:test"
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createUiState } from "../src/backend/ui_state.js"

test("the retired Stop preference is ignored on loading and removed when saving", async () => {
  const directory = await mkdtemp(join(import.meta.dir, "../../.verify-audit/pause-preferences-"))
  try {
    await mkdir(join(directory, "tmp"), { recursive: true })
    await writeFile(join(directory, "tmp", "chat-workspace-ui.json"), JSON.stringify({
      preferences: { locale: "en", showTodoList: true, userBubbleColor: "#212225",
        stopBehavior: "pause" },
    }))
    const state = await createUiState(directory, isTextAppearance)
    expect(state.preferences()).not.toHaveProperty("stopBehavior")
    await state.setPreferences(state.preferences())
    expect((await createUiState(directory, isTextAppearance)).preferences()).not.toHaveProperty("stopBehavior")
  } finally { await rm(directory, { recursive: true, force: true }) }
})
