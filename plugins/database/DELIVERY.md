# Idempotent Desktop delivery (database.events 2.1)

Two additive manifest operations retain the existing single Result/HHError
envelope and leave old append/history APIs available:

- `append_delivery({directory,file,delivery_id,event,protocol_registry_path?})`
  stores an event and its receipt atomically. Repeating identical data returns
  `duplicate:true`; reusing the ID with different data fails. Existing protocol
  rules still filter provider fragments; receipts do not put PTY into model history.
- `append_terminal_delta({directory,file,stream_id,cursor,terminal_id,command_id,
  bytes_base64,completed})` commits each frame/receipt atomically. Cursor order is
  contiguous per producer stream within one conversation DB. Replays are
  idempotent, gaps/conflicts fail, and a final frame seals only its command.

Host chooses the DB file from the event's explicit conversation owner. SQL
transactions own data/receipt consistency; UI selection has no role. ANSI bytes
stay in the independent terminal store, including partial UTF-8 sequences.
`read_terminal_stream` retains its existing bounded display window; all committed
chunks remain durable. The legacy `save_terminal_result` final-snapshot API stays
available for existing callers.

Bun returns null for missing rows and may defer releasing `.prepare()` statements
after `.close()`. The driver adapter normalizes absence to undefined and explicitly
finalizes the operation's statements. Cleanup failures retain structured causes.
See [Bun's SQLite resource contract](https://bun.com/reference/bun/sqlite/Database/close).

`npm test` exercises receipt conflicts, cursor gaps, partial/final persistence,
reopen and unchanged model-history behavior. Desktop's dispatcher integration
also runs actual SQLite with the public UI buffer under Bun.
