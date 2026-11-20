# @hh/native-file-lock

Node client for an explicitly supplied native transactional file-lock executable.
No runtime or peer dependencies. Built ESM + declarations; no application source,
React, Session, database, executable discovery, automatic installation or retries.

## Package lifecycle

Run in this directory: `npm ci`, `npm run typecheck`, `npm run build`, `npm test`,
`npm pack`. Each command uses this package's own declared dev toolchain. Install the
resulting tarball with npm; import only `@hh/native-file-lock`. Private subpaths are
not exported. `private: true` prevents accidental registry publication.

```ts
import { createNativeFileLockClient, isFileLockContention } from '@hh/native-file-lock'
const client = createNativeFileLockClient({
  executable: '/caller/selected/native-program', args: ['--', 'file_lock'],
})
const file = await client.open('/caller/selected/document')
try {
  const original = await file.read()
  await file.write(original + '\n')
  await file.commit() // Explicitly accept changes as the new rollback baseline.
} finally {
  await file.close() // Waits for the owned native process to close.
}
```

## Native protocol / dependency

This package does NOT ship or build a native executable. The caller must supply
one implementing the following protocol. Homegrowh Harness's existing file_lock
multi-call entry is a compatible implementation. Missing or incompatible native
programs fail; there is no JavaScript locking fallback.

Transport: UTF-8, one JSON object per line on stdin/stdout, no unsolicited output.
Requests are `{operation:'open',path}`, `{operation:'read'}`,
`{operation:'write',text}`, `{operation:'restore'}`, `{operation:'commit'}`,
`{operation:'close'}`. Each receives exactly `{value,error}`: success uses null
error, failure uses null value and a complete six-field structured error. Read
success returns text. stderr is diagnostics, never protocol output.

The native resource owns an exclusive OS handle. Open retains a rollback baseline;
restore reverts provisional writes; commit replaces that baseline. Close/destruction
restores uncommitted writes and releases the handle. The SDK does not reinterpret
this authority. A protocol ACK is not OS exit proof: close waits for process close
and rejects abnormal exit, even after a close ACK. Callers MUST close every acquired
handle in finally. Requests are FIFO per handle; close is idempotent and rejects
new operations. There is no timeout, pool, restart, implicit retry or Session owner.

`isFileLockContention(error, platform?)` classifies only the native open operation's
known Windows sharing/lock violations or Linux flock EAGAIN. Access denied is NOT
contention. Classification performs no retry; the caller owns any wait policy.

`source` optionally names the caller's diagnostic layer. Native structured errors
are forwarded unchanged. Spawn/stream/protocol/exit failures retain native metadata,
raw protocol body, stderr and original cause trees in the six-field envelope:
`source, operation, type, message, data[], causes[]`.

## Verification and boundaries

Tests exercise a real child-process protocol fixture; this fixture is NOT an OS
locking implementation. Application integration tests separately exercise the real
native executable, exclusion, rollback and commit. Artifact tests npm-pack/install
offline into `.test-artifacts/` INSIDE this project, use an empty npm cache, reject
source/private imports and check declarations in NodeNext/Bundler with ES2022-only
types. A permission-restricted import consumer cannot read repository source. A
separate installed consumer exercises child-process RPC; it is not claimed to be a
sandboxed native process. Fixtures are cleaned in finally. Production assets and
native executables are never installed outside the project by these tests.

The application retains executable discovery, repository JSON/schema, permissions,
local reader/lease coordination, Session access policy and retry decisions.
