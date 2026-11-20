import type { HHError } from "../error.contract.js"

/** Host composition supplies native Session capabilities to CLI adapters. */
export type SessionNativeInvoker = {
  invoke(operation: string, input: unknown): Promise<{ value: unknown; error: HHError | null }>
}
