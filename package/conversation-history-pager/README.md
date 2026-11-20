# Conversation History Pager SDK

DB-only, read-only SQLite page reader. It never reads `conversation.toml`, starts
a Session, hydrates RAM, edits the display projection, or modifies a viewport.

```ts
import { loadLatestPage, loadPage } from "@hh/conversation-history-pager"

const dbPath = config.storage.conversation_db_directory // supplied by caller
const first = await loadLatestPage(conversationId, repo, dbPath)
const previous = await loadPage(conversationId, repo, first.currentPage!, "old", dbPath)
const next = await loadPage(conversationId, repo, previous.currentPage!, "new", dbPath)
```

`dbPath` is the **storage root** (`D:/hhdatabase1` in the current local
configuration), not the `conversation.toml` file path. The SDK resolves
`<dbPath>/<repo>/<conversationId>/<database_file>` using `repo.json` and the
optional `database_owner.json` pointer. It rejects missing/unsafe paths.
`repo` may be a stored repository directory name or a full repository path;
full paths are verified against the conversation metadata.

`PageCursor.firstRowId`/`lastRowId` are the two row IDs bounding the caller's
**current DB-backed window**, not a numeric page index. A standalone client
typically passes `page.currentPage` (one page); the Host viewport passes the
first/last IDs of its current mounted window (up to two pages). `old` uses the
first boundary; `new` uses the last. Every nonempty result returns its own
`currentPage` for the next call, rows in chronological order, and
`hasOld`/`hasNew`. An empty result has a null cursor and does not replace the
caller's current cursor. Each fetched page holds at most 120 rows, with a
6 MiB payload budget.

`caughtUp: false` means the DB's materialized display cache is a valid but
lagging prefix. Invalidated/missing caches are **errors**; callers must sync
the cache separately. Missing/deleted boundary IDs raise `INVALID_CURSOR`,
never an implicit fallback to the newest page. Live RAM ↔ DB reconciliation
belongs exclusively to the runtime/service consuming this SDK.
