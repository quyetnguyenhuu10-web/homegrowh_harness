/**
 * Native MCP fork of Session V2's model_text formatting primitives.
 * @shared-leaf-reason: Independent native MCP server and downstream tool
 * adapters need one exact deterministic projection for opaque model-facing
 * results, media placeholders and six-field error causes. No Session state,
 * transport, credential, retry or provider operation is present.
 * @shared-leaf-alternatives: Giving the native MCP adapter an import from
 * Session V2's private C++ model_text source would cross runtime/library
 * boundaries. Copying formatting separately in each MCP adapter could
 * diverge on escaping, media size and error projections. Composition belongs
 * at the public caller; only the pure formatter is shared here.
 *
 * Source semantics: package/sessions_v2/src/model_text/{format_result,mcp,
 * ToolCatalog,model_text.public}.cpp, without any dependency on Session V2,
 * its history, model protocol, provider or tool-result DSL.
 *
 * Pure, deterministic projections: callers retain their structured results
 * separately. Never decode JSON-looking strings inside MCP content[].text.
 */

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function entries(value) {
  // nlohmann::json's default object ordering is lexicographic.
  return Object.entries(value).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0);
}

function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (record(value)) return Object.fromEntries(entries(value).map(([key, item]) =>
    [key, ordered(item)]));
  return value;
}

function json(value, pretty = false) {
  return JSON.stringify(ordered(value), null, pretty ? 2 : undefined);
}

function scalar(value) {
  return typeof value === "string" ? value : json(value);
}

function appendFields(out, value, depth = 0) {
  if (depth > 32) return out + "  ".repeat(depth) + "[nested value]\n";
  const pad = "  ".repeat(depth);
  if (record(value)) {
    for (const [key, item] of entries(value)) {
      if (["modelText", "ansiOutput", "terminalOutput"].includes(key)) continue;
      if (["image_url", "data_base64", "data"].includes(key) &&
          (typeof item === "string" && (key !== "data" || item.length > 200))) {
        out += pad + key + ": [image attachment]\n";
        continue;
      }
      out += pad + key + ":";
      if (record(item) || Array.isArray(item)) out = appendFields(out + "\n", item, depth + 1);
      else out += " " + scalar(item) + "\n";
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      out += pad + "-";
      if (record(item) || Array.isArray(item)) out = appendFields(out + "\n", item, depth + 1);
      else out += " " + scalar(item) + "\n";
    }
    return out;
  }
  return out + pad + scalar(value) + "\n";
}

function errorText(error, depth = 0) {
  if (!record(error)) return scalar(error);
  if (depth > 32) return "[nested error]\n";
  let out = "";
  for (const key of ["source", "operation", "type", "message"])
    if (typeof error[key] === "string") out += key + ": " + error[key] + "\n";
  if (Array.isArray(error.data))
    for (const datum of error.data) out += "detail: " +
      (typeof datum === "string" ? datum : json(withoutImageBytes(datum), true)) + "\n";
  if (Array.isArray(error.causes))
    for (const cause of error.causes) out += "cause:\n" + errorText(cause, depth + 1);
  return out || json(error, true);
}

function valueText(value) {
  if (record(value)) {
    if (typeof value.modelText === "string") return value.modelText;
    if (typeof value.output === "string") {
      let result = value.output;
      if (record(value.metadata) && value.metadata.exitCode !== undefined &&
          value.metadata.exitCode !== null)
        result += "\nexitCode: " + scalar(value.metadata.exitCode);
      return result;
    }
    if (Array.isArray(value.content)) {
      // Session V2 forwards images as provider parts. MCP also carries them as
      // native media blocks, never as base64 inside the model-facing string.
      const text = [];
      let allText = true;
      for (const part of value.content) {
        if (record(part) && part.type === "text" && typeof part.text === "string")
          text.push(part.text);
        else if (record(part) && (part.type === "image" || part.type === "input_image")) {
          allText = false;
          text.push("[image attached]");
        } else { allText = false; break; }
      }
      if (allText || text.length === value.content.length)
        return (value.isError === true ? "isError: true\n" : "") + text.join("\n");
    }
    return appendFields("", value);
  }
  if (Array.isArray(value)) return appendFields("", value);
  return scalar(value);
}

/** Parity with Session V2's format_result: authoritative modelText wins. */
export function formatResult(result) {
  if (!record(result)) return valueText(result);
  if (result.status === "error" && result.error != null)
    return "status: error\n" + errorText(result.error);
  if (typeof result.modelText === "string") return result.modelText;
  if (!Array.isArray(result.results)) return valueText(result);
  if (result.results.length === 0) return "No results";
  return result.results.map((entry, i) => {
    let prefix = result.results.length > 1 ? "result " + (i + 1) + ":\n" : "";
    if (!record(entry)) return prefix + valueText(entry);
    if (entry.error != null) {
      const partial = record(entry.error) && Array.isArray(entry.error.data)
        ? entry.error.data.find(x => record(x) && typeof x.modelText === "string") : null;
      return prefix + (partial ? partial.modelText : errorText(entry.error));
    }
    return prefix + valueText(Object.hasOwn(entry, "value") ? entry.value : entry);
  }).join("\n\n");
}

function xmlEscape(input, attribute = false) {
  let out = "";
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    if (ch === "&") out += "&amp;";
    else if (ch === "<") out += "&lt;";
    else if (ch === ">") out += "&gt;";
    else if (ch === "\r") out += "&#13;";
    else if (ch === "\n" && attribute) out += "&#10;";
    else if (ch === "\t" && attribute) out += "&#9;";
    else if (ch === '"' && attribute) out += "&quot;";
    else if (code < 0x20 && ch !== "\t" && ch !== "\n" || code === 0x7f)
      out += "\\u00" + code.toString(16).toUpperCase().padStart(2, "0");
    else out += ch;
  }
  return out;
}

function xmlTag(name, value, depth = 0, attributes = "") {
  const indent = "  ".repeat(depth);
  const validName = /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name);
  const tag = validName ? name : "field";
  let out = indent + "<" + tag + (validName ? "" : ' name="' + xmlEscape(name, true) + '"') +
    attributes + ">";
  const textBlock = text => "\n" + xmlEscape(text) +
    (text.length === 0 || !text.endsWith("\n") ? "\n" : "") + indent;
  if (depth > 32) out += textBlock("[nested value]");
  else if (name === "content" && Array.isArray(value) && value.length === 1 &&
      record(value[0]) && entries(value[0]).length === 2 &&
      value[0].type === "text" && typeof value[0].text === "string")
    out += textBlock(value[0].text);
  else if (typeof value === "string") out += textBlock(value);
  else if (record(value)) {
    out += "\n";
    for (const [field, entry] of entries(value)) out += xmlTag(field, entry, depth + 1);
    out += indent;
  } else if (Array.isArray(value)) {
    out += "\n";
    for (const [index, entry] of value.entries()) {
      const indexed = ' index="' + index + '"';
      if (name === "content" && record(entry) && entry.type === "text" &&
          entries(entry).length === 2 && typeof entry.text === "string")
        out += xmlTag("item", entry.text, depth + 1, indexed);
      else if (name === "content" && record(entry) &&
          ["image", "input_image", "audio"].includes(entry.type))
        out += xmlTag("item", "[" + entry.type + " attachment]", depth + 1, indexed);
      else if (name === "content" && record(entry) && typeof entry.type === "string"
          && (entry.type.includes("image") || entry.type.includes("audio")))
        out += xmlTag("item", "[media attachment]", depth + 1, indexed);
      else out += xmlTag("item", entry, depth + 1, indexed);
    }
    out += indent;
  } else out += textBlock(scalar(value));
  return out + "</" + tag + ">\n";
}

function xmlEntry(entry, depth) {
  if (!record(entry)) return xmlTag("value", entry, depth);
  let out = "";
  if (Object.hasOwn(entry, "ok")) out += xmlTag("ok", entry.ok, depth);
  if (entry.value != null) {
    if (record(entry.value))
      for (const [key, value] of entries(entry.value)) out += xmlTag(key, value, depth);
    else out += xmlTag("value", entry.value, depth);
  }
  if (entry.error != null) out += xmlTag("error", entry.error, depth);
  for (const [key, value] of entries(entry))
    if (!["ok", "value", "error"].includes(key)) out += xmlTag(key, value, depth);
  return out;
}

/** Parity with Session V2's mcp.cpp; opaque MCP text is never JSON-decoded. */
export function renderMcp(result) {
  result = withoutImageBytes(result);
  let out = "<mcp_result>\n";
  if (record(result) && Array.isArray(result.results)) {
    if (!result.results.length) out += xmlTag("results", result.results, 1);
    else if (result.results.length === 1) out += xmlEntry(result.results[0], 1);
    else result.results.forEach((entry, i) => {
      out += '  <result index="' + i + '">\n' + xmlEntry(entry, 2) + "  </result>\n";
    });
  } else if (record(result))
    for (const [key, item] of entries(result)) out += xmlTag(key, item, 1);
  else out += xmlTag("value", result, 1);
  return out + "</mcp_result>\n";
}

function hasNativeText(result) {
  if (!record(result)) return false;
  if (typeof result.modelText === "string") return true;
  return Array.isArray(result.results) && result.results.some(entry =>
    record(entry) && (record(entry.value) && typeof entry.value.modelText === "string" ||
      record(entry.error) && Array.isArray(entry.error.data) &&
      entry.error.data.some(item => record(item) && typeof item.modelText === "string")));
}

export function forTool(name, result) {
  if (name === "ToolCatalog")
    return "ToolCatalog\nFull result and tool schemas (JSON):\n" + json(result, true) + "\n";
  if (name.startsWith("mcp_"))
    return hasNativeText(result) ? formatResult(result) : renderMcp(result);
  return formatResult(result);
}

/** Session V2 Execute child header and batch separation rules, in order. */
export function forExecute(results) {
  return results.map(({ id, tool, value, error }) => "[" + id + "] " + tool + "\n" +
    forTool(tool, error != null ? { results: [{ ok: false, error, value: null }] } : value)).join("\n\n");
}

/** Keep structured records useful without ever serializing native media bytes. */
export function withoutImageBytes(value, depth = 0) {
  if (depth > 64) return "[nested value]";
  if (Array.isArray(value)) return value.map(item => withoutImageBytes(item, depth + 1));
  if (!record(value)) return value;
  if (["image", "input_image", "audio"].includes(value.type)) {
    const base64 = typeof value.data === "string" ? value.data :
      typeof value.image_url === "string" ? value.image_url.split(",").at(-1) : "";
    const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
    return { type: value.type, ...(typeof value.mimeType === "string" ?
      { mimeType: value.mimeType } : {}), bytes: base64 ?
        Math.max(0, Math.floor(base64.length * 3 / 4) - padding) : 0 };
  }
  return Object.fromEntries(entries(value).map(([key, item]) => [key,
    ["data_base64", "image_url"].includes(key) ? "[image attachment]" :
      withoutImageBytes(item, depth + 1)]));
}
