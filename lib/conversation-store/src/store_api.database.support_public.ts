import { isStreamingDelta, requireDurableEvent } from "./persistence.js";
import { existsSync, mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { serialize } from "node:v8";
import path from "node:path";
import { loadDatabaseProjection, projectEvent } from "./protocol_projection.js";
import type { ProtocolRules, LogicalEvent } from "./protocol_projection.contract.js";
import { decodeCanonicalForEndpoint } from "./vendor_history.js";
import { canonicalizeEvent, isCanonicalEvent, historyFromNormalizedEvents, sessionCurrentFromData, userMessageFromData } from "./message_body.js";
import type { CanonicalEvent } from "./canonical_event.contract.js";
import { assertCompleteToolResults } from "./tool_history_validation.js";
import type { RuntimeEvent, UInt64 } from "./types.js";
import type { DisplayToolCacheEntry } from "./store.contract.js";


const SQLITE_INT64_MAX = 9223372036854775807n;
// Each bulk page leaves headroom below the existing 16 MiB Hub frame cap.
const DISPLAY_PAGE_BYTES = 6 * 1024 * 1024;
const DISPLAY_RECORD_BYTES = 12 * 1024 * 1024;
function boundedDisplayPage<T>(items: T[], operation: string): T[] {
    const page: T[] = [];
    let bytes = 0;
    for (const item of items) {
        const size = serialize(item).byteLength + 64;
        if (size > DISPLAY_RECORD_BYTES) throw { source: "database", operation, type: "payload_too_large",
            message: "A display record exceeds the page byte budget",
            data: [{ record_bytes: size, limit_bytes: DISPLAY_RECORD_BYTES, ...(isRecord(item) ? {
                ...(typeof item.row_position === "bigint" || typeof item.row_position === "number" ? { row_position: String(item.row_position) } : {}),
                ...(typeof item.id === "string" ? { row_id: item.id } : {}),
                ...(typeof item.type === "string" ? { event_type: item.type } : {}),
                ...(typeof item.source === "string" ? { event_source: item.source } : {}),
            } : {}) }], causes: [] };
        if (page.length && bytes + size > DISPLAY_PAGE_BYTES) break;
        page.push(item); bytes += size;
    }
    return page;
}

type Statement = {
    run: (...values: unknown[]) => unknown;
    get: (...values: unknown[]) => Record<string, unknown> | undefined;
    all: (...values: unknown[]) => Array<Record<string, unknown>>;
    setReadBigInts?: (enabled: boolean) => void;
    finalize?: () => void;
};

type Database = {
    exec: (sql: string) => unknown;
    prepare: (sql: string) => Statement;
    close: (finalizeStatements?: boolean) => void;
};
// A new conversation may have repo.json but no conversation.db yet. Coalesce
// simultaneous first reads so only one connection bootstraps its schema.
const pendingDatabaseInitialization = new Map<string, Promise<void>>();
function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function databasePath(directory: string, file: string): string {
    return path.resolve(directory, file);
}

function asRowPosition(value: UInt64): bigint {
    const row = typeof value === "bigint" ? value : BigInt(value);
    if (row <= 0n || row > SQLITE_INT64_MAX) {
        throw new RangeError("row_position is outside SQLite INTEGER range");
    }
    return row;
}

function uint64Text(value: UInt64 | undefined): string | null {
    return value === undefined ? null : value.toString();
}

function jsonText(value: unknown): string {
    // Session queues use structuredClone, which permits cyclic payloads. Raw
    // events still need a durable JSON representation for receipts and replay.
    // Mark only back-edges to an ancestor; shared but acyclic objects must not
    // be mistaken for cycles or silently discarded.
    const ancestors: { value: object; path: string }[] = [];
    return JSON.stringify(value, function (key, current: unknown) {
        if (typeof current === "bigint")
            return { $hh_type: "bigint", value: current.toString() };
        if (typeof current !== "object" || current === null) return current;
        while (ancestors.length && ancestors[ancestors.length - 1]?.value !== this)
            ancestors.pop();
        const parentPath = ancestors[ancestors.length - 1]?.path ?? "#";
        const currentPath = key === "" ? "#"
            : `${parentPath}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`;
        const ancestor = ancestors.find(entry => entry.value === current);
        if (ancestor) return { $hh_type: "circular_reference", path: ancestor.path };
        ancestors.push({ value: current, path: currentPath });
        return current;
    });
}

function jsonValue(value: string): unknown {
    const decoded: unknown = JSON.parse(value, (_key, current: unknown) => {
        if (typeof current === "object" && current !== null && !Array.isArray(current)
            && "$hh_type" in current && current.$hh_type === "bigint"
            && "value" in current && typeof current.value === "string") {
            return BigInt(current.value);
        }
        return current;
    });
    return decoded;
}

function bigintStatement(statement: Statement): Statement {
    if (statement.setReadBigInts !== undefined) statement.setReadBigInts(true);
    return statement;
}

async function openDatabase(directory: string, file: string, readOnly = false): Promise<Database> {
    const filePath = databasePath(directory, file);
    if (readOnly) {
        let initialization = pendingDatabaseInitialization.get(filePath);
        if (!initialization && !existsSync(filePath)) {
            initialization = (async () => {
                // Restore the pre-read-only behavior for brand-new conversations:
                // create their DB/schema once, then use strictly read-only
                // connections for all ordinary cache polls afterward.
                const created = await openDatabase(directory, file, false);
                created.close();
            })();
            pendingDatabaseInitialization.set(filePath, initialization);
            const current = initialization;
            void current.then(() => {
                if (pendingDatabaseInitialization.get(filePath) === current)
                    pendingDatabaseInitialization.delete(filePath);
                return undefined;
            }, () => {
                if (pendingDatabaseInitialization.get(filePath) === current)
                    pendingDatabaseInitialization.delete(filePath);
                return undefined;
            });
        }
        if (initialization) await initialization;
    }
    if (!readOnly) mkdirSync(path.dirname(filePath), { recursive: true });
    // Chat Workspace's Electron Node worker uses node:sqlite exclusively.
    // Its read-only connections never create files or request schema writes.
    const instance: unknown = new DatabaseSync(filePath, { readOnly, timeout: 5000 });
    if (typeof instance !== "object" || instance === null
        || !("exec" in instance) || typeof instance.exec !== "function"
        || !("prepare" in instance) || typeof instance.prepare !== "function"
        || !("close" in instance) || typeof instance.close !== "function")
        throw new TypeError("node:sqlite returned an invalid SQLite database");
    const rawExec = instance.exec, rawPrepare = instance.prepare, rawClose = instance.close;
    // Bind the SQLite driver's implementation to its own instance.
    const exec = (sql: string) => Reflect.apply(rawExec, instance, [sql]);
    const prepare = (sql: string): Statement => {
        const value: unknown = Reflect.apply(rawPrepare, instance, [sql]);
        if (typeof value !== "object" || value === null
            || !("run" in value) || typeof value.run !== "function"
            || !("get" in value) || typeof value.get !== "function"
            || !("all" in value) || typeof value.all !== "function")
            throw new TypeError("node:sqlite returned an invalid SQLite statement");
        const rawRun = value.run, rawGet = value.get, rawAll = value.all;
        const rawBigInts = "setReadBigInts" in value ? value.setReadBigInts : undefined;
        const rawFinalize = "finalize" in value ? value.finalize : undefined;
        const finalize = typeof rawFinalize === "function"
            ? () => { Reflect.apply(rawFinalize, value, []); }
            : undefined;
        return {
            run: (...args) => Reflect.apply(rawRun, value, args),
            get: (...args) => {
                const data: unknown = Reflect.apply(rawGet, value, args);
                if (data === null || data === undefined) return undefined;
                if (!isRecord(data))
                    throw new TypeError("SQLite returned an invalid record");
                return data;
            },
            all: (...args) => {
                const data: unknown = Reflect.apply(rawAll, value, args);
                if (!Array.isArray(data)) throw new TypeError("SQLite returned invalid rows");
                const records: unknown[] = data;
                if (!records.every(isRecord))
                    throw new TypeError("SQLite returned a non-object row");
                return records;
            },
            setReadBigInts: typeof rawBigInts === "function"
                ? flag => Reflect.apply(rawBigInts, value, [flag]) : undefined,
            finalize,
        };
    };
    const close = (finalizeStatements?: boolean) => {
        Reflect.apply(rawClose, instance,
            finalizeStatements === undefined ? [] : [finalizeStatements]);
    };
    const database: Database = { exec, prepare, close };
    try {
    // SQLite's timeout is connection-local; it does not change journal mode or
    // acquire a schema write lock. Give active writers time to finish.
    database.exec("PRAGMA busy_timeout = 5000");
    // The display-cache readers use this mode to avoid CREATE/ALTER/INSERT on
    // open. In rollback-journal mode even CREATE IF NOT EXISTS requests a
    // write lock and races the active Session writer on every cache poll.
    if (readOnly) return database;
    database.exec(`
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
        )
    `);
    // PTY bytes are not model conversation events. Preserve raw ANSI in a
    // separate command-scoped store; paging/compaction never consume it.
    database.exec(`
        CREATE TABLE IF NOT EXISTS terminal_command_streams (
            terminal_id TEXT NOT NULL,
            command_id INTEGER NOT NULL,
            completed INTEGER NOT NULL DEFAULT 0,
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
        -- A TerminalWrite batch is still ONE tool row but owns many *native*
        -- command IDs. Keep their identities independently indexed; never
        -- reassign a commandId or duplicate the tool row for each command.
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
        -- A Send becomes copyable only after its owner confirms that the
        -- Session journal, final rows and native terminal receipts reached DB.
        -- Activity/session_finished events do not create this receipt.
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
        -- Exact original row boundaries for completed pre-seal conversations.
        -- The raw events are immutable; only this derived ownership index and
        -- the completion receipt are backfilled by an explicit Host operation.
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
            UPDATE display_cache_version SET source_revision = source_revision + 1,
                mutation_epoch = mutation_epoch + CASE WHEN NEW.row_position < (SELECT MAX(row_position) FROM events) THEN 1 ELSE 0 END
                WHERE id = 1;
        END;
        CREATE TRIGGER IF NOT EXISTS display_events_update AFTER UPDATE OF row_position, kind, sequence, timestamp_ms,
            source, level, type, references_json, data_json, error_json, command_id, state, result_json,
            protocol_version, exit_code ON events BEGIN
            UPDATE display_cache_version SET source_revision = source_revision + 1,
                mutation_epoch = mutation_epoch + 1 WHERE id = 1;
        END;
        CREATE TRIGGER IF NOT EXISTS display_events_delete AFTER DELETE ON events BEGIN
            UPDATE display_cache_version SET source_revision = source_revision + 1,
                mutation_epoch = mutation_epoch + 1 WHERE id = 1;
        END;
        CREATE TRIGGER IF NOT EXISTS display_terminal_insert AFTER INSERT ON terminal_stream_chunks BEGIN
            UPDATE display_cache_version SET terminal_revision = terminal_revision + 1 WHERE id = 1;
            INSERT INTO display_terminal_changes (terminal_id, command_id, revision)
                SELECT NEW.terminal_id, NEW.command_id, terminal_revision FROM display_cache_version WHERE id = 1
                ON CONFLICT (terminal_id, command_id) DO UPDATE SET revision = excluded.revision;
        END;
        CREATE TRIGGER IF NOT EXISTS display_terminal_update AFTER UPDATE ON terminal_command_streams BEGIN
            UPDATE display_cache_version SET terminal_revision = terminal_revision + 1 WHERE id = 1;
            INSERT INTO display_terminal_changes (terminal_id, command_id, revision)
                SELECT NEW.terminal_id, NEW.command_id, terminal_revision FROM display_cache_version WHERE id = 1
                ON CONFLICT (terminal_id, command_id) DO UPDATE SET revision = excluded.revision;
        END;
    `);
    // Existing conversation databases predate the independent error field.
    const columns = database.prepare("PRAGMA table_info(events)").all();
    if (!columns.some((column) => column.name === "error_json")) {
        database.exec("ALTER TABLE events ADD COLUMN error_json TEXT");
    }
    // HH-RAW-NORMALIZED-20261011: each raw event row may own an independently
    // materialized canonical semantic fragment. Never rewrite data_json.
    if (!columns.some((column) => column.name === "normalized_json")) {
        database.exec("ALTER TABLE events ADD COLUMN normalized_json TEXT");
    }
    const legacyScopeColumns = database.prepare("PRAGMA table_info(legacy_send_scopes)").all();
    if (!legacyScopeColumns.some(column => column.name === "seal_basis"))
        database.exec("ALTER TABLE legacy_send_scopes ADD COLUMN seal_basis TEXT NOT NULL DEFAULT 'unknown'");
    const displayColumns = database.prepare("PRAGMA table_info(display_cache_version)").all();
    if (!displayColumns.some(column => column.name === "cached_position")) {
        // Old display caches had no durable event/terminal checkpoint. Mark
        // them unmaterialized once, never pretend their revision is complete.
        database.exec(`
            ALTER TABLE display_cache_version ADD COLUMN cached_position INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE display_cache_version ADD COLUMN mutation_epoch INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE display_cache_version ADD COLUMN cached_mutation_epoch INTEGER;
            ALTER TABLE display_cache_version ADD COLUMN terminal_revision INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE display_cache_version ADD COLUMN cached_terminal_revision INTEGER NOT NULL DEFAULT 0;
            UPDATE display_cache_version SET cached_revision = NULL;
            DROP TRIGGER IF EXISTS display_events_insert;
            DROP TRIGGER IF EXISTS display_events_update;
            DROP TRIGGER IF EXISTS display_events_delete;
            DROP TRIGGER IF EXISTS display_terminal_insert;
            DROP TRIGGER IF EXISTS display_terminal_update;
        `);
        // Migrated triggers are installed on the next open only if not present;
        // initialize them in this same operation to avoid missing mutations.
        database.exec(`
          CREATE TRIGGER display_events_insert AFTER INSERT ON events BEGIN
            UPDATE display_cache_version SET source_revision = source_revision + 1,
              mutation_epoch = mutation_epoch + CASE WHEN NEW.row_position < (SELECT MAX(row_position) FROM events) THEN 1 ELSE 0 END WHERE id = 1;
          END;
          CREATE TRIGGER display_events_update AFTER UPDATE OF row_position, kind, sequence, timestamp_ms,
            source, level, type, references_json, data_json, error_json, command_id, state, result_json,
            protocol_version, exit_code ON events BEGIN
            UPDATE display_cache_version SET source_revision = source_revision + 1,
              mutation_epoch = mutation_epoch + 1 WHERE id = 1;
          END;
          CREATE TRIGGER display_events_delete AFTER DELETE ON events BEGIN
            UPDATE display_cache_version SET source_revision = source_revision + 1,
              mutation_epoch = mutation_epoch + 1 WHERE id = 1;
          END;
          CREATE TRIGGER display_terminal_insert AFTER INSERT ON terminal_stream_chunks BEGIN
            UPDATE display_cache_version SET terminal_revision = terminal_revision + 1 WHERE id = 1;
            INSERT INTO display_terminal_changes (terminal_id, command_id, revision)
              SELECT NEW.terminal_id, NEW.command_id, terminal_revision FROM display_cache_version WHERE id = 1
              ON CONFLICT (terminal_id, command_id) DO UPDATE SET revision = excluded.revision;
          END;
          CREATE TRIGGER display_terminal_update AFTER UPDATE ON terminal_command_streams BEGIN
            UPDATE display_cache_version SET terminal_revision = terminal_revision + 1 WHERE id = 1;
            INSERT INTO display_terminal_changes (terminal_id, command_id, revision)
              SELECT NEW.terminal_id, NEW.command_id, terminal_revision FROM display_cache_version WHERE id = 1
              ON CONFLICT (terminal_id, command_id) DO UPDATE SET revision = excluded.revision;
          END;
        `);
    }
    const toolColumns = database.prepare("PRAGMA table_info(display_cache_tools)").all();
    if (!toolColumns.some(column => column.name === "turn_id")) {
        database.exec(`
            ALTER TABLE display_cache_tools ADD COLUMN turn_id TEXT NOT NULL DEFAULT '';
            UPDATE display_cache_version SET cached_revision = NULL, cached_mutation_epoch = NULL;
        `);
    }
    return database;
    } catch (cause) {
        try { database.close(); } catch { /* Preserve the original open failure. */ }
        throw cause;
    }
}

/** Persist the final colored terminal result only after the process has exited.
 * Intermediate PTY frames belong exclusively to Host/TUI memory.
 */
export async function saveTerminalResult(
    directory: string, file: string, terminalId: string,
    commandId: number, bytesBase64: string,
): Promise<void> {
    if (!terminalId || !Number.isSafeInteger(commandId) || commandId <= 0
        || typeof bytesBase64 !== "string")
        throw new TypeError("Invalid terminal stream identity or chunk");
    const bytes = Buffer.from(bytesBase64, "base64");
    if (bytes.toString("base64") !== bytesBase64 || bytes.length > 512 * 1024)
        throw new RangeError("Invalid or oversized terminal stream chunk");
    const database = await openDatabase(directory, file);
    try {
        transaction(database, () => {
            const previous = database.prepare(`SELECT completed FROM terminal_command_streams
                WHERE terminal_id = ? AND command_id = ?`).get(terminalId, commandId);
            if (previous?.completed === 1) throw new Error("Terminal command stream already completed");
            if (previous === undefined) database.prepare(`INSERT INTO terminal_command_streams
                (terminal_id, command_id, completed) VALUES (?, ?, 0)`).run(terminalId, commandId);
            // A pre-migration DB can contain old partial chunks; supersede
            // them atomically with exactly one completed snapshot.
            database.prepare(`DELETE FROM terminal_stream_chunks
                WHERE terminal_id = ? AND command_id = ?`).run(terminalId, commandId);
            if (bytes.length > 0) database.prepare(`INSERT INTO terminal_stream_chunks
                (terminal_id, command_id, bytes) VALUES (?, ?, ?)`)
                .run(terminalId, commandId, bytes);
            database.prepare(`UPDATE terminal_command_streams SET completed = 1
                WHERE terminal_id = ? AND command_id = ?`).run(terminalId, commandId);
        });
    } finally { database.close(); }
}

/** Latest display window; all original chunks remain in DB. */
export async function readTerminalStream(
    directory: string, file: string, terminalId: string, commandId: number,
): Promise<{ ansiBase64: string; completed: boolean }> {
    if (!terminalId || !Number.isSafeInteger(commandId) || commandId <= 0)
        throw new TypeError("Invalid terminal stream identity");
    const database = await openDatabase(directory, file);
    try {
        const state = database.prepare(`SELECT completed FROM terminal_command_streams
            WHERE terminal_id = ? AND command_id = ?`).get(terminalId, commandId);
        const rows = database.prepare(`SELECT bytes FROM terminal_stream_chunks
            WHERE terminal_id = ? AND command_id = ? ORDER BY id DESC LIMIT 2048`)
            .all(terminalId, commandId);
        const tail: Buffer[] = [];
        let size = 0;
        for (const row of rows) {
            if (!(row.bytes instanceof Uint8Array))
                deliveryFailure("read_terminal_stream", "protocol_error", "SQLite returned a non-BLOB terminal chunk");
            const bytes = Buffer.from(row.bytes);
            if (size + bytes.length > 512 * 1024) break;
            tail.unshift(bytes);
            size += bytes.length;
        }
        return { ansiBase64: Buffer.concat(tail).toString("base64"), completed: state?.completed === 1 };
    } finally { database.close(); }
}

function insertEvent(
    database: Database, rowPosition: bigint, event: RuntimeEvent, protocol: ProtocolRules,
): void {
    requireDurableEvent(event, protocol);
    if (projectEvent(event, protocol.events)?.action === "user") {
        userMessageFromData(event.data, protocol.events);
    }
    database.prepare(`
        INSERT INTO events (
            row_position, kind, sequence, timestamp_ms, source, level, type,
            references_json, data_json, normalized_json, error_json, command_id, state, result_json,
            protocol_version, exit_code
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        rowPosition,
        event.kind,
        event.sequence.toString(),
        event.timestamp_ms.toString(),
        event.source,
        event.level,
        event.type,
        jsonText(event.references),
        jsonText(event.data),
        (() => {
            const fragment = canonicalizeEvent(event, protocol);
            return fragment === null ? null : jsonText(fragment);
        })(),
        event.error === undefined ? null : jsonText(event.error),
        uint64Text(event.command_id),
        event.state ?? null,
        event.result === undefined ? null : jsonText(event.result),
        event.protocol_version ?? null,
        event.exit_code ?? null,
    );
}

function maxPosition(database: Database): bigint {
    const statement = bigintStatement(database.prepare("SELECT COALESCE(MAX(row_position), 0) AS value FROM events"));
    return displayEventInteger(statement.get()?.value, "maximum row position");
}

function requireRow(database: Database, rowPosition: bigint): void {
    const statement = database.prepare("SELECT 1 AS present FROM events WHERE row_position = ?");
    if (statement.get(rowPosition) === undefined) {
        throw new RangeError(`row_position ${rowPosition} does not exist`);
    }
}

function transaction<T>(database: Database, body: () => T): T {
    database.exec("BEGIN IMMEDIATE");
    try {
        const value = body();
        database.exec("COMMIT");
        return value;
    } catch (error) {
        try {
            database.exec("ROLLBACK");
        } catch {
        }
        throw error;
    }
}

export async function appendEvent(
    directory: string, file: string, event: RuntimeEvent, registryPath?: string,
): Promise<bigint> {
    const protocol = loadDatabaseProjection(registryPath);
    const database = await openDatabase(directory, file);
    try {
        return transaction(database, () => {
            const rowPosition = maxPosition(database) + 1n;
            if (rowPosition > SQLITE_INT64_MAX) {
                throw new RangeError("row_position exceeded SQLite INTEGER range");
            }
            insertEvent(database, rowPosition, event, protocol);
            // Raw and normalized values are persisted in the same insert.
            return rowPosition;
        });
    } finally {
        database.close();
    }
}

function deliveryFailure(operation: string, type: string, message: string): never {
    throw { source: "database", operation, type, message, data: [], causes: [] };
}

/** Idempotent ingress, including explicit filtering of non-durable provider deltas.
 * Receipt and canonical event insert share one SQLite transaction.
 */
export async function appendDelivery(
    directory: string, file: string, deliveryId: string, event: RuntimeEvent, registryPath?: string,
): Promise<{ duplicate: boolean; stored: boolean }> {
    if (typeof deliveryId !== "string" || !deliveryId || deliveryId.length > 512)
        deliveryFailure("append_delivery", "validation_error", "Invalid delivery identity");
    const protocol = loadDatabaseProjection(registryPath);
    const encoded = jsonText(event);
    const database = await openDatabase(directory, file);
    try {
        return transaction(database, () => {
            const previous = database.prepare("SELECT payload_json FROM event_delivery_receipts WHERE delivery_id = ?").get(deliveryId);
            if (previous !== undefined) {
                if (previous.payload_json !== encoded)
                    deliveryFailure("append_delivery", "state_error", "Delivery identity reused with different event data");
                return { duplicate: true, stored: !isStreamingDelta(event, protocol) };
            }
            const stored = !isStreamingDelta(event, protocol);
            if (stored) {
                const row = maxPosition(database) + 1n;
                if (row > SQLITE_INT64_MAX) deliveryFailure("append_delivery", "state_error", "Event position overflow");
                insertEvent(database, row, event, protocol);
            }
            database.prepare("INSERT INTO event_delivery_receipts (delivery_id, payload_json) VALUES (?, ?)")
                .run(deliveryId, encoded);
            return { duplicate: false, stored };
        });
    } finally { database.close(); }
}

/** Every accepted PTY frame is durable independently of UI selection or row loading.
 * Cursor continuity proves the final frame cannot seal a stream with a missing delta.
 */
export async function appendTerminalDelta(
    directory: string, file: string, input: {
        stream_id: string; cursor: number; terminal_id: string; command_id: number;
        bytes_base64: string; completed: boolean;
    },
): Promise<{ duplicate: boolean }> {
    const operation = "append_terminal_delta";
    if (typeof input.stream_id !== "string" || !input.stream_id || input.stream_id.length > 160
        || !Number.isSafeInteger(input.cursor) || input.cursor < 1
        || typeof input.terminal_id !== "string" || !input.terminal_id
        || !Number.isSafeInteger(input.command_id) || input.command_id < 1
        || typeof input.bytes_base64 !== "string" || typeof input.completed !== "boolean")
        deliveryFailure(operation, "validation_error", "Invalid PTY delivery identity");
    const bytes = Buffer.from(input.bytes_base64, "base64");
    if (bytes.toString("base64") !== input.bytes_base64 || bytes.length > 512 * 1024
        || input.completed && bytes.length !== 0)
        deliveryFailure(operation, "validation_error", "Invalid PTY bytes or final frame");
    const encoded = jsonText(input);
    const database = await openDatabase(directory, file);
    try {
        return transaction(database, () => {
            const previous = database.prepare(`SELECT payload_json FROM terminal_delivery_receipts
                WHERE stream_id = ? AND cursor = ?`).get(input.stream_id, input.cursor);
            if (previous !== undefined) {
                if (previous.payload_json !== encoded) deliveryFailure(operation, "state_error", "PTY cursor reused with different data");
                return { duplicate: true };
            }
            const last = database.prepare("SELECT MAX(cursor) AS cursor FROM terminal_delivery_receipts WHERE stream_id = ?").get(input.stream_id);
            if (Number(last?.cursor ?? 0) + 1 !== input.cursor)
                deliveryFailure(operation, "state_error", "PTY delivery cursor has a gap");
            const state = database.prepare(`SELECT completed FROM terminal_command_streams
                WHERE terminal_id = ? AND command_id = ?`).get(input.terminal_id, input.command_id);
            if (state?.completed === 1) deliveryFailure(operation, "state_error", "PTY command already completed");
            if (state === undefined) database.prepare(`INSERT INTO terminal_command_streams
                (terminal_id, command_id, completed) VALUES (?, ?, 0)`).run(input.terminal_id, input.command_id);
            if (bytes.length) database.prepare(`INSERT INTO terminal_stream_chunks
                (terminal_id, command_id, bytes) VALUES (?, ?, ?)`).run(input.terminal_id, input.command_id, bytes);
            if (input.completed) database.prepare(`UPDATE terminal_command_streams SET completed = 1
                WHERE terminal_id = ? AND command_id = ?`).run(input.terminal_id, input.command_id);
            database.prepare(`INSERT INTO terminal_delivery_receipts (stream_id, cursor, payload_json)
                VALUES (?, ?, ?)`).run(input.stream_id, input.cursor, encoded);
            return { duplicate: false };
        });
    } finally { database.close(); }
}

/** A committed Session is shipped in bounded chunks. Each chunk has one
 * SQLite transaction for BOTH canonical events and native terminal frames.
 * Failover's existing runStoreOperation can replay the entire failed chunk.
 * No caller holds a write lock while a model Session is running.
 */
export async function appendSessionDeliveryBatch(
    directory: string, file: string,
    chunks: { deliveries: { delivery_id: string; event: RuntimeEvent }[]; terminals: {
        stream_id: string; cursor: number; terminal_id: string; command_id: number;
        bytes_base64: string; completed: boolean;
    }[] }[],
    registryPath?: string, finalHandoff = false,
): Promise<{ events: number; terminals: number }> {
    if (chunks.some(chunk => chunk.deliveries.length > 128 || chunk.terminals.length > 64))
        deliveryFailure("append_session_delivery_batch", "capacity_error", "Session batch exceeds bounded chunk size");
    const protocol = loadDatabaseProjection(registryPath);
    const database = await openDatabase(directory, file);
    try {
        return transaction(database, () => {
            let row = maxPosition(database);
            let events = 0, terminals = 0;
            const closedSends = new Set<string>();
            for (const chunk of chunks) {
            for (const { delivery_id: id, event } of chunk.deliveries) {
                if (typeof id !== "string" || !id || id.length > 512)
                    deliveryFailure("append_session_delivery_batch", "validation_error", "Invalid event delivery ID");
                const encoded = jsonText(event);
                if (finalHandoff && (event.source === "root" || event.source === "chat_workspace")
                    && event.type === "send_handoff_ready") {
                    const sendIds = event.references.filter(reference =>
                        reference.type === "desktop_run_id").map(reference => reference.value);
                    if (sendIds.length !== 1 || !sendIds[0] || sendIds[0].length > 256)
                        deliveryFailure("append_session_delivery_batch", "validation_error",
                            "Invalid final Send handoff identity");
                    closedSends.add(sendIds[0]);
                }
                const old = database.prepare("SELECT payload_json FROM event_delivery_receipts WHERE delivery_id = ?").get(id);
                if (old !== undefined) {
                    if (old.payload_json !== encoded)
                        deliveryFailure("append_session_delivery_batch", "state_error", "Delivery ID reused with different event");
                    continue;
                }
                if (!isStreamingDelta(event, protocol)) {
                    row += 1n;
                    if (row > SQLITE_INT64_MAX)
                        deliveryFailure("append_session_delivery_batch", "state_error", "Event position overflow");
                    insertEvent(database, row, event, protocol);
                    events++;
                }
                database.prepare("INSERT INTO event_delivery_receipts (delivery_id, payload_json) VALUES (?, ?)").run(id, encoded);
            }
            for (const frame of chunk.terminals) {
                if (typeof frame.stream_id !== "string" || !frame.stream_id || frame.stream_id.length > 160
                    || !Number.isSafeInteger(frame.cursor) || frame.cursor < 1
                    || typeof frame.terminal_id !== "string" || !frame.terminal_id
                    || !Number.isSafeInteger(frame.command_id) || frame.command_id < 1
                    || typeof frame.bytes_base64 !== "string" || typeof frame.completed !== "boolean")
                    deliveryFailure("append_session_delivery_batch", "validation_error", "Invalid terminal delivery");
                const bytes = Buffer.from(frame.bytes_base64, "base64");
                if (bytes.toString("base64") !== frame.bytes_base64 || bytes.length > 512 * 1024
                    || (frame.completed && bytes.length > 0))
                    deliveryFailure("append_session_delivery_batch", "validation_error", "Invalid terminal frame bytes");
                const encoded = jsonText(frame);
                const old = database.prepare("SELECT payload_json FROM terminal_delivery_receipts WHERE stream_id = ? AND cursor = ?")
                    .get(frame.stream_id, frame.cursor);
                if (old !== undefined) {
                    if (old.payload_json !== encoded)
                        deliveryFailure("append_session_delivery_batch", "state_error", "Terminal cursor reused with different frame");
                    continue;
                }
                const last = database.prepare("SELECT MAX(cursor) AS cursor FROM terminal_delivery_receipts WHERE stream_id = ?")
                    .get(frame.stream_id);
                if (Number(last?.cursor ?? 0) + 1 !== frame.cursor)
                    deliveryFailure("append_session_delivery_batch", "state_error", "Terminal delivery cursor has a gap");
                const state = database.prepare("SELECT completed FROM terminal_command_streams WHERE terminal_id = ? AND command_id = ?")
                    .get(frame.terminal_id, frame.command_id);
                if (state?.completed === 1)
                    deliveryFailure("append_session_delivery_batch", "state_error", "Terminal command already completed");
                if (state === undefined)
                    database.prepare("INSERT INTO terminal_command_streams (terminal_id, command_id, completed) VALUES (?, ?, 0)")
                        .run(frame.terminal_id, frame.command_id);
                if (bytes.length)
                    database.prepare("INSERT INTO terminal_stream_chunks (terminal_id, command_id, bytes) VALUES (?, ?, ?)")
                        .run(frame.terminal_id, frame.command_id, bytes);
                if (frame.completed)
                    database.prepare("UPDATE terminal_command_streams SET completed = 1 WHERE terminal_id = ? AND command_id = ?")
                        .run(frame.terminal_id, frame.command_id);
                database.prepare("INSERT INTO terminal_delivery_receipts (stream_id, cursor, payload_json) VALUES (?, ?, ?)")
                    .run(frame.stream_id, frame.cursor, encoded);
                terminals++;
            }
            }
            // The final handoff marker was appended by Chat Workspace only
            // AFTER native close, final file-change projection and RAM cleanup.
            // Seal at the END of this SAME atomic events+terminal transaction.
            // A recoverable crash after SQLite COMMIT but before the worker
            // replies still leaves the correct sealed state on disk.
            for (const sendId of closedSends) {
                const firstUser = database.prepare(`SELECT 1 AS present FROM events
                    WHERE events.type = 'user_message' AND ${SEND_EVENT_MATCH} LIMIT 1`)
                    .get(sendId, sendId, sendId);
                if (firstUser === undefined) continue;
                const match = bigintStatement(database.prepare(`SELECT
                    COUNT(*) AS count, MAX(events.row_position) AS last_position FROM events
                    WHERE ${SEND_EVENT_MATCH}`)).get(sendId, sendId, sendId);
                const count = Number(match?.count ?? 0);
                if (!Number.isSafeInteger(count) || count < 1 || match?.last_position == null)
                    deliveryFailure("append_session_delivery_batch", "state_error",
                        "Cannot seal a Send with no durable history");
                const through = displayEventInteger(match.last_position, "Send seal position");
                const existing = sendReceipt(database, sendId);
                if (existing !== null
                    && (existing.event_count !== count || existing.through_position !== through))
                    deliveryFailure("append_session_delivery_batch", "state_error",
                        "Sealed Send acquired new events");
                if (existing === null)
                    database.prepare(`INSERT INTO send_finalization_receipts
                        (send_id, through_position, event_count, sealed_at_ms)
                        VALUES (?, ?, ?, ?)`).run(sendId, through, count, Date.now());
            }
            return { events, terminals };
        });
    } finally { database.close(); }
}

export async function appendEventsBatch(
    directory: string,
    file: string,
    events: RuntimeEvent[],
    registryPath?: string,
): Promise<bigint[]> {
    if (events.length === 0) return [];
    const protocol = loadDatabaseProjection(registryPath);
    const database = await openDatabase(directory, file);
    try {
        return transaction(database, () => {
            let rowPosition = maxPosition(database);
            const inserted: bigint[] = [];
            for (const event of events) {
                rowPosition += 1n;
                if (rowPosition > SQLITE_INT64_MAX) {
                    throw new RangeError("row_position exceeded SQLite INTEGER range");
                }
                insertEvent(database, rowPosition, event, protocol);
                inserted.push(rowPosition);
            }
            return inserted;
        });
    } finally {
        database.close();
    }
}

export async function deleteEvent(directory: string, file: string, rowPositionValue: UInt64): Promise<bigint> {
    const rowPosition = asRowPosition(rowPositionValue);
    const database = await openDatabase(directory, file);
    try {
        return transaction(database, () => {
            requireRow(database, rowPosition);
            database.prepare("DELETE FROM events WHERE row_position = ?").run(rowPosition);

            // Move through negative temporary positions so PRIMARY KEY values never collide.
            database.prepare("UPDATE events SET row_position = -row_position WHERE row_position > ?")
                .run(rowPosition);
            database.prepare("UPDATE events SET row_position = -row_position - 1 WHERE row_position < ?")
                .run(-rowPosition);
            return rowPosition;
        });
    } finally {
        database.close();
    }
}

export async function insertEventAfter(
    directory: string,
    file: string,
    rowPositionValue: UInt64,
    event: RuntimeEvent,
    registryPath?: string,
): Promise<bigint> {
    const protocol = loadDatabaseProjection(registryPath);
    const rowPosition = asRowPosition(rowPositionValue);
    const database = await openDatabase(directory, file);
    try {
        return transaction(database, () => {
            requireRow(database, rowPosition);
            const inserted = rowPosition + 1n;
            if (inserted > SQLITE_INT64_MAX) {
                throw new RangeError("row_position exceeded SQLite INTEGER range");
            }

            // Shift following rows without transient PRIMARY KEY collisions.
            database.prepare("UPDATE events SET row_position = -row_position WHERE row_position > ?")
                .run(rowPosition);
            database.prepare("UPDATE events SET row_position = -row_position + 1 WHERE row_position < ?")
                .run(-rowPosition);
            insertEvent(database, inserted, event, protocol);
            return inserted;
        });
    } finally {
        database.close();
    }
}

export async function readAllEvents(directory: string, file: string): Promise<RuntimeEvent[]> {
    const database = await openDatabase(directory, file);
    try {
        return rowsToEvents(eventRows(database));
    } finally {
        database.close();
    }
}

/** Read original events and their persisted canonical column in row order.
 * Never reinterpret data_json while bootstrapping the next Session. */
export async function readCanonicalEvents(
    directory: string, file: string,
): Promise<{ events: RuntimeEvent[]; fragments: Array<CanonicalEvent | null> }> {
    const database = await openDatabase(directory, file);
    try {
        const rows = pairedEventRows(database);
        return { events: rowsToEvents(rows), fragments: normalizedFragments(rows) };
    } finally { database.close(); }
}

/** SQL matches the immutable Send identity on raw event references. Legacy
 * desktop user messages may have input_id but no desktop_run_id. */
const SEND_EVENT_MATCH = `(
    EXISTS (SELECT 1 FROM json_each(events.references_json) AS ref
        WHERE json_extract(ref.value, '$.type') = 'desktop_run_id'
          AND json_extract(ref.value, '$.value') = ?)
    OR (events.type = 'user_message' AND json_extract(events.data_json, '$.input_id') = ?)
    OR EXISTS (SELECT 1 FROM legacy_send_scopes AS scope
        WHERE scope.send_id = ?
          AND NOT EXISTS (SELECT 1 FROM json_each(events.references_json) AS ref
              WHERE json_extract(ref.value, '$.type') = 'desktop_run_id')
          AND (
              (events.row_position >= scope.user_position
                  AND events.row_position <= scope.through_position)
              OR EXISTS (SELECT 1 FROM legacy_send_loops AS loop
                  WHERE loop.send_id = scope.send_id AND (
                      EXISTS (SELECT 1 FROM json_each(events.references_json) AS ref
                          WHERE json_extract(ref.value, '$.type') = 'loop_id'
                            AND json_extract(ref.value, '$.value') = loop.loop_id)
                      OR (events.source IN ('sessions_v2', 'sessions', 'session_runtime')
                          AND json_extract(events.data_json, '$.loop_id') = loop.loop_id)))
          ))
)`;

/** Historical evidence is extracted only from the persisted event order.
 * A content snapshot by itself is NOT completion: the live prefix writer may
 * have committed one while a native Session is still running. */
export type LegacySendProof = {
    send_id: string;
    user_position: string;
    through_position: string;
    /** Last event position with untagged ownership before another user can overlap. */
    scope_through_position: string;
    send_started_at_ms: number;
    first_ai_at_ms: number;
    session_ended_at_ms: number;
    next_user_id: string | null;
    /** A loop endpoint alone restores duration, never authorizes copy/rate. */
    evidence: "native_end" | "durable_handoff" | "loop_boundary" | "loop_tail";
    loop_ids: string[];
    loop_last_position: string | null;
};
function canSealLegacyProof(proof: LegacySendProof | undefined): boolean {
    // Every proven loop endpoint is durable in a fully synchronized SQLite
    // display snapshot. Active RAM Sends never call the Host's repair path.
    // A loop boundary is for duration only until this explicit transaction
    // records a new-generation seal_basis='loop_snapshot'.
    return proof !== undefined;
}
type HistoricalRun = {
    sendId: string; userPosition: bigint; userAt: number; lastPosition: bigint;
    scopeThroughPosition: bigint; scopeFrozen: boolean; nextUserId: string | null;
    firstAiAt: number | null;
    nativeEndAt: number | null; handoffAt: number | null;
    loopIds: Set<string>; loopLastPosition: bigint | null;
    loopLastAt: number | null;
};
function validEventClock(value: unknown): number | null {
    const number = typeof value === "bigint" ? Number(value)
        : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
    return typeof number === "number" && Number.isSafeInteger(number) && number >= 0 ? number : null;
}
function recordValue(value: unknown): Record<string, unknown> | null {
    return isRecord(value) ? value : null;
}
/** Reconstruct ONLY Send owners established by durable user rows.
 * A following user is not an end-of-Session signal: queued/overlapping sends
 * may append a second user row while the first native Session still runs.
 * Provider response.completed is a *Request* boundary, never a Session EOF.
 * Untagged events after overlapping users are ambiguous and are not claimed.
 * A tagged native EOF may arrive after several newer user rows and still
 * finalize its original Send without transferring newer events into raw copy.
 */
function legacyProofs(database: Database, afterPosition = 0n): LegacySendProof[] {
    const runs = new Map<string, HistoricalRun>();
    const loopOwners = new Map<string, HistoricalRun>();
    const orderedLoopIds: string[] = [];
    const query = bigintStatement(database.prepare(`SELECT
        row_position, timestamp_ms, source, type, references_json,
        CASE WHEN type IN ('user_message', 'user_message_applied')
            THEN data_json ELSE NULL END AS proof_json,
        CASE WHEN source IN ('sessions_v2', 'sessions', 'session_runtime')
            THEN json_extract(data_json, '$.loop_id') ELSE NULL END AS data_loop_id
        FROM events WHERE row_position > ? ORDER BY row_position LIMIT 512`));
    let cursor = afterPosition;
    let untaggedOwner: HistoricalRun | null = null;
    for (;;) {
        const batch = query.all(cursor);
        if (!batch.length) break;
        for (const row of batch) {
            const position = displayEventInteger(row.row_position, "legacy Send event position");
            cursor = position;
            const type = String(row.type), source = String(row.source);
            const at = validEventClock(row.timestamp_ms);
            if (at === null) continue;
            const refs: unknown = JSON.parse(String(row.references_json));
            const references: readonly unknown[] = Array.isArray(refs) ? refs : [];
            const runReference = references.find(ref => isRecord(ref)
                && ref.type === "desktop_run_id");
            const runId = isRecord(runReference) && typeof runReference.value === "string"
                ? runReference.value : null;
            const referenceLoop = references.find(ref =>
                isRecord(ref) && ref.type === "loop_id");
            const refLoopId = isRecord(referenceLoop) && typeof referenceLoop.value === "string"
                && referenceLoop.value.length > 0 && referenceLoop.value.length <= 256
                ? referenceLoop.value : null;
            const dataLoopId = typeof row.data_loop_id === "string" && row.data_loop_id.length > 0
                && row.data_loop_id.length <= 256 ? row.data_loop_id : null;
            if (refLoopId !== null && dataLoopId !== null && refLoopId !== dataLoopId)
                deliveryFailure("read_legacy_send_candidates", "protocol_error", "Conflicting native loop IDs");
            const loopId = refLoopId ?? dataLoopId;
            const data = typeof row.proof_json === "string"
                ? recordValue(JSON.parse(row.proof_json)) : null;
            if (type === "user_message" && typeof data?.content === "string"
                && data.user_message_failure_stage !== "before_request") {
                const incoming = typeof data.input_id === "string" && data.input_id
                    ? data.input_id : `db:${position}`;
                // Native enqueue_user_message accepts another user turn inside
                // the *same* Session/loop. Its input_id identifies the bubble,
                // whereas desktop_run_id remains the originating Send. The
                // latter is the authoritative ownership proof. Do not create
                // another HistoricalRun or mark a next-user boundary merely
                // because the in-loop intervention has a different input_id.
                // Otherwise history could seal the parent prematurely and
                // later insert the duration *before* its own final AI rows.
                if (runId !== null && runId !== incoming) {
                    const parent = runs.get(runId);
                    if (parent !== undefined && position > parent.lastPosition)
                        parent.lastPosition = position;
                    // An orphan reference must not fabricate a fresh Send.
                    continue;
                }
                for (const earlier of runs.values()) earlier.nextUserId ??= incoming;
                if (incoming.length > 256 || runs.has(incoming)) {
                    untaggedOwner = null;
                    continue;
                }
                const submitted = validEventClock(data.send_started_at_ms);
                const start = submitted !== null && submitted <= at ? submitted : at;
                const pending = [...runs.values()].some(run => run.nativeEndAt === null && run.handoffAt === null);
                const current: HistoricalRun = { sendId: incoming, userPosition: position,
                    userAt: start, lastPosition: position, scopeThroughPosition: position,
                    scopeFrozen: pending, nextUserId: null, firstAiAt: null,
                    nativeEndAt: null, handoffAt: null,
                    loopIds: new Set<string>(), loopLastPosition: null, loopLastAt: null };
                runs.set(incoming, current);
                // Preserve contiguous untagged ownership only if no other
                // unfinished Send could own the following journal events.
                untaggedOwner = pending ? null : current;
                continue;
            }
            const bySend = runId === null ? null : runs.get(runId) ?? null;
            const byLoop = loopId === null ? null : loopOwners.get(loopId) ?? null;
            if (bySend !== null && byLoop !== null && bySend !== byLoop)
                deliveryFailure("read_legacy_send_candidates", "protocol_error",
                    "Native loop_id maps to two different Sends");
            const applied = type === "user_message_applied"
                && typeof data?.input_id === "string" ? runs.get(data.input_id) ?? null : null;
            const runState: HistoricalRun | null = bySend ?? byLoop ?? applied
                ?? (runId === null ? untaggedOwner : null);
            if (runState === null) continue;
            if (loopId !== null) {
                if (!loopOwners.has(loopId)) {
                    loopOwners.set(loopId, runState);
                    orderedLoopIds.push(loopId);
                }
                runState.loopIds.add(loopId);
                runState.loopLastPosition = position;
                runState.loopLastAt = at;
            }
            if (position > runState.lastPosition) runState.lastPosition = position;
            if (runId === null && !runState.scopeFrozen && runState.nextUserId === null)
                runState.scopeThroughPosition = position;
            const nativeEnd = (source === "sessions_v2" || source === "sessions" || source === "session_runtime")
                && ["session_finished", "session_failed", "cancel_finished"].includes(type);
            const durableHandoff = (source === "root" || source === "chat_workspace") && type === "send_handoff_ready"
                && runId === runState.sendId;
            if (nativeEnd) runState.nativeEndAt = at;
            if (durableHandoff) runState.handoffAt = at;
            const providerResponse = source === "provider" && [
                "content_snapshot", "reasoning_snapshot", "protocol_snapshot", "response_completed",
                "response_finished",
            ].includes(type);
            const nativeOutput = (source === "sessions_v2" || source === "sessions") && [
                "tool_snapshot", "tool_result", "tool_batch_snapshot", "tool_batch_result",
            ].includes(type);
            const firstMarker = source === "chat_workspace" && type === "first_ai_row_started";
            if (providerResponse || nativeOutput || firstMarker) {
                runState.firstAiAt ??= at;
            }
            if (nativeEnd || durableHandoff) {
                const active = [...runs.values()].filter(run =>
                    run.nativeEndAt === null && run.handoffAt === null);
                untaggedOwner = active.length === 1 && !active[0].scopeFrozen
                    && active[0].nextUserId === null
                    ? active[0] : null;
            }
        }
        if (batch.length < 512) break;
    }
    return [...runs.values()].flatMap(run => {
        // Group endpoints are always the LAST persisted event of that loop,
        // regardless of interleaving or absence of native EOF. A later,
        // distinct loop marks a duration boundary, NOT a copy/rate seal.
        const ended = run.loopLastAt ?? run.nativeEndAt ?? run.handoffAt;
        if (ended === null || ended < run.userAt) return [];
        const finalLoop = orderedLoopIds.at(-1);
        const loopIsTail = finalLoop !== undefined && run.loopIds.has(finalLoop);
        return [{
            send_id: run.sendId, user_position: run.userPosition.toString(),
            through_position: run.lastPosition.toString(),
            scope_through_position: run.scopeThroughPosition.toString(),
            send_started_at_ms: run.userAt,
            first_ai_at_ms: Math.min(ended, run.firstAiAt ?? run.userAt),
            session_ended_at_ms: ended, next_user_id: run.nextUserId,
            evidence: run.handoffAt !== null ? "durable_handoff"
                : run.nativeEndAt !== null ? "native_end"
                    : loopIsTail ? "loop_tail" : "loop_boundary",
            loop_ids: [...run.loopIds].sort(),
            loop_last_position: run.loopLastPosition?.toString() ?? null,
        } satisfies LegacySendProof];
    });
}

export async function readLegacySendCandidates(directory: string, file: string,
    afterUserPosition: UInt64 | undefined, limit: number,
): Promise<{ source_revision: string; candidates: LegacySendProof[]; next_after: string | null }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128)
        deliveryFailure("read_legacy_send_candidates", "validation_error", "Invalid legacy page limit");
    const after = afterUserPosition === undefined ? 0n : asRowPosition(afterUserPosition);
    const database = await openDatabase(directory, file);
    try {
        const version = bigintStatement(database.prepare(
            "SELECT source_revision FROM display_cache_version WHERE id = 1")).get();
        if (typeof version?.source_revision !== "bigint")
            deliveryFailure("read_legacy_send_candidates", "protocol_error", "Missing DB revision");
        // Loop association can begin before the page cursor, then finish many
        // Sends later. Reconstruct owners from the first event before paging:
        // scanning only the suffix could steal an older loop for a newer Send.
        const candidates = legacyProofs(database)
            .filter(candidate => BigInt(candidate.user_position) > after);
        const page = candidates.slice(0, limit);
        return { source_revision: version.source_revision.toString(), candidates: page,
            next_after: candidates.length > limit ? page.at(-1)!.user_position : null };
    } finally { database.close(); }
}

/** A caller provides only display-row formatting; the Store independently
 * verifies every claimed historical completion against immutable DB events
 * at the same source revision before it creates a seal or cache row.
 * All changes are atomic. No event or original tool JSON is rewritten. */
export async function materializeLegacySendHistory(directory: string, file: string,
    revision: string, entries: readonly unknown[],
): Promise<{ sealed: number; rows_added: number; rows_updated: number }> {
    if (!/^\d+$/.test(revision) || !Array.isArray(entries) || entries.length > 128)
        deliveryFailure("materialize_legacy_send_history", "validation_error", "Invalid legacy repair batch");
    const database = await openDatabase(directory, file);
    try {
        return transaction(database, () => {
            const version = bigintStatement(database.prepare(`SELECT
                source_revision, cached_revision, cached_mutation_epoch, mutation_epoch,
                terminal_revision, cached_terminal_revision
                FROM display_cache_version WHERE id = 1`)).get();
            if (!version || version.source_revision !== BigInt(revision)
                || version.source_revision !== version.cached_revision
                || version.mutation_epoch !== version.cached_mutation_epoch
                || version.terminal_revision !== version.cached_terminal_revision)
                deliveryFailure("materialize_legacy_send_history", "state_error",
                    "Source or display cache changed before legacy repair");
            const proofs = new Map(legacyProofs(database)
                .map(proof => [proof.send_id, proof]));
            // Old application versions wrote false receipts when the NEXT
            // user arrived even though the previous Session was still live.
            // Retract only rows explicitly owned by that legacy migration.
            // Modern post-commit handoff receipts have no legacy scope and
            // must never be touched by the historical repair.
            const scoped = database.prepare("SELECT send_id, seal_basis FROM legacy_send_scopes").all();
            const deleteReceipt = database.prepare(
                "DELETE FROM send_finalization_receipts WHERE send_id = ?");
            const deleteScope = database.prepare(
                "DELETE FROM legacy_send_scopes WHERE send_id = ?");
            const deleteHistoricalRow = database.prepare(`DELETE FROM display_cache_rows
                WHERE json_extract(row_json, '$.type') = 'session_duration'
                AND json_extract(row_json, '$.sendId') = ?`);
            for (const previous of scoped) {
                const id = String(previous.send_id);
                const proof = proofs.get(id);
                if (proof && (previous.seal_basis === "loop_snapshot"
                    || proof.evidence === "native_end" || proof.evidence === "durable_handoff")) continue;
                deleteReceipt.run(id);
                deleteScope.run(id);
                database.prepare("DELETE FROM legacy_send_loops WHERE send_id = ?").run(id);
                // The unsealed loop duration is useful, but stale action
                // finalization must disappear. Rows without loop evidence are
                // not even provisional and must be removed.
                if (!proofs.has(id)) deleteHistoricalRow.run(id);
            }
            const changed = new Set<string>();
            const existingRow = database.prepare(
                "SELECT ordinal, row_json FROM display_cache_rows WHERE row_id = ?");
            const ownerRow = database.prepare(
                "SELECT row_id FROM display_cache_rows WHERE row_id = ?");
            // A pre-upgrade migration inserted duration before the next user
            // input, even if that input belonged to the SAME loop. The native
            // Send's later tool/reply/file-change rows then appeared BELOW its
            // already-finalized clock. On a long transcript that clock fell
            // outside the latest 240-row page and looked missing. Re-anchor
            // duration after the final derived row owned by this Send instead
            // of guessing a boundary from user-message adjacency.
            const lastRunOrdinal = bigintStatement(database.prepare(
                `SELECT MAX(ordinal) AS last
                 FROM display_cache_rows
                 WHERE row_id <> ?
                   AND json_extract(row_json, '$.sendId') = ?
                   AND json_extract(row_json, '$.type') <> 'session_duration'`));
            const lastCachedOrdinal = bigintStatement(database.prepare(
                "SELECT MAX(ordinal) AS last FROM display_cache_rows"));
            database.exec(`CREATE TEMP TABLE legacy_duration_moves (
                row_id TEXT PRIMARY KEY, sort_ordinal INTEGER NOT NULL)`);
            const placeAfterRun = database.prepare(
                "INSERT INTO legacy_duration_moves (row_id, sort_ordinal) VALUES (?, ?)");
            const upsertScope = database.prepare(`INSERT INTO legacy_send_scopes
                (send_id, user_position, through_position, source_revision, seal_basis)
                VALUES (?, ?, ?, ?, 'loop_snapshot') ON CONFLICT(send_id) DO UPDATE SET
                    user_position = excluded.user_position,
                    through_position = excluded.through_position,
                    source_revision = excluded.source_revision,
                    seal_basis = excluded.seal_basis`);
            const deleteLoops = database.prepare("DELETE FROM legacy_send_loops WHERE send_id = ?");
            const insertLoop = database.prepare(`INSERT INTO legacy_send_loops
                (loop_id, send_id, source_revision) VALUES (?, ?, ?)
                ON CONFLICT(loop_id) DO UPDATE SET source_revision = excluded.source_revision
                WHERE legacy_send_loops.send_id = excluded.send_id`);
            const insertReceipt = database.prepare(`INSERT INTO send_finalization_receipts
                (send_id, through_position, event_count, sealed_at_ms) VALUES (?, ?, ?, ?)
                ON CONFLICT(send_id) DO UPDATE SET
                    through_position = excluded.through_position,
                    event_count = excluded.event_count,
                    sealed_at_ms = excluded.sealed_at_ms`);
            const replace = database.prepare(
                "UPDATE display_cache_rows SET row_json = ? WHERE row_id = ?");
            database.exec(`CREATE TEMP TABLE legacy_duration_inserts (
                row_id TEXT PRIMARY KEY, next_user_id TEXT, user_position INTEGER,
                row_json TEXT NOT NULL)`);
            const add = database.prepare(`INSERT INTO legacy_duration_inserts
                (row_id, next_user_id, user_position, row_json) VALUES (?, ?, ?, ?)`);
            let sealed = 0, added = 0, updated = 0;
            for (const entry of entries) {
                if (!isRecord(entry) || !isRecord(entry.proof) || typeof entry.row_id !== "string"
                    || typeof entry.proof.send_id !== "string"
                    || !entry.row_id.startsWith("session-duration:") || changed.has(entry.proof.send_id))
                    deliveryFailure("materialize_legacy_send_history", "validation_error",
                        "Invalid or duplicate legacy Send row");
                const actual = proofs.get(entry.proof.send_id);
                if (actual === undefined || JSON.stringify(actual) !== JSON.stringify(entry.proof))
                    deliveryFailure("materialize_legacy_send_history", "state_error",
                        "Persisted events do not prove this Send completed");
                // Only the DB-derived proof is trusted after exact input comparison.
                const proof = actual;
                const payload = entry.row;
                if (!isRecord(payload) || payload.type !== "session_duration"
                    || payload.id !== entry.row_id || payload.sendId !== proof.send_id
                    || payload.sendStartedAtMs !== proof.send_started_at_ms
                    || payload.firstAiRowAtMs !== proof.first_ai_at_ms
                    || payload.sessionEndedAtMs !== proof.session_ended_at_ms
                    || payload.finalized === true)
                    deliveryFailure("materialize_legacy_send_history", "validation_error",
                        "Invalid DB-derived duration row");
                if (!ownerRow.get(proof.send_id)) continue;
                changed.add(proof.send_id);
                const oldSeal = sendReceipt(database, proof.send_id);
                if (canSealLegacyProof(proof) && oldSeal === null) {
                    upsertScope.run(proof.send_id, BigInt(proof.user_position),
                        BigInt(proof.scope_through_position), BigInt(revision));
                    deleteLoops.run(proof.send_id);
                    for (const loopId of proof.loop_ids) {
                        const wrote = insertLoop.run(loopId, proof.send_id, BigInt(revision));
                        if (typeof wrote === "object" && wrote !== null && "changes" in wrote
                            && Number(wrote.changes) !== 1)
                            deliveryFailure("materialize_legacy_send_history", "state_error",
                                "Native loop ID already belongs to another Send");
                    }
                    const counted = bigintStatement(database.prepare(`SELECT
                        COUNT(*) AS count, MAX(events.row_position) AS end_position
                        FROM events WHERE ${SEND_EVENT_MATCH} AND events.row_position <= ?`))
                        .get(proof.send_id, proof.send_id, proof.send_id, BigInt(proof.through_position));
                    const count = Number(counted?.count ?? 0);
                    if (!Number.isSafeInteger(count) || count < 1)
                        deliveryFailure("materialize_legacy_send_history", "state_error",
                            "No canonical events for proven legacy Send");
                    insertReceipt.run(proof.send_id, BigInt(proof.through_position), count, Date.now());
                    sealed++;
                }
                const old = existingRow.get(entry.row_id);
                const last = lastRunOrdinal.get(entry.row_id, proof.send_id);
                const found = last?.last === null || last?.last === undefined
                    ? null : displayEventInteger(last.last, "Last Send display ordinal");
                // The final native loop has no following independent user
                // boundary. Legacy untagged replies may also lack sendId in
                // their old derived cache rows; they still belong BEFORE this
                // last clock. Do not anchor its clock at an earlier intervening
                // user bubble just because that bubble has a Send identity.
                const lastCached = proof.next_user_id === null
                    ? lastCachedOrdinal.get() : undefined;
                const tail = lastCached?.last === null || lastCached?.last === undefined
                    ? null : displayEventInteger(lastCached.last, "Last display ordinal");
                const target = tail !== null && (found === null || tail > found)
                    ? tail : found;
                const oldOrdinal = old === undefined
                    ? null : displayEventInteger(old.ordinal, "Existing duration ordinal");
                if (target !== null && (oldOrdinal === null || target > oldOrdinal))
                    placeAfterRun.run(entry.row_id, target);
                if (old !== undefined) {
                    if (typeof old.row_json !== "string")
                        deliveryFailure("materialize_legacy_send_history", "protocol_error",
                            "Malformed cached historical duration");
                    const oldValue = jsonValue(old.row_json);
                    if (!isRecord(oldValue) || oldValue.type !== "session_duration"
                        || oldValue.sendId !== proof.send_id)
                        deliveryFailure("materialize_legacy_send_history", "state_error",
                            "Historical duration ID collides with another row");
                    const contentChanged = oldValue.sendStartedAtMs !== proof.send_started_at_ms
                        || oldValue.firstAiRowAtMs !== proof.first_ai_at_ms
                        || oldValue.sessionEndedAtMs !== proof.session_ended_at_ms
                        || oldValue.finalized === true;
                    if (contentChanged) {
                        replace.run(jsonText({
                            ...oldValue, sendStartedAtMs: proof.send_started_at_ms,
                            firstAiRowAtMs: proof.first_ai_at_ms,
                            sessionEndedAtMs: proof.session_ended_at_ms, finalized: false,
                            rating: null,
                        }), entry.row_id);
                        updated++;
                    }
                    if (target !== null && oldOrdinal !== null && target > oldOrdinal
                        && !contentChanged) updated++;
                } else {
                    add.run(entry.row_id, proof.next_user_id, BigInt(proof.user_position), jsonText(payload));
                    added++;
                }
            }
            const positionsChanged = database.prepare(
                "SELECT EXISTS(SELECT 1 FROM legacy_duration_moves) AS changed").get();
            if (added || positionsChanged?.changed === 1) {
                // Preserve keyset paging order. Missing historical duration
                // belongs after the last row owned by its native loop. Only
                // truly unowned legacy rows use next-user as a *placement*
                // fallback, never as evidence that a Session ended.
                // Reindex once per bounded migration transaction, never append
                // every old duration after all the newer conversation rows.
                database.exec(`CREATE TEMP TABLE legacy_reindexed_cache (
                    ordinal INTEGER PRIMARY KEY, row_id TEXT NOT NULL UNIQUE, row_json TEXT NOT NULL)`);
                database.exec(`INSERT INTO legacy_reindexed_cache(ordinal,row_id,row_json)
                    SELECT ROW_NUMBER() OVER(ORDER BY sort_ordinal, priority, sort_position),
                        row_id,row_json FROM (
                        SELECT COALESCE(m.sort_ordinal, original.ordinal) AS sort_ordinal,
                            CASE WHEN m.row_id IS NOT NULL THEN 2 ELSE 1 END AS priority,
                            original.ordinal AS sort_position,
                            original.row_id,original.row_json
                        FROM display_cache_rows AS original
                        LEFT JOIN legacy_duration_moves AS m ON m.row_id = original.row_id
                        UNION ALL
                        SELECT COALESCE(m.sort_ordinal,
                                (SELECT ordinal FROM display_cache_rows AS found
                                    WHERE found.row_id = insertions.next_user_id),
                                (SELECT COALESCE(MAX(ordinal), 0) + 1 FROM display_cache_rows)),
                            CASE WHEN m.row_id IS NOT NULL THEN 2 ELSE 0 END,
                            insertions.user_position, insertions.row_id,insertions.row_json
                        FROM legacy_duration_inserts AS insertions
                        LEFT JOIN legacy_duration_moves AS m ON m.row_id = insertions.row_id
                    ) ORDER BY sort_ordinal,priority,sort_position`);
                database.exec(`DELETE FROM display_cache_rows;
                    INSERT INTO display_cache_rows (ordinal,row_id,row_json)
                    SELECT ordinal,row_id,row_json FROM legacy_reindexed_cache ORDER BY ordinal;
                    DROP TABLE legacy_reindexed_cache`);
            }
            database.exec("DROP TABLE legacy_duration_inserts");
            database.exec("DROP TABLE legacy_duration_moves");
            return { sealed, rows_added: added, rows_updated: updated };
        });
    } finally { database.close(); }
}

function sendReceipt(database: Database, sendId: string): {
    through_position: bigint; event_count: number; sealed_at_ms: number;
} | null {
    const row = bigintStatement(database.prepare(`SELECT through_position, event_count, sealed_at_ms
        FROM send_finalization_receipts WHERE send_id = ?`)).get(sendId);
    if (row === undefined) return null;
    const through = displayEventInteger(row.through_position, "Send seal position");
    const legacy = bigintStatement(database.prepare(`SELECT user_position, through_position, seal_basis
        FROM legacy_send_scopes WHERE send_id = ?`)).get(sendId);
    if (legacy !== undefined) {
        displayEventInteger(legacy.user_position, "Legacy user position");
        const scopeEnd = displayEventInteger(legacy.through_position, "Legacy scope end");
        const proof = legacyProofs(database)
            .find(candidate => candidate.send_id === sendId);
        // Earlier migrations treated a following user and a provider request
        // completion as Session EOF. Treat those historical receipts as
        // unsealed until a real persisted native EOF/handoff can prove them.
        if (proof === undefined || !canSealLegacyProof(proof)
            || (legacy.seal_basis !== "loop_snapshot"
                && proof.evidence !== "native_end" && proof.evidence !== "durable_handoff")
            || proof.through_position !== through.toString()
            || proof.scope_through_position !== scopeEnd.toString()) return null;
    }
    return { through_position: through,
        event_count: Number(row.event_count), sealed_at_ms: Number(row.sealed_at_ms) };
}

// SQLite TEXT columns contain JSON, not arbitrary JS objects. Keep decoded
// payloads unknown; JSON syntax errors still propagate with their original cause.
function rawEventJson(value: unknown): unknown {
    if (typeof value !== "string")
        deliveryFailure("read_send_raw_page", "protocol_error", "Stored event JSON must be text");
    return JSON.parse(value);
}

function requireSendId(sendId: string): void {
    if (typeof sendId !== "string" || !sendId || sendId.length > 256)
        deliveryFailure("send_receipt", "validation_error", "Invalid Send identity");
}

/** Called by the Host only after the final dispatcher.flushSession() ACK. A
 * receipt is a durable upper bound even when another Send starts immediately. */
export async function sealSend(directory: string, file: string, sendId: string): Promise<{
    sealed: boolean; through_position: string | null; event_count: number;
}> {
    requireSendId(sendId);
    const database = await openDatabase(directory, file);
    try {
        return transaction(database, () => {
            const match = bigintStatement(database.prepare(`SELECT
                COUNT(*) AS count, MAX(events.row_position) AS last_position FROM events
            WHERE ${SEND_EVENT_MATCH}`)).get(sendId, sendId, sendId);
            const count = Number(match?.count ?? 0);
            if (!Number.isSafeInteger(count))
                deliveryFailure("seal_send", "protocol_error", "Invalid Send event count");
            const firstUser = database.prepare(`SELECT 1 AS present FROM events
                WHERE events.type = 'user_message' AND ${SEND_EVENT_MATCH} LIMIT 1`)
                .get(sendId, sendId, sendId);
            // A rejected preflight can end without ever entering native or
            // writing a user event. There is no DB conversation to copy.
            if (count === 0 || match?.last_position == null || firstUser === undefined)
                return { sealed: false, through_position: null, event_count: 0 };
            const through = displayEventInteger(match.last_position, "Send seal position");
            const current = sendReceipt(database, sendId);
            if (current !== null && (current.through_position !== through || current.event_count !== count))
                deliveryFailure("seal_send", "state_error", "Sealed Send acquired new events");
            if (current === null)
                database.prepare(`INSERT INTO send_finalization_receipts
                    (send_id, through_position, event_count, sealed_at_ms) VALUES (?, ?, ?, ?)`)
                    .run(sendId, through, count, Date.now());
            return { sealed: true, through_position: through.toString(), event_count: count };
        });
    } finally { database.close(); }
}

export async function readSendState(directory: string, file: string, sendId: string): Promise<{
    sealed: boolean; through_position: string | null; feedback: "like" | "dislike" | null;
}> {
    requireSendId(sendId);
    const database = await openDatabase(directory, file);
    try {
        const receipt = sendReceipt(database, sendId);
        const row = database.prepare("SELECT feedback FROM send_feedback WHERE send_id = ?").get(sendId);
        const feedback = row?.feedback;
        if (feedback !== undefined && feedback !== "like" && feedback !== "dislike")
            deliveryFailure("read_send_state", "protocol_error", "Invalid stored feedback");
        return { sealed: receipt !== null, through_position: receipt?.through_position.toString() ?? null,
            feedback: feedback === "like" || feedback === "dislike" ? feedback : null };
    } finally { database.close(); }
}

/** A display page can contain many finished Sends. Fetch their durable
 * completion/feedback in one SQLite snapshot, without one open per row. */
export async function readSendStates(directory: string, file: string, sendIds: string[]): Promise<
    Record<string, { sealed: boolean; through_position: string | null; feedback: "like" | "dislike" | null }>
> {
    if (!Array.isArray(sendIds) || sendIds.length > 256 || !sendIds.every(id =>
        typeof id === "string" && id.length > 0 && id.length <= 256))
        deliveryFailure("read_send_states", "validation_error", "Invalid Send identities");
    if (!sendIds.length) return {};
    const unique = [...new Set(sendIds)];
    const database = await openDatabase(directory, file);
    try {
        const marks = unique.map(() => "?").join(", ");
        const receipts = bigintStatement(database.prepare(`SELECT send_id, through_position
            FROM send_finalization_receipts WHERE send_id IN (${marks})`)).all(...unique);
        const scoped = bigintStatement(database.prepare(`SELECT send_id, user_position, through_position, seal_basis
            FROM legacy_send_scopes WHERE send_id IN (${marks})`)).all(...unique);
        const ratings = database.prepare(`SELECT send_id, feedback
            FROM send_feedback WHERE send_id IN (${marks})`).all(...unique);
        const scopes = new Map(scoped.map(row => [String(row.send_id), row]));
        const proofs = scoped.length ? new Map(legacyProofs(database)
            .map(proof => [proof.send_id, proof])) : new Map<string, LegacySendProof>();
        const received = new Map(receipts.map(row => [String(row.send_id), row]));
        const rated = new Map(ratings.map(row => [String(row.send_id), row.feedback]));
        return Object.fromEntries(unique.map(id => {
            const receipt = received.get(id);
            const scope = scopes.get(id);
            const proof = proofs.get(id);
            const sealed = receipt !== undefined && (scope === undefined
                || canSealLegacyProof(proof) && proof!.through_position ===
                    displayEventInteger(receipt.through_position, "Send seal position").toString()
                && (scope.seal_basis === "loop_snapshot"
                    || proof!.evidence === "native_end" || proof!.evidence === "durable_handoff")
                && proof!.scope_through_position ===
                    displayEventInteger(scope.through_position, "Legacy scope end").toString());
            const rating = rated.get(id);
            if (rating !== undefined && rating !== "like" && rating !== "dislike")
                deliveryFailure("read_send_states", "protocol_error", "Invalid stored feedback");
            return [id, {
                sealed,
                through_position: !sealed || receipt === undefined ? null
                    : displayEventInteger(receipt.through_position, "Send seal position").toString(),
                feedback: sealed && (rating === "like" || rating === "dislike") ? rating : null,
            }];
        }));
    } finally { database.close(); }
}

/** One mutually exclusive feedback value per Send, including a durable toggle
 * to null. Inactive/unsealed Sends cannot be rated. */
export async function setSendFeedback(directory: string, file: string, sendId: string,
    feedback: "like" | "dislike" | null,
): Promise<{ feedback: "like" | "dislike" | null }> {
    requireSendId(sendId);
    if (feedback !== null && feedback !== "like" && feedback !== "dislike")
        deliveryFailure("set_send_feedback", "validation_error", "Invalid feedback value");
    const database = await openDatabase(directory, file);
    try {
        return transaction(database, () => {
            if (sendReceipt(database, sendId) === null)
                deliveryFailure("set_send_feedback", "state_error", "Send is not durably finalized");
            if (feedback === null)
                database.prepare("DELETE FROM send_feedback WHERE send_id = ?").run(sendId);
            else
                database.prepare(`INSERT INTO send_feedback (send_id, feedback, updated_at_ms)
                    VALUES (?, ?, ?) ON CONFLICT(send_id) DO UPDATE SET
                    feedback = excluded.feedback, updated_at_ms = excluded.updated_at_ms`)
                    .run(sendId, feedback, Date.now());
            return { feedback };
        });
    } finally { database.close(); }
}

/** JSON Lines straight from SQLite's original data_json, error_json and
 * result_json. The cursor also tracks an offset inside one oversized row:
 * a single 20+ MiB tool_result must never exceed the Hub's frame budget. */
export async function readSendRawPage(directory: string, file: string, sendId: string,
    afterPosition: UInt64 | undefined, limit: number, charOffset = 0,
): Promise<{ text: string; next_cursor: string | null; has_more: boolean }> {
    requireSendId(sendId);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64
        || !Number.isSafeInteger(charOffset) || charOffset < 0
        || charOffset > 0 && afterPosition === undefined)
        deliveryFailure("read_send_raw_page", "validation_error", "Invalid page limit");
    const database = await openDatabase(directory, file);
    try {
        const receipt = sendReceipt(database, sendId);
        if (receipt === null)
            deliveryFailure("read_send_raw_page", "state_error", "Send is not durably finalized");
        const firstUser = bigintStatement(database.prepare(`SELECT MIN(events.row_position) AS first_position
            FROM events WHERE events.type = 'user_message' AND ${SEND_EVENT_MATCH}`)).get(sendId, sendId, sendId);
        if (firstUser?.first_position == null)
            deliveryFailure("read_send_raw_page", "state_error", "Sealed Send has no user message");
        const first = displayEventInteger(firstUser.first_position, "first Send user row");
        const after = afterPosition === undefined ? 0n : asRowPosition(afterPosition);
        const rows = bigintStatement(database.prepare(`SELECT events.* FROM events
            WHERE events.row_position ${charOffset > 0 ? ">=" : ">"} ?
              AND events.row_position >= ? AND events.row_position <= ?
              AND ${SEND_EVENT_MATCH}
              AND NOT (events.source IN ('root', 'chat_workspace') AND events.type = 'send_handoff_ready')
            ORDER BY events.row_position LIMIT ?`)).all(after, first, receipt.through_position,
                sendId, sendId, sendId, limit + 1);
        const page: string[] = [];
        const maxBytes = 512 * 1024;
        let remaining = maxBytes, consumedRows = 0;
        let lastPosition: string | null = null, lastOffset = 0;
        for (const row of rows.slice(0, limit)) {
            const position = String(row.row_position);
            const serialized = JSON.stringify({
                row_position: String(row.row_position), kind: row.kind, sequence: row.sequence,
                timestamp_ms: row.timestamp_ms, source: row.source, level: Number(row.level), type: row.type,
                references: rawEventJson(row.references_json),
                data: rawEventJson(row.data_json),
                ...(row.error_json == null ? {} : { error: rawEventJson(row.error_json) }),
                ...(row.command_id == null ? {} : { command_id: row.command_id }),
                ...(row.state == null ? {} : { state: row.state }),
                ...(row.result_json == null ? {} : { result: rawEventJson(row.result_json) }),
                ...(row.protocol_version == null ? {} : { protocol_version: Number(row.protocol_version) }),
                ...(row.exit_code == null ? {} : { exit_code: Number(row.exit_code) }),
            }) + "\n";
            const start = charOffset > 0 && position === after.toString() ? charOffset : 0;
            if (start >= serialized.length)
                deliveryFailure("read_send_raw_page", "validation_error", "Invalid intra-row cursor");
            const rest = serialized.slice(start);
            if (Buffer.byteLength(rest, "utf8") <= remaining) {
                page.push(rest);
                remaining -= Buffer.byteLength(rest, "utf8");
                lastPosition = position;
                lastOffset = 0;
                consumedRows++;
                continue;
            }
            if (remaining < 4 && page.length) break;
            // Walk only the bounded output prefix. Advance whole Unicode code
            // points so arbitrary page boundaries do not break UTF-8 on IPC.
            let end = start, used = 0;
            while (end < serialized.length) {
                const cp = serialized.codePointAt(end)!;
                const width = cp > 0xffff ? 2 : 1;
                const byteWidth = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
                if (used + byteWidth > remaining) break;
                used += byteWidth;
                end += width;
            }
            if (end > start) {
                page.push(serialized.slice(start, end));
                lastPosition = position;
                lastOffset = end;
            }
            break;
        }
        const hasMore = lastOffset > 0 || rows.length > consumedRows;
        if (hasMore && lastPosition === null)
            deliveryFailure("read_send_raw_page", "capacity_error", "Raw-copy page cannot advance");
        return { text: page.join(""),
            next_cursor: hasMore ? `${lastPosition}:${lastOffset}` : null,
            has_more: hasMore };
    } finally { database.close(); }
}

type SessionCurrentRow = { row_position: bigint; data_json: string };

function matchLiteral(protocol: ProtocolRules, action: LogicalEvent, selector: readonly string[]): string {
    const predicate = protocol.events[action].match.find(rule =>
        rule.path.length === selector.length && rule.path.every((component, index) => component === selector[index]));
    if (typeof predicate?.equals !== "string") {
        throw {
            source: "database", operation: "read_protocol", type: "configuration_error",
            message: "Database projection lacks a literal SQL filter",
            data: [{ action, path: selector }], causes: [],
        };
    }
    return predicate.equals;
}

function dataPath(selector: readonly (string | number)[]): string {
    if (selector[0] !== "data" || selector.length < 2) {
        throw {
            source: "database", operation: "read_protocol", type: "configuration_error",
            message: "Event data selector cannot be used as a SQLite JSON path",
            data: [{ path: selector }], causes: [],
        };
    }
    return "$" + selector.slice(1)
        .map(component => typeof component === "number"
            ? `[${component}]` : `.${JSON.stringify(component)}`)
        .join("");
}

function sessionCurrentRow(database: Database, protocol: ProtocolRules): SessionCurrentRow | undefined {
    const userType = matchLiteral(protocol, "user", ["type"]);
    const user = protocol.events.user;
    const contentPaths = user.content ?? [];
    const modelPaths = user.model_id ?? [];
    if (contentPaths.length === 0 || modelPaths.length === 0) {
        throw {
            source: "database", operation: "read_protocol", type: "configuration_error",
            message: "Generic user message must describe content and model ID",
            data: [], causes: [],
        };
    }
    // Resolve OR alternatives declaratively; SQLite's paths are bound values,
    // never interpolated into SQL.
    const readable = (paths: readonly (readonly (string | number)[])[]) =>
        "(" + paths.map(() => "json_type(u.data_json, ?) = 'text'").join(" OR ") + ")";
    const phases = (["reasoning", "content", "tool_call"] as const).map(action => {
        const type = matchLiteral(protocol, action, ["type"]);
        const sourcePredicate = protocol.events[action].match.find(rule =>
            rule.path.length === 1 && rule.path[0] === "source");
        const source = sourcePredicate === undefined ? undefined : matchLiteral(protocol, action, ["source"]);
        const condition = protocol.events[action].match.find(rule =>
            rule.path.length > 1 && rule.path[0] === "data");
        const filters = [
            ...(source === undefined ? [] : ["a.source = ?"]),
            "a.type = ?",
            ...(condition ? ["json_extract(a.data_json, ?) = ?"] : []),
        ];
        return {
            clause: "(" + filters.join(" AND ") + ")",
            params: [
                ...(source === undefined ? [] : [source]),
                type,
                ...(condition ? [dataPath(condition.path), condition.equals] : []),
            ],
        };
    });
    // Native completed items can answer a user even when no extra Session
    // content_snapshot was generated. Query only our common normalized action.
    const nativeAnswered =
        "(a.source = ? AND a.type = ? AND json_extract(a.normalized_json, '$.action') IN (?, ?, ?))";
    const completedResponseAnswered =
        "(a.source = ? AND a.type = ? AND json_extract(a.normalized_json, '$.action') = ?)";
    // The same DSL predicate used for historical image messages determines
    // whether an image truly answered a Send. A running/failed UI row has
    // images: [] and must not close the pending user request.
    const imageArrayRule = protocol.events.generated_image.match.find(rule => rule.nonempty_array === true);
    if (imageArrayRule === undefined) {
        throw {
            source: "database", operation: "read_protocol", type: "configuration_error",
            message: "Generated image history requires a nonempty_array selector",
            data: [], causes: [],
        };
    }
    const modelImageAnswered = "(a.source = ? AND a.type = ? AND json_array_length(a.data_json, ?) > 0)";
    const statement = bigintStatement(database.prepare(`
        SELECT u.row_position, u.data_json
        FROM events AS u
        WHERE u.type = ?
          AND ${readable(contentPaths)}
          AND ${readable(modelPaths)}
          AND NOT EXISTS (
              SELECT 1
              FROM events AS a
              WHERE a.row_position > u.row_position
                AND (${[...phases.map(phase => phase.clause), nativeAnswered, completedResponseAnswered, modelImageAnswered].join(" OR ")})
          )
        ORDER BY u.row_position DESC
        LIMIT 1
    `));
    const row = statement.get(
        userType,
        ...contentPaths.map(dataPath),
        ...modelPaths.map(dataPath),
        ...phases.flatMap(phase => phase.params),
        "provider", "protocol_snapshot", "content", "reasoning", "tool_call",
        "provider", "data", "response_output",
        matchLiteral(protocol, "generated_image", ["source"]), matchLiteral(protocol, "generated_image", ["type"]),
        dataPath(imageArrayRule.path),
    );
    if (row === undefined) return undefined;
    if (typeof row.data_json !== "string") {
        throw new Error("SQLite session current row has invalid types");
    }
    return { row_position: displayEventInteger(row.row_position, "session current row_position"), data_json: row.data_json };
}

function eventRowsBefore(database: Database, beforePosition: bigint): Array<Record<string, unknown>> {
    const statement = database.prepare(`
        SELECT row_position, kind, sequence, timestamp_ms, source, level, type,
               references_json, data_json, error_json, command_id, state, result_json,
               protocol_version, exit_code
        FROM events
        WHERE row_position < ?
        ORDER BY row_position
    `);
    return statement.all(beforePosition);
}

export async function readMessageBody(
    directory: string,
    file: string,
    registryPath?: string,
): Promise<{ messages: Array<Record<string, unknown>> } | null> {
    const rules = loadDatabaseProjection(registryPath);
    const database = await openDatabase(directory, file);
    try {
        const current = sessionCurrentRow(database, rules);
        if (current === undefined) return null;
        const events = rowsToEvents(eventRowsBefore(database, current.row_position));
        const body = historyFromNormalizedEvents(events,
            events.map(event => canonicalizeEvent(event, rules)), rules);
        return { messages: assertCompleteToolResults(body.messages) };
    } finally {
        database.close();
    }
}

/** Read raw events alongside their independently persisted semantic fragments.
 * Never replace data_json with an encoded vendor history or checkpoint. */
function pairedEventRows(database: Database): Array<Record<string, unknown>> {
    return database.prepare("SELECT * FROM events ORDER BY row_position").all();
}

function normalizedFragments(rows: Array<Record<string, unknown>>): Array<CanonicalEvent | null> {
    return rows.map(row => {
        if (row.normalized_json === null || row.normalized_json === undefined) return null;
        if (typeof row.normalized_json !== "string")
            throw new TypeError("normalized_json must be a JSON string");
        const value = jsonValue(row.normalized_json);
        if (!isCanonicalEvent(value)) {
            throw new Error("Legacy or invalid normalized_json; re-materialize from raw events");
        }
        return value;
    });
}

function historyFromPairedRows(
    rows: Array<Record<string, unknown>>, rules: ProtocolRules, previousSendOnly = false,
): { messages: Array<Record<string, unknown>> } {
    const events = rowsToEvents(rows);
    const fragments = normalizedFragments(rows);
    const history = historyFromNormalizedEvents(events, fragments, rules);
    return previousSendOnly
        ? { messages: assertCompleteToolResults(history.messages) }
        : history;
}

/** Backfill/recompute each event row's independent normalized_json from its
 * immutable original data_json. This can migrate old aggregate checkpoints. */
export async function materializeNormalizedHistory(
    directory: string, file: string, registryPath?: string,
): Promise<{ row_position: bigint; message_count: number }> {
    const rules = loadDatabaseProjection(registryPath);
    const database = await openDatabase(directory, file);
    try {
        return transaction(database, () => {
            const position = maxPosition(database);
            if (position === 0n) throw new Error("Cannot materialize an empty event log");
            const rows = pairedEventRows(database);
            const events = rowsToEvents(rows);
            const update = database.prepare(
                "UPDATE events SET normalized_json = ? WHERE row_position = ?",
            );
            for (let index = 0; index < rows.length; index++) {
                const fragment = canonicalizeEvent(events[index], rules);
                const serialized = fragment === null ? null : jsonText(fragment);
                update.run(serialized, displayEventInteger(rows[index].row_position, "normalized row_position"));
                rows[index].normalized_json = serialized;
            }
            const current = sessionCurrentRow(database, rules);
            const historyRows = current === undefined ? rows
                : rows.filter(row => displayEventInteger(row.row_position, "history row_position") < current.row_position);
            const projection = historyFromPairedRows(historyRows, rules, current !== undefined);
            return { row_position: position, message_count: projection.messages.length };
        });
    } finally {
        database.close();
    }
}

/** Reconstruct common history from the per-event normalized column. The
 * current pending user is deliberately not included in replay history. */
export async function readNormalizedHistory(
    directory: string, file: string, registryPath?: string,
): Promise<{ messages: Array<Record<string, unknown>> } | null> {
    const rules = loadDatabaseProjection(registryPath);
    const database = await openDatabase(directory, file);
    try {
        const rows = pairedEventRows(database);
        if (rows.length === 0) return null;
        const current = sessionCurrentRow(database, rules);
        const replay = current === undefined ? rows
            : rows.filter(row => displayEventInteger(row.row_position, "history row_position") < current.row_position);
        return historyFromPairedRows(replay, rules, current !== undefined);
    } finally {
        database.close();
    }
}

/** Previous Sessions are committed at EOF, so the next Send must replay
 * ALL committed history without assuming its *new* user row is already in DB.
 */
export async function readNormalizedHistoryAll(
    directory: string, file: string, registryPath?: string,
): Promise<{ messages: Array<Record<string, unknown>> }> {
    const rules = loadDatabaseProjection(registryPath);
    const database = await openDatabase(directory, file);
    try {
        const rows = pairedEventRows(database);
        return { messages: assertCompleteToolResults(historyFromPairedRows(rows, rules).messages) };
    } finally { database.close(); }
}

/** Convert a persisted canonical checkpoint for the requested target endpoint. */
export async function readProtocolHistory(
    directory: string, file: string,
    endpointUrl: string, registryPath?: string,
    includeThinking = true,
): Promise<{ messages: unknown[] } | { input: unknown[] }> {
    if (typeof includeThinking !== "boolean")
        throw new TypeError("include_thinking_in_history must be boolean");
    const normalized = await readNormalizedHistory(directory, file, registryPath);
    if (normalized === null) {
        throw new Error("No normalized history; materialize_normalized_history is required");
    }
    const messages = includeThinking ? normalized.messages : normalized.messages.flatMap(row => {
        if (row.role !== "assistant") return [row];
        if (isRecord(row.response_item) && row.response_item.type === "reasoning")
            return [];
        const projected = { ...row };
        delete projected.reasoning;
        delete projected.reasoning_content;
        delete projected.reasoning_details;
        const hasContent = projected.content !== undefined && projected.content !== null
            && projected.content !== "";
        const calls = projected.tool_calls;
        const hasCalls = Array.isArray(calls) ? calls.length > 0 : calls != null;
        return hasContent || hasCalls ? [projected] : [];
    });
    // Never synthesize results for incomplete calls. The structured validation
    // error is returned to Chat Workspace's existing banner/reporting path.
    return decodeCanonicalForEndpoint(assertCompleteToolResults(messages), endpointUrl, registryPath);
}

export async function getSessionCurrent(
    directory: string,
    file: string,
    registryPath?: string,
): Promise<Record<string, unknown> | null> {
    const rules = loadDatabaseProjection(registryPath);
    const database = await openDatabase(directory, file);
    try {
        const current = sessionCurrentRow(database, rules);
        return current === undefined ? null : sessionCurrentFromData(jsonValue(current.data_json), rules.events);
    } finally {
        database.close();
    }
}

export async function readEventPage(
    directory: string,
    file: string,
    beforeRowPosition: UInt64 | undefined,
    limit: number,
    afterRowPosition?: UInt64,
): Promise<{ events: RuntimeEvent[]; has_older: boolean; has_newer: boolean }> {
    if (!Number.isInteger(limit) || limit <= 0) {
        throw new RangeError("limit must be a positive integer");
    }
    const database = await openDatabase(directory, file);
    try {
        if (afterRowPosition !== undefined) {
            if (beforeRowPosition !== undefined) throw new RangeError("Specify only one page cursor");
            const after = asRowPosition(afterRowPosition);
            const rows = bigintStatement(database.prepare("SELECT * FROM events WHERE row_position > ? ORDER BY row_position ASC LIMIT ?")).all(after, limit + 1);
            const events = boundedDisplayPage(rowsToEvents(rows.slice(0, limit)), "read_event_page");
            return { events, has_older: true, has_newer: rows.length > events.length };
        }
        const before = beforeRowPosition === undefined ? undefined : asRowPosition(beforeRowPosition);
        const sql = before === undefined
            ? `SELECT row_position, kind, sequence, timestamp_ms, source, level, type,
                      references_json, data_json, error_json, command_id, state, result_json,
                      protocol_version, exit_code
               FROM events
               ORDER BY row_position DESC
               LIMIT ?`
            : `SELECT row_position, kind, sequence, timestamp_ms, source, level, type,
                      references_json, data_json, error_json, command_id, state, result_json,
                      protocol_version, exit_code
               FROM events
               WHERE row_position < ?
               ORDER BY row_position DESC
               LIMIT ?`;
        const statement = bigintStatement(database.prepare(sql));
        const rows = before === undefined
            ? statement.all(limit + 1)
            : statement.all(before, limit + 1);
        const page = boundedDisplayPage(rowsToEvents(rows.slice(0, limit)), "read_event_page").reverse();
        return { events: page, has_older: rows.length > page.length, has_newer: before !== undefined };
    } finally {
        database.close();
    }
}

/** Generic, rebuildable row snapshot. The owner supplies already-projected rows;
 * this DB primitive knows neither renderer schema nor Session semantics.
 * Source revision changes on every relevant raw event/terminal mutation.
 */
function displayInteger(value: unknown, name: string): bigint {
    if (typeof value !== "bigint") throw new TypeError(`Invalid SQLite ${name}`);
    return value;
}
function displayEventInteger(value: unknown, name: string): bigint {
    if (typeof value === "bigint") return value;
    if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
    if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
    throw new TypeError(`Invalid SQLite ${name}`);
}
function displaySafeNumber(value: unknown, name: string): number {
    const integer = displayEventInteger(value, name);
    const number = Number(integer);
    if (!Number.isSafeInteger(number)) throw new RangeError(`SQLite ${name} is outside safe integer range`);
    return number;
}
function displayString(value: unknown, name: string): string {
    if (typeof value !== "string") throw new TypeError(`Invalid SQLite ${name}`);
    return value;
}
export async function readDisplayCacheVersion(directory: string, file: string) {
    const database = await openDatabase(directory, file, true);
    try {
        const row = bigintStatement(database.prepare("SELECT source_revision, cached_revision FROM display_cache_version WHERE id = 1")).get();
        if (!row) throw new Error("Display cache version is missing");
        if (typeof row.source_revision !== "bigint" ||
            !(row.cached_revision === null || typeof row.cached_revision === "bigint"))
            throw new TypeError("SQLite returned an invalid display cache revision");
        const other = bigintStatement(database.prepare(`SELECT cached_position, mutation_epoch,
            cached_mutation_epoch, terminal_revision, cached_terminal_revision FROM display_cache_version WHERE id = 1`)).get();
        if (!other) throw new Error("Display cache checkpoint is missing");
        return { source_revision: row.source_revision.toString(),
            cached_revision: row.cached_revision === null ? null : row.cached_revision.toString(),
            cached_position: displayInteger(other.cached_position, "cached_position").toString(),
            mutation_epoch: displayInteger(other.mutation_epoch, "mutation_epoch").toString(),
            cached_mutation_epoch: other.cached_mutation_epoch === null ? null
                : displayInteger(other.cached_mutation_epoch, "cached_mutation_epoch").toString(),
            terminal_revision: displayInteger(other.terminal_revision, "terminal_revision").toString(),
            cached_terminal_revision: displayInteger(other.cached_terminal_revision, "cached_terminal_revision").toString() };
    } finally { database.close(); }
}

export type { DisplayToolCacheEntry } from "./store.contract.js";

/** Pure secondary index for TerminalRun and historical TerminalWrite batch identities.
 * The source of truth is still the single stored tool result. Each command's
 * terminalId selects that row after a Desktop restart. Existing SQLite schema
 * retains a fixed command_id=1 for backward-compatible storage.
 */
function terminalBatchIndex(tool: DisplayToolCacheEntry): { terminalId: string; commandId: number }[] {
    if ((tool.name !== "TerminalWrite" && tool.name !== "TerminalRun") || !isRecord(tool.result)
        || !isRecord(tool.result.value) || tool.result.value.batch !== true)
        return [];
    const batch = tool.result.value;
    if (!Array.isArray(batch.commands)) throw new TypeError("Invalid terminal batch command list");
    const identities: { terminalId: string; commandId: number }[] = [];
    const seen = new Set<string>();
    for (const entry of batch.commands) {
        if (!isRecord(entry)) throw new TypeError("Malformed terminal batch command");
        if (entry.status === "failed") continue;
        // Preserve historical multi-command logs, while new terminals use slot 1.
        const commandId = entry.commandId ?? entry.command_id ?? 1;
        const terminalId = entry.terminalId ?? entry.terminal_id ?? batch.terminalId;
        if (typeof terminalId !== "string" || !terminalId.startsWith("term-")
            || typeof commandId !== "number" || !Number.isSafeInteger(commandId) || commandId <= 0)
            throw new TypeError("Invalid terminal batch native identity");
        const key = `${terminalId}/${commandId}`;
        if (seen.has(key)) throw new TypeError("Duplicated terminal batch command identity");
        seen.add(key);
        identities.push({ terminalId, commandId });
    }
    return identities;
}

export async function replaceDisplayCache(directory: string, file: string,
    revisionText: string, entries: { id: string; row: unknown }[], tools: DisplayToolCacheEntry[] = [],
    snapshot?: { through_position: string; mutation_epoch: string; terminal_revision: string }) {
    if (!/^\d+$/.test(revisionText) || !Array.isArray(entries))
        throw new TypeError("Invalid display cache revision or rows");
    const revision = BigInt(revisionText);
    const database = await openDatabase(directory, file);
    try {
        return transaction(database, () => {
            const current = bigintStatement(database.prepare("SELECT * FROM display_cache_version WHERE id = 1")).get();
            const through = snapshot ? BigInt(snapshot.through_position) : maxPosition(database);
            const terminal: bigint = snapshot ? BigInt(snapshot.terminal_revision)
                : typeof current?.terminal_revision === "bigint" ? current.terminal_revision : -1n;
            if (!current || typeof current.source_revision !== "bigint" || typeof current.terminal_revision !== "bigint" || (snapshot
                ? current.mutation_epoch !== BigInt(snapshot.mutation_epoch) || through > maxPosition(database)
                    || current.source_revision < revision || typeof current.terminal_revision !== "bigint"
                    || terminal > current.terminal_revision
                : current.source_revision !== revision)) throw {
                source: "database", operation: "replace_display_cache", type: "state_error",
                message: "Source history changed during display cache materialization",
                data: [{ requested_revision: revisionText,
                    current_revision: current && typeof current.source_revision === "bigint"
                        ? current.source_revision.toString() : null }], causes: [],
            };
            database.prepare("DELETE FROM display_cache_rows").run();
            database.prepare("DELETE FROM display_cache_terminal_commands").run();
            database.prepare("DELETE FROM display_cache_tools").run();
            const insert = database.prepare("INSERT INTO display_cache_rows (ordinal, row_id, row_json) VALUES (?, ?, ?)");
            for (let i = 0; i < entries.length; i++) {
                const entry = entries[i];
                if (!entry || typeof entry.id !== "string" || !entry.id || entry.row === undefined)
                    throw new TypeError("Invalid display row identity or content");
                insert.run(BigInt(i + 1), entry.id, jsonText(entry.row));
            }
            const insertTool = database.prepare(`INSERT INTO display_cache_tools
                (row_id, run_id, turn_id, call_id, snapshot_position, name, arguments_json, result_json, terminal_id, command_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
            const insertCommand = database.prepare(`INSERT INTO display_cache_terminal_commands
                (terminal_id, command_id, row_id) VALUES (?, ?, ?)`);
            for (const tool of tools) {
                const commands = terminalBatchIndex(tool);
                insertTool.run(tool.id, tool.run_id, tool.turn_id, tool.call_id,
                    asRowPosition(BigInt(tool.snapshot_position)), tool.name, jsonText(tool.arguments),
                    tool.result === undefined ? null : jsonText(tool.result), tool.terminal_id ?? null, tool.command_id ?? null);
                for (const command of commands) insertCommand.run(command.terminalId, command.commandId, tool.id);
            }
            const fresh = through === maxPosition(database) && terminal === current.terminal_revision;
            database.prepare(`UPDATE display_cache_version SET cached_revision = ?, cached_position = ?,
                cached_mutation_epoch = mutation_epoch, cached_terminal_revision = terminal_revision WHERE id = 1`)
                .run(fresh ? current.source_revision : null, through);
            if (snapshot) database.prepare("UPDATE display_cache_version SET cached_terminal_revision = ? WHERE id = 1").run(terminal);
            return { rows: entries.length, revision: revisionText };
        });
    } finally { database.close(); }
}

/** Read a bounded, consistent tail for the owner-side deterministic projector.
 * No presentation policy or tool protocol is interpreted inside Database.
 */
export async function readDisplayCacheDelta(directory: string, file: string, limit: number, payloadTypes?: readonly string[]) {
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 1024) throw new RangeError("Invalid display delta limit");
    if (payloadTypes !== undefined && (!Array.isArray(payloadTypes) || payloadTypes.length > 128
        || new Set(payloadTypes).size !== payloadTypes.length
        || !payloadTypes.every(type => typeof type === "string" && type.length > 0 && type.length <= 160)))
        throw { source: "database", operation: "read_display_cache_delta", type: "validation_error",
            message: "Invalid payload_types selection", data: [], causes: [] };
    const payloadBindings: string[] = [];
    const payloadColumns = ["data_json", "error_json", "result_json"].map(column => {
        if (payloadTypes === undefined) return column;
        const empty = column === "data_json" ? "'null'" : "NULL";
        if (!payloadTypes.length) return `${empty} AS ${column}`;
        payloadBindings.push(...payloadTypes);
        return `CASE WHEN type IN (${payloadTypes.map(() => "?").join(",")}) THEN ${column} ELSE ${empty} END AS ${column}`;
    }).join(", ");
    const db = await openDatabase(directory, file, true);
    db.exec("BEGIN");
    try {
        const v = bigintStatement(db.prepare("SELECT * FROM display_cache_version WHERE id = 1")).get();
        if (!v) throw new Error("Missing display cache version");
        const source = bigintStatement(db.prepare("SELECT COALESCE(MAX(row_position), 0) AS latest FROM events")).get();
        const missing = v.cached_mutation_epoch === null;
        const structural = !missing && v.cached_mutation_epoch !== v.mutation_epoch;
        const events = !missing && !structural
            ? boundedDisplayPage(rowsToEvents(bigintStatement(db.prepare(`SELECT row_position, kind, sequence, timestamp_ms,
                source, level, type, references_json, ${payloadColumns}, command_id, state, protocol_version, exit_code
                FROM events WHERE row_position > ? ORDER BY row_position ASC LIMIT ?`))
                .all(...payloadBindings, v.cached_position, limit)), "read_display_cache_delta") : [];
        const terminals = !missing && !structural
            ? bigintStatement(db.prepare(`SELECT terminal_id, command_id, revision FROM display_terminal_changes
                WHERE revision > ? ORDER BY revision ASC LIMIT ?`)).all(v.cached_terminal_revision, limit)
            : [];
        db.exec("COMMIT");
        return { mode: missing ? "missing" : structural ? "rebuild" : "delta",
            source_revision: displayInteger(v.source_revision, "source_revision").toString(),
            cached_revision: v.cached_revision === null ? null : displayInteger(v.cached_revision, "cached_revision").toString(),
            cached_position: displayInteger(v.cached_position, "cached_position").toString(),
            latest_position: displayInteger(source?.latest, "latest_position").toString(),
            mutation_epoch: displayInteger(v.mutation_epoch, "mutation_epoch").toString(),
            cached_mutation_epoch: v.cached_mutation_epoch === null ? null
                : displayInteger(v.cached_mutation_epoch, "cached_mutation_epoch").toString(),
            terminal_revision: displayInteger(v.terminal_revision, "terminal_revision").toString(),
            cached_terminal_revision: displayInteger(v.cached_terminal_revision, "cached_terminal_revision").toString(),
            events, terminals: terminals.map(t => ({ terminal_id: displayString(t.terminal_id, "terminal_id"),
                command_id: displaySafeNumber(t.command_id, "terminal command_id"),
                revision: displayInteger(t.revision, "terminal change revision").toString() })) };
    } catch (cause) { db.exec("ROLLBACK"); throw cause }
    finally { db.close(); }
}

function toolCacheRecord(row: Record<string, unknown>) {
    if (typeof row.row_id !== "string" || typeof row.run_id !== "string"
        || typeof row.turn_id !== "string" || typeof row.call_id !== "string"
        || typeof row.name !== "string" || typeof row.arguments_json !== "string")
        throw new TypeError("Invalid cached tool metadata");
    return { id: row.row_id, run_id: row.run_id, turn_id: row.turn_id, call_id: row.call_id,
        snapshot_position: displayInteger(row.snapshot_position, "snapshot_position").toString(), name: row.name,
        arguments: jsonValue(row.arguments_json),
        ...(row.result_json === null ? {} : { result: jsonValue(displayString(row.result_json, "tool result_json")) }),
        ...(row.terminal_id === null ? {} : { terminal_id: displayString(row.terminal_id, "terminal_id"),
            command_id: (() => {
                const command = displayInteger(row.command_id, "terminal command_id");
                const number = Number(command);
                if (!Number.isSafeInteger(number) || number <= 0) throw new RangeError("Invalid terminal command ID");
                return number;
            })() }) };
}

export async function readDisplayCacheTool(directory: string, file: string, input: {
    run_id?: string; turn_id?: string; call_id?: string; terminal_id?: string; command_id?: number;
}) {
    const db = await openDatabase(directory, file, true);
    try {
        let tool = input.run_id && input.call_id
            ? (input.turn_id ? bigintStatement(db.prepare(`SELECT * FROM display_cache_tools
                WHERE run_id = ? AND turn_id = ? AND call_id = ? ORDER BY snapshot_position DESC LIMIT 1`)).get(input.run_id, input.turn_id, input.call_id)
                : bigintStatement(db.prepare(`SELECT * FROM display_cache_tools
                WHERE run_id = ? AND call_id = ? ORDER BY snapshot_position DESC LIMIT 1`)).get(input.run_id, input.call_id))
            : input.terminal_id && input.command_id !== undefined
                ? bigintStatement(db.prepare(`SELECT * FROM display_cache_tools
                    WHERE terminal_id = ? AND command_id = ? ORDER BY snapshot_position DESC LIMIT 1`)).get(input.terminal_id, input.command_id)
                : undefined;
        if (!tool && input.terminal_id && input.command_id !== undefined)
            tool = bigintStatement(db.prepare(`SELECT t.* FROM display_cache_tools t
                JOIN display_cache_terminal_commands c ON c.row_id = t.row_id
                WHERE c.terminal_id = ? AND c.command_id = ?
                LIMIT 1`)).get(input.terminal_id, input.command_id);
        if (!tool) return null;
        if (typeof tool.row_id !== "string") throw new TypeError("Invalid tool row ID");
        const row = db.prepare("SELECT row_json FROM display_cache_rows WHERE row_id = ?").get(tool.row_id);
        if (row && typeof row.row_json !== "string") throw new TypeError("Malformed cached tool row");
        return { ...toolCacheRecord(tool), row: row && typeof row.row_json === "string" ? jsonValue(row.row_json) : null };
    } finally { db.close(); }
}

export async function readDisplayCacheRow(directory: string, file: string, rowId: string) {
    if (!rowId) throw new TypeError("Missing display row identity");
    const db = await openDatabase(directory, file, true);
    try {
        const row = db.prepare("SELECT row_json FROM display_cache_rows WHERE row_id = ?").get(rowId);
        if (!row) return null;
        if (typeof row.row_json !== "string") throw new TypeError("Malformed display row");
        return jsonValue(row.row_json);
    } finally { db.close(); }
}

/** Atomic row-upserts + tool correlations + projection progress. A crashed or
 * losing writer can resume at precisely the previous durable checkpoint.
 */
export async function applyDisplayCacheDelta(directory: string, file: string, input: {
    expected_position: string; through_position: string; mutation_epoch: string;
    expected_terminal_revision: string; through_terminal_revision: string;
    event_count: number; terminal_count: number;
    rows: { id: string; row: unknown }[]; tools: DisplayToolCacheEntry[];
}) {
    const db = await openDatabase(directory, file);
    try {
        return transaction(db, () => {
            const v = bigintStatement(db.prepare("SELECT * FROM display_cache_version WHERE id = 1")).get();
            if (!v || v.cached_mutation_epoch === null || v.cached_position !== BigInt(input.expected_position)
                || v.cached_terminal_revision !== BigInt(input.expected_terminal_revision)
                || v.cached_mutation_epoch !== BigInt(input.mutation_epoch) || v.mutation_epoch !== BigInt(input.mutation_epoch))
                throw { source: "database", operation: "apply_display_cache_delta", type: "state_error",
                    message: "Display cache checkpoint or mutation epoch changed", data: [], causes: [] };
            const through = BigInt(input.through_position), terminalThrough = BigInt(input.through_terminal_revision);
            if (typeof v.terminal_revision !== "bigint" || through < v.cached_position || terminalThrough < v.cached_terminal_revision
                || through > maxPosition(db) || terminalThrough > v.terminal_revision)
                throw new RangeError("Display cache checkpoint moved outside source history");
            // No checkpoint can skip even a non-rendered event. The tool
            // supplies its exact consumed count; the DB verifies continuity.
            if (!Number.isSafeInteger(input.event_count) || input.event_count < 0
                || through !== v.cached_position + BigInt(input.event_count))
                throw { source: "database", operation: "apply_display_cache_delta", type: "protocol_error",
                    message: "Display event checkpoint would skip a source event", data: [], causes: [] };
            const changed = bigintStatement(db.prepare(`SELECT COUNT(*) AS amount FROM display_terminal_changes
                WHERE revision > ? AND revision <= ?`)).get(v.cached_terminal_revision, terminalThrough);
            if (!Number.isSafeInteger(input.terminal_count) || input.terminal_count < 0
                || changed?.amount !== BigInt(input.terminal_count))
                throw { source: "database", operation: "apply_display_cache_delta", type: "protocol_error",
                    message: "Display terminal checkpoint would skip a command", data: [], causes: [] };
            const upsert = db.prepare(`INSERT INTO display_cache_rows (ordinal, row_id, row_json)
                VALUES ((SELECT COALESCE(MAX(ordinal), 0) + 1 FROM display_cache_rows), ?, ?)
                ON CONFLICT(row_id) DO UPDATE SET row_json = excluded.row_json`);
            for (const row of input.rows) {
                if (!row.id || row.row === undefined) throw new TypeError("Invalid display row update");
                upsert.run(row.id, jsonText(row.row));
            }
            const upsertTool = db.prepare(`INSERT INTO display_cache_tools
                (row_id, run_id, turn_id, call_id, snapshot_position, name, arguments_json, result_json, terminal_id, command_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(row_id) DO UPDATE SET result_json = excluded.result_json,
                  terminal_id = excluded.terminal_id, command_id = excluded.command_id`);
            const deleteCommands = db.prepare("DELETE FROM display_cache_terminal_commands WHERE row_id = ?");
            const insertCommand = db.prepare(`INSERT INTO display_cache_terminal_commands
                (terminal_id, command_id, row_id) VALUES (?, ?, ?)`);
            for (const tool of input.tools) {
                const commands = terminalBatchIndex(tool);
                upsertTool.run(tool.id, tool.run_id, tool.turn_id, tool.call_id,
                    asRowPosition(BigInt(tool.snapshot_position)), tool.name, jsonText(tool.arguments),
                    tool.result === undefined ? null : jsonText(tool.result), tool.terminal_id ?? null, tool.command_id ?? null);
                deleteCommands.run(tool.id);
                for (const command of commands) insertCommand.run(command.terminalId, command.commandId, tool.id);
            }
            if (typeof v.terminal_revision !== "bigint") throw new TypeError("Invalid terminal revision");
            const isComplete = through === maxPosition(db) && terminalThrough === v.terminal_revision;
            db.prepare(`UPDATE display_cache_version SET cached_position = ?, cached_terminal_revision = ?,
                cached_revision = ? WHERE id = 1`).run(through, terminalThrough, isComplete ? v.source_revision : v.cached_revision);
            return { completed: isComplete, position: through.toString(), terminal_revision: terminalThrough.toString() };
        });
    } finally { db.close(); }
}

export async function readDisplayCachePage(directory: string, file: string, limit: number,
    direction: "latest" | "older" | "newer", anchor?: string) {
    if (!Number.isSafeInteger(limit) || limit < 1 || !["latest", "older", "newer"].includes(direction)
        || (direction !== "latest" && (!anchor || typeof anchor !== "string")))
        throw new TypeError("Invalid display page request");
    const database = await openDatabase(directory, file, true);
    database.exec("BEGIN");
    try {
        // A new event can commit between Host sync and this read. The already
        // materialized prefix remains correct unless a historical edit moved
        // positions. Return its explicit freshness flag; live producer rows
        // cover the concurrent tail without forcing a synchronous rescan.
        const checkpoint = bigintStatement(database.prepare(`SELECT source_revision, cached_revision,
            cached_mutation_epoch, mutation_epoch, cached_terminal_revision, terminal_revision
            FROM display_cache_version WHERE id = 1`)).get();
        if (!checkpoint || checkpoint.cached_mutation_epoch === null
            || checkpoint.cached_mutation_epoch !== checkpoint.mutation_epoch)
            throw { source: "database", operation: "read_display_cache_page", type: "state_error",
                message: "Display cache has an unapplied historical mutation", data: [], causes: [] };
        let rows: Array<Record<string, unknown>>;
        if (direction === "latest") {
            rows = bigintStatement(database.prepare("SELECT ordinal, row_id, row_json FROM display_cache_rows ORDER BY ordinal DESC LIMIT ?")).all(limit).reverse();
        } else {
            const cursor = bigintStatement(database.prepare("SELECT ordinal FROM display_cache_rows WHERE row_id = ?")).get(anchor);
            if (!cursor) throw { source: "database", operation: "read_display_cache_page", type: "state_error",
                message: "Page anchor was deleted or is not materialized", data: [{ anchor }], causes: [] };
            rows = direction === "older"
                ? bigintStatement(database.prepare("SELECT ordinal, row_id, row_json FROM display_cache_rows WHERE ordinal < ? ORDER BY ordinal DESC LIMIT ?")).all(cursor.ordinal, limit).reverse()
                : bigintStatement(database.prepare("SELECT ordinal, row_id, row_json FROM display_cache_rows WHERE ordinal > ? ORDER BY ordinal ASC LIMIT ?")).all(cursor.ordinal, limit);
        }
        const projected = rows.map(row => ({ id: displayString(row.row_id, "display row_id"),
            ordinal: String(row.ordinal),
            row: jsonValue(displayString(row.row_json, "display row_json")) }));
        if (direction !== "newer") projected.reverse();
        const page = boundedDisplayPage(projected, "read_display_cache_page");
        if (direction !== "newer") page.reverse();
        const selected = new Set(page.map(item => item.id));
        rows = rows.filter(row => selected.has(displayString(row.row_id, "display row_id")));
        const low = rows[0]?.ordinal, high = rows.at(-1)?.ordinal;
        const older = low !== undefined && database.prepare("SELECT 1 AS yes FROM display_cache_rows WHERE ordinal < ? LIMIT 1").get(low) !== undefined;
        const newer = high !== undefined && database.prepare("SELECT 1 AS yes FROM display_cache_rows WHERE ordinal > ? LIMIT 1").get(high) !== undefined;
        const result = { rows: page,
            has_older: older, has_newer: newer,
            caught_up: checkpoint.source_revision === checkpoint.cached_revision
                && checkpoint.terminal_revision === checkpoint.cached_terminal_revision };
        database.exec("COMMIT");
        return result;
    } catch (cause) { database.exec("ROLLBACK"); throw cause }
    finally { database.close(); }
}

function rowsToEvents(rows: Array<Record<string, unknown>>): RuntimeEvent[] {
    return rows.map(row => {
        const references = jsonValue(displayString(row.references_json, "event references_json"));
        if (!Array.isArray(references)) throw new TypeError("SQLite event references must be an array");
        const entries: unknown[] = references;
        const verified = entries.map(ref => {
            if (!isRecord(ref) || typeof ref.type !== "string" || typeof ref.value !== "string")
                throw new TypeError("SQLite event contains an invalid reference");
            return { type: ref.type, value: ref.value };
        });
        return {
        row_position: displayEventInteger(row.row_position, "event row_position"),
        kind: displayString(row.kind, "event kind"),
        sequence: displayEventInteger(row.sequence, "event sequence"),
        timestamp_ms: displayEventInteger(row.timestamp_ms, "event timestamp_ms"),
        source: displayString(row.source, "event source"),
        level: displaySafeNumber(row.level, "event level"),
        type: displayString(row.type, "event type"),
        references: verified,
        data: jsonValue(displayString(row.data_json, "event data_json")),
        ...(row.error_json == null ? {} : { error: jsonValue(displayString(row.error_json, "event error_json")) }),
        ...(row.command_id === null ? {} : { command_id: displayEventInteger(row.command_id, "event command_id") }),
        ...(row.state === null ? {} : { state: displayString(row.state, "event state") }),
        ...(row.result_json === null ? {} : { result: jsonValue(displayString(row.result_json, "event result_json")) }),
        ...(row.protocol_version === null ? {} : { protocol_version: displaySafeNumber(row.protocol_version, "event protocol_version") }),
        ...(row.exit_code === null ? {} : { exit_code: displaySafeNumber(row.exit_code, "event exit_code") }),
        };
    });
}

function eventRows(database: Database, minimumPosition?: bigint): Array<Record<string, unknown>> {
    const sql = minimumPosition === undefined
        ? `SELECT row_position, kind, sequence, timestamp_ms, source, level, type,
                  references_json, data_json, error_json, command_id, state, result_json,
                  protocol_version, exit_code
           FROM events ORDER BY row_position`
        : `SELECT row_position, kind, sequence, timestamp_ms, source, level, type,
                  references_json, data_json, error_json, command_id, state, result_json,
                  protocol_version, exit_code
           FROM events WHERE row_position >= ? ORDER BY row_position`;
    const statement = database.prepare(sql);
    return minimumPosition === undefined
        ? statement.all()
        : statement.all(minimumPosition);
}
