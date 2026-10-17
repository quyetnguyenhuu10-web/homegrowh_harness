# Electron Desktop

Electron shell in this directory; the renderer is the independent UI runtime at
`plugins/ui/src/desktop/runtime.public.tsx`. As in CLI V2, Host production source
imports **no plugin implementation or type**. Host resolves capabilities through
Plugin Service and communicates over Message Hub. Electron's isolated preload
only relays the versioned protocol in `package/desktop_protocol`; it exposes no
Node, filesystem or generic Electron IPC API to the page.

```powershell
npm --prefix host/desktop install
npm --prefix host/desktop run build
npm --prefix host/desktop start -- --workspace "D:\my-project"
```

`build` first rebuilds the native `homegrowth_harness_cli` target in the existing
Release CMake tree, then builds the Host and independent UI. The native executable
must match the Session/Terminal source: an older executable can return command IDs
without supporting the Desktop delta route. Close Desktop before rebuilding and
reopen it afterwards so resident processes load the new executable.

Optional `--conversation <id>` reopens an existing conversation. Storage comes
from `configs/conversation.toml`, models/credentials from the existing Session
configuration. `--db-root`, `--runtime-config`, and `--profile` explicitly select
alternate storage/config/profile paths. No existing database is replaced or
migrated by this shell. `job_owner.exe` contains the owned process tree.

## Ownership and delivery

- UI owns ChatContainer, tool renderers, navigation, render buffer diff, scroll,
  optimistic user rows, and presentation activity state. Its composer generates
  a UUID `input.id`. The user row is appended synchronously using that ID before
  IPC. Host echo and persisted `input_id` use the same identity.
- Host uses `manager_conversation`, `conversation_list`, `parse_token`, the
  existing Session API and tool-event dispatcher. It does not run tools or
  reconstruct the Session model/tool loop.
- Send is routed with conversation and Send IDs. Host acknowledges promptly,
  saves the explicitly selected access under the native `repo.json` lock, then
  Session acquires the native lease and retains it through model/tool execution
  and Session cleanup. A provisional `access=pending` rolls back on normal close.
- Parsed text fragments are published immediately, independently of SQLite
  writes. A text row uses conversation + Send/run + native stream + channel;
  snapshots reconstruct exactly that ID. Host sends data; only UI compares it.
  Equal rows retain their object and DOM identity. Changed text patches that
  same keyed row. Ending token animation never changes the React key.
- `running/completed/failed` Send events travel through Message Hub, always with
  conversation + Send IDs. UI maintains sidebar spinners independently of which
  conversation is selected. Late starts cannot resurrect a completed Send.
- UI renders 120-row pages and at most 240 rows, preserving DOM anchors in both
  directions. Streaming follows the bottom only while pinned. Scrolling up
  suspends following; returning to the bottom resumes it. History projection
  currently scans stored events to correlate tools before slicing a render
  window; the scan itself is not bounded to 240 database events.
  An older-page read that trims nothing keeps accepting live rows arriving
  during that read; a pending row is not mistaken for unloaded newer history.
- DB and PTY receipt/ACK processing keep their existing independent ownership.
  Unopened/trimmed rows do not block persistence. View IDs reject stale page
  responses after a conversation switch. Terminal bubbles are read-only; native
  terminal ownership stays with the conversation through separate Sends.
- The native Terminal forwards deltas directly to the shared Desktop Hub inbox.
  Its worker pool remains alive after Send; output and the matching command finish
  reach the dispatcher even when the model has finished. Shutdown uses the same
  conversation and delta route, and only targets resources from this Host's Sends.
- Image tool results preserve their existing data URLs for live rendering and
  DB restore. Screenshot metadata alone is not used as a browser image source.
- Error banners copy their complete original error through the isolated
  Electron clipboard operation and expose selectable details. Structured Host
  errors are available in the profile's `errors.jsonl` for diagnosis.

Closing the shell waits for an active Send to release its lease before closing
resident runtimes. This version does not introduce a new cancellation protocol,
implicit reconnection, or crash recovery for uncommitted RAM events.

## Verification

```powershell
npm --prefix host/desktop run typecheck
npm --prefix host/desktop test
npm --prefix plugins/ui test
npm --prefix host/desktop run verify:events
npm --prefix host/desktop run smoke
npm --prefix host/desktop run test:clipboard
npm --prefix host/desktop run test:e2e
npm --prefix host/desktop run test:terminal
```

Smoke launches a hidden real Electron window, native Hub and Plugin Service with
test storage inside `.verify-audit`. The E2E fixture uses a loopback SSE model and
a unique synthetic credential, erased in `finally`; no paid model is called.
It checks the actual composer, optimistic user DOM, native Session request,
streaming/snapshot identity, spinner and scroll behavior. Native GUI/credential
tests need the ordinary desktop account's access, outside a restricted sandbox.

`test:terminal` runs a real native PTY through the shared Hub, worker inbox,
dispatcher, SQLite and Electron tool renderer. It requires output while the Send
is active and after it finishes, unchanged row/DOM identity, final completion,
and both output stages in the owning conversation's database.

After updating the manifest or renderer, close and reopen Desktop so the resident
Plugin Service and page load the new contract. Session API 4.0.1 fixes the stale
API 22 static runtime schema; it does not invent registry/permission fields.
