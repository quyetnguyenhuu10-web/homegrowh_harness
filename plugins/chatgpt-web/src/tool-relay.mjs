import { randomBytes, randomUUID } from "node:crypto";
import { modelTextFromToolOutput } from "./tool-result-text.mjs";

// A Responses terminal item can repeat the final assistant text in multiple
// metadata frames. Keep a strict, but sufficient, budget for the largest COS
// Control API result instead of failing on an otherwise valid long response.
const MAX_PENDING_BYTES = 24 * 1024 * 1024;
const DEFAULT_DELTA_CHARACTERS = 48;

function event(type, data) {
  return `event: ${type}\ndata: ${JSON.stringify({ ...data, type })}\n\n`;
}

function message(name) { return new Error(`ChatGPT Web MCP relay: ${name}`); }

// Lazily choose the next Unicode-safe chunk. Keep the original COS text in the
// buffer instead of materializing tens of thousands of SSE JSON frames ahead
// of the consumer (which previously could exhaust MAX_PENDING_BYTES).
function sliceCodePoints(text, start, maxCharacters) {
  let end = start;
  for (let count = 0; count < maxCharacters && end < text.length; count++) {
    end += text.codePointAt(end) > 0xffff ? 2 : 1;
  }
  return { end, delta: text.slice(start, end) };
}

// Responses tool outputs can be multimodal. MCP represents image bytes as a
// separate image block (base64 + mimeType); converting a complete output array
// to model text would leak a huge data URL and leave the browser unable to see
// the image. The base64 payload is split out without decoding or re-encoding.
function mcpContentFromToolOutput(output) {
  if (!Array.isArray(output))
    return [{ type: "text", text: modelTextFromToolOutput(output) }];
  if (output.length === 0) throw message("empty multimodal tool result");
  return output.map(part => {
    if (!part || typeof part !== "object" || Array.isArray(part))
      throw message("invalid multimodal tool result part");
    if (part.type === "input_text" || part.type === "text") {
      if (typeof part.text !== "string")
        throw message("multimodal text part must contain text");
      return { type: "text", text: part.text };
    }
    if (part.type === "input_image" || part.type === "image_url") {
      const imageUrl = typeof part.image_url === "string"
        ? part.image_url : part.image_url?.url;
      const match = typeof imageUrl === "string" &&
        /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(imageUrl);
      if (!match || match[2].length % 4 !== 0)
        throw message("multimodal image part requires an embedded image data URL");
      return { type: "image", mimeType: match[1], data: match[2] };
    }
    throw message("unsupported multimodal tool result part");
  });
}

export class ToolRelay {
  constructor({ now = () => Date.now(), tokenPrefix = "hhturn_", estimateUsage = false,
    deltaCharacters = DEFAULT_DELTA_CHARACTERS, deltaIntervalMs = 0 } = {}) {
    this.now = now;
    if (!/^[a-z][a-z0-9_]*_$/.test(tokenPrefix)) throw new TypeError("Invalid MCP relay token prefix");
    if (!Number.isInteger(deltaCharacters) || deltaCharacters < 1 || deltaCharacters > 4096 ||
        !Number.isInteger(deltaIntervalMs) || deltaIntervalMs < 0 || deltaIntervalMs > 1000) {
      throw new TypeError("Invalid native SSE pacing limits");
    }
    this.tokenPrefix = tokenPrefix;
    this.estimateUsage = estimateUsage;
    this.deltaCharacters = deltaCharacters;
    this.deltaIntervalMs = deltaIntervalMs;
    this.turns = new Map();
    this.calls = new Map();
  }

  open(request, res, { allowEmpty = false, conversationId = null } = {}) {
    const tools = Array.isArray(request.tools) ? request.tools.filter(tool =>
      tool?.type === "function" && typeof tool.name === "string") : [];
    if (tools.length === 0 && !allowEmpty) return null;
    const token = this.tokenPrefix + randomBytes(24).toString("base64url");
    const turn = {
      token, model: request.model, conversationId,
      allowed: new Map(tools.map(tool => [tool.name, tool])),
      res, buffered: [], bufferedBytes: 0, pending: null, ended: false,
      blocked: false, endRequested: false, paceTimer: null, lastDeltaAt: -Infinity,
      aborted: false, lastActivity: this.now(), timer: null, abort: new AbortController(),
      inputSize: JSON.stringify(request).length,
      nextOutputIndex: 0, outputItems: [], finishText: null, onResume: null,
      beforeTool: null, syncingTool: false,
      activeCall: null,
      releaseConversation: null,
    };
    this.turns.set(token, turn);
    this.#startResponse(turn);
    const definitions = tools.map(t => ({ name: t.name, mcp_name: `hh_${t.name}`,
      description: t.description ?? "" }));
    return {
      turn, request: { ...request,
        instructions: `${this.tokenPrefix === "hhcos_" ? "" : request.instructions ?? ""}\n\n` +
          `Homegrowh Harness tools are available through the connected MCP app. ` +
          `The active Session V2 turn_token=${token}. ` +
          `For each tool, call the native MCP tool hh_<tool_name> using ` +
          `{turn_token:${JSON.stringify(token)}, arguments:<the tool's JSON argument object>}. ` +
          `If hh_<tool_name> is missing or its cached JSON argument schema differs from the active Harness tool schema, ` +
          `use the real MCP harness_call function with ` +
          `{turn_token:${JSON.stringify(token)}, tool_name:<exact tool name>, arguments:<tool object>}. ` +
          `Use only tools registered in this request. ` +
          `Available tools: ${JSON.stringify(definitions)}. ` +
          `A long-running tool may return JSON status=running with pending_id: this is NOT its result. ` +
          `Keep the same turn_token and call harness_call with tool_name='__await__' ` +
          `and arguments={pending_id:<returned id>} repeatedly until the real result arrives. ` +
          `Do not execute the original command again or treat pending as a completed tool. ` +
          `Wait for the MCP result, then continue the current answer. ` +
          `Never claim a tool ran unless the native MCP call returned successfully.` },
    };
  }

  #startResponse(turn) {
    if (!turn.res) return;
    turn.nextOutputIndex = 0;
    turn.outputItems = [];
    turn.blocked = false;
    turn.endRequested = false;
    turn.lastDeltaAt = -Infinity;
    const id = "resp_hh_" + randomUUID().replaceAll("-", "");
    turn.responseId = id;
    turn.res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    const created = event("response.created", { response: { id, object: "response", model: turn.model,
      status: "in_progress", output: [] } });
    // A fresh HTTP/SSE request always begins with response.created, including
    // if COS already queued text while waiting for a tool result.
    const createdBytes = Buffer.byteLength(created);
    turn.buffered.unshift({ frame: created, paced: false, bytes: createdBytes });
    turn.bufferedBytes += createdBytes;
    this.#flush(turn);
  }

  #emit(turn, frame) {
    if (turn.aborted) return;
    const bytes = Buffer.byteLength(frame);
    turn.bufferedBytes += bytes;
    if (turn.bufferedBytes > MAX_PENDING_BYTES) {
      this.close(turn, message("upstream buffer exhausted")); return;
    }
    turn.buffered.push({ frame, paced: false, bytes });
    this.#flush(turn);
  }

  #emitText(turn, payload) {
    if (turn.aborted || !payload.delta) return;
    // Reserve a fixed overhead for the eventual SSE envelope and its JSON
    // metadata. The body itself is held exactly once and sliced only on drain.
    const bytes = Buffer.byteLength(payload.delta) + 256;
    turn.bufferedBytes += bytes;
    if (turn.bufferedBytes > MAX_PENDING_BYTES) {
      this.close(turn, message("upstream buffer exhausted")); return;
    }
    turn.buffered.push({ paced: true, payload, offset: 0, bytes });
    this.#flush(turn);
  }

  keepAlive(turn) {
    if (turn.aborted || !turn.res || turn.res.destroyed || turn.res.writableEnded) return;
    // Keepalive is control traffic, never allowed to overtake queued model
    // output or pile up in memory when the consumer is slow.
    if (!turn.buffered.length && !turn.blocked && !turn.endRequested) {
      this.#emit(turn, ": cos-native-alive\n\n");
    }
  }

  /** FIFO drain for each Responses request. Respect Node's writable
   * backpressure: response.completed may not overtake buffered text deltas,
   * and a terminal event must not close the socket before queued frames have
   * been written. MCP tool rounds reuse the same turn but a NEW HTTP stream. */
  #flush(turn) {
    const res = turn.res;
    if (!res || turn.blocked || res.destroyed || res.writableEnded) return;
    while (turn.buffered.length) {
      const head = turn.buffered[0];
      if (head.paced && this.deltaIntervalMs > 0) {
        const remaining = turn.lastDeltaAt + this.deltaIntervalMs - this.now();
        if (remaining > 0) {
          if (!turn.paceTimer) {
            turn.paceTimer = setTimeout(() => {
              turn.paceTimer = null;
              this.#flush(turn);
            }, Math.ceil(remaining));
          }
          return;
        }
      }
      let frame, paced = head.paced;
      if (paced) {
        const { delta, end } = sliceCodePoints(head.payload.delta, head.offset, this.deltaCharacters);
        frame = event("response.output_text.delta", { ...head.payload, delta });
        head.offset = end;
        const consumed = Buffer.byteLength(delta);
        head.bytes -= consumed;
        turn.bufferedBytes -= consumed;
        if (end === head.payload.delta.length) {
          turn.buffered.shift();
          turn.bufferedBytes -= head.bytes;
        }
      } else {
        frame = head.frame;
        turn.buffered.shift();
        turn.bufferedBytes -= head.bytes;
      }
      let writable;
      try { writable = res.write(frame); }
      catch (error) {
        if (turn.aborted) res.destroy?.(error);
        else this.close(turn, error);
        return;
      }
      if (paced) turn.lastDeltaAt = this.now();
      if (!writable && typeof res.once === "function") {
        turn.blocked = true;
        res.once("drain", () => {
          if (turn.res !== res || res.destroyed) return;
          turn.blocked = false;
          this.#flush(turn);
        });
        return;
      }
    }
    if (turn.endRequested) {
      if (turn.paceTimer) { clearTimeout(turn.paceTimer); turn.paceTimer = null; }
      turn.endRequested = false;
      turn.res = null; // The following function_call_output opens a NEW stream.
      // Start the tool-result timer only AFTER the entire tool-call Responses
      // stream is flushed to Session V2. With paced text the stream itself can
      // take seconds; those seconds are NOT Session V2 tool execution time.
      // Session V2 owns the tool execution and its cancellation. A persistent
      // Shell/terminal operation may legitimately run much longer than 100s.
      // Never expire the MCP result simply because the user command is still
      // running. Only explicit cancellation, disconnect or gateway shutdown
      // releases this pending call.
      if (turn.ended && !turn.pending && typeof res.once === "function") {
        // Keep the Harness conversation locked until Node's own write buffer
        // has flushed the terminal SSE frame (not just res.end() called).
        res.once("finish", () => this.close(turn));
        res.once("close", () => this.close(turn, message("SSE socket closed before finish")));
      }
      res.end();
      if (turn.ended && !turn.pending && typeof res.once !== "function") this.close(turn);
    }
  }

  #endResponse(turn) {
    turn.endRequested = true;
    this.#flush(turn);
  }

  writeUpstream(turn, type, payload, raw) {
    if (turn.aborted) return;
    if (type === "response.created" || type === "response.in_progress") return;
    if (type === "response.completed" || type === "response.failed" || type === "response.incomplete") {
      // The web turn is a single continuous conversation. Local Session V2
      // requests can split it into multiple Responses request/response rounds.
      const source = payload?.response;
      const response = source && typeof source === "object"
        ? { ...source, id: turn.responseId, model: turn.model }
        : { id: turn.responseId, object: "response", model: turn.model,
          output: [], status: type.split(".")[1] };
      this.#emit(turn, event(type, { response }));
      turn.ended = true;
      if (turn.res) this.#endResponse(turn);
      else if (!turn.pending) this.close(turn);
      return;
    }
    if (type === "response.output_text.delta" && this.deltaIntervalMs > 0 &&
        typeof payload?.delta === "string") {
      this.#emitText(turn, payload);
      return;
    }
    this.#emit(turn, raw);
  }

  async call({ token, toolName, argumentsJson }) {
    const turn = this.turns.get(token);
    if (!turn || turn.aborted)
      throw message("turn unavailable or not accepting another tool");
    if (!turn.allowed.has(toolName)) throw message(`tool is not registered in this Session V2 request: ${toolName}`);
    if (typeof argumentsJson !== "string" || argumentsJson.length > 1024 * 1024) throw message("invalid tool arguments");
    let args;
    try { args = JSON.parse(argumentsJson); }
    catch { throw message("tool arguments must be JSON"); }
    if (args === null || typeof args !== "object" || Array.isArray(args)) throw message("tool arguments must be an object");
    // A remote MCP client/proxy can abandon its HTTP request while Session V2
    // is still executing. An identical re-delivery must JOIN the in-flight
    // call, never enqueue a duplicate side-effecting Shell/write command.
    // This also covers a disconnect while the browser chronology barrier is
    // still pending, before the function_call SSE item exists.
    if (turn.activeCall) {
      if (turn.activeCall.toolName === toolName &&
          turn.activeCall.argumentsJson === argumentsJson) return turn.activeCall.result;
      throw message("another tool is already running in this Session V2 turn");
    }
    if (turn.ended || !turn.res || turn.pending || turn.syncingTool)
      throw message("turn unavailable or not accepting another tool");
    const activeCall = { toolName, argumentsJson, result: null };
    turn.activeCall = activeCall;
    activeCall.result = this.#executeCall(turn, toolName, argumentsJson);
    try { return await activeCall.result; }
    finally { if (turn.activeCall === activeCall) turn.activeCall = null; }
  }

  async #executeCall(turn, toolName, argumentsJson) {
    // This cannot be a timer-based guess: for the owned browser bridge the
    // page must acknowledge its native source-order tool boundary, and the
    // preceding immutable text is replayed into SSE BEFORE function_call.
    turn.syncingTool = true;
    try {
      // Preserve the synchronous tool-call contract of existing COS/relay
      // transports when there is no browser-owned chronology handshake.
      if (turn.beforeTool) await turn.beforeTool();
    }
    finally { turn.syncingTool = false; }
    if (turn.aborted || turn.ended || !turn.res || turn.pending)
      throw message("turn closed while synchronizing tool chronology");
    turn.finishText?.();
    const callId = "hh_call_" + randomUUID().replaceAll("-", "");
    const itemId = "fc_" + randomUUID().replaceAll("-", "");
    const item = { type: "function_call", id: itemId, call_id: callId, name: toolName, arguments: argumentsJson, status: "completed" };
    const outputIndex = turn.nextOutputIndex++;
    turn.outputItems.push(item);
    let done, fail;
    const result = new Promise((resolve, reject) => { done = resolve; fail = reject; });
    turn.pending = { callId, done, fail, toolName };
    this.calls.set(callId, turn);
    this.#emit(turn, event("response.output_item.added", { output_index: outputIndex, item: { ...item, status: "in_progress", arguments: "" } }));
    this.#emit(turn, event("response.function_call_arguments.delta", { output_index: outputIndex, item_id: itemId, delta: argumentsJson }));
    this.#emit(turn, event("response.function_call_arguments.done", { output_index: outputIndex, item_id: itemId, arguments: argumentsJson }));
    this.#emit(turn, event("response.output_item.done", { output_index: outputIndex, item }));
    const estimated = this.estimateUsage ? {
      input_tokens: Math.max(1, Math.ceil(turn.inputSize / 3)),
      output_tokens: Math.max(1, Math.ceil(argumentsJson.length / 3)),
      _hh_estimated: true, _hh_estimator: "characters_div_3_tool_call",
    } : null;
    if (estimated) estimated.total_tokens = estimated.input_tokens + estimated.output_tokens;
    this.#emit(turn, event("response.completed", { response: { id: turn.responseId,
      object: "response", model: turn.model, output: turn.outputItems, status: "completed",
      ...(estimated ? { usage: estimated } : {}) } }));
    this.#endResponse(turn);
    return result;
  }

  /** A Session V2 follow-up contains the genuine, sandbox-approved tool output. */
  resume(body, res, { conversationId = null } = {}) {
    const input = Array.isArray(body.input) ? body.input : [];
    const outputs = input.filter(item => item?.type === "function_call_output" && typeof item.call_id === "string");
    const matches = outputs.map(item => ({ turn: this.calls.get(item.call_id), item })).filter(x => x.turn);
    if (!matches.length) return false;
    if (matches.length !== 1) throw message("ambiguous tool result follow-up");
    const { turn, item } = matches[0];
    if (turn.aborted || turn.model !== body.model || (turn.conversationId !== null &&
        turn.conversationId !== conversationId) || !turn.pending ||
        turn.pending.callId !== item.call_id || turn.res) {
      throw message("invalid or already consumed Session V2 tool result");
    }
    // Projection may fail if its external rule document is invalid. Validate
    // before consuming the pending call so Session V2 can retry the follow-up.
    const toolContent = mcpContentFromToolOutput(item.output);
    this.calls.delete(item.call_id);
    const pending = turn.pending;
    turn.pending = null;
    // A LoadTool/UnloadTool result changes the Session V2 catalog in the NEXT
    // Responses request, not the original MCP request. Refresh only from that
    // authenticated request; never enable tools simply because MCP lists them.
    const tools = Array.isArray(body.tools) ? body.tools.filter(tool =>
      tool?.type === "function" && typeof tool.name === "string") : [];
    const newlyRegistered = tools.filter(tool => !turn.allowed.has(tool.name)).map(tool => ({
      name: tool.name, description: tool.description ?? "", parameters: tool.parameters ?? {},
    }));
    turn.allowed = new Map(tools.map(tool => [tool.name, tool]));
    turn.res = res;
    this.#startResponse(turn);
    const nextNames = [...turn.allowed.keys()];
    const schemaText = JSON.stringify(newlyRegistered);
    const schemaNotice = turn.token.startsWith("hhcos_") && newlyRegistered.length > 0
      ? schemaText.length <= 48_000
        ? `\nNewly enabled Session V2 tool definitions with real parameter schemas: ${schemaText}. ` +
          `Call the native hh_<name> MCP function where available; for tools dynamically loaded ` +
          `from another MCP server, use the harness_call MCP dispatcher with tool_name and arguments.`
        : "\nNewly enabled tool schemas exceed the MCP result size budget; " +
          "use the exposed native hh_* functions with their canonical argument schemas."
      : "";
    const catalogNotice = turn.token.startsWith("hhcos_")
      ? `\n\n[Harness Session V2 current request tools: ${JSON.stringify(nextNames)}. ` +
        `Use only registered tools with the existing turn_token.${schemaNotice}]`
      : "";
    if (catalogNotice) {
      if (toolContent.length === 1 && toolContent[0].type === "text")
        toolContent[0].text += catalogNotice;
      else toolContent.push({ type: "text", text: catalogNotice });
    }
    pending.done({ content: toolContent });
    turn.onResume?.();
    if (turn.ended && !turn.endRequested && turn.res) this.#endResponse(turn);
    return true;
  }

  close(turn, error = null) {
    if (turn.aborted) return;
    if (turn.paceTimer) { clearTimeout(turn.paceTimer); turn.paceTimer = null; }
    const liveSocket = turn.res && !turn.res.writableEnded && !turn.res.destroyed &&
      turn.res.headersSent;
    if (error && liveSocket) {
      // A failure is also an ordered terminal event. When the socket is
      // backpressured, preserve queued model deltas before response.failed.
      const failureFrame = event("response.failed", { response: {
        id: turn.responseId, object: "response", model: turn.model,
        status: "failed", output: turn.outputItems,
        error: { code: "cos_mcp_bridge_error",
          message: error instanceof Error ? error.message : String(error) },
      } });
      turn.buffered.push({ frame: failureFrame, paced: false,
        bytes: Buffer.byteLength(failureFrame) });
      turn.bufferedBytes += Buffer.byteLength(failureFrame);
      turn.endRequested = true;
    }
    turn.aborted = true;
    turn.abort.abort();
    this.turns.delete(turn.token);
    const release = turn.releaseConversation;
    turn.releaseConversation = null;
    release?.();
    if (turn.pending) {
      this.calls.delete(turn.pending.callId);
      turn.pending.fail(error ?? message("turn closed before tool result"));
      turn.pending = null;
    }
    if (turn.res && !turn.res.writableEnded) {
      if (liveSocket) this.#flush(turn);
      else turn.res.end();
    }
  }

  stop() { for (const turn of this.turns.values()) this.close(turn, message("gateway stopping")); }
}
