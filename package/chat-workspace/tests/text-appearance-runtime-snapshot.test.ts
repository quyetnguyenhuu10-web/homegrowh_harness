import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

// Exercise the actual renderer save closure without mounting the entire desktop
// (native transport, navigation and transcript lifecycle are outside this test).
const runtime = readFileSync(new URL("../src/ui/runtime.public.tsx", import.meta.url), "utf8")
const start = runtime.indexOf("  const saveAppearance = ")
const end = runtime.indexOf("  const applicationView = ", start)
if (start < 0 || end < 0) throw Error("Renderer saveAppearance closure not found")
const compiled = new Bun.Transpiler({ loader: "ts" }).transformSync(runtime.slice(start, end))

test("renderer snapshots text appearance before queued locale/color writes execute", async () => {
  let release!: () => void
  const barrier = new Promise<void>(resolve => { release = resolve })
  const appearanceWrites = { current: barrier }
  let appearance = { ai: { fontFamily: "First font", color: "#112233" } }
  let webColor = "#FF0000"
  const requests: Array<{ preferences: Record<string, unknown> }> = []
  const errors: unknown[] = []
  const save = new Function("appearanceWrites", "getTextAppearance", "getWebKeywordColor", "call", "report",
    "maxRequestRetries", "getThinkingVisible",
    `${compiled}\nreturn saveAppearance`)(appearanceWrites, () => structuredClone(appearance), () => webColor,
      async (request: { preferences: Record<string, unknown> }) => { requests.push(request) },
      (cause: unknown) => { errors.push(cause) }, 0, () => true)

  save("en", true, "#212225")
  appearance = { ai: { fontFamily: "Second font", color: "#445566" } }
  webColor = "#00AADD"
  save("vi", false, "#ABCDEF")
  // Edits after both submissions must not leak into either queued request.
  appearance = { ai: { fontFamily: "Not yet saved", color: "#FFFFFF" } }
  webColor = "#ABCDEF"
  expect(requests).toEqual([])
  release()
  await appearanceWrites.current
  expect(errors).toEqual([])
  expect(requests.map(request => request.preferences)).toEqual([
    { locale: "en", showTodoList: true, showThinking: true, userBubbleColor: "#212225",
      textAppearance: { ai: { fontFamily: "First font", color: "#112233" } },
      webKeywordColor: "#FF0000",
      maxRequestRetries: 0 },
    { locale: "vi", showTodoList: false, showThinking: true, userBubbleColor: "#ABCDEF",
      textAppearance: { ai: { fontFamily: "Second font", color: "#445566" } },
      webKeywordColor: "#00AADD",
      maxRequestRetries: 0 },
  ])
})
