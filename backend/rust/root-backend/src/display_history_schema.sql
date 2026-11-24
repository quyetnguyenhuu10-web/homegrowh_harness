-- Root-owned durable display projection metadata. Keep original Store
-- display_cache_* table layouts and row_id/ordinal semantics.
CREATE TABLE IF NOT EXISTS root_display_cache_owner (
    id INTEGER PRIMARY KEY CHECK(id=1),
    projector_version INTEGER NOT NULL,
    generation INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO root_display_cache_owner(id,projector_version) VALUES(1,0);
CREATE TABLE IF NOT EXISTS root_display_retracted_runs (
    run_id TEXT PRIMARY KEY
);
CREATE TRIGGER IF NOT EXISTS root_display_rows_insert AFTER INSERT ON display_cache_rows BEGIN
    UPDATE root_display_cache_owner SET generation=generation+1 WHERE id=1;
END;
CREATE TRIGGER IF NOT EXISTS root_display_rows_update AFTER UPDATE ON display_cache_rows BEGIN
    UPDATE root_display_cache_owner SET generation=generation+1 WHERE id=1;
END;
CREATE TRIGGER IF NOT EXISTS root_display_rows_delete AFTER DELETE ON display_cache_rows BEGIN
    UPDATE root_display_cache_owner SET generation=generation+1 WHERE id=1;
END;
