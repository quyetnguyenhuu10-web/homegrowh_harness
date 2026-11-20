/** Streamdown's native copy buttons call navigator.clipboard. The Electron
 * file:// renderer uses the Host's already-confirmed desktop clipboard IPC.
 * Supply only the standard writing interface: the native Streamdown controls
 * still own loading, checked/unchecked feedback and their 2-second reset.
 */
type ClipboardClient = {
  copyText(text: string): Promise<void>
  onError(error: unknown): void
}
const clients = new Map<symbol, ClipboardClient>()
let original: PropertyDescriptor | undefined

async function copyWithHost(text: string): Promise<void> {
  const client = [...clients.values()].at(-1)
  if (!client) throw Error("Chat Workspace clipboard is unavailable")
  try { await client.copyText(text) }
  catch (cause) { client.onError(cause); throw cause }
}

const bridge = {
  writeText: (text: string) => copyWithHost(text),
  async write(items: ClipboardItem[]) {
    let passedToHost = false
    try {
      if (!items.length) throw Error("Clipboard does not contain any item")
      // Streamdown's table Copy emits HTML and plain text. Native desktop IPC
      // supports plain text only; do not claim HTML was copied.
      const text = await items[0]!.getType("text/plain")
      passedToHost = true
      await copyWithHost(await text.text())
    } catch (cause) {
      if (!passedToHost) [...clients.values()].at(-1)?.onError(cause)
      throw cause
    }
  },
}

export function attachStreamdownClipboard(
  copyText: (text: string) => Promise<void>, onError: (error: unknown) => void,
): () => void {
  if (typeof navigator === "undefined") return () => {}
  const key = Symbol("streamdown-clipboard")
  if (clients.size === 0) {
    original = Object.getOwnPropertyDescriptor(navigator, "clipboard")
    // No global patch to BrowserWindow or backend; this is the native
    // navigator.clipboard write surface used by Streamdown within this UI.
    Object.defineProperty(navigator, "clipboard", {
      configurable: true, enumerable: true, value: bridge,
    })
  }
  clients.set(key, { copyText, onError })
  return () => {
    clients.delete(key)
    if (clients.size !== 0) return
    if (original) Object.defineProperty(navigator, "clipboard", original)
    else Reflect.deleteProperty(navigator, "clipboard")
    original = undefined
  }
}
