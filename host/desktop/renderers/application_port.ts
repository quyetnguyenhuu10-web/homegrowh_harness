import { error, object, isRequest } from "@hh/desktop-protocol"
import type { ApplicationRequest } from "./application.contract.js"
import type { FontUploadTransport } from "@hh/chat-ui-react/uploaded-fonts"
import type { PersonalizationFont } from "@hh/chat-ui-react/personalization"
import { is_hh_error } from "@hh/error-contract"
import type { Result } from "@hh/desktop-protocol/types"
export function unwrap(result: Result): unknown {
  if (!object(result) || !("value" in result) || !("error" in result)) throw error("application", "Invalid backend receipt")
  if (result.error !== null) { if (is_hh_error(result.error)) throw result.error; throw error("application", "Invalid backend error") }
  return result.value
}
export async function request(input: ApplicationRequest) { return unwrap(await window.hhApplication.request(input)) }
export async function preferences() {
  const candidate = { method: "set_ui_preferences" as const, preferences: await request({ method: "get_ui_preferences" }) }
  if (!isRequest(candidate)) throw error("preferences", "Invalid saved preferences")
  return candidate.preferences
}
function isFont(value: unknown): value is PersonalizationFont {
  return object(value) && typeof value.id === "string" && /^[a-f0-9]{64}$/.test(value.id)
    && value.family === "HHFont_" + value.id && typeof value.name === "string" && !!value.name
    && ["ttf", "otf", "woff", "woff2"].includes(String(value.format)) && Number.isSafeInteger(value.size)
    && Number(value.size) > 0 && Number(value.size) <= 8 * 1024 * 1024
}
function fontList(value: unknown) {
  if (!Array.isArray(value) || !value.every(isFont)) throw error("fonts", "Invalid font manifest")
  return value
}
export const fonts: FontUploadTransport<PersonalizationFont> = {
  async listFonts() { return fontList(unwrap(await window.hhApplication.font({ action: "list" }))) },
  async fontBytes(id) {
    const value = unwrap(await window.hhApplication.font({ action: "read", id }))
    if (!(value instanceof ArrayBuffer)) throw error("fonts", "Invalid font bytes")
    return value
  },
  async uploadFont(file) {
    const value = unwrap(await window.hhApplication.font({ action: "upload", name: file.name, bytes: await file.arrayBuffer() }))
    if (!isFont(value)) throw error("fonts", "Invalid font metadata")
    return value
  },
  async removeFont(id) { return fontList(unwrap(await window.hhApplication.font({ action: "remove", id }))) },
}
