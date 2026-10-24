import { isStreamingDelta, requireDurableEvent } from "./persistence.js";
import { mkdirSync } from "node:fs";
import { serialize } from "node:v8";
import path from "node:path";
import { sessionCurrentFromData, userMessageFromData } from "./message_body.js";
import { loadDatabaseProjection, projectEvent, type ProtocolRules, type LogicalEvent } from "./protocol_projection.js";
import { decodeCanonicalForEndpoint } from "./vendor_history.js";
import { canonicalizeEvent, isCanonicalEvent, type CanonicalEvent } from "./canonical_event.js";
import { historyFromNormalizedEvents } from "./normalized_history.js";
import { reconcileStaleToolResults } from "./stale_tool_results.js";
import type { RuntimeEvent, UInt64 } from "./types.js";
import { normalize_error } from "./error.js";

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
    safeIntegers?: (enabled: boolean) => unknown;
    finalize?: () => void;
};

type Database = {
    exec: (sql: string) => unknown;
    prepare: (sql: string) => Statement;
    close: (finalizeStatements?: boolean) => void;
};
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
    else if (statement.safeIntegers !== undefined) statement.safeIntegers(true);
    return statement;
}

async function openDatabase(directory: string, file: string): Promise<Database> {
    const filePath = databasePath(directory, file);
    mkdirSync(path.dirname(filePath), { recursive: true });
    const isBun = "Bun" in globalThis;
    const moduleName = isBun ? "bun:sqlite" : "node:sqlite";
    const imported: unknown = await import(moduleName);
    if (typeof imported !== "object" || imported === null)
        throw new TypeError(`${moduleName} does not expose a SQLite module`);
    const Constructor = isBun ? "Database" in imported ? imported.Database : undefined
        : "DatabaseSync" in imported ? imported.DatabaseSync : undefined;
    if (typeof Constructor !== "function") {
        throw new Error(`${moduleName} does not expose a compatible SQLite database constructor`);
    }
    const instance: unknown = Reflect.construct(Constructor, [filePath]);
    if (typeof instance !== "object" || instance === null
        || !("exec" in instance) || typeof instance.exec !== "function"
        || !("prepare" in instance) || typeof instance.prepare !== "function"
        || !("close" in instance) || typeof instance.close !== "function")
        throw new TypeError(`${moduleName} returned an invalid SQLite database`);
    const rawExec = instance.exec, rawPrepare = instance.prepare, rawClose = instance.close;
    // Bind the driver's implementation to its own instance; no assumed
    // compatibility between node:sqlite and Bun prototypes.
    const exec = (sql: string) => Reflect.apply(rawExec, instance, [sql]);
    const prepare = (sql: string): Statement => {
        const value: unknown = Reflect.apply(rawPrepare, instance, [sql]);
        if (typeof value !== "object" || value === null
            || !("run" in value) || typeof value.run !== "function"
            || !("get" in value) || typeof value.get !== "function"
            || !("all" in value) || typeof value.all !== "function")
            throw new TypeError(`${moduleName} returned an invalid SQLite statement`);
        const rawRun = value.run, rawGet = value.get, rawAll = value.all;
        const rawBigInts = "setReadBigInts" in value ? value.setReadBigInts : undefined;
        const rawSafe = "safeIntegers" in value ? value.safeIntegers : undefined;
        const rawFinalize = "finalize" in value ? value.finalize : undefined;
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
            safeIntegers: typeof rawSafe === "function"
                ? flag => Reflect.apply(rawSafe, value, [flag]) : undefined,
            finalize: typeof rawFinalize === "function"
                ? () => { Reflect.apply(rawFinalize, value, []); } : undefined,
        };
    };
    const close = (finalizeStatements?: boolean) => Reflect.apply(rawClose, instance,
        finalizeStatements === undefined ? [] : [finalizeStatements]);
    const database: Database = { exec, prepare, close };
    // Bun's default close(false) leaves prepare() statements holding the file
    // handle until GC. This operation owns all of its statements and must release
    // them before returning, just like node:sqlite's synchronous close.
    if (isBun) {
        const statements: Statement[] = [];
        database.prepare = sql => {
            const statement = prepare(sql);
            statements.push(statement);
            return statement;
        };
        database.close = () => {
            const failures: unknown[] = [];
            for (const statement of statements) {
                try { statement.finalize?.(); } catch (cause) { failures.push(cause); }
            }
            statements.length = 0;
            try { close(true); } catch (cause) { failures.push(cause); }
            if (failures.length) throw {
                source: "database", operation: "close", type: "system_error",
                message: "Could not release SQLite resources", data: [],
                causes: failures.map(cause => normalize_error(cause, { source: "database", operation: "close" })),
            };
        };
    }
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
                AND (${[...phases.map(phase => phase.clause), nativeAnswered, completedResponseAnswered].join(" OR ")})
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
        return { messages: reconcileStaleToolResults(body.messages) };
    } finally {
        database.close();
    }
}

/** Read raw events alongside their independently persisted semantic fragments.
 * Never replace data_json with an encoded vendor history or checkpoint. */
function pairedEventRows(database: Database): Array<Record<string, unknown>> {
    return database.prepare("SELECT * FROM events ORDER BY row_position").all();
}

function historyFromPairedRows(
    rows: Array<Record<string, unknown>>, rules: ProtocolRules, previousSendOnly = false,
): { messages: Array<Record<string, unknown>> } {
    const events = rowsToEvents(rows);
    const fragments: Array<CanonicalEvent | null> = rows.map(row => {
        if (row.normalized_json === null || row.normalized_json === undefined) return null;
        if (typeof row.normalized_json !== "string")
            throw new TypeError("normalized_json must be a JSON string");
        const value = jsonValue(row.normalized_json);
        if (!isCanonicalEvent(value)) {
            throw new Error("Legacy or invalid normalized_json; re-materialize from raw events");
        }
        return value;
    });
    const history = historyFromNormalizedEvents(events, fragments, rules);
    return previousSendOnly
        ? { messages: reconcileStaleToolResults(history.messages) }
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
    return decodeCanonicalForEndpoint(messages, endpointUrl, registryPath);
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
    const database = await openDatabase(directory, file);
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

export type DisplayToolCacheEntry = { id: string; run_id: string; turn_id: string; call_id: string; snapshot_position: string;
    name: string; arguments: unknown; result?: unknown; terminal_id?: string; command_id?: number };

/** Pure secondary index for TerminalWrite batch command identities.
 * The source of truth is still the single stored tool result. Each command's
 * original terminalId/commandId selects that row after a Desktop restart.
 */
function terminalBatchIndex(tool: DisplayToolCacheEntry): { terminalId: string; commandId: number }[] {
    if (tool.name !== "TerminalWrite" || !isRecord(tool.result)
        || !isRecord(tool.result.value) || tool.result.value.batch !== true)
        return [];
    const batch = tool.result.value;
    if (!Array.isArray(batch.commands)) throw new TypeError("Invalid TerminalWrite batch command list");
    const identities: { terminalId: string; commandId: number }[] = [];
    const seen = new Set<string>();
    for (const entry of batch.commands) {
        if (!isRecord(entry)) throw new TypeError("Malformed TerminalWrite batch command");
        const commandId = entry.commandId ?? entry.command_id;
        if (commandId === undefined || commandId === null) {
            if (entry.status === "failed") continue; // Failed before commandId allocation.
            throw new TypeError("Batch command missing native commandId");
        }
        const terminalId = entry.terminalId ?? entry.terminal_id ?? batch.terminalId;
        if (typeof terminalId !== "string" || !terminalId.startsWith("term-")
            || typeof commandId !== "number" || !Number.isSafeInteger(commandId) || commandId <= 0)
            throw new TypeError("Invalid TerminalWrite batch native identity");
        const key = `${terminalId}/${commandId}`;
        if (seen.has(key)) throw new TypeError("Duplicated TerminalWrite batch command identity");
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
    const db = await openDatabase(directory, file);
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
    const db = await openDatabase(directory, file);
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
    const db = await openDatabase(directory, file);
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
    const database = await openDatabase(directory, file);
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
