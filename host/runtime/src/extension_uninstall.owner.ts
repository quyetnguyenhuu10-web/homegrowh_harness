/** Generic uninstall transaction. The plugin owns cleanup; Host owns only the
 * panel lifetime, capability registrations, catalog state and process lifetime.
 * A failed or unacknowledged plugin API must never mark an extension uninstalled.
 */
export async function uninstallExtensionTransaction(
  extensionId: string,
  steps: {
    closePanel(): Promise<void>
    invokePlugin(): Promise<unknown>
    releaseCapabilities(): Promise<void>
    commitUninstall(): Promise<void>
    releaseRuntime(): Promise<void>
  },
): Promise<{ uninstalled: true; message?: string }> {
  await steps.closePanel()
  const receipt = await steps.invokePlugin()
  if (typeof receipt !== "object" || receipt === null || Array.isArray(receipt)
    || !("uninstalled" in receipt) || receipt.uninstalled !== true ||
    ("message" in receipt && receipt.message !== undefined
      && typeof receipt.message !== "string"))
    // Uninstall's own acknowledgment boundary emits its original six-field
    // protocol error without depending on another Public implementation.
    throw { source: "desktop", operation: "extension_uninstall",
      type: "protocol_error", message: "Extension did not confirm uninstall",
      data: [{ extensionId }], causes: [] }
  await steps.releaseCapabilities()
  await steps.releaseRuntime()
  // Publish the new installed flag only after all cleanup has succeeded.
  await steps.commitUninstall()
  return { uninstalled: true, ...("message" in receipt && typeof receipt.message === "string"
    ? { message: receipt.message } : {}) }
}
