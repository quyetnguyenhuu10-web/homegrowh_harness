import { mkdirSync } from "node:fs";
import path from "node:path";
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
            command_id TEXT,
            state TEXT,
            result_json TEXT,
            protocol_version INTEGER,
            exit_code INTEGER
        )
    `);
    return database;
}

function insertEvent(database: Database, rowPosition: bigint, event: RuntimeEvent): void {
    database.prepare(`
        INSERT INTO events (
            row_position, kind, sequence, timestamp_ms, source, level, type,
            references_json, data_json, command_id, state, result_json,
            protocol_version, exit_code
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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

export async function appendEvent(directory: string, file: string, event: RuntimeEvent): Promise<bigint> {
    const database = await openDatabase(directory, file);
    try {
        return transaction(database, () => {
            const rowPosition = maxPosition(database) + 1n;
            if (rowPosition > SQLITE_INT64_MAX) {
                throw new RangeError("row_position exceeded SQLite INTEGER range");
            }
            insertEvent(database, rowPosition, event);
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
): Promise<bigint[]> {
    if (events.length === 0) return [];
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
                insertEvent(database, rowPosition, event);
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
): Promise<bigint> {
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
            insertEvent(database, inserted, event);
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

export async function readEventPage(
    directory: string,
    file: string,
    beforeRowPosition: UInt64 | undefined,
    limit: number,
): Promise<{ events: RuntimeEvent[]; has_older: boolean }> {
    if (!Number.isInteger(limit) || limit <= 0) {
        throw new RangeError("limit must be a positive integer");
    }
    const database = await openDatabase(directory, file);
    try {
        const before = beforeRowPosition === undefined ? undefined : asRowPosition(beforeRowPosition);
        const sql = before === undefined
            ? `SELECT row_position, kind, sequence, timestamp_ms, source, level, type,
                      references_json, data_json, command_id, state, result_json,
                      protocol_version, exit_code
               FROM events
               ORDER BY row_position DESC
               LIMIT ?`
            : `SELECT row_position, kind, sequence, timestamp_ms, source, level, type,
                      references_json, data_json, command_id, state, result_json,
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
        return { events: rowsToEvents(page), has_older: hasOlder };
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
                  references_json, data_json, command_id, state, result_json,
                  protocol_version, exit_code
           FROM events ORDER BY row_position`
        : `SELECT row_position, kind, sequence, timestamp_ms, source, level, type,
                  references_json, data_json, command_id, state, result_json,
                  protocol_version, exit_code
           FROM events WHERE row_position >= ? ORDER BY row_position`;
    const statement = database.prepare(sql);
    return minimumPosition === undefined
        ? statement.all() as Array<Record<string, unknown>>
        : statement.all(minimumPosition) as Array<Record<string, unknown>>;
}
