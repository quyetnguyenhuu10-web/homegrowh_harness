import { error, object } from "@hh/desktop-protocol"
import { createOwnedModelRegistry } from "./model_registry.js"

/** Stable public model-registry factory. Protocol helpers are supplied by the
 * Public owner; the shared in-memory store never imports the Public runtime. */
export function createExtensionModelRegistry(validateProtocol: (protocolId: string) => string) {
  return createOwnedModelRegistry(validateProtocol, { error, object })
}
