import { createHash } from "node:crypto"
import type { ImageAttachment, ChatRenderItem } from "@hh/desktop-protocol/types"
import { sessionEventRecord } from "./session_event_record.shared_leaf.js"
import type { GeneratedImageOutput } from "./generated_image_output.contract.js";
import { generatedImageRow as projectGeneratedImageRow } from "./generated_image_row.shared_leaf.js"


/** Session V2 emits canonical image descriptors. This TypeScript owner reads
 * their event/field selectors from the Chat Workspace DSL, not a provider SSE
 * schema. The bytes become private assets; user attachments stay separate. */
export type { GeneratedImageOutput } from "./generated_image_output.contract.js";
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const MAX_GENERATED_IMAGE_BYTES = 20 * 1024 * 1024

type Selector = { path: string[] }
type Predicate = Selector & { equals: string }

function selector(value: unknown, name: string, predicate = false): Selector | Predicate {
  if (!sessionEventRecord(value) || !Array.isArray(value.path) || value.path.length === 0
    || !value.path.every((key: unknown) => typeof key === "string" && key.length > 0)
    || (predicate && typeof value.equals !== "string"))
    throw Error(`Invalid generated image DSL selector: ${name}`)
  return predicate ? { path: value.path, equals: value.equals as string } : { path: value.path }
}

function select(value: unknown, path: readonly string[]): unknown {
  let item: unknown = value
  for (const key of path) {
    if (!sessionEventRecord(item)) return undefined
    item = item[key]
  }
  return item
}

/** Compile once at Host initialization; malformed rules fail before a Send.
 * Canonical data rules are independent of image generation provider/model. */
export function createGeneratedImageProjector(document: unknown) {
  const events = sessionEventRecord(document) && sessionEventRecord(document.events) ? document.events : null
  const rule = events && sessionEventRecord(events.generatedImage) ? events.generatedImage : null
  if (!rule || !sessionEventRecord(rule.match) || typeof rule.match.source !== "string"
    || !rule.match.source || typeof rule.match.type !== "string" || !rule.match.type)
    throw Error("Generated image event match is missing from Chat Workspace DSL")
  const match = { source: rule.match.source, type: rule.match.type }
  const phase = selector(rule.phase, "phase", true) as Predicate
  const images = selector(rule.images, "images")
  const encoding = selector(rule.encoding, "encoding", true) as Predicate
  const payload = selector(rule.payload, "payload")
  const identity = selector(rule.identity, "identity")

  return (event: { source: string; type: string; data: unknown }): GeneratedImageOutput[] => {
    if (event.source !== match.source || event.type !== match.type) return []
    if (select(event, phase.path) !== phase.equals) return []
    const candidates = select(event, images.path)
    if (!Array.isArray(candidates)) throw Error("Generated image event has no images array")
    const result: GeneratedImageOutput[] = []
    for (const [index, candidate] of candidates.entries()) {
      const raw = select(candidate, payload.path)
      const id = select(candidate, identity.path)
      if (!sessionEventRecord(candidate) || select(candidate, encoding.path) !== encoding.equals
        || id !== undefined && (typeof id !== "string" || !id)
        || typeof raw !== "string" || !raw.length
        || raw.length > Math.ceil(MAX_GENERATED_IMAGE_BYTES / 3) * 4 + 4
        || !BASE64.test(raw))
        throw Error(`Invalid or oversized generated image descriptor [${index}]`)
      const bytes = Buffer.from(raw, "base64")
      if (!bytes.length || bytes.length > MAX_GENERATED_IMAGE_BYTES || bytes.toString("base64") !== raw)
        throw Error(`Generated image descriptor [${index}] has invalid or oversized image bytes`)
      const key = typeof id === "string" ? id : createHash("sha256").update(bytes).digest("hex")
      result.push({ key, bytes })
    }
    return result
  }
}

/** Source-compatible API; share the exact function with both display consumers. */
export const generatedImageRow: (owner: string, run: string, event: {
  source?: unknown; type?: unknown; data?: unknown
}) => Extract<ChatRenderItem, { type: "generated_image" }> | null =
  projectGeneratedImageRow<ImageAttachment>
