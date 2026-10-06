import type { KeyEvent } from "@opentui/core"

type KeyInput = {
  on(event: "keypress", handler: (event: KeyEvent) => void): unknown
  off(event: "keypress", handler: (event: KeyEvent) => void): unknown
}

export function installExitShortcut(keyInput: KeyInput, exit: () => Promise<void>): () => void {
  const handler = (event: KeyEvent) => {
    if (!event.ctrl || event.name !== "c") return
    event.preventDefault()
    void exit()
  }
  keyInput.on("keypress", handler)
  return () => { keyInput.off("keypress", handler) }
}
