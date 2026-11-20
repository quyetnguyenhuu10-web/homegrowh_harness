/** Navigation may be restoring settings while the native Session for that
 * conversation is already running. An active Session must remain interruptible
 * and accept intervention drafts independent of the restoration request. */
export function composerAvailability(restored: boolean, running: boolean) {
  return {
    loading: !restored && !running,
    canSend: restored || running,
    canCancel: running,
  }
}
