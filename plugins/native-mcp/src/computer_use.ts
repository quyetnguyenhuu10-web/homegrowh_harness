import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { connect as connectPipe } from "node:net";

const MAX_FRAME = 16 * 1024 * 1024;
const MAX_TIMEOUT = 420000;
const PAUSE = 20;
function check(condition, reason) {
  if (!condition) throw new Error(reason);
}
function failure(operation, message, type = "protocol_error") {
  return { source: "native_mcp_computer", operation, type,
    message: String(message), data: [], causes: [] };
}
function largeEndian(major, value) {
  const n = BigInt(value);
  check(n >= 0n && n <= 0xffffffffffffffffn, "CBOR integer out of range");
  if (n < 24n) return Buffer.from([major << 5 | Number(n)]);
  if (n <= 255n) return Buffer.from([major << 5 | 24, Number(n)]);
  if (n <= 65535n) {
    const result = Buffer.alloc(3);
    result[0] = major << 5 | 25;
    result.writeUInt16BE(Number(n), 1);
    return result;
  }
  if (n <= 4294967295n) {
    const result = Buffer.alloc(5);
    result[0] = major << 5 | 26;
    result.writeUInt32BE(Number(n), 1);
    return result;
  }
  const result = Buffer.alloc(9);
  result[0] = major << 5 | 27;
  result.writeBigUInt64BE(n, 1);
  return result;
}
function cborEncode(value) {
  const output = [];
  function part(node, depth) {
    check(depth < 64, "CBOR nesting exceeds 64");
    if (node === null) { output.push(Buffer.from([0xf6])); return; }
    if (node === false || node === true) {
      output.push(Buffer.from([node ? 0xf5 : 0xf4])); return;
    }
    if (typeof node === "number") {
      if (Number.isSafeInteger(node)) {
        output.push(largeEndian(node >= 0 ? 0 : 1,
          node >= 0 ? BigInt(node) : -1n - BigInt(node)));
      } else {
        check(Number.isFinite(node), "Nonfinite CBOR number");
        const binary = Buffer.alloc(9);
        binary[0] = 0xfb;
        binary.writeDoubleBE(node, 1);
        output.push(binary);
      }
      return;
    }
    if (typeof node === "string" || Buffer.isBuffer(node)) {
      const raw = Buffer.isBuffer(node) ? node : Buffer.from(node, "utf8");
      output.push(largeEndian(Buffer.isBuffer(node) ? 2 : 3, raw.length), raw);
      return;
    }
    if (Array.isArray(node)) {
      output.push(largeEndian(4, node.length));
      for (const item of node) part(item, depth + 1);
      return;
    }
    if (typeof node === "object" && Object.getPrototypeOf(node) === Object.prototype) {
      const entries = Object.entries(node);
      output.push(largeEndian(5, entries.length));
      for (const [name, item] of entries) {
        part(name, depth + 1);
        part(item, depth + 1);
      }
      return;
    }
    throw failure("cborEncode", "Unsupported CBOR type");
  }
  part(value, 0);
  const result = Buffer.concat(output);
  check(result.length <= MAX_FRAME, "Computer Use request exceeds Message Hub 16 MiB limit");
  return result;
}
function cborDecode(buffer) {
  let offset = 0;
  function requireBytes(length) {
    check(length <= buffer.length - offset, "Truncated Computer Use CBOR");
  }
  function readLength(additional) {
    if (additional < 24) return additional;
    const lengths = { 24: 1, 25: 2, 26: 4, 27: 8 };
    const length = lengths[additional];
    check(length, "Indefinite or invalid CBOR lengths are unsupported");
    requireBytes(length);
    let number;
    if (length === 1) number = BigInt(buffer.readUInt8(offset));
    if (length === 2) number = BigInt(buffer.readUInt16BE(offset));
    if (length === 4) number = BigInt(buffer.readUInt32BE(offset));
    if (length === 8) number = buffer.readBigUInt64BE(offset);
    offset += length;
    check(number <= BigInt(Number.MAX_SAFE_INTEGER), "Unsafe CBOR integer");
    return Number(number);
  }
  function value(depth) {
    check(depth < 64, "CBOR nesting exceeds 64");
    requireBytes(1);
    const code = buffer[offset++];
    const kind = code >> 5;
    const additional = code & 31;
    if (kind <= 1) {
      const n = readLength(additional);
      return kind === 0 ? n : -1 - n;
    }
    if (kind === 2 || kind === 3) {
      const n = readLength(additional);
      requireBytes(n);
      const raw = buffer.subarray(offset, offset + n);
      offset += n;
      return kind === 2 ? Buffer.from(raw) : raw.toString("utf8");
    }
    if (kind === 4) {
      const count = readLength(additional);
      check(count <= 100000, "CBOR array exceeds limit");
      return Array.from({ length: count }, () => value(depth + 1));
    }
    if (kind === 5) {
      const count = readLength(additional);
      check(count <= 100000, "CBOR object exceeds limit");
      const result = Object.create(null);
      for (let i = 0; i < count; i++) {
        const key = value(depth + 1);
        check(typeof key === "string" && !Object.hasOwn(result, key), "Invalid CBOR key");
        result[key] = value(depth + 1);
      }
      return result;
    }
    if (kind === 7) {
      if (additional === 20) return false;
      if (additional === 21) return true;
      if (additional === 22) return null;
      if (additional === 25) {
        requireBytes(2);
        const bits = buffer.readUInt16BE(offset);
        offset += 2;
        const sign = bits >> 15 ? -1 : 1, exp = (bits >> 10) & 31, frac = bits & 1023;
        return sign * (exp === 0 ? 2 ** -14 * (frac / 1024) :
          exp === 31 ? frac === 0 ? Infinity : NaN :
            2 ** (exp - 15) * (1 + frac / 1024));
      }
      if (additional === 26) {
        requireBytes(4); const result = buffer.readFloatBE(offset); offset += 4; return result;
      }
      if (additional === 27) {
        requireBytes(8); const result = buffer.readDoubleBE(offset); offset += 8; return result;
      }
    }
    throw failure("cborDecode", "Unsupported CBOR major/additional type: " + code);
  }
  const result = value(0);
  check(offset === buffer.length, "Trailing Computer Use CBOR data");
  return result;
}
function frameEncode({ operation = 0, requestId = 0, kind = 1, ok = true, address = "",
  handle = "", replyAddress = "", messageId = "", status = "", payload = Buffer.alloc(0),
  timeout = -1, workers = 0 }) {
  const segments = [];
  function number(value, bytes) {
    const b = Buffer.alloc(bytes);
    if (bytes === 1) b.writeUInt8(value);
    else if (bytes === 4) b.writeUInt32LE(value);
    else b.writeBigUInt64LE(BigInt.asUintN(64, BigInt(value)));
    segments.push(b);
  }
  function blob(value) {
    const data = Buffer.isBuffer(value) ? value : Buffer.from(value, "utf8");
    check(data.length <= MAX_FRAME, "Message Hub payload too large");
    number(data.length, 4);
    segments.push(data);
  }
  number(1, 1);
  number(kind, 1);
  number(operation, 1);
  number(ok ? 1 : 0, 1);
  number(requestId, 8);
  for (const str of [address, handle, replyAddress, messageId, status]) blob(str);
  number(timeout, 8);
  number(workers, 4);
  blob(payload);
  number(0, 1); // No outbound error object.
  const body = Buffer.concat(segments);
  check(body.length <= MAX_FRAME, "Message Hub frame exceeds 16 MiB");
  const length = Buffer.alloc(4);
  length.writeUInt32LE(body.length, 0);
  return Buffer.concat([length, body]);
}
function frameDecode(body) {
  let offset = 0;
  function available(n) { check(n >= 0 && n <= body.length - offset, "Truncated Message Hub frame"); }
  function number(n) {
    available(n);
    let result;
    if (n === 1) result = body.readUInt8(offset);
    else if (n === 4) result = body.readUInt32LE(offset);
    else {
      const big = body.readBigUInt64LE(offset);
      result = big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
    }
    offset += n;
    return result;
  }
  function blob() {
    const n = number(4);
    available(n);
    const v = body.subarray(offset, offset + n);
    offset += n;
    return v;
  }
  function text() { return blob().toString("utf8"); }
  function errorValue(depth) {
    check(depth < 32, "Hub error nesting too deep");
    const tag = number(1);
    if (tag === 0) return null;
    if (tag === 1) return text();
    if (tag === 2) return Number(BigInt.asIntN(64, BigInt(number(8))));
    if (tag === 3) return number(1) !== 0;
    if (tag === 4) {
      available(8);
      const decimal = body.readDoubleLE(offset);
      offset += 8;
      return decimal;
    }
    if (tag === 5) return blob();
    if (tag === 6) {
      const n = number(4); check(n <= 4096, "Hub error array too long");
      return Array.from({ length: n }, () => errorValue(depth + 1));
    }
    if (tag === 7) {
      const n = number(4); check(n <= 4096, "Hub error object too large");
      const result = Object.create(null);
      for (let i = 0; i < n; i++) {
        const key = text();
        result[key] = errorValue(depth + 1);
      }
      return result;
    }
    throw failure("frameDecode", "Invalid Hub error tag");
  }
  function error(depth) {
    check(depth <= 16, "Hub error causes too deep");
    const value = { source: text(), operation: text(), type: text(), message: text(),
      data: [], causes: [] };
    const dataCount = number(4);
    check(dataCount <= 4096, "Hub diagnostics too long");
    for (let i = 0; i < dataCount; i++) value.data.push(errorValue(0));
    const causeCount = number(4);
    check(causeCount <= 4096, "Hub causes too long");
    for (let i = 0; i < causeCount; i++) value.causes.push(error(depth + 1));
    return value;
  }
  check(number(1) === 1, "Unsupported Message Hub version");
  const kind = number(1), operation = number(1);
  check(kind >= 1 && kind <= 5 && operation <= 6, "Unknown Message Hub frame kind");
  const ok = number(1);
  check(ok <= 1, "Invalid Message Hub result flag");
  const requestId = number(8);
  const address = text(), handle = text(), replyAddress = text(),
    messageId = text(), status = text();
  const timeout = number(8), workers = number(4), payload = blob();
  const hasError = number(1);
  check(hasError <= 1, "Invalid Message Hub error flag");
  const parsedError = hasError ? error(0) : null;
  check(offset === body.length, "Trailing Message Hub frame bytes");
  return { kind, operation, ok: !!ok, requestId, address, handle,
    replyAddress, messageId, status, timeout, workers, payload, error: parsedError };
}
class HubClient {
  constructor(endpoint, timeoutMs) {
    this.endpoint = endpoint;
    this.timeoutMs = timeoutMs;
    this.replyAddress = "computer." + endpoint + ".reply." + randomUUID().replaceAll("-", "");
    this.address = "computer." + endpoint + ".commands";
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.nextRequest = 0;
    this.results = new Map();
    this.packets = new Map();
    this.closed = false;
    this.handle = null;
  }
  async connect(owner) {
    const pipePath = "\\\\.\\pipe\\" + this.endpoint;
    const deadline = Date.now() + Math.min(this.timeoutMs, 8000);
    let lastError;
    while (Date.now() < deadline) {
      if (owner.exitCode !== null || owner.signalCode)
        throw failure("connect", "Computer resident exited during startup", "process_error");
      try {
        const socket = await new Promise((resolveSocket, reject) => {
          const stream = connectPipe(pipePath);
          const timer = setTimeout(() => { stream.destroy(); reject(new Error("Pipe connect timeout")); }, 500);
          timer.unref?.();
          stream.once("connect", () => { clearTimeout(timer); resolveSocket(stream); });
          stream.once("error", cause => { clearTimeout(timer); reject(cause); });
        });
        this.socket = socket;
        socket.on("data", chunk => this.accept(chunk));
        socket.on("error", cause => this.fail(cause));
        socket.on("close", () => this.fail(failure("pipe", "Computer pipe disconnected", "process_error")));
        const result = await this.request(1, { address: this.replyAddress });
        check(result.handle, "Computer resident did not register reply address");
        this.handle = result.handle;
        return;
      } catch (cause) {
        lastError = cause;
        if (this.socket) {
          this.close();
          throw cause; // Connected, but handshake failed: do not retry protocol errors.
        }
        // Discovery retries are limited to resident startup, not tool actions.
        await new Promise(done => setTimeout(done, PAUSE));
      }
    }
    throw failure("connect", "Computer resident startup failed: " +
      String(lastError?.message ?? lastError), "dependency_error");
  }
  accept(chunk) {
    if (this.closed) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > MAX_FRAME + 4) {
      this.fail(failure("receive", "Computer resident exceeded maximum frame"));
      return;
    }
    try {
      while (this.buffer.length >= 4) {
        const length = this.buffer.readUInt32LE(0);
        check(length > 0 && length <= MAX_FRAME, "Invalid native Message Hub frame length");
        if (this.buffer.length < length + 4) break;
        const frame = frameDecode(this.buffer.subarray(4, length + 4));
        this.buffer = this.buffer.subarray(length + 4);
        if (frame.kind === 2) {
          const waiting = this.results.get(frame.requestId);
          if (!waiting) throw failure("receive", "Unexpected Message Hub response id");
          clearTimeout(waiting.timer);
          this.results.delete(frame.requestId);
          if (frame.ok) waiting.resolve(frame);
          else waiting.reject(frame.error ?? failure("receive", "Message Hub command rejected"));
        } else if (frame.kind === 3) {
          check(frame.address === this.replyAddress, "Message Hub response address mismatch");
          // Confirm data delivery; receipts are not proof of tool completion.
          this.socket.write(frameEncode({ operation: 4, address: "ipc.control",
            messageId: frame.messageId }));
          const packet = cborDecode(frame.payload);
          const id = packet?.command_id;
          const waiting = this.packets.get(id);
          if (!waiting) throw failure("receive", "Unrecognized Computer Use command identity");
          clearTimeout(waiting.timer);
          this.packets.delete(id);
          waiting.resolve(packet);
        } else if (frame.kind === 4) {
          if (frame.status === "failed" || frame.status === "unconfirmed")
            throw failure("deliver", "Computer Use command was not delivered", "dependency_error");
        } else {
          throw failure("receive", "Unexpected Message Hub frame kind");
        }
      }
    } catch (cause) {
      this.fail(cause);
    }
  }
  request(operation, args) {
    check(!this.closed && this.socket?.writable, "Computer Use IPC is disconnected");
    const id = ++this.nextRequest;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.results.delete(id);
        reject(failure("ipc", "Computer Use Message Hub request timed out", "timeout"));
      }, this.timeoutMs);
      timer.unref?.();
      this.results.set(id, { resolve: resolvePromise, reject, timer });
      try {
        this.socket.write(frameEncode({ operation, requestId: id, ...args }));
      } catch (cause) {
        clearTimeout(timer);
        this.results.delete(id);
        reject(cause);
      }
    });
  }
  async sendTool(command) {
    check(!this.closed, "Computer Use resident disconnected");
    const id = command.command_id;
    const packet = new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        this.packets.delete(id);
        reject(failure("computer", "Computer Use command timed out", "timeout"));
      }, this.timeoutMs);
      timer.unref?.();
      this.packets.set(id, { resolve: resolvePromise, reject, timer });
    });
    try {
      // The resident reads reply_address from the CBOR command itself.
      // The Message Hub frame's replyAddress is delivery metadata only.
      const sent = await this.request(2, { address: this.address,
        replyAddress: this.replyAddress,
        payload: cborEncode({ ...command, reply_address: this.replyAddress }) });
      check(sent.messageId, "Computer Use resident did not acknowledge send");
      return await packet;
    } catch (cause) {
      const pending = this.packets.get(id);
      if (pending) { clearTimeout(pending.timer); this.packets.delete(id); pending.reject(cause); }
      // Prevent the packet's promise from becoming an unhandled rejection.
      packet.catch(() => {});
      throw cause;
    }
  }
  fail(cause) {
    if (this.closed) return;
    this.closed = true;
    for (const waiting of [...this.results.values(), ...this.packets.values()]) {
      clearTimeout(waiting.timer);
      waiting.reject(cause);
    }
    this.results.clear();
    this.packets.clear();
    this.socket?.destroy();
  }
  close() {
    this.fail(failure("close", "Computer Use IPC closed", "closed"));
  }
}
function mediaParts(packet, name, commandId) {
  check(packet?.command_id === commandId &&
    packet?.tool_call?.id === "computer_" + commandId &&
    packet?.tool_call?.function?.name === name,
  "Computer Use returned a mismatched command identity");
  const content = packet?.result?.content;
  let parts;
  if (typeof content === "string") parts = [{ type: "input_text", text: content }];
  else {
    check(Array.isArray(content) && content.length > 0, "Invalid Computer Use content");
    parts = content;
  }
  check(parts[0]?.type === "input_text" && typeof parts[0].text === "string",
    "Computer Use must return a typed result envelope");
  const envelope = JSON.parse(parts[0].text);
  check(envelope.version === 1 && envelope.call_id === "computer_" + commandId &&
    envelope.tool === name && envelope.results?.length === 1,
  "Computer Use result identity mismatch");
  const result = envelope.results[0];
  check(typeof result.ok === "boolean", "Invalid Computer Use result");
  if (!result.ok) {
    if (result.error && typeof result.error.message === "string") throw result.error;
    throw failure(name, "Computer Use operation failed");
  }
  const output = [{ type: "text", text: JSON.stringify(result.value) }];
  for (const part of parts.slice(1)) {
    const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/
      .exec(part?.image_url ?? "");
    check(part?.type === "input_image" && match, "Invalid Computer Use media");
    output.push({ type: "image", mimeType: match[1], data: match[2] });
  }
  return { content: output };
}

/** Plugin-owned Computer Use with a dedicated native resident and named-pipe
 * Message Hub. This composes Computer Use V2 exactly as Session's host does,
 * but has no Session V2 turn, database, model or request-loop dependency.
 * The desktop resident is a direct child in the user's interactive desktop;
 * ordinary native/file/terminal tools still use the OS Account Sandbox.
 */
export class ComputerUse {
  constructor(config, { spawnFn = spawn, definitions = [],
    hubFactory = (endpoint, timeoutMs) => new HubClient(endpoint, timeoutMs) } = {}) {
    this.config = config;
    this.spawnFn = spawnFn;
    this.definitions = definitions;
    this.hubFactory = hubFactory;
    this.child = null;
    this.hub = null;
    this.active = false;
    this.exiting = false;
    this.counter = 0;
    // Multiple MCP requests can arrive concurrently. One desktop resident
    // must observe register, inspection, interaction and cancel in FIFO order.
    this.queue = Promise.resolve();
    this.closing = false;
  }
  async open() {
    if (this.child) return;
    check(existsSync(this.config.computerExecutable),
      "Native Computer Use resident not built: " + this.config.computerExecutable);
    const endpoint = "hh-native-computer-" + randomUUID().replaceAll("-", "");
    // The plugin builds a standalone executable using the existing native
    // Computer Use module sources and a transport-only entrypoint.
    const child = this.spawnFn(this.config.computerExecutable,
      ["--", "computer_use_v2", "--resident-channel", endpoint],
      { cwd: this.config.workspace, windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"] });
    this.child = child;
    this.exiting = false;
    this.active = false;
    let diagnostics = "";
    child.stderr?.on("data", chunk => { diagnostics = (diagnostics + chunk.toString("utf8")).slice(-4096); });
    child.once("error", cause => {
      this.hub?.fail(cause);
      this.active = false;
    });
    child.once("close", code => {
      this.hub?.fail(failure("process", "Computer Use resident exited " + code +
        " " + diagnostics, "process_error"));
      this.active = false;
      if (this.child === child) this.child = null;
    });
    const hub = this.hubFactory(endpoint, this.config.timeoutMs);
    this.hub = hub;
    try { await hub.connect(child); }
    catch (cause) { this.closeNow(); throw cause; }
  }
  async request(name, args) {
    check(this.hub && !this.exiting, "Computer Use resident unavailable");
    const id = ++this.counter;
    const command = { command_id: id,
      tool_call: { id: "computer_" + id, type: "function",
        function: { name, arguments: JSON.stringify(args) } } };
    const packet = await this.hub.sendTool(command);
    return mediaParts(packet, name, id);
  }
  execute(name, args) {
    if (this.closing) return Promise.reject(failure(name, "Computer Use is closing", "closed"));
    const next = this.queue.then(() => this.executeOne(name, args));
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }
  async executeOne(name, args) {
    if (name === "ComputerRegisterSession") {
      check(!this.active, "Computer Use is already registered");
      if (!this.child) await this.open();
    } else {
      check(this.active && this.child && this.hub,
        "ComputerRegisterSession is required before any other Computer Use tool");
    }
    if (name === "ComputerCancelSession") {
      try { return await this.request(name, args); }
      finally { this.closeNow(); }
    }
    try {
      const response = await this.request(name, args);
      if (name === "ComputerRegisterSession") this.active = true;
      return response;
    } catch (cause) {
      // A broken pipe or a timed-out resident is not safe to reuse; native
      // tool validation errors can leave a healthy registered session alive.
      if (name === "ComputerRegisterSession" ||
          cause?.source === "native_mcp_computer" || this.hub?.closed)
        this.closeNow();
      throw cause;
    }
  }
  closeNow() {
    this.active = false;
    this.exiting = true;
    this.hub?.close();
    this.hub = null;
    const child = this.child;
    this.child = null;
    if (child && !child.killed) child.kill();
  }
  async close() {
    this.closing = true;
    await this.queue;
    if (this.active && !this.exiting) {
      try { await this.request("ComputerCancelSession", {}); }
      catch { /* Resident was already lost; still release the IPC and process. */ }
    }
    this.closeNow();
  }
}

export const computerWireCodecForTest = { cborEncode, cborDecode, frameEncode, frameDecode };
