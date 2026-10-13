# file_lock (C++20)

Standalone cross-platform native file lock primitive and `file_lock` executable.
No TypeScript backend or PowerShell process. Build target: `file_lock_cli`; output:
`executable/file_lock.exe` (Windows) or `executable/file_lock` (Linux).

## Process protocol

Send one UTF-8 JSON object per line to stdin. Receive exactly one JSON object
per command on stdout, with `{ "value": ..., "error": null }` for success or
`{ "value": null, "error": HHError }` for failure. Error always has the six
fields `source`, `operation`, `type`, `message`, `data[]`, `causes[]`.

```jsonl
{"operation":"open","path":"/absolute/path/to/existing-file"}
{"operation":"read"}
{"operation":"write","text":"new UTF-8 content"}
{"operation":"restore"}
{"operation":"commit"}
{"operation":"close"}
```

`open` acquires an exclusive native handle and snapshots original file bytes.
Subsequent commands use the same handle. An uncommitted `write` is provisional:
`close`, normal stdin EOF, and C++ object destruction attempt to restore the
snapshot **before** releasing the native handle (RAII). Explicit `restore`
rewrites that snapshot and keeps the lock. `commit` accepts the current flushed
bytes as the new snapshot so the change survives `close` or EOF. Subsequent
uncommitted writes roll back to the newly committed snapshot.

`close` performs rollback and then exits the process. If rollback fails, the
process returns an HHError with the underlying native cause and retains the
handle for a possible retry. On EOF the process attempts the same rollback,
reports an HHError and exits nonzero on failure. The destructor performs one
last best-effort restore when unwinding, but cannot report exceptions.

**RAII does not run after forced process termination, a crash, or power loss.**
It cannot guarantee successful restoration when native I/O itself fails.
Only one file may be open per process. Failed commands produce error replies
without implicitly closing the handle. `write` replaces the full file and
flushes before success. `read` returns the current contents as a JSON string
(therefore this executable's text interface requires valid UTF-8 file data).

Windows uses `CreateFileW` with `FILE_SHARE_READ`: other processes can open
the file to read while its writer lock is held, but cannot acquire another
write handle. A read racing with an in-place write is **not** guaranteed to
observe an atomic JSON snapshot; consumers must revalidate after acquiring
the native lock. Linux uses `open` plus nonblocking
`flock(LOCK_EX | LOCK_NB)`: **Linux locks are advisory**; other writers must
cooperate, and path replacement/unlink is not prevented. Linux rejects symbolic
links at the final path component. No polling or retry is performed.

The matching C++ API is declared in `include/file_lock`: `LockedFile::open`,
`read`, `write`, `restore`, `commit`, `close`. It is independently usable by native callers.

Build from repository root:

```sh
cmake -S . -B build -DHH_BUILD_TESTS=ON
cmake --build build --config Release --target file_lock_cli
ctest --test-dir build -C Release -R '^file_lock_protocol$' --output-on-failure
```
