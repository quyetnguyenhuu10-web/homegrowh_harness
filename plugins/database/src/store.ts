import { requireDurableEvent } from "./persistence.js";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { messageBodyFromEvents, sessionCurrentFromData, userMessageFromData } from "./message_body.js";
import { loadDatabaseProjection, projectEvent, type ProtocolRules, type LogicalEvent } from "./protocol_projection.js";
import { decodeCanonicalForEndpoint } from "./vendor_history.js";
import { canonicalizeEvent, isCanonicalEvent, type CanonicalEvent } from "./canonical_event.js";
import { historyFromNormalizedEvents } from "./normalized_history.js";
import type { RuntimeEvent, UInt64 } from "./types.js";

const SQLITE_INT64_MAX = 9223372036854775807n;

type Statement = {
    run: (...values: unknown[]) => unknown;
    get: (...values: unknown[]) => Record<string, unknown> | undefined;
    all: (...values: unknown[]) => Array<Record<string, unknown>>;
    setReadBigInts?: (enabled: boolean) => void;
    safeIntegers?: (enabled: boolean) => unknown;
};

type Database = {
    exec: (sql: string) => unknown;
    prepare: (sql: string) => Statement;
    close: () => void;
};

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
    return JSON.stringify(value, (_key, current) =>
        typeof current === "bigint"
            ? { $hh_type: "bigint", value: current.toString() }
            : current);
}

function jsonValue(value: string): unknown {
    return JSON.parse(value, (_key, current) => {
        if (
            typeof current === "object"
            && current !== null
            && (current as { $hh_type?: unknown }).$hh_type === "bigint"
            && typeof (current as { value?: unknown }).value === "string"
        ) {
            return BigInt((current as { value: string }).value);
        }
        return current;
    });
}

function bigintStatement(statement: Statement): Statement {
    if (statement.setReadBigInts !== undefined) statement.setReadBigInts(true);
    else if (statement.safeIntegers !== undefined) statement.safeIntegers(true);
    return statement;
}

async function openDatabase(directory: string, file: string): Promise<Database> {
    const filePath = databasePath(directory, file);
    mkdirSync(path.dirname(filePath), { recursive: true });
    const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
    const moduleName = isBun ? "bun:sqlite" : "node:sqlite";
    const sqlite = await import(moduleName) as Record<string, unknown>;
    const Constructor = (isBun ? sqlite.Database : sqlite.DatabaseSync) as new (path: string) => Database;
    if (typeof Constructor !== "function") {
        throw new Error(`${moduleName} does not expose a compatible SQLite database constructor`);
    }
    const database = new Constructor(filePath);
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
    return database;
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
    const row = statement.get() as { value: bigint };
    return row.value;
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
        const source = matchLiteral(protocol, action, ["source"]);
        const type = matchLiteral(protocol, action, ["type"]);
        const condition = protocol.events[action].match.find(rule =>
            rule.path.length > 1 && rule.path[0] === "data");
        const clause = condition
            ? "(a.source = ? AND a.type = ? AND json_extract(a.data_json, ?) = ?)"
            : "(a.source = ? AND a.type = ?)";
        return {
            clause,
            params: condition ? [source, type, dataPath(condition.path), condition.equals] : [source, type],
        };
    });
    // Native completed items can answer a user even when no extra Session
    // content_snapshot was generated. Query only our common normalized action.
    const nativeAnswered =
        "(a.source = ? AND a.type = ? AND json_extract(a.normalized_json, '$.action') IN (?, ?, ?))";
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
                AND (${[...phases.map(phase => phase.clause), nativeAnswered].join(" OR ")})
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
    );
    if (row === undefined) return undefined;
    if (typeof row.data_json !== "string"
        || (typeof row.row_position !== "bigint"
            && typeof row.row_position !== "number"
            && typeof row.row_position !== "string")) {
        throw new Error("SQLite session current row has invalid types");
    }
    return { row_position: BigInt(row.row_position), data_json: row.data_json };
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
    return statement.all(beforePosition) as Array<Record<string, unknown>>;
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
        return messageBodyFromEvents(rowsToEvents(eventRowsBefore(database, current.row_position)), rules);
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
    rows: Array<Record<string, unknown>>, rules: ProtocolRules,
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
    return historyFromNormalizedEvents(events, fragments, rules);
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
                update.run(serialized, BigInt(String(rows[index].row_position)));
                rows[index].normalized_json = serialized;
            }
            const current = sessionCurrentRow(database, rules);
            const historyRows = current === undefined ? rows
                : rows.filter(row => BigInt(String(row.row_position)) < current.row_position);
            const projection = historyFromPairedRows(historyRows, rules);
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
            : rows.filter(row => BigInt(String(row.row_position)) < current.row_position);
        return historyFromPairedRows(replay, rules);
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
            return { events: rowsToEvents(rows.slice(0, limit)), has_older: true, has_newer: rows.length > limit };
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
        const rows = (before === undefined
            ? statement.all(limit + 1)
            : statement.all(before, limit + 1)) as Array<Record<string, unknown>>;
        const hasOlder = rows.length > limit;
        const page = rows.slice(0, limit).reverse();
        return { events: rowsToEvents(page), has_older: hasOlder, has_newer: before !== undefined };
    } finally {
        database.close();
    }
}

function rowsToEvents(rows: Array<Record<string, unknown>>): RuntimeEvent[] {
    return rows.map((row) => ({
        row_position: BigInt(String(row.row_position)),
        kind: String(row.kind) as RuntimeEvent["kind"],
        sequence: BigInt(String(row.sequence)),
        timestamp_ms: BigInt(String(row.timestamp_ms)),
        source: String(row.source),
        level: Number(row.level),
        type: String(row.type),
        references: jsonValue(String(row.references_json)) as RuntimeEvent["references"],
        data: jsonValue(String(row.data_json)),
        ...(row.error_json == null ? {} : { error: jsonValue(String(row.error_json)) }),
        ...(row.command_id === null ? {} : { command_id: BigInt(String(row.command_id)) }),
        ...(row.state === null ? {} : { state: String(row.state) }),
        ...(row.result_json === null ? {} : { result: jsonValue(String(row.result_json)) }),
        ...(row.protocol_version === null ? {} : { protocol_version: Number(row.protocol_version) }),
        ...(row.exit_code === null ? {} : { exit_code: Number(row.exit_code) }),
    }));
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
        ? statement.all() as Array<Record<string, unknown>>
        : statement.all(minimumPosition) as Array<Record<string, unknown>>;
}
