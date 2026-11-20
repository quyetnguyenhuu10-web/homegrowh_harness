import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { renderTool } from "../../../package/chat-ui-react/src/presentation/chat_container/container.public.js"
import { getLocale, setLocale } from "../../../package/chat-ui-react/src/i18n/locale.public.js"

const root = resolve(import.meta.dir, "../../..")

test("SessionPermissions uses the shared Shell/TerminalRun header and localized lifecycle labels", () => {
  const previous = getLocale()
  try {
    for (const [locale, runningLabel, doneLabel] of [
      ["vi", "Đang kiểm tra quyền phiên", "Đã kiểm tra quyền phiên"],
      ["en", "Checking session permissions", "Checked session permissions"],
    ] as const) {
      setLocale(locale)
      const running = renderToStaticMarkup(renderTool("SessionPermissions", {}, undefined, "running"))
      expect(running).toContain(runningLabel)
      expect(running).toContain('data-tool-icon="shield-code"')
      expect(running).toContain("shell-tool__heading")
      expect(running).not.toContain("shell-tool__bubble")
      const completed = renderToStaticMarkup(renderTool("SessionPermissions", {
        result: { active_repository: "D:/repo", network_access: "none",
          host_loopback: false, filesystem_access: "read_only",
          additional_writable_directories: [], filesystem_overrides: [],
          modelText: "MODEL-ONLY-SENTINEL" },
      }, undefined, "completed"))
      expect(completed).toContain(doneLabel)
      expect(completed).toContain('aria-expanded="false"')
      expect(completed).toContain("shell-tool__chevron")
      expect(completed).not.toContain("MODEL-ONLY-SENTINEL")
    }
  } finally { setLocale(previous) }
})

test("SessionPermissions disclosure reuses TerminalRun bubble and original structured value", () => {
  const source = readFileSync(resolve(root,
    "package/chat-ui-react/src/presentation/tools/session_permissions/render_session_permissions.tsx"), "utf8")
  const dsl = JSON.parse(readFileSync(new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
  expect(source).toContain('className="shell-tool__bubble"')
  expect(source).toContain('className="shell-tool__output"')
  expect(source).toContain('Object.entries(original)')
  expect(source).not.toContain("payload.result?.modelText")
  expect(dsl.tools.SessionPermissions.fields.result).toEqual({
    from: "value", path: [], type: "object", optional: true,
  })
})
