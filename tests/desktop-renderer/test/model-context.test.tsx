import { selectionCore } from '../../../workspace-frontend/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { renderToStaticMarkup } from "react-dom/server"
import { ModelMenu } from "../../../package/chat-ui-react/src/presentation/menu_model/menu.public.js"
import { extensionModels } from "../../codex_gateway/dist/models.mjs"

test("model selection shows catalog context capacity below name, not provider", () => {
  const models = [
    { model_id: "gpt-a", name: "GPT A", provider: "Gateway A", context_limit: 128000 },
    { model_id: "gpt-b", name: "GPT B", provider: "Gateway B", context_limit: 1000000 },
    { model_id: "gpt-c", name: "GPT C", provider: "Gateway C", context_limit: 1050000 },
    { model_id: "gpt-d", name: "GPT D", provider: "Gateway D", context_limit: 64000 },
    { model_id: "gpt-e", name: "GPT E", provider: "Gateway E" },
  ]
  const html = renderToStaticMarkup(<ModelMenu searchModels={selectionCore.searchModels} models={models} selectedModelId="gpt-a"
    onSelect={() => undefined}/>)
  expect(html).toContain("Context 128K tokens")
  expect(html).toContain("Context 1M tokens")
  expect(html).toContain("Context 1.05M tokens")
  expect(html).toContain("Context 64K tokens")
  expect(html).toContain("Context chưa xác định")
  for (const model of models) expect(html).not.toContain(model.provider)
  expect((html.match(/model-dropup__option-meta/g) ?? [])).toHaveLength(models.length)
  expect((html.match(/model-dropup__option-name/g) ?? [])).toHaveLength(models.length)
})

test("Codex Gateway model titles remain clean after migration to extension RAM", () => {
  const settings = readFileSync(new URL("../../../configs/settings.toml", import.meta.url), "utf8")
  const models = extensionModels()
  // Seven selectable production models and one compaction-only test fixture.
  expect(models).toHaveLength(8)
  const standardModels = models.filter(model => model.model_id !== "codex/gpt_test_compaction")
  expect(standardModels).toHaveLength(7)
  const fixture = models.find(model => model.model_id === "codex/gpt_test_compaction")
  expect(fixture?.context_limit).toBe(20000)
  expect(fixture?.compact_threshold).toBe(16000)
  expect(settings).not.toContain('credential_id = "codex-gateway/local"')
  for (const model of standardModels) {
    expect(model.model_id).toMatch(/^codex\/[^"]+/)
    expect(model.active_endpoint).toBe("http://127.0.0.1:20128/v1/responses")
    expect(model.name).not.toStartWith("Codex Gateway - ")
    expect(model.context_limit).toBe(872000)
    expect(model.compact_threshold).toBe(697600)
  }
})
