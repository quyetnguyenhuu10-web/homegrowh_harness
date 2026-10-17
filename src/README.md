# Multi-call executable (Windows)

The single **native C++ runtime image** for production is
`executable/homegrowth_harness.exe`. The Node executable and JavaScript tool
host/runtime files remain independent and are not folded into this image.
An OS process always enters through `src/main.cpp` (`wmain`). The selector
dispatches to an independent module entrypoint, rather than linking multiple
symbols named `main` into one executable.

```powershell
cmake --build build --config Release --target homegrowth_harness_cli
@{ module = 'account_sandbox'; arguments = @('info') } | ConvertTo-Json -Compress | executable/homegrowth_harness.exe --stdin
@{ arguments = @('info') } | ConvertTo-Json -Compress | executable/homegrowth_harness.exe -- account_sandbox --stdin
executable/homegrowth_harness.exe -- account_sandbox info
executable/homegrowth_harness.exe -- account_sandbox --help
executable/homegrowth_harness.exe -- account_sandbox run-native --workspace D:\scratch --read-only C:\ --read-only D:\ -- cmd.exe /c echo hello
executable/homegrowth_harness.exe -- account_sandbox run-native --workspace D:\scratch --read-only C:\ --read-only D:\ --terminal -- cmd.exe /c echo hello
echo '{"operation":"exists","signature":"nonexistent"}' | executable/homegrowth_harness.exe -- credential
executable/homegrowth_harness.exe -- terminal_session '{"endpoint":"...","executable":"...","arguments":[],"working_directory":"..."}'
echo '{"broken":' | executable/homegrowth_harness.exe -- tool_runtime
executable/homegrowth_harness.exe -- terminal_runtime_v2 hh-terminal-v2-<conversation-owner-id>
executable/homegrowth_harness.exe -- message_hub_server '\\.\pipe\hh_hub' 4
executable/homegrowth_harness.exe -- message_hub_client '\\.\pipe\hh_hub'
executable/homegrowth_harness.exe -- edit_file --toolcall-stdin
executable/homegrowth_harness.exe -- sessions_loop <config.json>
executable/homegrowth_harness.exe -- session_runtime <ipc-name>
executable/homegrowth_harness.exe -- session_runtime_v2 <ipc-name>
```

## Two equivalent input modes

**Structured stdin (recommended for new callers):**

```text
homegrowth_harness.exe --stdin
stdin first line: {"module":"session_runtime_v2","arguments":["hh-session-pipe"]}
```

You may keep the module selector in argv and put only its bootstrap arguments
in the JSON header with `homegrowth_harness.exe -- session_runtime_v2 --stdin`:
`{"arguments":["hh-session-pipe"]}`. The `arguments` array defaults to empty.
Only `module` and `arguments` are valid header fields. Each argument must be
a UTF-8 JSON string. A header must end with `\n` (or `\r\n`), even when no
module request body follows. The newline separates dispatch metadata from
the module's own stdin stream.
Invalid headers fail with six-field HHError on stderr.

**Original argv (still fully supported):**

```text
homegrowth_harness.exe -- session_runtime_v2 hh-session-pipe
```

The dispatcher reads **only the first line** when `--stdin` is selected.
Remaining stdin bytes are passed to the original module unchanged. Therefore
modules with their own stdin protocol still receive their JSON/JSONL requests,
for example:

```text
homegrowth_harness.exe --stdin
stdin line 1: {"module":"credential"}
stdin line 2: {"operation":"exists","signature":"example"}
```

For a module already consuming raw stdin, its existing invocation
(`homegrowth_harness.exe -- credential`, `-- file_lock`, `-- tool_runtime`)
continues to work without any dispatch header. Host and Session IPC paths
remain unchanged.

`run-native` enforces Windows PSEC. A workspace must already exist and must
not contain the trusted launcher. With `--terminal`, the non-interactive CLI
keeps ConPTY stdin open until the child exits. It does not provide an interactive
shell. The actual command and its descendants are separate OS processes.

The same executable also supports the private `--worker` and
`--native-terminal` entrypoints used by account_sandbox when it is explicitly
selected as the trusted runner/launcher. These modes retain their original
arguments, are **not** user-facing commands, and do not relax PSEC.
The standalone targets remain buildable as comparison fixtures, but production
runtime configuration now selects the multi-call image.

## Native build output layout

For the root CMake project, all **standalone** native executables (including
test and diagnostic programs) go to `Debug/` in the repository root, even when
built individually with `--config Release`. This keeps independent builds from
repopulating `executable/` with old native images.

Only target `homegrowth_harness_cli` writes a native C++ image to
`executable/homegrowth_harness.exe`. The `executable` convenience target also
builds the JS worker package there, but does **not** copy legacy native EXEs.
The Node executable and JavaScript runtime artifacts keep their original paths.
Existing files left by older builds must be moved/cleaned separately; changing
CMake output directories does not automatically delete old artifacts.

All native runtime roles launch executable/homegrowth_harness.exe. CMake builds the
multi-call executable only into that directory, regardless of configuration.
Stop owned resident runtime processes before replacing the production image
on Windows; do not select a Debug/staging executable at runtime.

Do not treat the resident daemon PID as a terminal shell PID. `TerminalRun.pid`
identifies the trusted native launcher (`pidRole=native_terminal_launcher`),
while `terminal_runtime_v2` owns multiple terminals and remains alive across
individual `TerminalKill` requests. On successful `TerminalKill`, Session V2
waits until the launcher exits before returning `running=false` and
`status=killed`. The underlying process's native exit code is retained;
`terminated_by_request` distinguishes acknowledged Job Object termination
from a spontaneous nonzero exit inside `account_sandbox`.

`src/error.h` reuses the library's six-field `Error` as the executable's
`HHError`; `src/error.cpp` provides the one error boundary for dispatch and
Win32 failures. Existing normalized causes are forwarded without rewriting.

The `credential` module reuses the one-shot JSON stdin/stdout protocol
(`value` plus six-field `error`); it accepts no CLI arguments. The
`terminal_session` module reuses the JSON bootstrap argument and IPC response
protocol (`ok` / `value` / six-field `error`). Both retain independent process
invocations of the same image. Host/Session production callers use the roles
selected in `configs/runtime.toml` and `configs/runtimev2.toml`; standalone
executables remain available for comparison and migration compatibility.

New modules should expose a distinct `module_main(int, wchar_t**)` callable
and be selected by `src/main.cpp`. Never add another OS `main`/`wmain` symbol.

`tool_runtime` reuses the legacy broker entrypoint and supports both its
one-shot JSON and persistent JSONL `mode=stream` protocols, including the
tool result's native six-field error object and nested causes. It reads stdin
and accepts no command-line arguments. `terminal_runtime_v2` reuses the
resident terminal daemon's CBOR-over-IPC protocol and its independent process
lifetime. Production configs select the multi-call modules, while standalone
build targets remain available. Dispatch argument errors use the common
`HHError` shape. The
original terminal daemon returned bare exit codes 3/4/5 for IPC startup or
accept failures; this module additionally reports a six-field `HHError` on
stderr containing the original exit code, without inventing an underlying
Win32 error cause that the original daemon did not expose.

`edit_file` and `sessions_loop` are also separate OS invocations of this image.
`edit_file` shares the original batch editing implementation but, **in the
multi-call route only**, converts request errors and failed per-file results
to the six-field HHError contract. Original error identifiers and OS codes
remain in `data`; the separately built edit_file.exe keeps its legacy wire.
`sessions_loop` forwards the V1 loop implementation; dispatcher argument
errors and ordinary exceptions are HHError in the multi-call route, whereas
the original sessions_loop.exe retains its existing stderr messages.

`session_runtime` and `session_runtime_v2` compile the original V1 and V2
runtime entrypoints into the aggregate under distinct symbols. Each accepts
exactly one IPC endpoint, maintains an independent process lifecycle and
forwards the runtime's original structured IPC error and exit code without
replacing them with a generic failure. `src/runtime_argv.cpp` converts the
wide Windows command line into UTF-8. Both original standalone executable
targets remain unchanged.

## Production deployment and verification

Runtime selectors are always a TOML table containing `path` and `arguments`:

```toml
session_runtime_executable = { path = '../executable/homegrowth_harness.exe', arguments = ['--', 'session_runtime_v2'] }
```

V1 selects `session_runtime`, `tool_runtime` and `terminal_session`; V2 selects
`session_runtime_v2`, `tool_runtime` and the resident `terminal_runtime_v2`.
Both select `credential`, `shell_tool`, `edit_file` (the tools add their
`--toolcall-stdin` suffix once), and the Host uses `file_lock`. The native
ConPTY launcher uses the same EXE with its private `--native-terminal`
bootstrap; account_sandbox's private `--worker` bootstrap is also available.
These selectors do not change IPC, lifetime, protocol, credential stdin,
HHError causes or PSEC policy.

The `node_executable`, `tool_host` and `tool_runtime_tools` paths still point
to the separate Node distribution and TypeScript artifacts. Build scripts
keep all the old native targets; the aggregate is a production routing change,
not target deletion.

```powershell
cmake --build build --config Release --target homegrowth_harness_cli
ctest --test-dir build -C Release --output-on-failure -R '^homegrowth_harness_'
```

With `HH_BUILD_TESTS=ON`, this target also builds the unchanged standalone
comparison fixtures used by the Session/Edit File protocol tests. The
`homegrowth_harness_production_config` test checks both shipped runtime
configs and asks Windows to resolve the executable image of a live child PID.
It is not a replacement for an actual provider Send/Cancel or persistent
Terminal V2 workflow test.
