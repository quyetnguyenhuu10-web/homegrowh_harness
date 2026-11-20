# Native MCP runtime composition

`run(int,char**)` is the public executable composition entry declared in
`include/mcp_runtime`. It owns the addressed Message Hub interface, runtime State,
worker dispatch and shutdown. Library transports retain their own public contracts.

## Internal source boundaries

```text
run.public.cpp (directly owns connection/list/disconnect behavior and status projection)
  +-- run.rpc.support_public.h / .cpp
  +-- run_state.shared_leaf.h
```

RPC support owns correlated RPC, pagination and generation validation; `run.public.cpp`
directly owns connection/list/disconnect behavior and status projection. The support
unit does not include the Public implementation header. Only the owning `run` Public
implementation composes the group.

`run_state.shared_leaf.h` contains the existing `Json`, `Error`, `Result`, `Server`
and `State` representations, not executable connection/RPC workflows or support
prototypes. The Public entry still owns the State instance; Server identities,
mutexes, cancellation token and native Connection objects are not copied into
parallel stores. The source records the last-resort Shared Leaf justification:
merging independent workflows would conflate responsibilities, private copies
would split resource/lock identity, and Public sequencing cannot eliminate the
shared type identity at these existing boundaries.

The former mixed private `run.public.h` was removed. Public ABI/wire schemas,
error causes, connection negotiation, page/byte limits, scheduling and teardown
are unchanged by this header refactor. CMake lists the new headers without changing
compiled translation units, C++ standard or link dependencies.

## Verification scope

The connection and status bodies were moved unchanged into the owning Public
implementation, then the unused connection support pair was removed. The snapshot
is under `.verify-audit/zero-before-files/mcp_runtime`. MSVC compile-only verification
of the resulting `run.public.cpp` passed; a complete linked MCP runtime/integration
run has not been claimed.

The current strict source audit reports zero diagnostics for this owner. Two false
positives for `message_hub::Client::connect` were corrected in the analyzer: a visible
public static class declaration now retains its class-qualified symbol identity.
In-memory regressions prove that a missing declaration still fails and a forbidden
leaf-to-leaf static call is still rejected. No rule, baseline or file exemption was
added. The whole-repository gate still has unrelated remaining findings. No deploy
or restart was performed.

See [source remediation batches](../../docs/SOURCE_BOUNDARY_REMEDIATION.md).
