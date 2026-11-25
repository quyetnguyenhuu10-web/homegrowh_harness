-- Original conversation-store SQLite columns and projections. The Rust G4
-- writer does not backfill or fabricate Session finalization receipts.
CREATE TABLE IF NOT EXISTS events (
    row_position INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    sequence TEXT NOT NULL,
    timestamp_ms TEXT NOT NULL,
    source TEXT NOT NULL,
    level INTEGER NOT NULL,
    type TEXT NOT NULL,
    references_json TEXT NOT NULL,
    data_json TEXT NOT NULL,
    error_json TEXT,
    normalized_json TEXT,
    command_id TEXT,
    state TEXT,
    result_json TEXT,
    protocol_version INTEGER,
    exit_code INTEGER
);
CREATE TABLE IF NOT EXISTS terminal_command_streams (
    terminal_id TEXT NOT NULL,
    command_id INTEGER NOT NULL,
    completed INTEGER NOT NULL DEFAULT 0,
    started_at_ms INTEGER,
    finished_at_ms INTEGER,
    PRIMARY KEY (terminal_id, command_id)
);
CREATE TABLE IF NOT EXISTS terminal_stream_chunks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    terminal_id TEXT NOT NULL,
    command_id INTEGER NOT NULL,
    bytes BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS terminal_stream_by_command
    ON terminal_stream_chunks (terminal_id, command_id, id);
CREATE TABLE IF NOT EXISTS event_delivery_receipts (
    delivery_id TEXT PRIMARY KEY,
    payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS terminal_delivery_receipts (
    stream_id TEXT NOT NULL,
    cursor INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (stream_id, cursor)
);
CREATE TABLE IF NOT EXISTS display_cache_version (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    source_revision INTEGER NOT NULL DEFAULT 0,
    cached_revision INTEGER,
    cached_position INTEGER NOT NULL DEFAULT 0,
    mutation_epoch INTEGER NOT NULL DEFAULT 0,
    cached_mutation_epoch INTEGER,
    terminal_revision INTEGER NOT NULL DEFAULT 0,
    cached_terminal_revision INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO display_cache_version (id) VALUES (1);
CREATE TABLE IF NOT EXISTS display_cache_rows (
    ordinal INTEGER PRIMARY KEY,
    row_id TEXT NOT NULL UNIQUE,
    row_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS display_cache_tools (
    row_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    turn_id TEXT NOT NULL DEFAULT '',
    call_id TEXT NOT NULL,
    snapshot_position INTEGER NOT NULL,
    name TEXT NOT NULL,
    arguments_json TEXT NOT NULL,
    result_json TEXT,
    terminal_id TEXT,
    command_id INTEGER
);
CREATE INDEX IF NOT EXISTS display_cache_tool_by_call
    ON display_cache_tools (run_id, call_id, snapshot_position DESC);
CREATE INDEX IF NOT EXISTS display_cache_tool_by_terminal
    ON display_cache_tools (terminal_id, command_id);
CREATE TABLE IF NOT EXISTS display_cache_terminal_commands (
    terminal_id TEXT NOT NULL,
    command_id INTEGER NOT NULL,
    row_id TEXT NOT NULL,
    PRIMARY KEY (terminal_id, command_id)
);
CREATE INDEX IF NOT EXISTS display_cache_terminal_commands_by_row
    ON display_cache_terminal_commands (row_id);
CREATE TABLE IF NOT EXISTS display_terminal_changes (
    terminal_id TEXT NOT NULL,
    command_id INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    PRIMARY KEY (terminal_id, command_id)
);
CREATE TABLE IF NOT EXISTS send_finalization_receipts (
    send_id TEXT PRIMARY KEY,
    through_position INTEGER NOT NULL,
    event_count INTEGER NOT NULL,
    sealed_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS send_feedback (
    send_id TEXT PRIMARY KEY,
    feedback TEXT NOT NULL CHECK (feedback IN ('like', 'dislike')),
    updated_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS legacy_send_scopes (
    send_id TEXT PRIMARY KEY,
    user_position INTEGER NOT NULL,
    through_position INTEGER NOT NULL,
    source_revision INTEGER NOT NULL,
    seal_basis TEXT NOT NULL DEFAULT 'unknown'
);
CREATE TABLE IF NOT EXISTS legacy_send_loops (
    loop_id TEXT PRIMARY KEY,
    send_id TEXT NOT NULL,
    source_revision INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS display_events_insert AFTER INSERT ON events BEGIN
    UPDATE display_cache_version SET
        source_revision = source_revision + 1,
        mutation_epoch = mutation_epoch +
            CASE WHEN NEW.row_position < (SELECT MAX(row_position) FROM events) THEN 1 ELSE 0 END
        WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS display_events_update
AFTER UPDATE OF row_position, kind, sequence, timestamp_ms, source, level,
    type, references_json, data_json, error_json, command_id, state, result_json,
    protocol_version, exit_code ON events BEGIN
    UPDATE display_cache_version
        SET source_revision = source_revision + 1,
            mutation_epoch = mutation_epoch + 1 WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS display_events_delete AFTER DELETE ON events BEGIN
    UPDATE display_cache_version
        SET source_revision = source_revision + 1,
            mutation_epoch = mutation_epoch + 1 WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS display_terminal_insert
AFTER INSERT ON terminal_stream_chunks BEGIN
    UPDATE display_cache_version
        SET terminal_revision = terminal_revision + 1 WHERE id = 1;
    INSERT INTO display_terminal_changes (terminal_id, command_id, revision)
        SELECT NEW.terminal_id, NEW.command_id, terminal_revision
        FROM display_cache_version WHERE id = 1
        ON CONFLICT (terminal_id, command_id)
        DO UPDATE SET revision = excluded.revision;
END;
CREATE TRIGGER IF NOT EXISTS display_terminal_update
AFTER UPDATE ON terminal_command_streams BEGIN
    UPDATE display_cache_version
        SET terminal_revision = terminal_revision + 1 WHERE id = 1;
    INSERT INTO display_terminal_changes (terminal_id, command_id, revision)
        SELECT NEW.terminal_id, NEW.command_id, terminal_revision
        FROM display_cache_version WHERE id = 1
        ON CONFLICT (terminal_id, command_id)
        DO UPDATE SET revision = excluded.revision;
END;
