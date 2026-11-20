import { test } from "node:test"
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { TerminalUnsandboxedPrompt } from "../dist/presentation/chat_container/terminal_unsandboxed_prompt.js"

test("TerminalRun approval displays a real command preview and matching tool identity", () => {
  const html = renderToStaticMarkup(createElement(TerminalUnsandboxedPrompt, {
    approvals: [{
      requestId: "conv:send:1:0:terminal:2", conversationId: "conv", sendId: "send",
      toolCallId: "provider-tool", childId: "execute-child", childIndex: 2,
      commands: ["echo one", "echo two && echo three"],
    }],
  }))
  assert.match(html, /data-tool-name="TerminalRun"/)
  assert.match(html, /data-tool-call-id="provider-tool"/)
  assert.match(html, /data-child-index="2"/)
  assert.match(html, /Chạy ngoài sandbox/)
  assert.match(html, /Execute: execute-child/)
  assert.match(html, /echo one/)
  assert.match(html, /echo two &amp;&amp; echo three/)
  assert.match(html, /Từ chối/)
  assert.match(html, /Cho phép/)
})

test("TerminalRun approval never interprets command text as HTML", () => {
  const html = renderToStaticMarkup(createElement(TerminalUnsandboxedPrompt, {
    approvals: [{
      requestId: "one", conversationId: "conv", sendId: "send",
      toolCallId: "tool", commands: ["echo <script>alert(1)</script>"],
    }],
  }))
  assert.doesNotMatch(html, /<script>/)
  assert.match(html, /&lt;script&gt;/)
  assert.equal(renderToStaticMarkup(createElement(TerminalUnsandboxedPrompt, {
    approvals: [],
  })), "")
})
