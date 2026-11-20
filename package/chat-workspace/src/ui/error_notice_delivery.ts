/** Live SSE and resync may deliver the same Host error. Show it only once. */
export function deliverHostErrorOnce(
  cause: unknown, noticeId: string | undefined, seen: Set<string>, report: (cause: unknown) => void,
): void {
  if (noticeId) {
    if (seen.has(noticeId)) return
    seen.add(noticeId)
    if (seen.size > 512) seen.delete(seen.values().next().value!)
  }
  report(cause)
}
