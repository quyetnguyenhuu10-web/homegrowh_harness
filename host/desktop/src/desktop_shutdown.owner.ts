/** One-shot Electron shutdown owner. The first close begins the one shutdown
 * transaction; later close/before-quit events cannot bypass pending cleanup.
 * Hide synchronously, before any dependency starts rejecting requests, so
 * teardown errors never flash as transient UI banners.
 */
export function createDesktopShutdown(deps: {
  requestQuit(): void
  hideWindow(): void
  cleanup(): Promise<void>
  report(cause: unknown): void
  exit(): void
}) {
  let requested = false
  let shuttingDown = false

  const onWindowClose = (event: { preventDefault(): void }) => {
    event.preventDefault()
    if (requested || shuttingDown) return
    requested = true
    deps.requestQuit()
  }

  const onBeforeQuit = (event: { preventDefault(): void }) => {
    event.preventDefault()
    if (shuttingDown) return
    requested = true
    shuttingDown = true
    try { deps.hideWindow() }
    catch (cause) { deps.report(cause) }
    void (async () => {
      try { await deps.cleanup() }
      catch (cause) { deps.report(cause) }
      finally { deps.exit() }
    })()
  }

  return { onWindowClose, onBeforeQuit, isShuttingDown: () => shuttingDown }
}
