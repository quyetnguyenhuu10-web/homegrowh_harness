// @shared-leaf-reason: Pure lifecycle receipt reconciliation is independently tested
// and shared between the native surface's background activity feed and its owning
// UI lifecycle. It has no renderer state, process handles, or model operations.
// @shared-leaf-alternatives: Duplicating receipt validation in the UI runtime and
// background bridge risks diverging accepted event shapes; moving this into the
// desktop-protocol library would couple a transport contract to UI policy.
import type { HostEvent } from "@hh/desktop-protocol/types"

type ActivityReceipt = Extract<HostEvent, { type: "activity" }>["activity"]

/** Reconcile all conversation lifecycles without opening a history viewport.
 * The Host is authoritative; an SSE gap must not leave navigation stuck busy. */
export function applyActivitySnapshot(value: unknown, receive: (activity: ActivityReceipt) => void,
  port: {
    object(value: unknown): value is Record<string, unknown>
    error(operation: string, message: string): unknown
  }): void {
  const { error, object } = port
  if (!Array.isArray(value) || !value.every(item => object(item)
    && typeof item.conversationId === "string" && !!item.conversationId
    && typeof item.sendId === "string" && !!item.sendId
    && (item.status === "running" || item.status === "completed" || item.status === "failed")
    && (item.retractUserMessage === undefined || typeof item.retractUserMessage === "boolean")
    && (item.startedAtMs === undefined || typeof item.startedAtMs === "number")
    && (item.prompt === undefined || typeof item.prompt === "string")))
    throw error("activity_snapshot", "Backend returned an invalid conversation lifecycle snapshot")
  for (const receipt of value as ActivityReceipt[]) receive(receipt)
}
