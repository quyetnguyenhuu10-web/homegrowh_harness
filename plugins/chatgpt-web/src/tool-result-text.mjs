import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

// Same rule document that Session V2 gives to model_protocol::tool_results.
// The browser MCP side normally receives an already-projected string from
// Session V2. Never run the projection twice on such a string: a read file can
// itself contain JSON that happens to look like a tool-result envelope.
const RULES_URL = new URL("../../../configs/tool_results.json", import.meta.url);
const MISSING = Symbol("missing-tool-result-path");

function select(value, path) {
  for (const step of path) {
    if (typeof step === "string" && value !== null &&
        typeof value === "object" && !Array.isArray(value) &&
        Object.hasOwn(value, step)) value = value[step];
    else if (Number.isSafeInteger(step) && step >= 0 &&
        Array.isArray(value) && step < value.length) value = value[step];
    else return MISSING;
  }
  return value;
}

function matchesType(value, kind) {
  if (kind === "null") return value === null;
  if (kind === "array") return Array.isArray(value);
  if (kind === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  if (kind === "number") return typeof value === "number";
  return typeof value === kind;
}

function validatePath(path) {
  if (!Array.isArray(path) || path.some(step =>
    !(typeof step === "string" || (Number.isSafeInteger(step) && step >= 0))))
    throw new TypeError("Invalid tool-result projection path");
}

function validateRules(configuration) {
  if (!configuration || typeof configuration !== "object" ||
      Array.isArray(configuration) || Object.keys(configuration).length !==
        (Object.hasOwn(configuration, "format") ? 3 : 2) ||
      !Array.isArray(configuration.rules) || !Array.isArray(configuration.remove_fields) ||
      configuration.remove_fields.some(field => typeof field !== "string"))
    throw new TypeError("Invalid tool-result projection rules");
  if (Object.hasOwn(configuration, "format") &&
      !["tagged_text_v1", "concise_text_v1"].includes(configuration.format))
    throw new TypeError("Invalid tool-result projection format");
  for (const rule of configuration.rules) {
    if (!rule || typeof rule !== "object" || Object.keys(rule).length !== 2 ||
        !Array.isArray(rule.when)) throw new TypeError("Invalid tool-result projection rule");
    validatePath(rule.text);
    for (const predicate of rule.when) {
      if (!predicate || typeof predicate !== "object" || Object.keys(predicate).length !== 2)
        throw new TypeError("Invalid tool-result predicate");
      validatePath(predicate.path);
      const operator = Object.keys(predicate).find(name => name !== "path");
      if (!(operator === "equals" || (operator === "exists" && typeof predicate.exists === "boolean") ||
            (operator === "type" && ["null", "boolean", "number", "string", "array", "object"].includes(predicate.type)) ||
            (operator === "length" && Number.isSafeInteger(predicate.length) && predicate.length >= 0)))
        throw new TypeError("Invalid tool-result predicate operator");
    }
  }
}

function accepts(predicate, input) {
  const value = select(input, predicate.path);
  if (Object.hasOwn(predicate, "exists")) return (value !== MISSING) === predicate.exists;
  if (value === MISSING) return false;
  if (Object.hasOwn(predicate, "equals")) return isDeepStrictEqual(value, predicate.equals);
  if (Object.hasOwn(predicate, "type")) return matchesType(value, predicate.type);
  return Array.isArray(value) && value.length === predicate.length;
}

function stripDisplayFields(value, fields) {
  let changed = false;
  if (value && typeof value === "object") {
    if (!Array.isArray(value)) for (const field of fields) {
      if (Object.hasOwn(value, field)) { delete value[field]; changed = true; }
    }
    for (const child of Object.values(value)) {
      changed = stripDisplayFields(child, fields) || changed;
    }
  }
  return changed;
}

function xmlEscape(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("\r", "&#13;");
}

function xmlSafe(value) {
  return !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value);
}

function taggedValue(value, tag = "tool_result", attrs = ' format="tagged_text_v1"', depth = 0) {
  if (depth > 128) throw new TypeError("Tool-result JSON nesting exceeds tagged text depth limit");
  const kind = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  const type = kind === "object" ? "object" : kind;
  const control = kind === "string" && !xmlSafe(value);
  const header = `<${tag}${attrs} type="${type}"${control ? ' encoding="json"' : ""}>`;
  let body;
  if (kind === "object") {
    const fields = Object.entries(value).map(([key, entry]) => {
      if (/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key))
        return taggedValue(entry, key, "", depth + 1);
      const name = xmlSafe(key) ? ` name="${xmlEscape(key)}"`
        : ` name_json="${xmlEscape(JSON.stringify(key))}"`;
      return taggedValue(entry, "field", name, depth + 1);
    });
    body = fields.length ? `\n${fields.join("\n")}\n` : "";
  } else if (kind === "array") {
    const items = value.map((entry, i) => taggedValue(entry, "item", ` index="${i}"`, depth + 1));
    body = items.length ? `\n${items.join("\n")}\n` : "";
  } else if (kind === "string") body = xmlEscape(control ? JSON.stringify(value) : value);
  else body = String(value);
  return `${header}${body}</${tag}>`;
}

const modelNoise = new Set([
  "call_id", "callId", "ansiOutput",
  "terminalOutput", "modelText", "requestId", "request_id", "timestamp",
  "startedAt", "finishedAt", "durationMs", "elapsedMs", "pty", "pid", "stackTrace",
  "transportId", "sessionId", "createdAt", "updatedAt",
]);

function modelFields(source, depth = 0) {
  if (Array.isArray(source)) return source.map(item => modelFields(item, depth + 1));
  if (!source || typeof source !== "object") return source;
  const error = Object.hasOwn(source, "message") && Object.hasOwn(source, "type");
  return Object.fromEntries(Object.entries(source).filter(([key]) =>
    !modelNoise.has(key) && !((key === "tool" || key === "version") &&
      (Object.hasOwn(source, "call_id") || Object.hasOwn(source, "callId"))) &&
    !(error && (key === "source" || key === "operation")))
    .map(([key, value]) => [key, modelFields(value, depth + 1)]));
}

function compactBody(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    if (typeof value.modelText === "string") return value.modelText;
  }
  const result = modelFields(value);
  if (result && typeof result === "object" && !Array.isArray(result)) {
    if (Object.keys(result).length === 0) return "ok";
    if (Object.keys(result).length === 1 && typeof result.output === "string") {
      let text = result.output;
      if (value?.metadata && typeof value.metadata === "object") {
        if (value.metadata.exitCode !== undefined && value.metadata.exitCode !== null)
          text += (text && !text.endsWith("\n") ? "\n" : "")
            + `exitCode: ${JSON.stringify(value.metadata.exitCode)}\n`;
        if (value.metadata.truncated === true) text += "\n(Output truncated)\n";
      }
      return text;
    }
  }
  return typeof result === "string" ? result : JSON.stringify(result, null, 2);
}

function conciseText(value) {
  if (!value || typeof value !== "object" || !Array.isArray(value.results))
    return compactBody(value);
  if (value.results.length === 0) return "No results";
  return value.results.map((entry, index) => {
    let result;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) result = compactBody(entry);
    else if (entry.ok === false && entry.error != null) {
      const text = Array.isArray(entry.error.data) && entry.error.data.find(item =>
        item && typeof item.modelText === "string");
      result = text ? text.modelText : compactBody(entry.error);
    } else if (Object.hasOwn(entry, "value")) result = compactBody(entry.value);
    else result = compactBody(entry);
    return (value.results.length > 1 ? `result ${index + 1}:\n` : "") + result;
  }).join("\n\n");
}

/** JS parity for Harness's JSON DSL, only for an ORIGINAL unprojected payload. */
export function projectRawToolResultText(content, configuration =
  JSON.parse(readFileSync(RULES_URL, "utf8"))) {
  validateRules(configuration);
  if (typeof content !== "string") throw new TypeError("Tool result content must be text");
  let input;
  try { input = JSON.parse(content); }
  catch { return content; }
  if (configuration.format === "tagged_text_v1") {
    stripDisplayFields(input, configuration.remove_fields);
    return taggedValue(input);
  }
  if (configuration.format === "concise_text_v1") {
    for (const [index, rule] of configuration.rules.entries()) {
      if (!rule.when.every(predicate => accepts(predicate, input))) continue;
      const selected = select(input, rule.text);
      if (typeof selected !== "string")
        throw new TypeError(`Tool-result rule ${index} matched a non-text path`);
      return selected;
    }
    stripDisplayFields(input, configuration.remove_fields);
    return conciseText(input);
  }
  for (const [index, rule] of configuration.rules.entries()) {
    if (!rule.when.every(predicate => accepts(predicate, input))) continue;
    const selected = select(input, rule.text);
    if (typeof selected !== "string")
      throw new TypeError(`Tool-result rule ${index} matched a non-text path`);
    return selected;
  }
  return stripDisplayFields(input, configuration.remove_fields)
    ? JSON.stringify(input) : content;
}

/** Responses string outputs are already projected by Session V2. Objects aren't. */
export function modelTextFromToolOutput(output) {
  if (typeof output === "string") return output;
  return projectRawToolResultText(JSON.stringify(output ?? null));
}

/** MCP's public result always uses text content, without changing native image blocks. */
export function asMcpToolResult(result) {
  if (result && typeof result === "object" && Array.isArray(result.content)) return result;
  return { content: [{ type: "text", text: modelTextFromToolOutput(result) }] };
}
