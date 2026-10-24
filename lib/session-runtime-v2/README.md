# Session Runtime V2 library

`@hh/session-runtime-v2` is a Node.js library exposing native Session V2
runtime commands and model configuration as direct functions. Chat Workspace
imports the public package entrypoint and composes these capabilities with its
other libraries; no Plugin Registry, manifest, Loader, Service or provider
process is involved in a call. The native Session itself remains a separate
process communicating over Message Hub.

## Public API

```ts
import { sessionRuntime, sessionModel } from "@hh/session-runtime-v2";

const models = await sessionModel.invoke("list_models", {
  runtime_config_path: runtimeConfigPath,
});
const opened = await sessionRuntime.invoke("open_persistent_runtime", {
  settings_path: runtimeConfigPath,
  terminal_owner_id: trustedConversationId,
});
// opened.value.runtime_id and opened.value.next_command_id are uint64 bigints.
```

`sessionRuntime.invoke(name, input)` and `sessionModel.invoke(name, input)`
return `Promise<{value,error}>` with native six-field `HHError` details retained.
`invokeSessionRuntime` and `invokeSessionModel` are also individually exported.
These name-based methods accept the former snake_case operation names so Chat
Workspace can expose one small capability facade for several direct libraries.

The same entrypoint exposes the typed operations. The most relevant signatures:

```ts
sessionRuntime.openPersistentRuntime(settingsPath, terminalOwnerId)
sessionRuntime.registerSession(runtimeId, commandId, sessionConfig)
sessionRuntime.runtimeTerminals(runtimeId, commandId)
sessionRuntime.setRuntimeContext(runtimeId, commandId, runtimeContext)
sessionRuntime.declareRequest(runtimeId, commandId)
sessionRuntime.startRequest(runtimeId, commandId)
sessionRuntime.cancelSession(runtimeId, commandId)
sessionRuntime.streamRuntimeEvent(runtimeId)
sessionRuntime.closeSession(runtimeId, commandId)
sessionRuntime.releasePersistentRuntime(runtimeId)
sessionRuntime.closeRuntime(runtimeId)
sessionModel.listModels(runtimeConfigPath)
sessionModel.getActiveModel(runtimeConfigPath)
sessionModel.setActiveModel(runtimeConfigPath, modelId, reasoningEffort)
sessionModel.mapStaticConfig(input)
sessionModel.buildSessionConfig(input)
```

`registerSession` validates the trusted owner and workspace against the
persistent runtime lease. Callers must close or cancel the native Session before
releasing the lease. A released runtime retains its native process and Terminal
owner for the next Send; `closeRuntime` explicitly shuts it down. The caller
owns model/tool orchestration, approvals, cancellation policy and cleanup.

There is one runtime map per loaded library module instance. Runtime IDs cannot
be passed to another process or independent library copy. Message Hub still has
the 16 MiB frame limit, and native filesystem permission checks remain in the
native Session process.

`runtimeTerminals` / `runtime_terminals` reads conversation-owned command RAM
without scanning logs or starting a daemon. `setRuntimeContext` /
`set_runtime_context` takes a string (empty clears it), only before request
declaration; it updates fixed-context usage without changing transcript or
compaction. CBOR opcodes 15 and 16 are additive; previous opcodes are unchanged.
The Session caller owns snapshot lifetime, TODO restore and retention policy;
this library does not infer them from history or manage clocks.

## Verification

```powershell
npm --prefix lib/session-runtime-v2 run typecheck
npm --prefix lib/session-runtime-v2 test
npm --prefix lib/session-runtime-v2 run test:persistent-runtime
```

The full `test` command runs deterministic contracts and native runtime tests.
Native tests require a current `homegrowth_harness` executable. All runtime
features share the same direct public module; no plugin compatibility entry is
shipped by this package.
