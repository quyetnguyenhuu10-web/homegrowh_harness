/**
 * @shared-leaf-reason: The Codex gateway's wire policy, the plugin's published
 * model catalog, and the standalone model compatibility entry consume the
 * same immutable model selection. This leaf contains data only, never OAuth,
 * WebSocket state, or a second model registry.
 * @shared-leaf-alternatives: A plugin-specific model clone or a direct leaf to
 * WebSocket import makes unrelated consumers depend on the transport owner.
 */
export const CODEX_COMPACTION_TEST_MODEL_ID = "codex/gpt_test_compaction";
export const CODEX_COMPACTION_TEST_UPSTREAM_MODEL_ID = "gpt-5.6-luna";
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
  { model_id: CODEX_COMPACTION_TEST_MODEL_ID, name: "gpt_test_compaction",
    reasoning_efforts: ["low", "medium", "high", "xhigh"],
    context_limit: 20000, compact_threshold: 16000 },
]);

/** Pure catalog projection; the extension owns the active runtime and OAuth. */
export function extensionModels(endpoint = "http://127.0.0.1:20128/v1/responses") {
  return CODEX_MODEL_SELECTION.map(model => ({
    ...model,
    reasoning_efforts: [...model.reasoning_efforts],
    active_endpoint: endpoint,
    credential_id: "codex-gateway/local",
    provider_id: "codex-gateway",
    protocol_id: "mock_responses",
    transport_id: "http_sse" as const,
    multimodal: ["image"],
    include_thinking_in_history: true,
    transcript: false,
    reasoning_effort: "medium",
    context_limit: "context_limit" in model ? model.context_limit : 872000,
    compact_threshold: "compact_threshold" in model ? model.compact_threshold : 697600,
  }));
}
