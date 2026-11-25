// One catalog entry per model family. The selected reasoning effort is resolved
// to the upstream tier in translate.ts.
// Context limit and Harness compact threshold are two independent, explicitly
// configured values. Harness compact thresholds below are explicitly set to
// 80% of each context window, rounded down to a whole token (not computed at runtime).
// Do NOT import the Antigravity IDE's cpLimit/cpThreshold as Harness policy:
// this gateway does not run the IDE's checkpoint/compression lifecycle.
// Sources: Google Gemini model cards and observed Antigravity IDE model catalog:
// https://github.com/AGI-is-going-to-arrive/Antigravity-Context-Window-Monitor
// The retained Claude 4.6 catalog profile is 250K; 1M beta API availability
// must not be assumed for this Antigravity gateway.
const choices = [
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon", levels: ["low", "medium", "high"], default: "medium", contextLimit: 1_048_576, compactThreshold: 838_860 },
  { id: "gemini-4-argon", name: "Gemini 4 Argon", levels: ["low", "medium", "high"], default: "medium", contextLimit: 1_048_576, compactThreshold: 838_860 },
  { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", levels: ["low", "medium", "high"], default: "medium", contextLimit: 1_048_576, compactThreshold: 838_860 },
  { id: "gemini-3.7-flash", name: "Gemini 3.7 Flash", levels: ["low", "medium", "high"], default: "medium", contextLimit: 1_048_576, compactThreshold: 838_860 },
  { id: "gemini-3.6-flash", name: "Gemini 3.6 Flash", levels: ["low", "medium", "high"], default: "medium", contextLimit: 1_048_576, compactThreshold: 838_860 },
  { id: "gemini-3.1-pro", name: "Gemini 3.1 Pro", levels: ["low", "high"], default: "high", contextLimit: 1_048_576, compactThreshold: 838_860 },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", levels: ["low", "medium", "high"], default: "high", contextLimit: 1_000_000, compactThreshold: 800_000 },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", levels: ["low", "medium", "high"], default: "high", contextLimit: 1_000_000, compactThreshold: 800_000 },
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", levels: [], default: undefined, contextLimit: 250_000, compactThreshold: 200_000 },
  { id: "claude-opus-4-6-thinking", name: "Claude Opus 4.6 (Thinking)", levels: [], default: undefined, contextLimit: 250_000, compactThreshold: 200_000 },
  { id: "gpt-oss-120b-medium", name: "GPT-OSS 120B", levels: [], default: undefined, contextLimit: 131_072, compactThreshold: 104_857 },
] as const

export function extensionModels(endpoint: string | number = "http://127.0.0.1:20128/v1/antigravity/responses") {
  return choices.map(model => ({
    model_id: "antigravity/" + model.id, name: model.name,
    reasoning_efforts: [...model.levels],
    ...(model.default === undefined ? {} : { reasoning_effort: model.default }),
    active_endpoint: typeof endpoint === "number" ? `http://127.0.0.1:${endpoint}/v1/responses` : endpoint,
    credential_id: "antigravity/local",
    provider_id: "antigravity",
    protocol_id: "antigravity_responses",
    transport_id: "http_sse",
    multimodal: ["image"],
    include_thinking_in_history: false,
    transcript: false,
    context_limit: model.contextLimit,
    compact_threshold: model.compactThreshold,
  }))
}
