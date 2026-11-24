-- Persistent correlation of raw Native tool snapshot records. This index
-- contains identities only; it never materializes Chat render rows.
CREATE TABLE IF NOT EXISTS history_tool_index_state (
    id INTEGER PRIMARY KEY CHECK(id=1),
    complete INTEGER NOT NULL CHECK(complete IN (0,1))
);
INSERT OR IGNORE INTO history_tool_index_state(id,complete)
    SELECT 1, NOT EXISTS(SELECT 1 FROM events LIMIT 1);
CREATE TABLE IF NOT EXISTS history_tool_snapshots (
    run_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    row_position INTEGER NOT NULL,
    PRIMARY KEY(run_id,call_id,turn_id,row_position)
);
CREATE INDEX IF NOT EXISTS history_tool_snapshot_position
    ON history_tool_snapshots(row_position);
CREATE TABLE IF NOT EXISTS history_tool_turns (
    run_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    first_position INTEGER NOT NULL,
    PRIMARY KEY(run_id,call_id,turn_id)
);
CREATE INDEX IF NOT EXISTS history_tool_turn_first
    ON history_tool_turns(run_id,call_id,first_position,turn_id);

-- Exact wire paths of Native sessions_v2 snapshot events. Preserve the
-- complete unsigned turn ID as a decimal, including tagged bigints.
CREATE VIEW IF NOT EXISTS history_tool_snapshot_candidates AS
SELECT run_id,call_id,turn_id,row_position FROM (
    SELECT json_extract(ref.value,'$.value') AS run_id,
        json_extract(e.data_json,'$.tool_call.id') AS call_id,
        CASE
            WHEN json_type(e.data_json,'$.turn_id') IN ('integer','real')
                AND json_extract(e.data_json,'$.turn_id') BETWEEN 0 AND 9007199254740991
                AND json_extract(e.data_json,'$.turn_id')=CAST(json_extract(e.data_json,'$.turn_id') AS INTEGER)
            THEN CAST(CAST(json_extract(e.data_json,'$.turn_id') AS INTEGER) AS TEXT)
            WHEN json_type(e.data_json,'$.turn_id')='object'
                AND json_extract(e.data_json,'$.turn_id."$hh_type"')='bigint'
                AND json_type(e.data_json,'$.turn_id.value')='text'
            THEN json_extract(e.data_json,'$.turn_id.value')
        END AS turn_id,
        e.row_position AS row_position
    FROM events e, json_each(e.references_json) ref
    WHERE e.source='sessions_v2' AND e.type IN ('tool_snapshot','tool_batch_snapshot')
        AND json_type(e.data_json,'$.ready')='true'
        AND json_extract(ref.value,'$.type')='desktop_run_id'
        AND json_type(ref.value,'$.value')='text'
        AND json_type(e.data_json,'$.tool_call.id')='text'
        AND (SELECT COUNT(*) FROM json_each(e.references_json) r
            WHERE json_extract(r.value,'$.type')='desktop_run_id')=1
) WHERE run_id<>'' AND call_id<>'' AND turn_id<>''
    AND turn_id NOT GLOB '*[^0-9]*'
    AND (turn_id='0' OR substr(turn_id,1,1)<>'0')
    AND (length(turn_id)<20 OR (length(turn_id)=20 AND turn_id<='18446744073709551615'));

CREATE TRIGGER IF NOT EXISTS history_tool_snapshot_turn_insert
AFTER INSERT ON history_tool_snapshots BEGIN
    INSERT INTO history_tool_turns(run_id,call_id,turn_id,first_position)
        VALUES(NEW.run_id,NEW.call_id,NEW.turn_id,NEW.row_position)
        ON CONFLICT(run_id,call_id,turn_id) DO UPDATE SET first_position=
            MIN(first_position,excluded.first_position);
END;
CREATE TRIGGER IF NOT EXISTS history_tool_snapshot_turn_delete
AFTER DELETE ON history_tool_snapshots BEGIN
    DELETE FROM history_tool_turns
        WHERE run_id=OLD.run_id AND call_id=OLD.call_id AND turn_id=OLD.turn_id;
    INSERT INTO history_tool_turns(run_id,call_id,turn_id,first_position)
        SELECT OLD.run_id,OLD.call_id,OLD.turn_id,row_position FROM history_tool_snapshots
        WHERE run_id=OLD.run_id AND call_id=OLD.call_id AND turn_id=OLD.turn_id
        ORDER BY row_position LIMIT 1;
END;
CREATE TRIGGER IF NOT EXISTS history_tool_event_insert
AFTER INSERT ON events WHEN NEW.source='sessions_v2'
    AND NEW.type IN ('tool_snapshot','tool_batch_snapshot') BEGIN
    INSERT INTO history_tool_snapshots(run_id,call_id,turn_id,row_position)
        SELECT run_id,call_id,turn_id,row_position FROM history_tool_snapshot_candidates
        WHERE row_position=NEW.row_position;
END;
CREATE TRIGGER IF NOT EXISTS history_tool_event_delete
AFTER DELETE ON events BEGIN
    DELETE FROM history_tool_snapshots WHERE row_position=OLD.row_position;
END;
CREATE TRIGGER IF NOT EXISTS history_tool_event_update
AFTER UPDATE OF row_position,source,type,data_json,references_json ON events BEGIN
    DELETE FROM history_tool_snapshots WHERE row_position=OLD.row_position;
    INSERT INTO history_tool_snapshots(run_id,call_id,turn_id,row_position)
        SELECT run_id,call_id,turn_id,row_position FROM history_tool_snapshot_candidates
        WHERE row_position=NEW.row_position;
END;
