# Native Session request pause

`pause_session(Session&, control_id)` closes the Session-owned provider-dispatch gate.
It does not cancel or join provider/tool work, abort approvals, close Session, or
change SessionState. `resume_session(Session&, control_id)` reopens that gate.
Both controls are thread-safe against the one Session executor; the caller must
keep Session alive. Repeated pause/resume is a no-op. A terminal Session rejects
controls. Cancellation/close always wakes a blocked dispatch for cleanup.

The linearization point is native dispatch admission, serialized with pause.
A request admitted before pause may finish normally; no later admission is allowed
until resume. Every provider HTTP request, including compaction summary and the
response after summary, passes this gate. There is no pause deadline, polling,
retry, or synthetic tool result. Tool-result timeouts keep their existing meaning.
The Session deadline excludes the interval from accepted pause to resume; a pause
never arms or derives its duration from either configured timeout.

Protocol **5** extends the existing single-Session V2 runtime protocol (previously
3): CBOR `[command_id,20]` = pause_session; `[command_id,21]` = resume_session.
Control commands enter through the addressed reader, not the busy executor queue.
Old opcodes retain their meaning. No model tool exposes these controls.

Native EventPort source `sessions_v2` emits:
- `session_pause_requested`: `{command_id,pause_id,loop_id}` when the gate closes.
- `session_paused`: `{command_id,pause_id,loop_id}` only when dispatch actually waits.
- `session_resumed`: `{command_id,pause_id,loop_id}` when resume opens the gate.
`pause_id` is the command ID of the accepted pause. References include command_id.
Events and control transitions are serialized at the gate. Event delivery failures
preserve the normal six-field Error contract; they never become a successful ACK.
A pause with no subsequent Request may finish normally instead of emitting paused.

Chat Workspace persists `stopBehavior: "cancel" | "pause"` (default cancel) in
its existing backend preferences. One Stop button selects the operation. During
pause request/wait/resume it cannot issue another Stop/Cancel. Only a correlated
native `session_paused` event allows Backend to publish activity.pauseState=paused;
HTTP delivery or command_finished is not that proof. Pending UI is the existing
blue Send with spinner; paused UI uses the same Send skin with a play triangle.
Resume retains the same Send, native Session, loop_id and history. Active activity
snapshots carry pauseState across navigation/bootstrap/resync. Cancel UI is unchanged.
