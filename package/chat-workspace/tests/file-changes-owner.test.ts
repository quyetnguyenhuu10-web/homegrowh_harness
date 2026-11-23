import { test, expect } from "bun:test"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { createChatFileChangesOwner } from "../src/backend/file_changes_owner.public.ts"

const native = resolve(import.meta.dir, "../../../executable/homegrowth_harness.exe")
const id = { conversationId: "conv_test", sendId: "send_test" }

const event = (path: string, type: "tool_batch_snapshot" | "tool_batch_result") => ({
  source: "sessions_v2", type,
  data: type === "tool_batch_snapshot" ? {
    tool_call: { id: "file_call", function: { name: "edit_file", arguments: JSON.stringify({
      edits: [{ path, old_content: "BEFORE", new_content: "AFTER" }],
    }) } },
  } : { call_id: "file_call", result: { content: JSON.stringify({
    results: [{ path, ok: true, error: null, note: "none", replace_attempted: true }],
  }) } },
})

test("Chat records original EventPort and runs real native edit_file Undo locally", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-chat-owned-file-undo-"))
  const repository = join(root, "repository")
  const local = join(root, "workspace", id.conversationId)
  await Promise.all([mkdir(repository), mkdir(local, { recursive: true })])
  const file = join(repository, "example.txt")
  await writeFile(file, "AFTER")
  const phases: string[] = []
  try {
    const owner = createChatFileChangesOwner({
      link: () => ({ repositoryPath: repository, modelDirectory: local }),
      executable: native,
      update: input => { phases.push(input.phase) },
      report: cause => { throw cause },
    })
    owner.observe(id, event(file, "tool_batch_snapshot"))
    owner.observe(id, event(file, "tool_batch_result"))
    const row = await owner.finish(id)
    expect(row).toMatchObject({ type: "file_changes", conversationId: id.conversationId,
      sendId: id.sendId, undo: { remaining: 1, status: "idle" } })
    expect(JSON.parse(await readFile(join(local, "undo", id.sendId, "manifest.json"), "utf8"))
      .edits).toHaveLength(1)
    expect(await owner.undo(id)).toEqual({ accepted: true, sendId: id.sendId })
    expect(await readFile(file, "utf8")).toBe("BEFORE")
    expect(phases).toEqual(["start", "result", "complete", "confirmed"])
    const saved = JSON.parse(await readFile(join(local, "undo", id.sendId, "manifest.json"), "utf8"))
    expect(saved.undo.status).toBe("completed")
    expect(saved.edits[0].done).toBe(true)
    expect(await owner.rows(id.conversationId)).toEqual([
      expect.objectContaining({ type: "file_changes", sendId: id.sendId,
        undo: expect.objectContaining({ status: "completed" }) }),
    ])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("Missing Undo manifest stays local and leaves repository bytes intact", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-chat-missing-undo-"))
  const repo = join(root, "repo")
  const local = join(root, "local")
  await Promise.all([mkdir(repo), mkdir(local)])
  const target = join(repo, "safe.txt")
  await writeFile(target, "AFTER")
  try {
    const owner = createChatFileChangesOwner({
      link: () => ({ repositoryPath: repo, modelDirectory: local }),
      executable: native,
      update: () => { throw Error("Missing manifest cannot produce an Undo update") },
      report: cause => { throw cause },
    })
    await expect(owner.undo(id)).rejects.toMatchObject({ code: "ENOENT" })
    expect(await readFile(target, "utf8")).toBe("AFTER")
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("Local manifest traversal is rejected before writing an unrelated file", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-file-undo-local-security-"))
  const repo = join(root, "repo")
  const local = join(root, "local")
  const manifest = join(local, "undo", id.sendId)
  await Promise.all([mkdir(repo), mkdir(manifest, { recursive: true })])
  const target = join(root, "foreign.txt")
  await writeFile(target, "AFTER")
  await writeFile(join(manifest, "manifest.json"), JSON.stringify({
    version: 1, ...id, repository: repo,
    files: [{ path: "foreign.txt", edits: 1, additions: 1, deletions: 1 }],
    edits: [{ path: target, old_content: "BEFORE", new_content: "AFTER", done: false }],
    undo: { status: "idle", remaining: 1, history: [], attempts: [] },
  }))
  try {
    const owner = createChatFileChangesOwner({
      link: () => ({ repositoryPath: repo, modelDirectory: local }),
      executable: native, update: () => undefined, report: cause => { throw cause },
    })
    await expect(owner.undo(id)).rejects.toBeDefined()
    expect(await readFile(target, "utf8")).toBe("AFTER")
  } finally { await rm(root, { recursive: true, force: true }) }
})
