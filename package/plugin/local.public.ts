/** Public local-invocation entry for package composition in the same process.
 * Preserves the Service's capability lookup, manifest validation and Result contract.
 */
export { createPluginService } from "./src/service/service.js"
export type { PluginService } from "./src/service/service.js"
export type { ServiceDescriptor, ServiceRequest, ServiceResult } from "./src/protocol.js"
