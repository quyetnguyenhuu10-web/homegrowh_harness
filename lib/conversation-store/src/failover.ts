import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/** The Store Public owner composes the one canonical six-field normalizer.
 * A failover leaf must never import a peer error-implementation leaf, or
 * establish a second independent error-policy authority. */
type StoreErrorNormalization = (cause: unknown, context: {
    source: string; operation: string;
}) => unknown;

type Metadata = Record<string, unknown>;

function isMetadata(value: unknown): value is Metadata {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

const serial = new Map<string, Promise<void>>();
const writes = new Set([
    "append", "delete", "insert_after", "append_batch", "materialize_normalized_history",
    "save_terminal_result", "append_delivery", "append_terminal_delta",
    "commit_session_delivery", "append_session_delivery_prefix",
    "replace_display_cache", "apply_display_cache_delta",
    "seal_send", "set_send_feedback", "materialize_legacy_send_history",
]);

/** A DB name is one filename, never a path or an SQLite journal sidecar. */
export function safeDatabaseFile(value: unknown): value is string {
    return typeof value === "string" && value.length > 0 && value.length <= 255
        && value !== "." && value !== ".." && !/^(?:repo\.json|database_owner\.json)$/i.test(value)
        && !/[\\/<>:"|?*]/.test(value) && !value.split("").some(char => char.charCodeAt(0) < 32)
        && !/[. ]$/.test(value)
        && !/(?:-wal|-shm|-journal)$/i.test(value)
        && !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(value);
}

const POINTER_FILE = "database_owner.json";

function metadata(directory: string): Metadata | null {
    const file = path.join(directory, "repo.json");
    if (!existsSync(file)) return null;
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isMetadata(value))
        throw new TypeError("Conversation repo.json must contain an object");
    return value;
}

export function resolveDatabaseFile(directory: string, file: string): string {
    if (!safeDatabaseFile(file)) throw new TypeError("Unsafe conversation database filename");
    const pointerPath = path.join(directory, POINTER_FILE);
    try {
        const pointer: unknown = JSON.parse(readFileSync(pointerPath, "utf8"));
        if (typeof pointer !== "object" || pointer === null || Array.isArray(pointer)
            || !("database_file" in pointer) || !safeDatabaseFile(pointer.database_file))
            throw new TypeError("Invalid database_owner.json database_file");
        return pointer.database_file;
    } catch (cause) {
        if (typeof cause !== "object" || cause === null || !("code" in cause) || cause.code !== "ENOENT")
            throw cause;
    }
    const owner = metadata(directory);
    if (owner?.database_file === undefined) return file;
    if (!safeDatabaseFile(owner.database_file)) throw new TypeError("Unsafe repo.json database_file");
    return owner.database_file;
}

function isRecoverableWrite(error: unknown): boolean {
    if (typeof error !== "object" || error === null) return false;
    const details = error as { code?: unknown; errcode?: unknown; message?: unknown };
    if (typeof details.code === "string" && /^(?:SQLITE_IOERR_(?:WRITE|FSYNC|TRUNCATE|DIR_FSYNC)|SQLITE_FULL|SQLITE_READONLY(?:_DBMOVED|_DIRECTORY)?)$/.test(details.code))
        return true;
    // Node's sqlite binding reports `ERR_SQLITE_ERROR` with an SQLite numeric
    // errcode and a descriptive message; match the extended write codes first.
    const extended = typeof details.errcode === "number" ? details.errcode : -1;
    if ([778, 1034, 1546, 1290, 1032, 1544, 13].includes(extended)) return true;
    return details.code === "ERR_SQLITE_ERROR" && typeof details.message === "string"
        && /(?:attempt to write a readonly database|database or disk is full|disk I\/O error)/i.test(details.message);
}

/** Snapshot with the SQLite engine, not a byte-copy of a live DB/WAL pair.
 * VACUUM INTO sees the same committed snapshot as SQLite's online backup and
 * incorporates uncheckpointed WAL pages. It leaves the previous DB available.
 */
async function snapshotSqlite(source: string, target: string): Promise<void> {
    const mod: unknown = await import("node:sqlite");
    if (typeof mod !== "object" || mod === null) throw new TypeError("SQLite driver unavailable");
    const constructor = "DatabaseSync" in mod ? mod.DatabaseSync : undefined;
    if (typeof constructor !== "function") throw new TypeError("SQLite driver unavailable");
    const connection: unknown = Reflect.construct(constructor, [source, { readOnly: true }]);
    if (typeof connection !== "object" || connection === null || !("prepare" in connection)
        || typeof connection.prepare !== "function" || !("close" in connection)
        || typeof connection.close !== "function") throw new TypeError("Invalid SQLite backup connection");
    try {
        // VACUUM INTO fails when target already exists; random names additionally
        // protect against collisions and preserve every previously active DB.
        const statement: unknown = Reflect.apply(connection.prepare, connection, ["VACUUM INTO ?"]);
        if (typeof statement !== "object" || statement === null || !("run" in statement)
            || typeof statement.run !== "function") throw new TypeError("Invalid SQLite backup statement");
        Reflect.apply(statement.run, statement, [target]);
        if ("finalize" in statement && typeof statement.finalize === "function")
            Reflect.apply(statement.finalize, statement, []);
    } finally { Reflect.apply(connection.close, connection, []); }
}

function publishDatabaseFile(directory: string, previous: string, next: string): void {
    const ownerPath = path.join(directory, POINTER_FILE);
    if (!existsSync(path.join(directory, "repo.json")))
        throw new Error("Cannot publish DB failover without repo.json owner metadata");
    // repo.json is protected by a native exclusive lease throughout an active
    // Session on Windows. Publish to an independent owner pointer so the
    // atomic rename remains possible while the repo.json lease is held.
    const current = resolveDatabaseFile(directory, previous);
    if (!safeDatabaseFile(current) || current !== previous)
        throw new Error("Conversation database owner changed during failover");
    const temp = path.join(directory, `.database-owner-${randomUUID()}.tmp`);
    const fd = openSync(temp, "wx", 0o600);
    try {
        writeFileSync(fd, JSON.stringify({ database_file: next }) + "\n", "utf8");
        fsyncSync(fd);
    } finally { closeSync(fd); }
    // Replace the pointer in a single filesystem rename. An exception leaves
    // the old owner unchanged; a new DB is never selected halfway through.
    renameSync(temp, ownerPath);
}

async function recover<T>(directory: string, active: string, operation: (file: string) => Promise<T>,
    root: unknown, normalize_error: StoreErrorNormalization): Promise<T> {
    const source = path.join(directory, active);
    if (!existsSync(source)) throw root;
    const base = path.parse(active).name.slice(0, 150) || "conversation";
    const candidate = `${base}.failover-${randomUUID()}.db`;
    try {
        await snapshotSqlite(source, path.join(directory, candidate));
        // The failed operation is replayed before publication: a crash after
        // publishing therefore cannot hide an acknowledged but missing event.
        const value = await operation(candidate);
        publishDatabaseFile(directory, active, candidate);
        return value;
    } catch (cause) {
        throw { source: "database", operation: "failover", type: "system_error",
            message: "Could not complete SQLite database failover",
            data: [{ directory, active_file: active, candidate_file: candidate }],
            causes: [normalize_error(root, { source: "database", operation: "write" }),
                normalize_error(cause, { source: "database", operation: "failover" })] };
    }
}

/** Serialize all operations for one conversation across Store instances.
 * Incoming calls retain their promises while migration/replay is in progress.
 * Reads also follow the same queue, so they cannot observe a stale owner.
 */
export function runStoreOperation<T>(directory: string, file: string, name: string,
    operation: (actualFile: string) => Promise<T>,
    normalize_error: StoreErrorNormalization): Promise<T> {
    const key = path.resolve(directory);
    const prior = serial.get(key) ?? Promise.resolve();
    const result = prior.then(async () => {
        const active = resolveDatabaseFile(directory, file);
        try { return await operation(active); }
        catch (cause) {
            if (!writes.has(name) || !isRecoverableWrite(cause)) throw cause;
            return recover(directory, active, operation, cause, normalize_error);
        }
    });
    const tail = result.then(() => undefined, () => undefined);
    serial.set(key, tail);
    void tail.then(() => { if (serial.get(key) === tail) serial.delete(key); return undefined; });
    return result;
}
