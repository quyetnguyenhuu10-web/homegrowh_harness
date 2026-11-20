import { normalize_error, type HHError } from "./error.js";
import { appendEvent, appendEventsBatch, saveTerminalResult, deleteEvent, getSessionCurrent, insertEventAfter, materializeNormalizedHistory, readAllEvents, readCanonicalEvents, readEventPage, readMessageBody, readNormalizedHistory, readNormalizedHistoryAll, readProtocolHistory, readTerminalStream, readDisplayCacheVersion, replaceDisplayCache, readDisplayCachePage, readDisplayCacheDelta, readDisplayCacheTool, readDisplayCacheRow, applyDisplayCacheDelta, sealSend, readSendState, readSendStates, readSendRawPage, setSendFeedback, readLegacySendCandidates, materializeLegacySendHistory } from "./store_api.database.support_public.js";
import type { DisplayToolCacheEntry } from "./store_api.database.support_public.js";
import { appendDelivery, appendTerminalDelta, appendSessionDeliveryBatch } from "./store_api.database.support_public.js";
import { runStoreOperation } from "./failover.js";
import type { RuntimeEvent } from "./types.js";
import path from "node:path";
import { createHash } from "node:crypto";
import { serialize } from "node:v8";
export { normalizeRuntimeEvent, projectHistoryFromRuntimeEvents, projectHistoryFromCanonicalEvents } from "./store_api.history.support_public.js";

export const STORE_OPERATIONS = {
    append: "append",
    delete: "delete",
    insertAfter: "insert_after",
    getError: "get_error",
    readAll: "read_all",
    readCanonicalEvents: "read_canonical_events",
    readMessageBody: "read_message_body",
    readEventPage: "read_event_page",
    appendBatch: "append_batch",
    getSessionCurrent: "get_session_current",
    materializeNormalized: "materialize_normalized_history",
    readNormalized: "read_normalized_history",
    readNormalizedAll: "read_normalized_history_all",
    readProtocolHistory: "read_protocol_history",
    saveTerminalResult: "save_terminal_result",
    readTerminalStream: "read_terminal_stream",
    appendDelivery: "append_delivery",
    appendTerminalDelta: "append_terminal_delta",
    stageSessionDeliveryChunk: "stage_session_delivery_chunk",
    commitSessionDelivery: "commit_session_delivery",
    appendSessionDeliveryPrefix: "append_session_delivery_prefix",
    readDisplayCacheVersion: "read_display_cache_version",
    replaceDisplayCache: "replace_display_cache",
    readDisplayCachePage: "read_display_cache_page",
    readDisplayCacheDelta: "read_display_cache_delta",
    readDisplayCacheTool: "read_display_cache_tool",
    applyDisplayCacheDelta: "apply_display_cache_delta",
    readDisplayCacheRow: "read_display_cache_row",
    sealSend: "seal_send",
    readSendState: "read_send_state",
    readSendStates: "read_send_states",
    readSendRawPage: "read_send_raw_page",
    setSendFeedback: "set_send_feedback",
    readLegacySendCandidates: "read_legacy_send_candidates",
    materializeLegacySendHistory: "materialize_legacy_send_history",
} as const;

type Result<T> = { value: T; error: null } | { value: null; error: HHError };
export type StoreOperation = typeof STORE_OPERATIONS[keyof typeof STORE_OPERATIONS];
export type ConversationStore = {
    invoke(name: string, input?: Record<string, unknown>): Promise<Result<unknown>>;
};

const Api = STORE_OPERATIONS;

function success<T>(value: T): Result<T> {
    return { value, error: null };
}

function failure(error: HHError): Result<never> {
    return { value: null, error };
}

function makeError(operation: string, type: string, message: string, data: unknown[] = []): HHError {
    return { source: "database", operation, type, message, data, causes: [] };
}

function inputObject(request: { api: string; input: unknown }): Result<Record<string, unknown>> {
    if (!record(request.input)) {
        return failure(makeError("invoke", "validation_error", "API input must be an object",
                [{ operation: request.api, input: request.input }]));
    }
    return success(request.input);
}

function requiredPath(input: Record<string, unknown>, name: string): string {
    const value = input[name];
    if (typeof value !== "string" || value.length === 0) {
        throw new Error(`${name} must be a nonempty string`);
    }
    return value;
}

function optionalRegistry(input: Record<string, unknown>): string | undefined {
    const value = input.protocol_registry_path;
    return value === undefined ? undefined : requiredPath(input, "protocol_registry_path");
}

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function uint64(value: unknown): value is number | bigint {
    return typeof value === "bigint" ? value >= 0n && value <= 18446744073709551615n
        : typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function runtimeEvent(value: unknown): value is RuntimeEvent {
    return record(value) && typeof value.kind === "string" && uint64(value.sequence)
        && uint64(value.timestamp_ms) && typeof value.source === "string"
        && typeof value.type === "string" && Number.isInteger(value.level)
        && Array.isArray(value.references) && value.references.every((r: unknown) =>
            record(r) && typeof r.type === "string" && typeof r.value === "string")
        && (value.command_id === undefined || uint64(value.command_id))
        && (value.state === undefined || typeof value.state === "string");
}
function optionalPayloadTypes(input: Record<string, unknown>): string[] | undefined {
    const value = input.payload_types;
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || !value.every((entry: unknown) => typeof entry === "string"))
        throw makeError("read_display_cache_delta", "validation_error", "payload_types must be an array of strings");
    return value;
}
function numberField(input: Record<string, unknown>, name: string): number {
    const value = input[name];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
        throw makeError("invoke", "validation_error", `${name} must be a positive integer`);
    return value;
}
function countField(input: Record<string, unknown>, name: string): number {
    const value = input[name];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
        throw makeError("invoke", "validation_error", `${name} must be a nonnegative integer`);
    return value;
}
function displayRows(value: unknown): value is { id: string; row: unknown }[] {
    if (!Array.isArray(value)) return false;
    const entries: unknown[] = value;
    return entries.every(entry => record(entry) && typeof entry.id === "string" && entry.id.length > 0
        && record(entry.row));
}
function displayTools(value: unknown): value is DisplayToolCacheEntry[] {
    if (!Array.isArray(value)) return false;
    const entries: unknown[] = value;
    return entries.every(entry => record(entry) && typeof entry.id === "string" && entry.id.length > 0
        && typeof entry.run_id === "string" && entry.run_id.length > 0
        && typeof entry.turn_id === "string" && entry.turn_id.length > 0
        && typeof entry.call_id === "string" && entry.call_id.length > 0
        && typeof entry.snapshot_position === "string" && /^\d+$/.test(entry.snapshot_position)
        && typeof entry.name === "string" && entry.name.length > 0
        && record(entry.arguments)
        && (entry.terminal_id === undefined || typeof entry.terminal_id === "string")
        && (entry.command_id === undefined || typeof entry.command_id === "number"
            && Number.isSafeInteger(entry.command_id) && entry.command_id > 0));
}
function eventField(input: Record<string, unknown>, name: string): RuntimeEvent {
    const value = input[name];
    if (!runtimeEvent(value)) throw makeError("invoke", "validation_error", `Invalid ${name}`);
    return value;
}
function eventArrayField(input: Record<string, unknown>, name: string): RuntimeEvent[] {
    const value = input[name];
    if (!Array.isArray(value)) throw makeError("invoke", "validation_error", `Invalid ${name}`);
    const events: unknown[] = value;
    if (!events.every(runtimeEvent)) throw makeError("invoke", "validation_error", `Invalid ${name}`);
    return events;
}
function uintField(input: Record<string, unknown>, name: string): number | bigint {
    const value = input[name];
    if (!uint64(value)) throw makeError("invoke", "validation_error", `Invalid ${name}`);
    return value;
}
function optionalUintField(input: Record<string, unknown>, name: string): number | bigint | undefined {
    return input[name] === undefined ? undefined : uintField(input, name);
}
function decimalField(input: Record<string, unknown>, key: string): string {
    const value = input[key];
    if (typeof value !== "string" || !/^\d+$/.test(value))
        throw makeError("invoke", "validation_error", `Invalid ${key}`);
    return value;
}

async function invokeApi(request: { api: string; input: unknown }): Promise<Result<unknown>> {
    const parsed = inputObject(request);
    if (parsed.error !== null) return failure(parsed.error);

    switch (request.api) {
        case Api.append: {
            const input = parsed.value;
            return success({
                row_position: await appendEvent(requiredPath(input, "directory"), requiredPath(input, "file"),
                    eventField(input, "event"), optionalRegistry(input)),
            });
        }
        case Api.delete: {
            const input = parsed.value;
            return success({
                row_position: await deleteEvent(requiredPath(input, "directory"), requiredPath(input, "file"),
                    uintField(input, "row_position")),
            });
        }
        case Api.insertAfter: {
            const input = parsed.value;
            return success({
                row_position: await insertEventAfter(
                    requiredPath(input, "directory"), requiredPath(input, "file"),
                    uintField(input, "row_position"), eventField(input, "event"), optionalRegistry(input),
                ),
            });
        }
        case Api.readAll: {
            const input = parsed.value;
            return success(await readAllEvents(requiredPath(input, "directory"), requiredPath(input, "file")));
        }
        case Api.readCanonicalEvents: {
            const input = parsed.value;
            return success(await readCanonicalEvents(requiredPath(input, "directory"), requiredPath(input, "file")));
        }
        case Api.readMessageBody: {
            const input = parsed.value;
            return success(await readMessageBody(
                requiredPath(input, "directory"), requiredPath(input, "file"), optionalRegistry(input),
            ));
        }
        case Api.readEventPage: {
            const input = parsed.value;
            return success(await readEventPage(requiredPath(input, "directory"), requiredPath(input, "file"),
                optionalUintField(input, "before_row_position"), numberField(input, "limit"),
                optionalUintField(input, "after_row_position")));
        }
        case Api.appendBatch: {
            const input = parsed.value;
            return success({
                row_positions: await appendEventsBatch(requiredPath(input, "directory"), requiredPath(input, "file"),
                    eventArrayField(input, "events"), optionalRegistry(input)),
            });
        }
        case Api.getSessionCurrent: {
            const input = parsed.value;
            return success(await getSessionCurrent(
                requiredPath(input, "directory"), requiredPath(input, "file"), optionalRegistry(input),
            ));
        }
        case Api.materializeNormalized: {
            const input = parsed.value;
            return success(await materializeNormalizedHistory(
                requiredPath(input, "directory"), requiredPath(input, "file"), optionalRegistry(input),
            ));
        }
        case Api.readNormalized: {
            const input = parsed.value;
            return success(await readNormalizedHistory(
                requiredPath(input, "directory"), requiredPath(input, "file"), optionalRegistry(input),
            ));
        }
        case Api.readNormalizedAll: {
            const input = parsed.value;
            return success(await readNormalizedHistoryAll(
                requiredPath(input, "directory"), requiredPath(input, "file"), optionalRegistry(input)));
        }
        case Api.readProtocolHistory: {
            const input = parsed.value;
            const flag = input.include_thinking_in_history;
            if (flag !== undefined && typeof flag !== "boolean") {
                throw new TypeError("include_thinking_in_history must be boolean");
            }
            return success(await readProtocolHistory(
                requiredPath(input, "directory"), requiredPath(input, "file"),
                requiredPath(input, "endpoint_url"), optionalRegistry(input), flag,
            ));
        }
        case Api.saveTerminalResult: {
            const input = parsed.value;
            await saveTerminalResult(requiredPath(input, "directory"), requiredPath(input, "file"),
                requiredPath(input, "terminal_id"), numberField(input, "command_id"),
                requiredPath(input, "bytes_base64"));
            return success({ stored: true });
        }
        case Api.readTerminalStream: {
            const input = parsed.value;
            return success(await readTerminalStream(requiredPath(input, "directory"), requiredPath(input, "file"),
                requiredPath(input, "terminal_id"), numberField(input, "command_id")));
        }
        case Api.appendDelivery: {
            const input = parsed.value;
            if (!runtimeEvent(input.event)) return failure(makeError("append_delivery", "validation_error", "Invalid runtime event"));
            return success(await appendDelivery(requiredPath(input, "directory"), requiredPath(input, "file"),
                requiredPath(input, "delivery_id"), input.event, optionalRegistry(input)));
        }
        case Api.appendTerminalDelta: {
            const input = parsed.value;
            if (typeof input.bytes_base64 !== "string" || typeof input.completed !== "boolean")
                return failure(makeError("append_terminal_delta", "validation_error", "Invalid terminal bytes or completion flag"));
            return success(await appendTerminalDelta(requiredPath(input, "directory"), requiredPath(input, "file"), {
                stream_id: requiredPath(input, "stream_id"), cursor: numberField(input, "cursor"),
                terminal_id: requiredPath(input, "terminal_id"), command_id: numberField(input, "command_id"),
                bytes_base64: input.bytes_base64, completed: input.completed,
            }));
        }
        case Api.readDisplayCacheVersion: {
            const input = parsed.value;
            return success(await readDisplayCacheVersion(requiredPath(input, "directory"), requiredPath(input, "file")));
        }
        case Api.replaceDisplayCache: {
            const input = parsed.value;
            if (typeof input.revision !== "string" || !displayRows(input.rows)
                || input.tools !== undefined && !displayTools(input.tools))
                return failure(makeError("replace_display_cache", "validation_error", "Invalid revision or rows"));
            return success(await replaceDisplayCache(requiredPath(input, "directory"), requiredPath(input, "file"),
                input.revision, input.rows, displayTools(input.tools) ? input.tools : [],
                typeof input.through_position === "string" && typeof input.mutation_epoch === "string"
                  && typeof input.terminal_revision === "string" ? {
                    through_position: input.through_position, mutation_epoch: input.mutation_epoch,
                    terminal_revision: input.terminal_revision,
                  } : undefined));
        }
        case Api.readDisplayCachePage: {
            const input = parsed.value;
            if (input.direction !== "latest" && input.direction !== "older" && input.direction !== "newer")
                return failure(makeError("read_display_cache_page", "validation_error", "Invalid page direction"));
            return success(await readDisplayCachePage(requiredPath(input, "directory"), requiredPath(input, "file"),
                numberField(input, "limit"), input.direction,
                typeof input.anchor_id === "string" ? input.anchor_id : undefined));
        }
        case Api.readDisplayCacheDelta: {
            const input = parsed.value;
            return success(await readDisplayCacheDelta(requiredPath(input, "directory"), requiredPath(input, "file"), numberField(input, "limit"), optionalPayloadTypes(input)));
        }
        case Api.readDisplayCacheTool: {
            const input = parsed.value;
            return success(await readDisplayCacheTool(requiredPath(input, "directory"), requiredPath(input, "file"), {
                ...(typeof input.run_id === "string" ? { run_id: input.run_id } : {}),
                ...(typeof input.turn_id === "string" ? { turn_id: input.turn_id } : {}),
                ...(typeof input.call_id === "string" ? { call_id: input.call_id } : {}),
                ...(typeof input.terminal_id === "string" ? { terminal_id: input.terminal_id } : {}),
                ...(typeof input.command_id === "number" ? { command_id: input.command_id } : {}),
            }));
        }
        case Api.applyDisplayCacheDelta: {
            const input = parsed.value;
            for (const field of ["expected_position", "through_position", "mutation_epoch",
                "expected_terminal_revision", "through_terminal_revision"])
                if (typeof input[field] !== "string" || !/^\d+$/.test(input[field]))
                    return failure(makeError("apply_display_cache_delta", "validation_error", `Invalid ${field}`));
            if (!displayRows(input.rows) || !displayTools(input.tools))
                return failure(makeError("apply_display_cache_delta", "validation_error", "Invalid cache updates"));
            return success(await applyDisplayCacheDelta(requiredPath(input, "directory"), requiredPath(input, "file"), {
                expected_position: decimalField(input, "expected_position"),
                through_position: decimalField(input, "through_position"),
                mutation_epoch: decimalField(input, "mutation_epoch"),
                expected_terminal_revision: decimalField(input, "expected_terminal_revision"),
                through_terminal_revision: decimalField(input, "through_terminal_revision"),
                event_count: countField(input, "event_count"),
                terminal_count: countField(input, "terminal_count"),
                rows: input.rows, tools: input.tools,
            }));
        }
        case Api.readDisplayCacheRow: {
            const input = parsed.value;
            return success(await readDisplayCacheRow(requiredPath(input, "directory"), requiredPath(input, "file"),
                requiredPath(input, "row_id")));
        }
        case Api.sealSend: {
            const input = parsed.value;
            return success(await sealSend(requiredPath(input, "directory"), requiredPath(input, "file"),
                requiredPath(input, "send_id")));
        }
        case Api.readSendState: {
            const input = parsed.value;
            return success(await readSendState(requiredPath(input, "directory"), requiredPath(input, "file"),
                requiredPath(input, "send_id")));
        }
        case Api.readSendStates: {
            const input = parsed.value;
            if (!Array.isArray(input.send_ids) || !input.send_ids.every(item => typeof item === "string"))
                return failure(makeError("read_send_states", "validation_error", "Invalid Send identities"));
            return success(await readSendStates(requiredPath(input, "directory"), requiredPath(input, "file"),
                input.send_ids));
        }
        case Api.readSendRawPage: {
            const input = parsed.value;
            return success(await readSendRawPage(requiredPath(input, "directory"), requiredPath(input, "file"),
                requiredPath(input, "send_id"), optionalUintField(input, "after_row_position"),
                numberField(input, "limit"),
                input.after_char_offset === undefined ? 0 : typeof input.after_char_offset === "number"
                    ? input.after_char_offset : -1));
        }
        case Api.setSendFeedback: {
            const input = parsed.value;
            if (input.feedback !== null && input.feedback !== "like" && input.feedback !== "dislike")
                return failure(makeError("set_send_feedback", "validation_error", "Invalid feedback value"));
            return success(await setSendFeedback(requiredPath(input, "directory"), requiredPath(input, "file"),
                requiredPath(input, "send_id"), input.feedback));
        }
        case Api.readLegacySendCandidates: {
            const input = parsed.value;
            return success(await readLegacySendCandidates(requiredPath(input, "directory"),
                requiredPath(input, "file"), optionalUintField(input, "after_user_position"),
                numberField(input, "limit")));
        }
        case Api.materializeLegacySendHistory: {
            const input = parsed.value;
            if (!Array.isArray(input.entries))
                return failure(makeError("materialize_legacy_send_history", "validation_error", "Invalid repair entries"));
            return success(await materializeLegacySendHistory(requiredPath(input, "directory"),
                requiredPath(input, "file"), decimalField(input, "source_revision"),
                input.entries));
        }
        default:
            return failure(makeError("invoke", "validation_error", "Database API is unsupported",
                [{ operation: request.api }]));
    }
}

/** Direct, in-process Store facade. Each caller owns its diagnostic queue;
 * the SQLite connection/transaction lifetime stays inside each operation.
 */
export function createConversationStore(): ConversationStore {
    const errors: HHError[] = [];
    type Terminal = { stream_id: string; cursor: number; terminal_id: string; command_id: number;
        bytes_base64: string; completed: boolean };
    type Chunk = { deliveries: { delivery_id: string; event: RuntimeEvent }[]; terminals: Terminal[] };
    type Stage = { chunks: Chunk[]; fingerprints: string[]; protocolPath?: string };
    function validDeliveries(value: unknown): value is Chunk["deliveries"] {
        if (!Array.isArray(value)) return false;
        const entries: unknown[] = value;
        return entries.length <= 128 && entries.every(item => record(item)
            && typeof item.delivery_id === "string" && runtimeEvent(item.event));
    }
    function validTerminals(value: unknown): value is Terminal[] {
        if (!Array.isArray(value)) return false;
        const entries: unknown[] = value;
        return entries.length <= 64 && entries.every(item => record(item)
            && typeof item.stream_id === "string" && typeof item.terminal_id === "string"
            && typeof item.bytes_base64 === "string" && typeof item.completed === "boolean"
            && typeof item.cursor === "number" && typeof item.command_id === "number");
    }
    // RAM staging belongs to the DB worker and exists only between native
    // Session EOF and ONE atomic SQLite transaction (not during the Send).
    const staged = new Map<string, Stage>();
    const completed = new Map<string, { events: number; terminals: number }>();
    const stageKey = (input: Record<string, unknown>) =>
        path.resolve(requiredPath(input, "directory")) + "\0" + requiredPath(input, "file")
        + "\0" + requiredPath(input, "session_id");
    return {
        async invoke(name, input = {}) {
            if (name === Api.getError) return success(errors.splice(0));

            let result: Result<unknown>;
            try {
                if (name === Api.stageSessionDeliveryChunk) {
                    const sessionId = requiredPath(input, "session_id");
                    const index = input.chunk_index;
                    const deliveries = input.deliveries, terminals = input.terminals;
                    if (sessionId.length > 256 || !Number.isSafeInteger(index) || typeof index !== "number" || index < 0
                        || !validDeliveries(deliveries) || !validTerminals(terminals))
                        throw makeError(name, "validation_error", "Invalid bounded Session chunk");
                    const id = stageKey(input);
                    if (completed.has(id)) throw makeError(name, "state_error", "Session already committed");
                    const existing = staged.get(id) ?? { chunks: [], fingerprints: [],
                        protocolPath: optionalRegistry(input) };
                    if (existing.protocolPath !== optionalRegistry(input))
                        throw makeError(name, "validation_error", "Session protocol changed across chunks");
                    const fingerprint = createHash("sha256").update(serialize([deliveries, terminals])).digest("hex");
                    if (index < existing.chunks.length) {
                        if (existing.fingerprints[index] !== fingerprint)
                            throw makeError(name, "state_error", "Session chunk index reused with different data");
                    } else if (index === existing.chunks.length) {
                        existing.chunks.push(structuredClone({ deliveries, terminals }));
                        existing.fingerprints.push(fingerprint);
                        staged.set(id, existing);
                    } else throw makeError(name, "state_error", "Session chunk sequence has a gap");
                    result = success({ chunk_index: index, received: true });
                } else if (name === Api.appendSessionDeliveryPrefix) {
                    // A proven, immutable prefix of an active native Session
                    // can reach canonical SQLite in bounded transactions.
                    // This DOES NOT seal/commit the Session's pending EOF
                    // journal: the same stable delivery IDs are replay-safe.
                    const deliveries = input.deliveries;
                    if (!validDeliveries(deliveries) || deliveries.length === 0)
                        throw makeError(name, "validation_error", "Invalid bounded live Session prefix");
                    const committed = await runStoreOperation(requiredPath(input, "directory"),
                        requiredPath(input, "file"), name, actualFile =>
                            appendSessionDeliveryBatch(requiredPath(input, "directory"), actualFile,
                                [{ deliveries, terminals: [] }], optionalRegistry(input)), normalize_error);
                    result = success(committed);
                } else if (name === Api.commitSessionDelivery) {
                    const id = stageKey(input);
                    const done = completed.get(id);
                    if (done) result = success(done);
                    else {
                        const stage = staged.get(id);
                        if (!stage) throw makeError(name, "state_error", "No staged Session batches");
                        const committed = await runStoreOperation(requiredPath(input, "directory"),
                            requiredPath(input, "file"), name, actualFile =>
                                appendSessionDeliveryBatch(requiredPath(input, "directory"),
                                    actualFile, stage.chunks, stage.protocolPath, true), normalize_error);
                        result = success(committed);
                        completed.set(id, committed);
                        staged.delete(id);
                        if (completed.size > 16384) completed.delete(completed.keys().next().value!);
                    }
                } else if (name === Api.sealSend) {
                    const directory = requiredPath(input, "directory");
                    const file = requiredPath(input, "file");
                    const sendId = requiredPath(input, "send_id");
                    result = success(await runStoreOperation(directory, file, name,
                        actualFile => sealSend(directory, actualFile, sendId), normalize_error));
                } else if (name === Api.setSendFeedback) {
                    const directory = requiredPath(input, "directory");
                    const file = requiredPath(input, "file");
                    const sendId = requiredPath(input, "send_id");
                    const feedback = input.feedback;
                    if (feedback !== null && feedback !== "like" && feedback !== "dislike")
                        throw makeError(name, "validation_error", "Invalid feedback value");
                    result = success(await runStoreOperation(directory, file, name,
                        actualFile => setSendFeedback(directory, actualFile, sendId, feedback), normalize_error));
                } else if (name === Api.materializeLegacySendHistory) {
                    const directory = requiredPath(input, "directory");
                    const file = requiredPath(input, "file");
                    if (!Array.isArray(input.entries))
                        throw makeError(name, "validation_error", "Invalid repair entries");
                    const revision = decimalField(input, "source_revision");
                    const entries: readonly unknown[] = input.entries;
                    result = success(await runStoreOperation(directory, file, name,
                        actualFile => materializeLegacySendHistory(directory, actualFile,
                            revision, entries), normalize_error));
                } else if (typeof input.directory === "string" && input.directory.length > 0
                    && typeof input.file === "string" && input.file.length > 0) {
                    result = await runStoreOperation(input.directory, input.file, name, actualFile =>
                        invokeApi({ api: name, input: { ...input, file: actualFile } }), normalize_error);
                } else {
                    result = await invokeApi({ api: name, input });
                }
            } catch (error) {
                result = failure(normalize_error(error, { source: "database", operation: name }));
            }
            if (result.error !== null) errors.push(result.error);
            return result;
        },
    };
}
