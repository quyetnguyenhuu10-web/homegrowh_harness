// A narrow, stateless adapter for the documented ChatGPT plan-usage Responses route.
// The caller owns compaction, tool execution and context policy. Never synthesize
// or replay a tool call, and never drop encrypted reasoning output from history.
const ALLOWED = new Set([
  "model", "input", "instructions", "tools", "tool_choice", "reasoning", "include",
  "prompt_cache_key", "text", "parallel_tool_calls", "stream", "store",
]);
const UNSUPPORTED = new Set([
  "background", "conversation", "max_output_tokens", "max_tool_calls", "metadata",
  "moderation", "multi_agent", "prompt", "previous_response_id", "safety_identifier",
  "temperature", "top_logprobs", "top_p", "truncation", "user", "service_tier",
  "prompt_cache_options", "prompt_cache_retention", "prompt_cache_breakpoint", "client_metadata",
]);
const HOSTED_TOOLS = new Set(["web_search", "web_search_preview", "file_search", "computer",
  "computer_use_preview", "code_interpreter", "mcp", "image_generation", "local_shell",
  "tool_search", "namespace", "custom"]);

export function toChatGptRequest(request) {
  if (!request || typeof request !== "object" || Array.isArray(request)) throw new TypeError("Responses request must be an object");
  if (typeof request.model !== "string" || !request.model.trim()) throw new TypeError("Responses request requires a model");
  const normalized = {};
  for (const [key, value] of Object.entries(request)) {
    if (UNSUPPORTED.has(key)) continue; // Plan usage route explicitly refuses these fields.
    if (!ALLOWED.has(key)) throw new TypeError(`Unsupported ChatGPT plan-usage request field: ${key}`);
    if (value !== undefined) normalized[key] = structuredClone(value);
  }
  if (typeof normalized.input === "string") {
    normalized.input = [{ role: "user", content: [{ type: "input_text", text: normalized.input }] }];
  }
  if (!Array.isArray(normalized.input) || !normalized.input.length) throw new TypeError("Responses request requires nonempty input");
  for (const item of normalized.input) {
    if (item?.role === "system") item.role = "developer";
  }
  if (Array.isArray(normalized.tools)) {
    normalized.tools = normalized.tools.map((tool) => {
      if (tool?.type !== "function") {
        if (HOSTED_TOOLS.has(tool?.type)) throw new TypeError(`Hosted tool ${tool.type} is not supported by ChatGPT plan usage`);
        throw new TypeError("Invalid function tool definition");
      }
      const fn = tool.function ?? tool;
      if (typeof fn.name !== "string" || !fn.name) throw new TypeError("Tool name is missing");
      return { type: "function", name: fn.name, description: fn.description ?? "",
        parameters: fn.parameters ?? { type: "object", properties: {} },
        ...typeof fn.strict === "boolean" ? { strict: fn.strict } : {} };
    });
  }
  if (normalized.reasoning && typeof normalized.reasoning === "object") {
    // Preserve encrypted reasoning output for a tool cycle with store:false.
    if (normalized.reasoning.effort && normalized.reasoning.effort !== "none") {
      normalized.include = [...new Set([...(normalized.include ?? []), "reasoning.encrypted_content"])];
      normalized.reasoning.summary ??= "concise";
    }
  }
  normalized.stream = true;
  normalized.store = false;
  return normalized;
}
