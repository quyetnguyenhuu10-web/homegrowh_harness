import { expect, test } from "bun:test"
import { createUploadedFontLibrary } from "@hh/chat-ui-react/uploaded-fonts"
import { normalize_error } from "@hh/error-contract"
import { error } from "@hh/desktop-protocol"
import type { CustomFont } from "@hh/desktop-protocol/types"
import type { FontUploadTransport, FontFaceEnvironment } from "@hh/chat-ui-react/uploaded-fonts"
const id = "a".repeat(64)
const entry: CustomFont = { id, family: `HHFont_${id}`, name: "local.woff2", format: "woff2", size: 4 }
function fixture(failDecode = false) {
  let saved: CustomFont[] = [], uploaded = 0
  const added: FontFace[] = [], removed: FontFace[] = []
  const original = { source: "browser_font", operation: "decode", type: "parser_error", message: "bad font", data: [], causes: [] }
  const environment: FontFaceEnvironment = {
    create(family) {
      const face = { family, load: async () => { if (failDecode) throw original; return face } } as FontFace
      return face
    },
    add: face => { added.push(face) }, remove: face => { removed.push(face) },
  }
  const transport: FontUploadTransport<CustomFont> = {
    listFonts: async () => saved,
    async uploadFont() { uploaded++; saved = [entry]; return entry },
    fontBytes: async () => new ArrayBuffer(4),
    async removeFont() { saved = []; return [] },
  }
  return { environment, transport, added, removed, original,
    saved: () => saved, uploaded: () => uploaded, seed: () => { saved = [entry] } }
}
test("import decodes before persisting; restore/remove/dispose have one FontFace owner", async () => {
  const f = fixture(), library = createUploadedFontLibrary(f.transport, f.environment, normalize_error, error, "chat_workspace")
  const file = new File([new Uint8Array([1, 2, 3, 4])], "local.woff2")
  await library.upload(file)
  expect(f.uploaded()).toBe(1)
  expect(library.snapshot()).toEqual([entry])
  expect(f.added[0].family).toBe(entry.family)
  await library.restore()
  expect(f.added).toHaveLength(1)
  const fresh = createUploadedFontLibrary(f.transport, f.environment, normalize_error, error, "chat_workspace")
  await fresh.restore()
  expect(f.added).toHaveLength(2)
  fresh.dispose()
  expect(f.removed).toHaveLength(1)
  await library.remove(id)
  expect(library.snapshot()).toEqual([])
  expect(f.removed).toHaveLength(2)
  library.dispose()
  expect(f.removed).toHaveLength(2)
})
test("invalid format/size and decode errors do not upload and preserve original causes", async () => {
  const f = fixture(true), library = createUploadedFontLibrary(f.transport, f.environment, normalize_error, error, "chat_workspace")
  for (const file of [new File(["data"], "bad.exe"), new File([], "empty.ttf"),
    new File([new Uint8Array(8 * 1024 * 1024 + 1)], "large.woff")]) {
    await expect(library.upload(file)).rejects.toMatchObject({ type: "validation_error" })
  }
  await expect(library.upload(new File(["font"], "corrupt.otf"))).rejects.toMatchObject({
    source: f.original.source, operation: f.original.operation, message: f.original.message,
  })
  expect(f.uploaded()).toBe(0)
  expect(f.added).toHaveLength(0)
  library.dispose()
})
test("late restore after disposal never registers a font or notifies a destroyed view", async () => {
  const f = fixture(); f.seed()
  let release!: (bytes: ArrayBuffer) => void
  f.transport.fontBytes = () => new Promise(resolve => { release = resolve })
  const library = createUploadedFontLibrary(f.transport, f.environment, normalize_error, error, "chat_workspace")
  const restoring = library.restore()
  await Promise.resolve()
  library.dispose()
  release(new ArrayBuffer(4)); await restoring
  expect(f.added).toHaveLength(0)
})
