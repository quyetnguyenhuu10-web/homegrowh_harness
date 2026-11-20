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
sessionRuntime.declareRequest(runtimeId, commandId)
sessionRuntime.startRequest(runtimeId, commandId)
sessionRuntime.retryRequest(runtimeId, commandId, failedTurnId, originTurnId, attempt, maximum)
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

`retryRequest` is an explicit native control, separate from provider tools. It
accepts only the immediately failed Request in the still-live Session and
preserves its input while allocating the next normal turn ID. The native
control emits `request_retry_started` synchronously before the next Request.
It does **not** schedule retries or choose a retry budget; those belong to the
caller. A post-response/tool failure, cancellation or closed Session is not
retryable.

`registerSession` validates the trusted owner and workspace against the
persistent runtime lease. Callers must close or cancel the native Session before
releasing the lease. A released runtime retains its native process and Terminal
owner for the next Send; `closeRuntime` explicitly shuts it down. The caller
owns model/tool orchestration, approvals, cancellation policy and cleanup.

There is one runtime map per loaded library module instance. Runtime IDs cannot
be passed to another process or independent library copy. Message Hub still has
the 16 MiB frame limit, and native filesystem permission checks remain in the
native Session process.

The runtime-state snapshot opcodes 15 and 16 have been retired. Session V2
uses the configured context prompt without appending terminal/TODO snapshots.
Terminal tools and their ordinary tool results remain available.

## Per-model compaction policy

Static models declare optional `transcript = false` in each `[[model]]` table
of `configs/settings.toml`; extension models declare `transcript: false` in
 their own model definition. Omission defaults to `true` for compatibility.
`mapStaticConfig`/`buildSessionConfig` forward the strict boolean as
`model.transcript` on SessionConfigV2; it is not a provider request option.

With `false`, summary uses the ordinary native history/request builder with
unchanged model, reasoning, tools, context/system prompt and loop ID. The
compaction prompt is appended as one **user message**, never stable-prefix
instructions. Completed current tool pairs are included so continuation can
match the prior native response; current messages remain in the next response
request after the summary. `true` retains the rendered-transcript path.
Summary failures retain their original error and do not trigger hidden retries.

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
