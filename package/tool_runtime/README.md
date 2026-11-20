# tool_runtime errors

The executable also accepts a persistent newline-delimited protocol. Its first
line is `{ "mode": "stream", "version": 1, "settings_path": "...",
"tool_definitions": [...] }`. Each subsequent line is
`{ "command_id": 1, "tool_call": {...} }`, with strictly increasing positive
IDs. Each result is flushed as one JSON line containing `command_id`,
`tool_call`, and `result`. No input command means no tool execution. EOF exits
the broker. The existing one-shot JSON input remains supported.

### Native executable commands

Native tool entries accept `path` and an optional `arguments` array. The array
is passed *before* the required `--toolcall-stdin` flag, which the dispatcher
appends exactly once even if it already occurs in the array. A legacy entry
containing only `path` continues to work without additional arguments.

```toml
[runtime]
edit_file_executable = { path = "D:/.../homegrowth_harness.exe", arguments = ["--", "edit_file"] }

[runtime.native_tools.Shell]
path = "D:/.../homegrowth_harness.exe"
arguments = ["--", "shell_tool"]
```

The same command syntax is supported by `runtime.native_tools.edit_file` and
overrides `runtime.edit_file_executable` for that tool. The JSON envelope,
`call_id`, and response normalization are independent of the selected binary.

### Data-driven tool call extraction

The runtime additionally accepts `tool_use_rule_path` and `tool_use_endpoint`
as **both** optional string fields in its stream bootstrap. Example:

```json
{"mode":"stream","version":1,"settings_path":"D:/.../runtime.toml","tool_definitions":[],"tool_use_rule_path":"D:/homegrowh_harness/lib/model_protocol/src/tools_use/openai.json","tool_use_endpoint":"chat_completions"}
```

The runtime opens and reads the requested JSON file **once** during
bootstrap. It has no dependency on `model_protocol` and never guesses a
provider. An invalid file or unknown endpoint fails before accepting commands.

With a rule selected, each later `tool_call` field holds either a **complete
provider response object** or an **ordered JSON array of already-decoded SSE
events**. It is interpreted using only the configured paths; tool definitions
are consulted later, solely by the existing execution/validation code.

```json
{"command_id":1,"tool_call":{"choices":[{"message":{"tool_calls":[{"id":"c1","type":"function","function":{"name":"read","arguments":"{\"path\":\"README.md\"}"}}]}}]}}
```

When a provider response contains multiple calls, the command MUST supply an
explicit zero-based `tool_index`. With only one matching tool, it may be
omitted. One stdin command executes **at most one** selected tool. The runtime
does not execute the other calls, even when they are present in the response.
Partial streams (missing a configured end marker), malformed selectors,
conflicting deltas, missing identity or incomplete argument JSON are rejected
with the same six-field `Error` schema as other runtime failures.

The same two optional fields also work in the **one-shot** input alongside
`settings_path`, `tool_definitions` and `tool_call`; `tool_index` is optional
there too. Old callers omitting these fields continue to pass canonical
`{id,type,function:{name,arguments}}` calls unchanged. No Session caller
was modified as part of this work.

The JSON rule must have the endpoint key selected by the caller (for example,
`chat_completions` or `responses`) containing `completed` and `stream`
mappings. The completed mapping uses
`items`, optional `where: {path, equals}`, `id`, `name`, `arguments`.
The stream mapping supports `mode: indexed_delta_batch` (indexed fragments,
concatenated arguments, `finish_when`) or `mode: completed_item` (an
`event` predicate and `item` selector). All paths are arrays of object
keys or nonnegative array indexes. Example configuration files exist in
`lib/model_protocol/src/tools_use/` for OpenAI, NanoGPT and DeepSeek.

The sole error envelope is `tool_runtime::Error`, declared in the umbrella header
`include/tool_runtime/tool_runtime.h`:

```cpp
struct Error
{
    std::string source;
    std::string operation;
    std::string type;
    std::string message;
    nlohmann::json::array_t data;
    std::vector<Error> causes;
};
```

`data` and `causes` always serialize as arrays, including when empty. There are
exactly six top-level fields. Native codes, API names, paths, JSON parser ids and
byte positions, exception types, stderr, and process exit status belong in `data`.
Invalid UTF-8 input/output is preserved as an object containing `encoding: "bytes"`
and an array of byte values, so reporting an encoding failure does not corrupt the
original bytes or fail JSON serialization.

`deserialize_error` returns `Result<Error>` and validates the entire recursive
envelope. `Result<T>` returns either an owned value or an owned `Error`. Success
has no error; failure has no value. The serialized tool result items use
`{"ok": true, "value": ..., "error": null}` or
`{"ok": false, "value": null, "error": ...}`. `ok` belongs to the tool envelope.
The previous result-item `result` field is now `value`; successful worker payloads
inside that value retain their original structure.

A conforming worker error is forwarded unchanged unless the adapter has context
to add. Legacy worker fields are retained in `data`; legacy cause aliases are
converted into recursive `causes`. Separate failed result entries remain separate
causes even when their content is identical. A process failure or unsuccessful
exit adds execution context and retains reported worker errors in `causes`.
Batch failures retain partial success results, their positions, and envelope
metadata in `data`.
There are no event lifecycle fields or primary/secondary flags in `Error`.

Process handles and pipe descriptors use RAII. Reads, writes, waits, and cleanup
retain their original native errors. On Linux, a close-on-exec startup pipe carries
the actual `dup2`, `close`, `chdir`, or `execv` errno back to the parent; exit codes
126/127 alone are not treated as the original error. SIGPIPE is blocked only in
the stdin writer thread, with its original signal mask restored afterward.

## Isolated build and tests

Configure this directory directly with an existing nlohmann_json CMake package:

```text
cmake -S package/tool_runtime -B package/tool_runtime/build -Dnlohmann_json_DIR=<package directory> -DTOOL_RUNTIME_PACKAGE_WORKERS=OFF -DTOOL_RUNTIME_BUILD_TESTS=ON
cmake --build package/tool_runtime/build --config Release
ctest --test-dir package/tool_runtime/build -C Release --output-on-failure
```

This builds and tests only this library and its fixtures. When configured by the
parent project with `edit_file` available, worker packaging keeps its existing
default behavior. The C++ regression suite checks schema round trips, legacy
adapters, native failure payloads, concurrent pipe I/O, quoting, and resource
cleanup. The Python suite checks the executable's complete JSON protocol through
native and TypeScript worker fixtures; TypeScript checks require an existing Node
installation.

## Source ownership and dependency boundaries

The executable entry `main.cpp` delegates to `tool_runtime.public.cpp`,
the sole Public runtime owner of the one-shot/stream protocol, request
preparation, tool dispatch, error preservation, and result normalization.
This avoids separate Public owners calling each other for each tool request.
Its `tool_runtime.execution_*.support_public.cpp` groups contain the process,
dispatch, and normalization operations directly owned by that Public runtime.
Each leaf .cpp includes its own leaf .h and may not include or call another leaf.

Shared primitives are deliberately limited:

- error/error.shared_leaf.*: one stable six-field error interface across
  OS, worker and protocol boundaries; duplicating error construction in each
  leaf could diverge from the public error contract.
- platform/path_text.shared_leaf.*: platform-specific UTF-8 path conversion
  for independent process, configuration and filesystem error paths. Passing
  text preconverted through every native failure obscures original OS context;
  copying the converter duplicates platform logic.
- runtime/runtime_types.shared_leaf.h and process/process_types.shared_leaf.h:
  plain transport types with no orchestration or policy.

Unused private compatibility barrels `error/error.h`, `platform/platform.h`,
`runtime/terminal.h` and `runtime/response.h` have been removed. Tests include
specific operation headers, like production callers. Process execution is the
`tool_runtime.execution_process.support_public.h/.cpp` group owned by
`tool_runtime.public.cpp`;
each platform's `run_platform.h/.cpp` is a directly included operation pair.
tests/leaf_architecture_test.py checks all internal leaf include boundaries.
