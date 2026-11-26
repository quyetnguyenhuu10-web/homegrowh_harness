import { selectionCore } from '../../../workspace-frontend/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { renderToStaticMarkup } from "react-dom/server"
import { ChatComposer } from "../../../package/chat-ui-react/src/presentation/chat_container/composer.public.js"
import { ChatContainer } from "./support/composed_chat_container.js"
import { createChatRenderBuffer } from "../../../workspace-frontend/src/ui/presentation.public.js"
import { choicesAt, initialSelection, selectedItems, selectOption, validateComposerItems } from
  "../../../workspace-frontend/src/ui/presentation.public.js"
import { filesystemPermissionOptions, hostLoopbackPermissionOptions } from
  "../../../package/chat-ui-react/src/presentation/chat_container/permission_options.js"
import { approvalsForToolGroup, WorkspaceAccessInline, WorkspaceAccessPrompt } from
  "../../../package/chat-ui-react/src/presentation/chat_container/workspace_access_inline.js"
import type { ChatComposerItem, ChatRenderItem, WorkspaceAccessApprovalView } from
  "../../../package/chat-ui-react/src/presentation/chat_container/types.js"
import { renderTool } from "../../../package/chat-ui-react/src/presentation/chat_container/container.public.js"

const permissionItems: readonly ChatComposerItem[] = [
  { kind: "model", id: "model_id", label: "Model",
    models: [{ model_id: "model-a", name: "Model A", provider: "local" }] },
  { id: "filesystem_mode", label: "Tệp", placement: "permission",
    options: filesystemPermissionOptions },
  { id: "access", label: "Mạng", placement: "permission",
    options: [{ label: "Tắt", value: "none" }, { label: "Cho phép", value: "internet_client" }] },
  { id: "host_loopback", label: "Máy cục bộ", placement: "permission",
    options: hostLoopbackPermissionOptions },
]

const approval: WorkspaceAccessApprovalView = {
  requestId: "req-one", conversationId: "conversation-one", sendId: "send-one",
  toolCallId: "tool-call-one", path: "D:\\outside\\approved-dir",
}

const runningTool: ChatRenderItem = {
  type: "tool", id: "tool-row-one", name: "RequestWorkspaceAccess", callId: approval.toolCallId,
  payload: { path: approval.path, status: "running" },
  lifecycle: { status: "running", startedAtMs: 1000 },
}

test("composer presents one permission trigger while preserving three independent selections", () => {
  expect(() => validateComposerItems(permissionItems)).not.toThrow()
  expect(filesystemPermissionOptions.map(option => option.value)).toEqual([
    "workspace_rw_deny", "workspace_rw_ask", "workspace_rw_auto", "workspace_ro_ask",
  ])
  expect(filesystemPermissionOptions).toHaveLength(4)
  expect(filesystemPermissionOptions.map(option => option.label)).toEqual([
    "Chỉ trong thư mục", "Hỏi trước khi sửa", "Tự động cho phép", "Chỉ đọc, có thể hỏi",
  ])
  const html = renderToStaticMarkup(<ChatComposer selectionCore={selectionCore} composerItems={permissionItems}
    inputBuffer={{ push() {} }} pinToBottom={() => {}}/>)
  expect(hostLoopbackPermissionOptions.map(option => option.value)).toEqual([false, true])
  expect(html.match(/class="chat-composer__sandbox"/g)).toHaveLength(1)
  expect(html).toContain('aria-label="Quyền tệp: Chỉ trong thư mục. Mở bảng quyền"')
  expect(html).toContain('class="chat-composer__sandbox-label">Chỉ trong thư mục</span>')
  expect(html).not.toContain('aria-label="Máy cục bộ: Tắt. Chọn quyền"')
  const chevrons = [...html.matchAll(/<svg class="chat-composer__(?:sandbox|model)-chevron"[^>]*>[\s\S]*?<\/svg>/g)]
    .map(match => match[0])
  expect(chevrons).toHaveLength(2) // Shared permission trigger and model
  for (const chevron of chevrons) expect(chevron).toContain('<path d="m6 9 6 6 6-6"')
  const css = readFileSync(resolve(import.meta.dir,
    "../../../package/chat-ui-react/src/presentation/chat_container/composer.css"), "utf8")
  expect(css).not.toContain('[aria-expanded="true"] .chat-composer__sandbox-chevron')
  expect(css).not.toContain('[aria-expanded="true"] .chat-composer__model-chevron')
  expect(html).not.toContain("FILESYSTEM")
  expect(html).not.toContain("NETWORK")
  expect(html).not.toContain("chat-composer__sandbox-icon")
  expect(html).not.toContain("composer-popover--access") // shared panel starts closed
  expect(css).toContain("composer-permission__tabs")
  expect(css).toContain("composer-permission__summary")
  expect(css).toContain("composer-permission__choices")

  const initial = initialSelection(permissionItems)
  expect(selectedItems(permissionItems, initial)).toMatchObject({
    filesystem_mode: "workspace_rw_deny", access: "none", host_loopback: false,
  })
  const filesystemChanged = selectOption(permissionItems, initial, 1, 3)
  expect(selectedItems(permissionItems, filesystemChanged)).toMatchObject({
    model_id: "model-a", filesystem_mode: "workspace_ro_ask", access: "none", host_loopback: false,
  })
  const networkChanged = selectOption(permissionItems, filesystemChanged, 2, 1)
  expect(selectedItems(permissionItems, networkChanged)).toMatchObject({
    filesystem_mode: "workspace_ro_ask", access: "internet_client", host_loopback: false,
  })
  const loopbackChanged = selectOption(permissionItems, networkChanged, 3, 1)
  expect(selectedItems(permissionItems, loopbackChanged)).toEqual({
    model_id: "model-a", filesystem_mode: "workspace_ro_ask", access: "internet_client", host_loopback: true,
  })
  expect(selectedItems(permissionItems, selectOption(permissionItems, loopbackChanged, 2, 0))).toMatchObject({
    access: "none", host_loopback: true,
  })
  expect(choicesAt(permissionItems, 1, networkChanged)).toHaveLength(4)
  expect(choicesAt(permissionItems, 2, networkChanged)).toHaveLength(2)
  expect(choicesAt(permissionItems, 3, networkChanged)).toHaveLength(2)
  expect(() => validateComposerItems([...permissionItems, {
    id: "extra_permission", label: "Extra", placement: "permission",
    options: [{ label: "A", value: "a" }],
  }])).toThrow("Only three permission")
  const restored = permissionItems.map(item => item.kind !== "context_window" && item.id === "host_loopback"
    ? { ...item, selectedIndex: 1 } : item)
  expect(selectedItems(restored, initialSelection(restored))).toMatchObject({
    filesystem_mode: "workspace_rw_deny", access: "none", host_loopback: true,
  })
  const restoredHtml = renderToStaticMarkup(<ChatComposer selectionCore={selectionCore} composerItems={restored}
    inputBuffer={{ push() {} }} pinToBottom={() => {}}/>)
  expect(restoredHtml).toContain('aria-label="Quyền tệp: Chỉ trong thư mục. Mở bảng quyền"')
  const restoredFile = permissionItems.map(item => item.kind !== "context_window" && item.id === "filesystem_mode"
    ? { ...item, selectedIndex: 1 } : item)
  const alternateHtml = renderToStaticMarkup(<ChatComposer selectionCore={selectionCore} composerItems={restoredFile}
    inputBuffer={{ push() {} }} pinToBottom={() => {}}/>)
  expect(alternateHtml).toContain('class="chat-composer__sandbox-label">Hỏi trước khi sửa</span>')
  expect(alternateHtml).toContain('aria-label="Quyền tệp: Hỏi trước khi sửa. Mở bảng quyền"')
  expect(css).toContain("text-overflow: ellipsis")
})

test("permission panel typography stays 13px with 14px summary and unclipped composer descenders", () => {
  const css = readFileSync(resolve(import.meta.dir,
    "../../../package/chat-ui-react/src/presentation/chat_container/composer.css"), "utf8")
  const live = css.slice(css.indexOf("/* Permission panel — match the original composer popup"))
  expect(live).toMatch(/composer-popover\.composer-popover--access\s*\{[^}]*font-size: 13px;/)
  expect(live).toMatch(/composer-permission__choice-copy strong\s*\{[^}]*font: 500 13px\//)
  expect(live).toMatch(/composer-permission__choice-copy small\s*\{[^}]*font: 13px\//)
  expect(live).toMatch(/composer-permission__tab\s*\{[^}]*font: 500 13px\//)
  expect(live).toMatch(/composer-permission__summary-part\s*\{[^}]*font: 600 14px\//)
  expect(live).not.toMatch(/composer-permission__tab\s*\{[^}]*font-size: 11px/)
  expect(live).not.toMatch(/composer-permission__summary-part\s*\{[^}]*font-size: 13px/)
  expect(css).toMatch(/chat-composer__sandbox-label\s*\{[^}]*line-height: 1\.5;[^}]*padding-block: 1px;/)
  expect(css).toMatch(/chat-composer__sandbox\s*\{[^}]*line-height: 1\.5;/)
})

test("RequestWorkspaceAccess keeps transcript status and exposes consent trigger", () => {
  const buffer = createChatRenderBuffer([runningTool])
  const html = renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer}
    inputBuffer={{ push() {} }} pendingWorkspaceAccess={[approval]}
    activeSession={{ sendId: approval.sendId, startedAtMs: Date.now() - 12000,
      prompt: "Xin quyền sửa thư mục bên ngoài workspace" }}
    onWorkspaceAccessDecision={() => {}}/>)
  expect(html).toContain('data-row-id="tool-row-one"')
  expect(html).toContain('data-tool-status="running"')
  expect(html).toContain('data-status="running"')
  expect(html).toContain("Đang xin quyền ghi vào thư mục D:\\outside\\approved-dir")
  expect(html).toContain('class="tool-row workspace-access-inline" role="status"')
  expect(html).toContain('class="tool-heading__primary workspace-access-inline__title"')
  expect(html).not.toContain('data-tool-icon="shield-question"')
  expect(html).not.toContain("workspace-access-prompt__icon")
  expect(html).toContain("Yêu cầu từ Agent")
  expect(html).toContain('data-panel="approval" aria-expanded="false"')
  expect(html).not.toContain('class="workspace-access-prompt"')
  expect(html).not.toContain("workspace-access-inline__actions")
  expect(html.indexOf('class="composer-tool-pill"')).toBeGreaterThan(html.indexOf('class="chat-transcript-region"'))
  expect(html.indexOf('class="composer-tool-pill"')).toBeGreaterThan(html.indexOf('class="composer-shell chat-composer"'))
})

test("workspace consent popup keeps the tool correlation and reason", () => {
  const html = renderToStaticMarkup(<WorkspaceAccessPrompt approvals={[{
    ...approval, reason: "Cần sửa cấu hình ngoài workspace",
  }]} onDecision={() => {}}/>)
  expect(html).toContain('role="dialog"')
  expect(html).toContain('data-tool-name="RequestWorkspaceAccess"')
  expect(html).toContain('data-request-id="req-one"')
  expect(html).toContain('data-tool-call-id="tool-call-one"')
  expect(html).toContain("Cần sửa cấu hình ngoài workspace")
  expect(html).toContain("Đang xin quyền ghi vào thư mục")
  expect(html).toContain(approval.path)
  expect(html).toContain('class="workspace-access-prompt__deny"')
  expect(html).toContain('class="workspace-access-prompt__allow"')
  expect(html).not.toContain("workspace-access-prompt__icon")
  expect(html).not.toContain("<svg")
})

test("Todo and workspace approval surface text uses 14px consistently", () => {
  const composerCss = readFileSync(resolve(import.meta.dir,
    "../../../package/chat-ui-react/src/presentation/chat_container/composer.css"), "utf8")
  const trayCss = readFileSync(resolve(import.meta.dir,
    "../../../package/chat-ui-react/src/presentation/chat_container/composer_tool_tray.css"), "utf8")
  const todoCss = readFileSync(resolve(import.meta.dir,
    "../../../package/chat-ui-react/src/presentation/tools/todo_write/todo_popup.css"), "utf8")
  expect(todoCss).toContain("font: 14px/1.45 var(--hh-interface-font)")
  expect(todoCss).not.toContain("todo-write-popup__digit")
  expect(todoCss).toMatch(/\.todo-write-popup__ring\s*\{[^}]*width: 21px;/)
  expect(todoCss).toMatch(/\.todo-write-popup__content\s*\{[^}]*font-size: 14px;/)
  expect(composerCss).toMatch(/\.workspace-access-prompt__message\s*\{[^}]*font: 500 14px\//)
  expect(composerCss).toMatch(/\.workspace-access-prompt__path\s*\{[^}]*font-size: 14px;/)
  expect(composerCss).toMatch(/\.workspace-access-prompt__reason\s*\{[^}]*font: 14px\//)
  expect(composerCss).toMatch(/\.workspace-access-prompt__actions button\s*\{[^}]*font: 500 14px\//)
  expect(trayCss).toMatch(/\.composer-tool-pill__item\s*\{[^}]*font: 500 14px\//)
})

test("workspace status has no transient consent controls", () => {
  const html = renderToStaticMarkup(<WorkspaceAccessInline
    payload={{ path: approval.path, status: "running" }} status="running"/>)
  expect(html).toContain("Đang xin quyền ghi vào thư mục D:\\outside\\approved-dir")
  expect(html).toContain('role="status"')
  expect(html).not.toContain("tool-indicator")
  expect(html).not.toContain("<svg")
  expect(html).not.toContain("workspace-access-inline__deny")
  expect(html).not.toContain("workspace-access-inline__allow")
})

test("approval is scoped to matching tool call; no row means no composer popup", () => {
  const wrong = { ...approval, requestId: "req-two", toolCallId: "different-tool" }
  const uncorrelated = { ...approval, requestId: "req-three", toolCallId: undefined }
  expect(approvalsForToolGroup([runningTool], [wrong, approval, uncorrelated])).toEqual([approval])
  expect(approvalsForToolGroup([], [approval])).toEqual([])
  const html = renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} renderBuffer={createChatRenderBuffer([
    { type: "reply", id: "answer", content: "No visible tool row" },
  ])} inputBuffer={{ push() {} }} pendingWorkspaceAccess={[approval]}/>)
  expect(html).not.toContain("workspace-access-prompt")
  expect(html).not.toContain('data-request-id="req-one"')
})

test("completed RequestWorkspaceAccess reports the final allow/deny result", () => {
  const buffer = createChatRenderBuffer([runningTool])
  expect(buffer.update("tool-row-one", {
    ...runningTool, payload: { path: approval.path, status: "completed", success: true },
    lifecycle: { status: "completed", startedAtMs: 1000, finishedAtMs: 2000 },
  })).toBe(true)
  const html = renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer}
    inputBuffer={{ push() {} }} pendingWorkspaceAccess={[]}/>)
  expect(html).toContain('data-tool-status="completed"')
  expect(html).toContain("Đã xin quyền ghi vào D:\\outside\\approved-dir (kết quả: đã cho phép)")
  expect(html).not.toContain("workspace-access-prompt")

  const direct = renderToStaticMarkup(renderTool("RequestWorkspaceAccess",
    { path: approval.path, status: "completed", success: false }, undefined, "completed"))
  expect(direct).toContain("(kết quả: từ chối)")
  const granted = renderToStaticMarkup(renderTool("RequestWorkspaceAccess",
    { path: approval.path, decision: "approved", success: true }, undefined, "completed"))
  expect(granted).toContain("Đã xin quyền ghi vào D:\\outside\\approved-dir (kết quả: đã cho phép)")
  const denied = renderToStaticMarkup(renderTool("RequestWorkspaceAccess",
    { path: approval.path, decision: "denied", success: false }, undefined, "completed"))
  expect(denied).toContain("Đã xin quyền ghi vào D:\\outside\\approved-dir (kết quả: từ chối)")
})
