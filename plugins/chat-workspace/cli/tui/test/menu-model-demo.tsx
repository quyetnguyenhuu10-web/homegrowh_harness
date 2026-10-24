/** @jsxImportSource @opentui/solid */

import { createCliRenderer } from "@opentui/core"
import { render } from "@opentui/solid"
import { createSignal } from "solid-js"

import { ModelMenu, type ModelMenuItem } from "../src/menu_model/index.js"

// Standalone preview catalog. It never reads/writes settings or talks to Host.
const models: ModelMenuItem[] = [
  { provider: "OpenAI", name: "GPT-6 Sol", model_id: "codex/gpt-6-sol", context_limit: 128000 },
  { provider: "OpenAI", name: "GPT-6 Sol (1M)", model_id: "codex/gpt-6-sol[1m]", context_limit: 1000000 },
  { provider: "OpenAI", name: "GPT-6 Astra", model_id: "codex/gpt-6-astra", context_limit: 128000 },
  { provider: "OpenAI", name: "GPT-6 Luna", model_id: "codex/gpt-6-luna", context_limit: 128000 },
  { provider: "OpenAI", name: "GPT-5.6 Sol", model_id: "gpt-5.6-sol", context_limit: 1050000 },
  { provider: "Anthropic", name: "Claude Sonnet", model_id: "anthropic/claude-sonnet" },
  { provider: "Anthropic", name: "Claude Opus", model_id: "anthropic/claude-opus" },
  { provider: "Google", name: "Gemini Pro", model_id: "google/gemini-pro" },
  { provider: "Google", name: "Gemini Flash", model_id: "google/gemini-flash" },
  { provider: "DeepSeek", name: "DeepSeek R1", model_id: "deepseek/deepseek-reasoner" },
  { provider: "DeepSeek", name: "DeepSeek V3", model_id: "deepseek/deepseek-chat" },
  { provider: "Bonsai", name: "Bonsai 2", model_id: "bonsai/bonsai-2" },
  { provider: "Local", name: "Qwen Coder", model_id: "local/qwen-coder" },
  { provider: "Local", name: "Llama Instruct", model_id: "local/llama-instruct" },
]

const renderer = await createCliRenderer({
  targetFps: 30,
  gatherStats: false,
  exitOnCtrlC: true,
  clearOnShutdown: true,
  useMouse: true,
  backgroundColor: "#0b0d10",
})

function Demo() {
  const [current, setCurrent] = createSignal("codex/gpt-6-sol")
  return (
    <box width="100%" height="100%" backgroundColor="#0b0d10"
      flexDirection="column" alignItems="center" justifyContent="center"
    >
      <ModelMenu models={models} selectedModelId={current()}
        onSelect={(model) => setCurrent(model.model_id)}
        onClose={() => renderer.destroy()} />
      <box marginTop={1}>
        <text fg="#98a3ff">Selected (demo only): {current()}</text>
      </box>
    </box>
  )
}

await render(() => <Demo />, renderer)
