// @shared-leaf-reason: The independently launched Plugin Service and published protocol entry require the same immutable Message Hub routing addresses; both must receive one canonical wire constant source.
// @shared-leaf-alternatives: The Service entry must resolve its addresses synchronously before dispatch, so Public orchestration cannot supply them, and copying literals into both entrypoints would let the wire protocol drift.
export const SERVICE_REQUEST_ADDRESS = "plugin.service.requests";
export const SERVICE_READY_ADDRESS = "host.plugin.ready";

/** RPC wire revision; separate from capability semantic versions. */
export const SERVICE_PROTOCOL_VERSION = 2;
