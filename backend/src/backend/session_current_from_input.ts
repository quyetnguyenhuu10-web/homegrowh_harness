import type { ImageAttachment } from "./attachment_store.contract.js"

/** Root's accepted Session request, independent of the Chat composer wire. */
type SessionInput = {
  id: string
  text: string
  items: { model_id?: unknown }
  images?: ImageAttachment[]
  mcpMentions?: { serverId: string; name: string }[]
}

type ContentPart = { type: "input_text"; text: string } | { type: "input_image"; image_url: string }

/** The current provider input belongs to THIS backend-owned Session request.
 * Model history is resolved separately by the Session API from the normalized
 * Conversation Store. Never reconstruct either from UI display rows.
 */
export function sessionCurrentFromInput(input: SessionInput, provider: string,
  attachReferences: (text: string, references: SessionInput["mcpMentions"]) => string) {
  if (typeof input.items.model_id !== "string" || !input.items.model_id
    || typeof input.text !== "string" || typeof provider !== "string" || !provider)
    throw { source: "chat_workspace", operation: "session_current_from_input", type: "validation_error",
      message: "Current Session input requires text, model identity and provider",
      data: [{ input_id: input.id }], causes: [] }

  const text = attachReferences(input.text, input.mcpMentions)
  let content: string | ContentPart[] = text
  if (input.images?.length) {
    const parts: ContentPart[] = text ? [{ type: "input_text", text }] : []
    for (const image of input.images) {
      const extension = image.mime === "image/jpeg" ? "jpg" : image.mime.split("/")[1]
      if (!/^[a-f0-9]{64}$/.test(image.id) || !["png", "jpg", "webp", "gif"].includes(extension ?? ""))
        throw { source: "chat_workspace", operation: "session_current_from_input", type: "validation_error",
          message: "Invalid current Session image attachment", data: [{ id: image.id }], causes: [] }
      parts.push({ type: "input_image", image_url: `hhasset:${image.id}.${extension}` })
    }
    content = parts
  }
  return { provider, model_id: input.items.model_id,
    messages: [{ role: "user" as const, content }] }
}
