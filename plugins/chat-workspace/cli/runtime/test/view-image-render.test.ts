import { expect, test } from "bun:test"
import { renderEntries } from "../src/package/database-render-projection.js"
import type { RuntimeEvent } from "../src/runtime.js"
import { is_hh_error, normalize_error } from "@hh/error-contract"

const errors = { isError: is_hh_error, normalizeError: normalize_error }

const event = (row: number, type: string, data: unknown): RuntimeEvent => ({
  kind: "event", row_position: BigInt(row), sequence: BigInt(row), timestamp_ms: BigInt(row),
  source: "sessions_v2", level: 2, type, references: [], data,
})
const source = { type: "function", id: "image-1", function: {
  name: "view_image", arguments: JSON.stringify({ path: "C:/images/photo.webp" }),
} }

test("view_image metadata from multimodal tool_result projects to a TUI row without Base64", () => {
  const projected = renderEntries(errors, [
    event(1, "tool_snapshot", { call_id: "image-1", tool_call: source }),
    event(2, "tool_result", { call_id: "image-1", result: {
      role: "tool", tool_call_id: "image-1", content: [
        { type: "input_text", text: JSON.stringify({ kind: "image_asset", asset_id: "sha256:abc",
          mime_type: "image/webp", size_bytes: 1030 }) },
        { type: "input_image", image_url: "data:image/webp;base64,DO_NOT_SEND_TO_TUI" },
      ],
    } }),
  ])
  expect(projected.entries).toHaveLength(1)
  expect(projected.entries[0]?.item).toMatchObject({ type: "tool", name: "view_image", payload: {
    source: "C:/images/photo.webp", sourceKind: "path", success: true,
    image: { asset_id: "sha256:abc", mime_type: "image/webp", size_bytes: 1030 },
  } })
  expect(JSON.stringify(projected.entries.map(entry => entry.item))).not.toContain("DO_NOT_SEND_TO_TUI")
})

test("view_image failed tool call remains visible with original nested HHError", () => {
  const error = { source: "view_image", operation: "read_file", type: "permission_denied",
    message: "File outside workspace", data: [{ file: "C:/secret.png" }], causes: [] }
  const projected = renderEntries(errors, [
    event(1, "tool_snapshot", { call_id: "image-1", tool_call: source }),
    event(2, "tool_result", { call_id: "image-1", result: {
      role: "tool", tool_call_id: "image-1", content: JSON.stringify({ ok: false, error }),
    } }),
  ])
  expect(projected.entries[0]?.item).toMatchObject({ type: "tool", name: "view_image", payload: {
    success: false, error, failureMessage: "File outside workspace",
  } })
})
