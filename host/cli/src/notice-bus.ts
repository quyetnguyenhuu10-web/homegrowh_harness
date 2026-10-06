export type NoticeHandler = (error: unknown) => void

const handlers = new Set<NoticeHandler>()

export function publishNotice(error: unknown): void {
  for (const handler of handlers) handler(error)
}

export function subscribeNotice(handler: NoticeHandler): () => void {
  handlers.add(handler)
  return () => { handlers.delete(handler) }
}
