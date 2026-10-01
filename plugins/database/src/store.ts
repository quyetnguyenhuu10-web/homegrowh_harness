import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RuntimeEvent, UInt64 } from "./types.js";

const SQLITE_INT64_MAX = 9223372036854775807n;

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

function openDatabase(directory: string, file: string): DatabaseSync {
    const filePath = databasePath(directory, file);
    mkdirSync(path.dirname(filePath), { recursive: true });
    const database = new DatabaseSync(filePath);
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

function insertEvent(database: DatabaseSync, rowPosition: bigint, event: RuntimeEvent): void {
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

function maxPosition(database: DatabaseSync): bigint {
    const statement = database.prepare("SELECT COALESCE(MAX(row_position), 0) AS value FROM events");
    statement.setReadBigInts(true);
    const row = statement.get() as { value: bigint };
    return row.value;
}

function requireRow(database: DatabaseSync, rowPosition: bigint): void {
    const statement = database.prepare("SELECT 1 AS present FROM events WHERE row_position = ?");
    if (statement.get(rowPosition) === undefined) {
        throw new RangeError(`row_position ${rowPosition} does not exist`);
    }
}

function transaction<T>(database: DatabaseSync, body: () => T): T {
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

export function appendEvent(directory: string, file: string, event: RuntimeEvent): bigint {
    const database = openDatabase(directory, file);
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

export function deleteEvent(directory: string, file: string, rowPositionValue: UInt64): bigint {
    const rowPosition = asRowPosition(rowPositionValue);
    const database = openDatabase(directory, file);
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

export function insertEventAfter(
    directory: string,
    file: string,
    rowPositionValue: UInt64,
    event: RuntimeEvent,
): bigint {
    const rowPosition = asRowPosition(rowPositionValue);
    const database = openDatabase(directory, file);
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
