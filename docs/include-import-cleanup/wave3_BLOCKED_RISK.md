# Wave 3 — genuine blocked source boundaries

The user selected literal include/import-only roles and C++ own-header pairs. No C++ call/symbol inference is counted in this target. Do not mistake parser/resolution blockers for confirmed architecture violations. Both baseline inventories are immutable; no suppression, classifier/editable gate, test assertion, role-only rename, duplicate error normalizer or OS process force-close is acceptable.

## Windows mapped source blockers

- `package/sessions_v2/src/request/turn.cpp` refused writing during an otherwise coherent attempt to move the pure Event Port exception translator into an existing canonical error Shared Leaf. Exact 36-file byte backups were captured. The rollback check found all original files unchanged; incremental Shared Leaf code was removed. No Session event order, DB state or native retry semantics changed.
- A second atomic patch to `package/sessions_v2/src/error/error.shared_leaf.h` was itself blocked, with no modified files retained.
- `lib/event_port/include/event_port` is public C++ contract but includes a private `error.shared_leaf.h`. Physically moving the exposed `Error`/`Result<T>` types into this public header would have reduced the private include, but Windows mapped-file protection rejected the write. No private API was copied or linker state altered.
- Desktop `desktop_host.agent_renderer.support_public.ts` and other active host support files have had write conflicts from Windows memory mapping. These were not force-unmapped; any failed batch was automatically rolled back.

## Unverified plugin/renderer/runtime boundaries

- `package/plugin/**`: Registry/module/handle state, process worker identity, source-path-pinned tests, hosted provider APIs and six-field results require public composition, not artificial pass-through wrappers. Two sole-consumer operations were safely co-located; remaining leaf→leaf and facade exports require coordinated API ownership.
- `package/chat-client/**`: one private MCP formatter now belongs to Send owner. Do not duplicate native MCP reference text in renderer.
- `lib/tool-status/**`: full isolation packaging currently emits extra declaration contract files compared with a stale seven-file fixture; separate Lean equivalence requires an installed `lean` command and is unavailable in current Windows environment. No assertions were changed for a green badge.
- `plugins/chatgpt-web/**`: role boundaries around credential/DPAPI, tunnel/control, owned browser, tool relay and MCP Session cancellation cannot be changed by fake module alias or swapping source extension. One sole-use OS launch operation was safely co-located. Capability-map fixture expects eight control APIs while current manifest includes nine.
- `package/sessions_v2/**`, C++ Windows and Linux transport, and root native Entry include ownership require focused MSVC, actual native error schema tests and source-path identity evidence. Linux-specific changes are skipped.

See separately owned Wave 3 agent reports for Chat Workspace package, CLI/TUI, GitHub and Desktop Host. The target of 100 is a goal, **not a reason to falsely credit concurrent work or introduce new findings**.
