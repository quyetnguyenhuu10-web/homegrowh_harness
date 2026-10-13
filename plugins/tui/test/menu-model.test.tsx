/** @jsxImportSource @opentui/solid */

import { testRender } from "@opentui/solid"
import { expect, test } from "bun:test"
import { ModelMenu, searchModels, type ModelMenuItem } from "../src/menu_model/index.js"

const models: ModelMenuItem[] = [
  { model_id: "gateway/gpt-6", name: "GPT 6", provider: "OpenAI", context_limit: 128000 },
  { model_id: "gateway/gpt-6-large", name: "GPT 6 Extended", provider: "OpenAI", context_limit: 1000000 },
  { model_id: "anthropic/sonnet", name: "Claude Sonnet", provider: "Anthropic" },
  { model_id: "google/gemini", name: "Gemini Pro", provider: "Google" },
  { model_id: "deepseek/r1", name: "DeepSeek R1", provider: "DeepSeek" },
]

test("model search finds names, providers and IDs with fuzzy and accent-insensitive matching", () => {
  expect(searchModels(models, "openai")).toHaveLength(2)
  expect(searchModels(models, "gpt 6")).toHaveLength(2)
  expect(searchModels(models, "dsr").map((item) => item.model_id)).toEqual(["deepseek/r1"])
  expect(searchModels(models, "anthropic sonnet").map((item) => item.model_id)).toEqual(["anthropic/sonnet"])
  expect(searchModels(models, "no-match-zzzz")).toEqual([])
  expect(searchModels([{ model_id: "m", name: "Mô hình", provider: "demo" }], "mo hinh")).toHaveLength(1)
  expect(searchModels(models, "")).toEqual(models)
})

test("standalone menu searches, navigates, selects, shows empty state and closes", async () => {
  const selected: string[] = []
  let closed = 0
  const ui = await testRender(() => <ModelMenu
    models={models}
    selectedModelId="gateway/gpt-6"
    maxVisibleModels={3}
    onSelect={(model) => selected.push(model.model_id)}
    onClose={() => { closed++ }}
  />, { width: 100, height: 30 })
  try {
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("Select model")
    expect(ui.captureCharFrame()).toContain("✓ Current")
    expect(ui.captureCharFrame()).toContain("OPENAI")

    await ui.mockInput.typeText("deepseek")
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("DeepSeek R1")
    expect(ui.captureCharFrame()).not.toContain("Claude Sonnet")
    ui.mockInput.pressEnter()
    await ui.renderOnce()
    expect(selected).toEqual(["deepseek/r1"])

    for (let i = 0; i < 8; i++) ui.mockInput.pressBackspace()
    await ui.renderOnce()
    ui.mockInput.pressArrow("down")
    ui.mockInput.pressEnter()
    await ui.renderOnce()
    expect(selected).toEqual(["deepseek/r1", "gateway/gpt-6-large"])

    await ui.mockInput.typeText("zzzzz")
    await ui.renderOnce()
    expect(ui.captureCharFrame()).toContain("No matching models")
    ui.mockInput.pressEnter()
    expect(selected).toHaveLength(2)

    ui.mockInput.pressEscape()
    // Raw ESC is ambiguous with the start of an ANSI sequence until its parser timeout.
    await Bun.sleep(80)
    await ui.renderOnce()
    expect(closed).toBe(1)
  } finally {
    ui.renderer.destroy()
  }
})

test("a mouse click selects the exact model from a provider group", async () => {
  const selected: string[] = []
  const ui = await testRender(() => <ModelMenu
    models={models}
    selectedModelId="gateway/gpt-6"
    maxVisibleModels={5}
    onSelect={(model) => selected.push(model.model_id)}
  />, { width: 100, height: 32 })
  try {
    await ui.renderOnce()
    const row = ui.renderer.root.findDescendantById("menu-model-item-gateway/gpt-6-large")
    expect(row).not.toBeNull()
    await ui.mockMouse.click(row!.x + 3, row!.y)
    await ui.renderOnce()
    expect(selected).toEqual(["gateway/gpt-6-large"])
  } finally {
    ui.renderer.destroy()
  }
})

test("model ID lines align with model names for both highlighted and ordinary rows", async () => {
  const ui = await testRender(() => <ModelMenu
    models={[
      { model_id: "anthropic/claude-sonnet", name: "Claude Sonnet", provider: "Anthropic" },
      { model_id: "anthropic/claude-opus", name: "Claude Opus", provider: "Anthropic" },
    ]}
    selectedModelId="anthropic/claude-opus"
    onSelect={() => {}}
  />, { width: 100, height: 30 })
  try {
    await ui.renderOnce()
    const rows = ui.captureCharFrame().split("\n")
    for (const [name, id] of [
      ["Claude Sonnet", "anthropic/claude-sonnet"],
      ["Claude Opus", "anthropic/claude-opus"],
    ]) {
      const title = rows.find((line) => line.includes(name))
      const detail = rows.find((line) => line.includes(id))
      expect(title).toBeDefined()
      expect(detail).toBeDefined()
      expect(title?.indexOf(name)).toBe(detail?.indexOf(id))
    }
  } finally {
    ui.renderer.destroy()
  }
})

test("pagination stays close to the footer separator", async () => {
  const catalog = Array.from({ length: 27 }, (_, index) => ({
    model_id: `model-${index + 1}`,
    name: `Model ${index + 1}`,
    provider: "Gateway",
  }))
  const ui = await testRender(() => <ModelMenu
    models={catalog}
    selectedModelId="model-1"
    onSelect={() => {}}
  />, { width: 85, height: 30 })
  try {
    await ui.renderOnce()
    const rows = ui.captureCharFrame().split("\n")
    const page = rows.findIndex((row) => /1–\d+ of 27/.test(row))
    const rule = rows.findIndex((row, index) => index > page && row.includes("─".repeat(10)))
    expect(page).toBeGreaterThanOrEqual(0)
    expect(rule - page).toBe(1)
  } finally {
    ui.renderer.destroy()
  }
})
