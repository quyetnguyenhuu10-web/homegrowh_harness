// Model definitions belong to this extension, never to Chat Workspace,
// settings.toml or extension.toml. The Host requests an in-memory snapshot.
const models = Object.freeze([
  {
    model_id: "chatgpt-web-cos/native-mcp",
    name: "ChatGPT (experimental)",
    active_endpoint: "http://127.0.0.1:20132/v1/responses",
    credential_id: "chatgpt-web/local",
    multimodal: [],
    include_thinking_in_history: false,
    reasoning_efforts: [],
    context_limit: 500000,
    compact_threshold: 400000,
  },
  {
    model_id: "chatgpt-web-cos/default",
    name: "ChatGPT Web via Chat On Steroids (experimental tools)",
    active_endpoint: "http://127.0.0.1:20131/v1/responses",
    credential_id: "chatgpt-web/local",
    multimodal: [],
    include_thinking_in_history: false,
    reasoning_efforts: [],
    context_limit: 50000,
    compact_threshold: 42000,
  },
  {
    model_id: "chatgpt-web/gpt-5.6-sol",
    name: "ChatGPT Web — GPT-5.6 Sol",
    active_endpoint: "http://127.0.0.1:20130/v1/responses",
    credential_id: "chatgpt-web/local",
    multimodal: [],
    include_thinking_in_history: true,
    reasoning_effort: "medium",
    reasoning_efforts: ["medium", "high"],
    context_limit: 90000,
    compact_threshold: 76000,
  },
]);
export function extensionModels() {
  return models.map(model => ({ ...model, multimodal: [...model.multimodal],
    reasoning_efforts: [...model.reasoning_efforts] }));
}
