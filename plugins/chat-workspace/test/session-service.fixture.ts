import { createLibraryRegistry } from "../../../package/chat-workspace/src/library_registry.public.js"

/** Chat Workspace composes direct library handles in-process.
 * No Plugin Service, Loader, manifest, serialized RPC peer or extra process.
 */
export function openSessionLibraries() {
  const registry = createLibraryRegistry()
  return { registry, close() { registry.close() } }
}
