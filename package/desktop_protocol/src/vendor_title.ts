// One private vendor-title request adapter shared by the protocol and its Public entry.
import type { VendorConversationAPI } from "./protocol.contract.js"

/** Extension-side adapter: no copy of catalog/SQLite title state.
 * Consume Workspace snapshots with the active-repository push/replay pattern.
 * getTitle reads the matching buffer; rename notifications need no backend query.
 * The Host validates selection/revision before changing its own tab chrome. */
export function createVendorConversationTabTitle(
  api: VendorConversationAPI,
  report: (cause: unknown) => void = () => {},
) {
  let conversationId: string | undefined
  let revision = 0
  let disposed = false
  const refresh = async () => {
    if (!conversationId || disposed) return
    const id = conversationId, token = revision
    try {
      await api.getTitle({ conversationId: id })
    } catch (cause) {
      if (!disposed && revision === token) report(cause)
    }
  }
  const unsubscribe = api.subscribeTitles(value => {
    conversationId = value.conversationId
    ++revision
    void refresh()
  })
  return {
    select(id: string) {
      if (disposed || !id) return
      conversationId = id
      ++revision
      void refresh()
    },
    dispose() {
      if (disposed) return
      disposed = true
      conversationId = undefined
      ++revision
      unsubscribe()
    },
  }
}
