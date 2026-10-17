/** @jsxImportSource @opentui/solid */

import { BoxRenderable } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"

import { createChatContainer, createChatRenderBuffer, type ChatInput } from "../src/index.js"

test("composer sends the selected item values and clears input after Enter", async () => {
  const sent: ChatInput[] = []
  const ui = await testRender(() => createChatContainer({
    renderBuffer: createChatRenderBuffer(),
    inputBuffer: { push(input) { sent.push(input) } },
    composerItems: [
      { id: "model_id", label: "Model", options: [
        { label: "First", value: "first" },
        { label: "Second", value: "second" },
      ], selectedIndex: 1 },
      { id: "access", label: "Access", options: [
        { label: "Read only", value: "read_only" },
      ] },
    ],
  }), { width: 90, height: 16 })

  try {
    await ui.renderOnce()
    await ui.mockInput.typeText("hello")
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("hello")

    ui.mockInput.pressEnter()
    await ui.renderOnce()
    expect(sent).toMatchObject([{
      type: "send", text: "hello",
      items: { model_id: "second", access: "read_only" },
    }])
    expect(sent[0]?.id).toMatch(/^chat-input-[0-9a-f-]{36}-1$/)

    await ui.mockInput.typeText("again")
    ui.mockInput.pressEnter()
    await ui.renderOnce()
    expect(sent[1]).toMatchObject({
      type: "send", text: "again",
      items: { model_id: "second", access: "read_only" },
    })
    expect(sent[1]?.id).toBe(sent[0]?.id.replace(/-1$/, "-2"))
  } finally {
    ui.renderer.destroy()
  }
})

test("dependent selects ignore inherited property names with no explicitly supplied choices", async () => {
  const sent: ChatInput[] = []
  const ui = await testRender(() => createChatContainer({
    renderBuffer: createChatRenderBuffer(),
    inputBuffer: { push(input) { sent.push(input) } },
    composerItems: [
      { id: "parent", label: "Parent", options: [{ label: "opaque", value: "__proto__" }] },
      { id: "child", label: "Child", options: [], dependsOn: {
        id: "parent", optionsByValue: {}, selectedIndexByValue: {},
      } },
    ],
  }), { width: 90, height: 16 })
  try {
    await ui.renderOnce()
    expect(ui.captureCharFrame()).not.toContain("Child:")
    await ui.mockInput.typeText("hello")
    ui.mockInput.pressEnter()
    await ui.renderOnce()
    expect(sent[0]?.items).toEqual({ parent: "__proto__" })
  } finally { ui.renderer.destroy() }
})

test("dependent Reasoning menu appears only for supported models and sends the selected effort", async () => {
  const sent: ChatInput[] = []
  const ui = await testRender(() => createChatContainer({
    renderBuffer: createChatRenderBuffer(),
    inputBuffer: { push(input) { sent.push(input) } },
    menuData: {
      activeModelId: "thinking",
      activeAccessId: "read_only",
      models: [
        { model_id: "thinking", name: "Reasoning model", provider: "mock",
          reasoning_efforts: ["low", "high"], reasoning_effort: "high" },
        { model_id: "plain", name: "No reasoning", provider: "mock", reasoning_efforts: [] },
        { model_id: "different", name: "Different defaults", provider: "mock",
          reasoning_efforts: ["medium", "xhigh"], reasoning_effort: "medium" },
      ],
      accessOptions: [{ id: "read_only", description: "Read only" }],
      contextUsageBuffer: { value: () => ({ used: null, limit: 100000 }), subscribe: () => () => {} },
    },
  }), { width: 110, height: 19 })

  const clickItem = async (id: string) => {
    const node = ui.renderer.root.findDescendantById("chat-composer-item-" + id)
    expect(node).not.toBeNull()
    await ui.mockMouse.click(node!.x + 2, node!.y)
    await ui.renderOnce()
  }
  const chooseNext = async () => {
    ui.mockInput.pressArrow("down")
    ui.mockInput.pressEnter()
    await ui.renderOnce()
  }
  try {
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Reasoning: high")
    await ui.mockInput.typeText("one")
    ui.mockInput.pressEnter()
    await ui.renderOnce()
    expect(sent[0]?.items).toEqual({ model_id: "thinking", reasoning_effort: "high", access: "read_only" })

    await clickItem("model_id")
    await chooseNext()
    expect(ui.captureCharFrame()).not.toContain("Reasoning:")
    await ui.mockInput.typeText("two")
    ui.mockInput.pressEnter()
    await ui.renderOnce()
    expect(sent[1]?.items).toEqual({ model_id: "plain", access: "read_only" })

    await clickItem("model_id")
    await chooseNext()
    expect(ui.captureCharFrame()).toContain("Reasoning: medium")
    await clickItem("reasoning_effort")
    await chooseNext()
    expect(ui.captureCharFrame()).toContain("Reasoning: xhigh")
    await ui.mockInput.typeText("three")
    ui.mockInput.pressEnter()
    await ui.renderOnce()
    expect(sent[2]?.items).toEqual({ model_id: "different", reasoning_effort: "xhigh", access: "read_only" })
  } finally {
    ui.renderer.destroy()
  }
})

test("ChatContainer model search selects a model without losing the draft or reasoning defaults", async () => {
  const sent: ChatInput[] = []
  const ui = await testRender(() => createChatContainer({
    renderBuffer: createChatRenderBuffer(),
    inputBuffer: { push(input) { sent.push(input) } },
    menuData: {
      activeModelId: "gpt",
      activeAccessId: "read_only",
      models: [
        { model_id: "gpt", name: "GPT Sol", provider: "OpenAI",
          context_limit: 128000, reasoning_efforts: ["medium", "high"], reasoning_effort: "high" },
        { model_id: "sonnet", name: "Claude Sonnet", provider: "Anthropic",
          context_limit: 200000, reasoning_efforts: ["low", "high"], reasoning_effort: "low" },
        { model_id: "plain", name: "Plain Model", provider: "Local" },
      ],
      accessOptions: [{ id: "read_only", description: "Read only" }],
      contextUsageBuffer: { value: () => ({ used: null, limit: 128000 }), subscribe: () => () => {} },
    },
  }), { width: 110, height: 32 })

  const openPicker = async () => {
    const node = ui.renderer.root.findDescendantById("chat-composer-item-model_id")
    expect(node).not.toBeNull()
    await ui.mockMouse.click(node!.x + 2, node!.y)
    await ui.renderOnce()
  }

  try {
    await ui.renderOnce()
    await ui.mockInput.typeText("Keep this draft")
    await openPicker()
    expect(ui.captureCharFrame()).toContain("Search name, provider or model ID")
    expect(ui.captureCharFrame()).toContain("✓ Current")
    await ui.mockInput.typeText("sonnet")
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Claude Sonnet")
    expect(ui.captureCharFrame()).not.toContain("OPENAI")
    ui.mockInput.pressEnter()
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Model: Claude Sonnet")
    expect(ui.captureCharFrame()).toContain("Reasoning: low")
    expect(ui.captureCharFrame()).toContain("Keep this draft")
    ui.mockInput.pressEnter()
    await ui.renderOnce()
    expect(sent[0]).toMatchObject({
      text: "Keep this draft",
      items: { model_id: "sonnet", reasoning_effort: "low", access: "read_only" },
    })

    await openPicker()
    await ui.mockInput.typeText("not-a-model")
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("No matching models")
    ui.mockInput.pressEscape()
    await Bun.sleep(80)
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Model: Claude Sonnet")
    expect(ui.captureCharFrame()).not.toContain("No matching models")
    await ui.mockInput.typeText("Again")
    ui.mockInput.pressEnter()
    await ui.renderOnce()
    expect(sent[1]).toMatchObject({
      text: "Again",
      items: { model_id: "sonnet", reasoning_effort: "low", access: "read_only" },
    })
  } finally {
    ui.renderer.destroy()
  }
})

test.each([19, 32] as const)("model menu overlays the chat without moving the composer (%i lines)", async (height) => {
  const ui = await testRender(() => createChatContainer({
    renderBuffer: createChatRenderBuffer([{ type: "reply", id: "existing", content: "Conversation remains behind the picker" }]),
    inputBuffer: { push() {} },
    menuData: {
      activeModelId: "m1",
      models: [
        { model_id: "m1", name: "Model One", provider: "OpenAI" },
        { model_id: "m2", name: "Model Two", provider: "OpenAI" },
        { model_id: "m3", name: "Model Three", provider: "Anthropic" },
      ],
      accessOptions: [{ id: "read_only", description: "Read only" }],
      contextUsageBuffer: { value: () => ({ used: null, limit: 128000 }), subscribe: () => () => {} },
    },
  }), { width: 100, height })
  try {
    await ui.renderOnce()
    const scroll = ui.renderer.root.findDescendantById("chat-scroll")
    const modelControl = ui.renderer.root.findDescendantById("chat-composer-item-model_id")
    expect(scroll).not.toBeNull()
    expect(modelControl).not.toBeNull()
    const scrollHeight = scroll!.height
    const controlY = modelControl!.y
    await ui.mockMouse.click(modelControl!.x + 2, controlY)
    await ui.renderOnce()
    const panel = ui.renderer.root.findDescendantById("menu-model-panel")
    const overlay = ui.renderer.root.findDescendantById("chat-model-overlay")
    expect(panel).not.toBeNull()
    expect(overlay).not.toBeNull()
    expect(overlay).toBeInstanceOf(BoxRenderable)
    if (overlay instanceof BoxRenderable) expect(overlay.shouldFill).toBe(false)
    expect(overlay!.parent).toBe(scroll!.parent)
    expect(scroll!.height).toBe(scrollHeight)
    expect(modelControl!.y).toBe(controlY)
    expect(panel!.height).toBeLessThanOrEqual(18)
    expect(panel!.width).toBeLessThanOrEqual(76)
    expect(panel!.y).toBeGreaterThanOrEqual(0)
    expect(panel!.y + panel!.height).toBeLessThan(controlY)
    expect(ui.captureCharFrame()).toContain("Select model")
    expect(ui.captureCharFrame()).toContain("Model One")
    expect(ui.captureCharFrame()).toContain("Esc Close")
  } finally {
    ui.renderer.destroy()
  }
})
