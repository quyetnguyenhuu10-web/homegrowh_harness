# Chat Send critical path

## Start

The Send client confirms its selected view with `open`. Reconfirming the SAME
conversationId/viewId is idempotent in the backend: join an in-flight initial open,
or reread the small model selection after successful hydration. Do not run journal
recovery/SQLite flush/display-index hydration, reset pagination, or replay rows on
this path. A different view still performs its real recovery/hydration. A failed
initial open is not cached as successful.

This avoids holding the next Send behind an earlier Session's asynchronous SQLite
commit. Permission/access barriers and the pre-native session_config DB receipt
are unchanged. No HTTP/open ACK is interpreted as native Session completion.

## End

The owner now explicitly sequences:

1. Native close/release and access-lease cleanup.
2. Finish required presentation/asset/manifest work.
3. Fsync and publish the complete replayable EOF checkpoint.
4. Receive the row worker's metadata-only handoff ACK.
5. Publish the real terminal activity.
6. Release foreground controls and allow SQLite staging/commit.

`checkpointSession(..., {flush:false})` holds that Session's batch from generic
flush/retry lanes. Only `flushSession(owner, sendId)` after handoff/activity releases
the hold. A failed checkpoint or worker handoff cannot publish false idle or discard
its RAM ownership. DB failure retains its durable journal and the independent
persistence warning/retry path; it cannot change native terminal status back to
running. Native, RAM handoff, journal durability and SQLite ACK remain distinct.

Journal publication retains fsync, close, full readback checksum/decode validation,
atomic no-overwrite publication and directory-sync policy. The redundant decode of
the in-memory encoded buffer was removed; it provided no proof about on-disk bytes.
A synthetic 16.9 MB journal measured approximately 94 ms for that redundant decode
in one tool run. This is not a measured end-to-end speedup on the user's Session.

The Chat Client SDK applies the real activity event before calling row/buffer
observers. A slow/failing presentation subscriber cannot keep the authoritative
client activity at running after that terminal event has arrived. No timer,
optimistic receipt or tool_result fabricates completion. SDK version: 0.1.1.

## Optional diagnostics

Set `HH_CHAT_SEND_TIMINGS=1` in the backend launch environment to write correlation-
scoped `chat_send_timing` records to stderr. They contain conversationId/sendId,
phase and elapsed milliseconds, never prompt/model body/credentials. Phases cover
request, history, model/permission persistence, session_config receipt, native and
access release, presentation flush, checkpoint, worker ACK and terminal activity.
These records have NO lifecycle authority and do not replace native signals.

## Build/install after this change

The dispatcher producer and Chat Client SDK must be rebuilt before app consumers:

```powershell
cd D:\homegrowh_harness
npm --prefix package/chat-client run build
npm --prefix package/chat-workspace/internal/event_dispatcher run build
npm --prefix package/chat-workspace uninstall --no-save @hh/chat-client
npm --prefix plugins/chat-workspace uninstall --no-save @hh/chat-client
npm run chat:install
npm run chat:build
```

No running application is deployed/restarted by this code change. Full build and
semantic verification are left to the user on request. Targeted regression sources
cover duplicate/in-flight open, native/checkpoint/worker/activity/DB ordering,
checkpoint failure, deferred-flush hold, journal errors and client observer order.
