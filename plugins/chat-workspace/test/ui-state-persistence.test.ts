import { isTextAppearance } from "@hh/desktop-protocol"
import { test, expect } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createUiState } from "../../../backend/src/backend/ui_state.js"

test("UI state keeps chevrons and the opened conversation, but drops legacy recent models from tmp", async () => {
  const root = await mkdtemp(join(process.cwd(), "hh-ui-state-"))
  try {
    const first = await createUiState(root, isTextAppearance)
    expect(first.collapsed()).toEqual([])
    expect(first.conversation()).toBeUndefined()
    await first.setCollapsed(["d:/repo", "d:/repo", "d:/other"])
    await first.setConversation("conversation-2")
    const path = join(root, "tmp", "chat-workspace-ui.json")
    const stored = JSON.parse(await readFile(path, "utf8"))
    expect(stored).toEqual({ collapsedRepositories: ["d:/repo", "d:/other"],
      recentConversationId: "conversation-2",
      preferences: { locale: "vi", showTodoList: true, userBubbleColor: "#212225" } })
    // Old tmp files must neither restore nor keep a second copy of model truth.
    await writeFile(path, JSON.stringify({ ...stored,
      recentModel: { model_id: "codex/test", reasoning_effort: "high" },
      recentModelConversationId: "conversation-1" }))
    const restored = await createUiState(root, isTextAppearance)
    expect(restored.collapsed()).toEqual(["d:/repo", "d:/other"])
    expect(restored.conversation()).toBe("conversation-2")
    await restored.setCollapsed(["d:/other"])
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      collapsedRepositories: ["d:/other"], recentConversationId: "conversation-2",
      preferences: { locale: "vi", showTodoList: true, userBubbleColor: "#212225" },
    })
    await restored.setConversation(null)
    expect((await createUiState(root, isTextAppearance)).conversation()).toBeUndefined()
    expect(() => restored.setConversation("../invalid")).toThrow(TypeError)
  } finally { await rm(root, { recursive: true, force: true }) }
})
