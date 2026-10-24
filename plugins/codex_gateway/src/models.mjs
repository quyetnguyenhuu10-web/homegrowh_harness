// Codex extension owns the complete model snapshot in RAM. No model entry
// belongs in configs/settings.toml or extension.toml.
export const CODEX_MODEL_SELECTION = Object.freeze([
  { model_id: "codex/gpt-6.1-sol", name: "GPT-6.1 Sol",
    reasoning_efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { model_id: "codex/gpt-6-astra", name: "GPT-6 Astra",
    reasoning_efforts: ["low", "medium", "high", "xhigh"] },
  { model_id: "codex/gpt-6-sol", name: "GPT-6 Sol",
    reasoning_efforts: ["low", "medium", "high", "xhigh"] },
  { model_id: "codex/gpt-6-luna", name: "GPT-6 Luna",
    reasoning_efforts: ["low", "medium", "high", "xhigh"] },
  { model_id: "codex/gpt-5.6-sol", name: "GPT-5.6 Sol",
    reasoning_efforts: ["low", "medium", "high", "xhigh"] },
  { model_id: "codex/gpt-5.6-terra", name: "GPT-5.6 Terra",
    reasoning_efforts: ["low", "medium", "high", "xhigh"] },
  { model_id: "codex/gpt-5.6-luna", name: "GPT-5.6 Luna",
    reasoning_efforts: ["low", "medium", "high", "xhigh"] },
]);
export function extensionModels() {
  return CODEX_MODEL_SELECTION.map(model => ({
    ...model,
    reasoning_efforts: [...model.reasoning_efforts],
    active_endpoint: "http://127.0.0.1:20128/v1/responses",
    credential_id: "codex-gateway/local",
    multimodal: ["image"],
    include_thinking_in_history: true,
    reasoning_effort: "medium",
    context_limit: 872000,
    compact_threshold: 697600,
  }));
}
