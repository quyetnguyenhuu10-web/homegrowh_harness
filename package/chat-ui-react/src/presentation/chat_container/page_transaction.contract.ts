import type { ChatPageDirection, ChatPageResponse } from "./types.contract.js"

/** Page transactions are created by the Public ChatContainer and consumed by
 * the scroll leaf; this contract does not depend on their implementation. */
export type PageRequestOrigin = "scroll" | "scrollend" | "wheel" | "pointer" | "keyboard" | "retry"
export type PageTransactionPhase = "idle" | "requested" | "delayed" | "received" | "committed" | "rejected"
export type PageTransactionState = {
  phase: PageTransactionPhase
  requestId: number | null
  direction: ChatPageDirection | null
  origin: PageRequestOrigin | null
  boundary: string | null
}
export type PageTransaction = {
  value(): PageTransactionState
  subscribe(callback: (value: PageTransactionState) => void): () => void
  active(): boolean
  mounted(oldest: string | undefined, newest: string | undefined): void
  left(direction: ChatPageDirection): void
  begin(direction: ChatPageDirection, boundary: string | undefined, hasMore: boolean,
    origin: PageRequestOrigin, repeat?: boolean): {
    type: "page"; requestId: number; direction: ChatPageDirection
  } | null
  match(response: ChatPageResponse): ChatPageDirection | null
  received(response: ChatPageResponse): ChatPageDirection | null
  committed(): boolean
  delayed(requestId: number): boolean
  rejected(requestId: number): boolean
}
