// Codex-specific wire shaping lives in this plugin, not in HH Session.
// The gateway accepts Responses JSON; it does NOT translate Chat Completions.
const ALLOWED = new Set([
  "model", "input", "instructions", "tools", "tool_choice",
  "stream", "store", "reasoning", "service_tier", "include",
  "prompt_cache_key", "client_metadata", "text", "parallel_tool_calls",
]);
const SERVER_ITEM_ID = /^(?:rs|fc|resp|msg)_/;
// 9Router Codex registry: these models use the Responses Lite input prefix.
const RESPONSES_LITE_MODELS = new Set(["gpt-6.1-sol", "gpt-6-sol", "gpt-6-luna"]);
const HOSTED_TOOL_TYPES = new Set([
  "image_generation", "web_search", "web_search_preview", "file_search",
  "computer", "computer_use_preview", "code_interpreter", "mcp",
  "local_shell", "tool_search", "namespace", "custom",
]);

function stripUnsupportedPatterns(value) {
  if (Array.isArray(value)) return value.map(stripUnsupportedPatterns);
  if (!value || typeof value !== "object") return value;
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "pattern" && typeof item === "string" && item.includes("\\p{")) continue;
    result[key] = stripUnsupportedPatterns(item);
  }
  return result;
}

function normalizeTools(tools) {
  if (!Array.isArray(tools)) return undefined;
  return tools.map((tool) => {
    if (!tool || typeof tool !== "object") throw new Error("Invalid tool definition");
    if (tool.type !== "function") {
      if (!HOSTED_TOOL_TYPES.has(tool.type)) throw new TypeError("Unsupported Codex tool type");
      return tool;
    }
    const fn = tool.function || tool;
    if (typeof fn.name !== "string" || !fn.name.trim()) throw new Error("Invalid function name");
    const result = { type: "function", name: fn.name };
    if (typeof fn.description === "string") result.description = fn.description;
    result.parameters = stripUnsupportedPatterns(fn.parameters || { type: "object", properties: {} });
    if (typeof fn.strict === "boolean") result.strict = fn.strict;
    return result;
  });
}

export function upstreamModelId(model) {
  let upstream = model.startsWith("codex/") ? model.slice(6) : model;
  // 9Router [1m] and -review names are virtual aliases, not upstream IDs.
  upstream = upstream.replace(/\[1m\]$/, "");
  if (upstream.endsWith("-review") && upstream !== "codex-auto-review") {
    upstream = upstream.slice(0, -"-review".length);
  }
  return upstream;
}

export function isResponsesLiteModel(model) {
  return RESPONSES_LITE_MODELS.has(upstreamModelId(model));
}

export function toCodexRequest(request) {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw new Error("Responses request must be a JSON object");
  }
  if (typeof request.model !== "string" || !request.model.trim()) {
    throw new Error("Responses request requires a model");
  }
  const output = {};
  for (const key of ALLOWED) {
    if (request[key] !== undefined) output[key] = structuredClone(request[key]);
  }
  output.model = upstreamModelId(output.model);
  if (!output.model.trim()) throw new Error("Empty upstream Codex model name");
  output.stream = true;
  output.store = false;
  if (typeof output.input === "string") {
    output.input = [{ role: "user", content: [{ type: "input_text", text: output.input }] }];
  }
  if (!Array.isArray(output.input) || !output.input.length) {
    throw new Error("Responses request requires non-empty input");
  }
  output.input = output.input.filter((item) => {
    if (typeof item === "string") return !SERVER_ITEM_ID.test(item);
    if (!item || typeof item !== "object" || Array.isArray(item)) return true;
    if (item.type === "item_reference") return false;
    // Stateless reasoning requires the *original* output item, including its
    // server ID and opaque encrypted_content. Only local input messages should
    // have borrowed server IDs stripped, never replayed provider output.
    const nativeResponseItem = item.type === "reasoning"
      || item.type === "function_call"
      || (item.type === "message" && item.role === "assistant");
    if (!nativeResponseItem && typeof item.id === "string"
        && SERVER_ITEM_ID.test(item.id)) delete item.id;
    if (item.role === "system") item.role = "developer";
    return true;
  });
  if (!output.input.length) throw new Error("Responses input contained only server-side references");
  if (output.tools !== undefined) output.tools = normalizeTools(output.tools);
  if (output.reasoning && typeof output.reasoning === "object") {
    if (!isResponsesLiteModel(output.model) && !output.reasoning.summary) {
      output.reasoning.summary = "auto";
    }
    if (output.reasoning.effort && output.reasoning.effort !== "none") {
      output.include = Array.from(new Set([
        ...(Array.isArray(output.include) ? output.include : []),
        "reasoning.encrypted_content",
      ]));
    }
  }
  if (output.service_tier && output.service_tier !== "priority") {
    if (output.service_tier === "fast") output.service_tier = "priority";
    else delete output.service_tier;
  }
  if (isResponsesLiteModel(output.model)) {
    // Codex Responses Lite transports tools + instructions as developer input
    // prefix items rather than the usual top-level Responses fields.
    const prefix = [];
    if (!output.input.some((item) => item?.type === "additional_tools")) {
      prefix.push({
        type: "additional_tools",
        role: "developer",
        tools: Array.isArray(output.tools) ? output.tools : [],
      });
      if (typeof output.instructions === "string" && output.instructions.trim()) {
        prefix.push({
          type: "message", role: "developer",
          content: [{ type: "input_text", text: output.instructions }],
        });
      }
    }
    output.input.unshift(...prefix);
    output.instructions = "";
    output.tools = null;
    output.tool_choice ||= "auto";
    output.parallel_tool_calls = false;
    output.reasoning = {
      ...(output.reasoning || { effort: "medium" }),
      context: "all_turns",
    };
    if (output.reasoning.effort && output.reasoning.effort !== "none") {
      output.include = Array.from(new Set([
        ...(Array.isArray(output.include) ? output.include : []),
        "reasoning.encrypted_content",
      ]));
    }
  } else {
    delete output.parallel_tool_calls;
  }
  return output;
}
