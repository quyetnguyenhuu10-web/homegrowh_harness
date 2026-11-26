import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { ExtensionDeployPrompt } from "../../package/chat-ui-react/src/presentation/chat_container/extension_deploy_prompt.js"

const approval = { requestId: "conv:send:7:0", conversationId: "conv", sendId: "send",
  toolCallId: "provider-call-17", extensionId: "example-panel", install: false }

test("ExtensionDeploy consent popup identifies the exact tool call and publish-only choice", () => {
  const html = renderToStaticMarkup(<ExtensionDeployPrompt approvals={[approval]}/>)
  expect(html).toContain('role="dialog"')
  expect(html).toContain('data-tool-name="ExtensionDeploy"')
  expect(html).toContain('data-tool-call-id="provider-call-17"')
  expect(html).toContain("example-panel")
  expect(html).toContain("chưa cài đặt")
  expect(html).toContain("Cho phép")
  expect(html).toContain("Từ chối")
})

test("deploy-with-install states the additional permission explicitly", () => {
  const html = renderToStaticMarkup(<ExtensionDeployPrompt
    approvals={[{ ...approval, install: true }]}/>)
  expect(html).toContain("cài đặt")
  expect(html).not.toContain("chưa cài đặt")
})
