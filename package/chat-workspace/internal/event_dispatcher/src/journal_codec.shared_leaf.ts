/**
 * @shared-leaf-reason: Cross-runtime Node/Bun Session receipt codec is a pure,
 * process-neutral graph representation used for durable writes, crash recovery
 * and format compatibility verification. Its authority is the serialized byte
 * format, independent of journal I/O, Session lifecycle and SQLite.
 * @shared-leaf-alternatives: Inlining these 150 lines in the journal writer
 * would bind the portable format to filesystem operations and prevent direct
 * verification of old receipts; duplicated Node/Bun codecs risk data loss.
 */
import { createHash, timingSafeEqual } from "node:crypto"

/** Runtime-independent graph codec. Node and Bun implement node:v8's binary
 * serialization differently, so its bytes must NEVER become on-disk receipts.
 * Preserve BigInt, typed bytes, sparse arrays and cycles without lossy JSON.
 */
const MAGIC = "HH-SESSION-JOURNAL-2\n"
type Token = null | boolean | string | number
  | { t: "ref"; id: number }
  | { t: "bigint"; value: string }
  | { t: "number"; value: string }
  | { t: "undefined" }
type Node = { kind: "object"; entries: [string, Token][] }
  | { kind: "array"; length: number; entries: [number, Token][] }
  | { kind: "bytes"; type: string; base64: string }
  | { kind: "date"; value: string | null }
  | { kind: "set"; values: Token[] }
  | { kind: "map"; entries: [Token, Token][] }
  | { kind: "regexp"; source: string; flags: string }
type Graph = { format: "hh-journal-graph"; version: 2; root: Token; nodes: Node[] }
const binary = new Set(["Buffer", "Uint8Array", "Uint8ClampedArray", "Int8Array", "Uint16Array",
  "Int16Array", "Uint32Array", "Int32Array", "Float32Array", "Float64Array",
  "BigInt64Array", "BigUint64Array", "DataView", "ArrayBuffer"])
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
function writeGraph(value: unknown): Graph {
  const seen = new Map<object, number>()
  const nodes: Node[] = []
  const visit = (input: unknown): Token => {
    if (input === null || typeof input === "string" || typeof input === "boolean") return input
    if (typeof input === "undefined") return { t: "undefined" }
    if (typeof input === "bigint") return { t: "bigint", value: input.toString() }
    if (typeof input === "number")
      return Number.isFinite(input) && !Object.is(input, -0) ? input
        : { t: "number", value: Object.is(input, -0) ? "-0" : String(input) }
    if (!isObject(input)) throw Error("Session journal contains unsupported value")
    const existing = seen.get(input)
    if (existing !== undefined) return { t: "ref", id: existing }
    const id = nodes.length
    seen.set(input, id)
    nodes.push({ kind: "object", entries: [] })
    let node: Node
    if (Array.isArray(input)) {
      const entries: [number, Token][] = []
      for (let index = 0; index < input.length; index++)
        if (Object.hasOwn(input, index)) entries.push([index, visit(input[index])])
      node = { kind: "array", length: input.length, entries }
    } else if (input instanceof Date)
      node = { kind: "date", value: Number.isNaN(input.getTime()) ? null : input.toISOString() }
    else if (input instanceof Set)
      node = { kind: "set", values: [...input].map(visit) }
    else if (input instanceof Map)
      node = { kind: "map", entries: [...input].map(([k, v]) => [visit(k), visit(v)]) }
    else if (input instanceof RegExp)
      node = { kind: "regexp", source: input.source, flags: input.flags }
    else if (input instanceof ArrayBuffer)
      node = { kind: "bytes", type: "ArrayBuffer", base64: Buffer.from(input).toString("base64") }
    else if (ArrayBuffer.isView(input)) {
      const view = input as ArrayBufferView
      const type = Buffer.isBuffer(input) ? "Buffer" : input.constructor.name
      if (!binary.has(type)) throw Error("Unsupported binary type in Session journal")
      node = { kind: "bytes", type,
        base64: Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString("base64") }
    } else {
      const entries: [string, Token][] = []
      for (const [key, val] of Object.entries(input)) entries.push([key, visit(val)])
      node = { kind: "object", entries }
    }
    nodes[id] = node
    return { t: "ref", id }
  }
  return { format: "hh-journal-graph", version: 2, root: visit(value), nodes }
}
function readGraph(graph: Graph): unknown {
  if (!isObject(graph) || graph.format !== "hh-journal-graph" || graph.version !== 2
    || !Array.isArray(graph.nodes)) throw Error("Unknown Session journal graph format")
  const objects: unknown[] = graph.nodes.map(node => {
    switch (node.kind) {
      case "object": return {}
      case "array": return new Array(node.length)
      case "date": return new Date(node.value ?? NaN)
      case "set": return new Set()
      case "map": return new Map()
      case "regexp": return new RegExp(node.source, node.flags)
      case "bytes": {
        if (!binary.has(node.type)) throw Error("Unsupported Session journal binary type")
        const bytes = Buffer.from(node.base64, "base64")
        if (node.type === "Buffer") return Buffer.from(bytes)
        if (node.type === "Uint8Array") return new Uint8Array(bytes)
        const buffer = Uint8Array.from(bytes).buffer
        if (node.type === "ArrayBuffer") return buffer
        const constructors: Record<string, (buffer: ArrayBuffer) => unknown> = {
          Uint8ClampedArray: b => new Uint8ClampedArray(b), Int8Array: b => new Int8Array(b),
          Uint16Array: b => new Uint16Array(b), Int16Array: b => new Int16Array(b),
          Uint32Array: b => new Uint32Array(b), Int32Array: b => new Int32Array(b),
          Float32Array: b => new Float32Array(b), Float64Array: b => new Float64Array(b),
          BigInt64Array: b => new BigInt64Array(b), BigUint64Array: b => new BigUint64Array(b),
          DataView: b => new DataView(b),
        }
        return constructors[node.type]!(buffer)
      }
      default: throw Error("Unknown Session journal node kind")
    }
  })
  const resolve = (token: Token): unknown => {
    if (!isObject(token)) return token
    switch (token.t) {
      case "undefined": return undefined
      case "bigint": return BigInt(token.value)
      case "number": return Number(token.value)
      case "ref":
        if (!Number.isSafeInteger(token.id) || token.id < 0 || token.id >= objects.length)
          throw Error("Invalid Session journal graph reference")
        return objects[token.id]
      default: throw Error("Unknown Session journal value type")
    }
  }
  graph.nodes.forEach((node, i) => {
    const target = objects[i]
    if (node.kind === "object") {
      for (const [key, token] of node.entries)
        Object.defineProperty(target, key, { value: resolve(token), enumerable: true,
          writable: true, configurable: true })
    } else if (node.kind === "array") {
      for (const [index, token] of node.entries) (target as unknown[])[index] = resolve(token)
    } else if (node.kind === "set") {
      for (const token of node.values) (target as Set<unknown>).add(resolve(token))
    } else if (node.kind === "map") {
      for (const [key, val] of node.entries)
        (target as Map<unknown, unknown>).set(resolve(key), resolve(val))
    }
  })
  return resolve(graph.root)
}
export function encodeJournal(value: unknown): Buffer {
  const body = JSON.stringify(writeGraph(value))
  const checksum = createHash("sha256").update(body, "utf8").digest("hex")
  return Buffer.from(MAGIC + checksum + "\n" + body, "utf8")
}
export function decodeJournal(bytes: Uint8Array): unknown {
  const content = Buffer.from(bytes).toString("utf8")
  if (!content.startsWith(MAGIC)) throw Error("Not a portable Session journal")
  const hash = content.slice(MAGIC.length, MAGIC.length + 64)
  if (!/^[0-9a-f]{64}$/.test(hash) || content[MAGIC.length + 64] !== "\n")
    throw Error("Invalid Session journal checksum header")
  const body = content.slice(MAGIC.length + 65)
  const expected = Buffer.from(hash, "hex")
  const actual = createHash("sha256").update(body, "utf8").digest()
  if (!timingSafeEqual(expected, actual)) throw Error("Session journal checksum mismatch")
  return readGraph(JSON.parse(body) as Graph)
}
export const isPortableJournal = (bytes: Uint8Array) =>
  Buffer.from(bytes.subarray(0, MAGIC.length)).toString("utf8") === MAGIC
