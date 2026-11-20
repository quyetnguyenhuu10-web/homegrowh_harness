/** Public Terminal stream API composes the one shared native-frame owner with
 * the canonical Host error factory; no separate buffering implementation. */
import { hostError } from "../error.shared_leaf.js"
import { createTerminalToolStream as createStream } from "./terminal-tool-stream.shared_leaf.js"
export function createTerminalToolStream(options: Parameters<typeof createStream>[0]) {
  return createStream(options, hostError)
}
export type { CommandStreamFrame } from "./terminal-tool-stream.contract.js";
