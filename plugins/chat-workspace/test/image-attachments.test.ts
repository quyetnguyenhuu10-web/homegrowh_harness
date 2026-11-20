import { selectionCore } from '../../../package/chat-workspace/src/ui/presentation.js'
import { test, expect } from "bun:test"
import { readFileSync } from "node:fs"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { Readable } from "node:stream"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createDesktopHost } from "../../../backend/src/backend/host.public.js"
import { readConfig } from "../../../backend/src/backend/config.js"
import { uploadImage, checkSendImages, MAX_IMAGE_BYTES, MAX_IMAGE_COUNT,
  MAX_SEND_IMAGE_BYTES, imagePath } from "../../../backend/src/backend/image_assets.js"
import { openChatWorkspaceServer } from "../../../backend/src/server.public.js"
import { userMessageFromData } from "../../../lib/conversation-store/src/message_body.js"
import { createConversationStore } from "../../../lib/conversation-store/dist/index.js"
import type { HostEvent } from "@hh/desktop-protocol"
import { ChatContainer } from "./support/composed_chat_container.js"
import { ChatComposer } from "../../../package/chat-ui-react/src/presentation/chat_container/composer.public.js"
import { createChatRenderBuffer } from "../../../package/chat-workspace/src/ui/presentation.js"
import { renderToStaticMarkup } from "react-dom/server"
import { createElement } from "react"

const png = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(32, 1)])
const content = (i: number) => Buffer.concat([png, Buffer.from([i])])

test("binary image store concurrently handles 10 images without Base64 in DB metadata", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-images-"))
  try {
    const images = await Promise.all(Array.from({ length: MAX_IMAGE_COUNT }, (_, i) =>
      uploadImage(directory, Readable.from([content(i)]))))
    expect(images).toHaveLength(10)
    await checkSendImages(directory, images)
    expect(new Set(images.map(image => image.id)).size).toBe(10)
    expect(await readFile(join(directory, "assets", images[4]!.id + ".png"))).toEqual(content(4))
    // Attachment storage is generic, but image Send and image preview reject
    // every non-image kind until file-specific validation exists.
    expect(() => imagePath(directory, { ...images[0], kind: "file" } as never))
      .toThrow("Tham chiếu ảnh không hợp lệ.")
    const normalized = userMessageFromData({
      content: "Đọc ảnh", images, input_id: "send", model_id: "vision", provider: "openai",
    })
    expect(normalized.role).toBe("user")
    expect(normalized.content).toBeArrayOfSize(11)
    expect((normalized.content as unknown[]).slice(0, 2)).toEqual([
      { type: "input_text", text: "Đọc ảnh" },
      { type: "input_image", image_url: "hhasset:" + images[0]!.id + ".png" },
    ])
    await expect(checkSendImages(directory, [...images, images[0]!])).rejects.toThrow("10 ảnh")
    await expect(checkSendImages(directory, [{ ...images[0]!, size: images[0]!.size + 1 }]))
      .rejects.toThrow("thay đổi")
    // A forged file with the same bytes count and PNG header is still rejected.
    const replaced = Buffer.from(content(0))
    replaced[replaced.length - 1] = 42
    await writeFile(join(directory, "assets", images[0]!.id + ".png"), replaced)
    await expect(checkSendImages(directory, [images[0]!])).rejects.toThrow("SHA-256")
  } finally { await rm(directory, { force: true, recursive: true }) }
})

test("SQLite canonical history restores image IDs and user text without expanding bytes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-image-db-"))
  try {
    const attachment = await uploadImage(directory, Readable.from([png]))
    const store = createConversationStore()
    const target = { directory, file: "conversation.db" }
    const appended = await store.invoke("append", { ...target,
      event: { kind: "event", source: "host_desktop", level: 2, type: "user_message",
        sequence: 1, timestamp_ms: 1, references: [],
        data: { input_id: "upload-1", content: "Hình này là gì?", images: [attachment],
          provider: "openai", model_id: "vision" } },
    })
    expect(appended.error).toBeNull()
    const checkpoint = await store.invoke("materialize_normalized_history", target)
    expect(checkpoint.error).toBeNull()
    const history = await store.invoke("read_normalized_history", target)
    expect(history.error).toBeNull()
    // The last user message is kept in session_current until an assistant turn
    // finishes. It must be multimodal in that lane as well as later history.
    expect((history.value as { messages: unknown[] }).messages).toEqual([])
    const current = await store.invoke("get_session_current", target)
    expect(current.error).toBeNull()
    const messages = (current.value as { messages: { role: string; content: unknown }[] }).messages
    expect(messages).toEqual([{ role: "user", content: [
      { type: "input_text", text: "Hình này là gì?" },
      { type: "input_image", image_url: `hhasset:${attachment.id}.png` },
    ] }])
    expect(JSON.stringify(messages)).not.toContain("base64")
  } finally { await rm(directory, { force: true, recursive: true }) }
})

test("oversized binary upload and aggregate oversize cannot create an accepted Send", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-images-large-"))
  try {
    expect(MAX_IMAGE_BYTES).toBe(20 * 1024 * 1024)
    expect(MAX_SEND_IMAGE_BYTES).toBe(50 * 1024 * 1024)
    await expect(uploadImage(directory, Readable.from([
      png, Buffer.alloc(MAX_IMAGE_BYTES),
    ]))).rejects.toThrow("20 MiB")
    const parts = await Promise.all([0, 1, 2].map(async i => {
      const data = Buffer.concat([png, Buffer.alloc(18 * 1024 * 1024, i)])
      return uploadImage(directory, Readable.from([data]))
    }))
    await expect(checkSendImages(directory, parts)).rejects.toThrow("50 MiB")
  } finally { await rm(directory, { force: true, recursive: true }) }
}, 20000)

test("loopback binary upload and image preview use separate routes from capped JSON API", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-image-server-"))
  const assets = join(root, "ui")
  await mkdir(assets)
  const owner = "conversation"
  let apiCalls = 0
  const server = await openChatWorkspaceServer(assets, async () => { apiCalls++; return true }, {
    upload: (id, source) => {
      expect(id).toBe(owner)
      return uploadImage(root, source)
    },
    read: async (id, asset) => {
      expect(id).toBe(owner)
      const file = await readFile(join(root, "assets", asset + ".png"))
      return { bytes: file, mime: "image/png" }
    },
  })
  try {
    const endpoint = new URL(server.url)
    const response = await fetch(new URL(`image-upload/${owner}`, endpoint), {
      method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: png,
    })
    expect(response.status).toBe(200)
    const uploaded = (await response.json()) as { value: { id: string; mime: string; size: number } }
    expect(uploaded.value).toMatchObject({ mime: "image/png", size: png.length })
    const preview = await fetch(new URL(`image/${owner}/${uploaded.value.id}`, endpoint))
    expect(preview.status).toBe(200)
    expect(Buffer.from(await preview.arrayBuffer())).toEqual(png)
    const invalid = await fetch(new URL(`image-upload/${owner}`, endpoint), {
      method: "POST", body: Buffer.alloc(128),
    })
    expect(invalid.status).toBe(422)
    expect(JSON.stringify(await invalid.json())).toContain("PNG")
    expect(apiCalls).toBe(0)
  } finally { await server.close(); await rm(root, { force: true, recursive: true }) }
})

test("presentation mounts upload picker and rehydrates historical image thumbnails", () => {
  const composer = renderToStaticMarkup(createElement(ChatComposer, { selectionCore,
    composerItems: [], inputBuffer: { push: () => undefined },
    uploadImage: async () => ({ id: "f".repeat(64), mime: "image/png", size: 40 }),
    pinToBottom: () => undefined,
  }))
  expect(composer).toContain('type="file"')
  expect(composer).toContain('multiple=""')
  expect(composer).toContain("image/png,image/jpeg,image/webp,image/gif")
  const composerSource = readFileSync(new URL(
    "../../../package/chat-ui-react/src/presentation/chat_container/composer.public.tsx", import.meta.url), "utf8")
  expect(composerSource).toContain('label: t("composer.attachImage"), description: t("composer.uploadComputer"), icon: "image"')
  const file = { id: "a".repeat(64), mime: "image/png", size: 128 }
  const html = renderToStaticMarkup(createElement(ChatContainer, { selectionCore,
    renderBuffer: createChatRenderBuffer([{ id: "image-1", type: "user", content: "Ảnh này",
      images: [file] }]), inputBuffer: { push() {} }, conversationId: "conversation",
    imageUrl: id => `https://example.test/assets/${id}.png`,
  }))
  expect(html).toContain("Ảnh này")
  expect(html).toContain(`https://example.test/assets/${file.id}.png`)
  expect(html).toContain('class="user-images"')
  expect(html).toContain('loading="eager"')
  expect(html).toContain('decoding="sync"')
})

test("Host rejects missing images before model activity, DB writes or user rendering", async () => {
  const root = resolve(import.meta.dir, "../../..")
  const temporary = await mkdtemp(join(tmpdir(), "hh-image-reject-"))
  const workspace = join(temporary, "workspace")
  await mkdir(workspace)
  const config = await readConfig({ root, workspace,
    runtimePath: join(root, "configs/runtimev2.toml"), databaseRoot: join(temporary, "db") })
  const summary = { model_id: "vision", name: "Vision", provider: "openai",
    reasoning_efforts: [], multimodal: ["image"], context_limit: 10000 }
  let dbCalls = 0
  const registry = { async resolve(capability: string) {
    return { value: { async invoke(name: string) {
      if (capability === "session.model") return { value: name === "list_models" ? [summary] : summary, error: null }
      dbCalls++
      throw Error("Rejected image must not reach database or session")
    } }, error: null }
  } }
  const events: HostEvent[] = []
  const host = await createDesktopHost(config, registry, event => events.push(event))
  try {
    const created = await host.request({ method: "create", repositoryPath: workspace }) as { id: string }
    const result = await host.request({ method: "send", input: {
      type: "send", id: "image-send-1", conversationId: created.id, text: "test",
      items: { model_id: "vision", access: "none" },
      images: [{ id: "0".repeat(64), mime: "image/png", size: 2000 }],
    } })
    expect(result).toMatchObject({ accepted: false, sendId: "image-send-1" })
    expect(events).toContainEqual(expect.objectContaining({
      type: "image_send_rejected", conversationId: created.id, sendId: "image-send-1",
    }))
    expect(events.some(event => event.type === "activity" || event.type === "render")).toBe(false)
    expect(dbCalls).toBe(0)
  } finally { await host.close(); await rm(temporary, { force: true, recursive: true }) }
})
