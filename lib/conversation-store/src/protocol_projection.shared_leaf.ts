// @shared-leaf-reason: Canonical native event normalization, message-body
// replay, persistence validation, and SQLite history operations consume one
// authoritative protocol registry and selector interpretation, including
// ambiguity rejection and native snapshot precedence.
// @shared-leaf-alternatives: Duplicating selector/path logic into each feature
// changes reconciliation behavior; routing leaf functions through a high-level
// Store Public handler would reverse ownership and couple pure projection to
// SQLite. This single source remains independently importable by all owners.
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { RuntimeEvent } from "./types.js";
import type { Path, LogicalEvent, SelectorRule, DatabaseProjection, StreamRule, ProtocolRules, NativeResponseRule, NativeSnapshotRule, ProjectedEvent } from "./protocol_projection.contract.js";


type JsonObject = Record<string, unknown>;
export type { Path } from "./protocol_projection.contract.js";

export type { LogicalEvent } from "./protocol_projection.contract.js";



export type { DatabaseProjection } from "./protocol_projection.contract.js";
export type { StreamRule } from "./protocol_projection.contract.js";

export type { ProtocolRules } from "./protocol_projection.contract.js";
export type { NativeResponseRule } from "./protocol_projection.contract.js";

export type { NativeSnapshotRule } from "./protocol_projection.contract.js";

export type { ProjectedEvent } from "./protocol_projection.contract.js";

const DEFAULT_REGISTRY = process.env.HH_DESKTOP_ROOT
    ? resolve(process.env.HH_DESKTOP_ROOT, "configs/model_protocol.json")
    : fileURLToPath(new URL("../../../configs/model_protocol.json", import.meta.url));
const ACTIONS: readonly LogicalEvent[] = [
    "user", "request_start", "declare_request", "complete_request",
    "content", "reasoning", "tool_call", "tool_result", "generated_image",
    "summary", "summary_finished", "compaction_session_current",
];

export function isLogicalEvent(value: unknown): value is LogicalEvent {
    return ACTIONS.some(action => action === value);
}

function object(value: unknown): JsonObject | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const result: JsonObject = {};
    for (const [key, entry] of Object.entries(value)) {
        Object.defineProperty(result, key, {
            value: entry, configurable: true, enumerable: true, writable: true,
        });
    }
    return result;
}

function projectionError(message: string, data: JsonObject): never {
    throw {
        source: "database", operation: "read_protocol", type: "configuration_error",
        message, data: [data], causes: [],
    };
}

function selectorPath(value: unknown, field: string): Path {
    if (!Array.isArray(value) || value.length === 0) {
        return projectionError("Invalid protocol selector path", { field, path: value });
    }
    const segments: Array<string | number> = [];
    for (const segment of value) {
        if (typeof segment === "string" && segment.length > 0
            || typeof segment === "number" && Number.isSafeInteger(segment) && segment >= 0) {
            segments.push(segment);
        } else {
            return projectionError("Invalid protocol selector path segment", { field, segment });
        }
    }
    return segments;
}

function validateAlternatives(value: unknown, field: string): readonly Path[] {
    if (!Array.isArray(value) || value.length === 0) {
        return projectionError("Selector requires at least one path", { field });
    }
    return value.map((path, index) => selectorPath(path, `${field}[${index}]`));
}

function readJson(path: string): JsonObject {
    let parsed: unknown;
    try {
        parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch (cause) {
        return projectionError("Cannot read database protocol JSON", {
            path, cause: String(cause),
        });
    }
    const doc = object(parsed);
    if (doc === null) return projectionError("Protocol document must be an object", { path });
    return doc;
}

/** Read once per DB projection; caller can explicitly select a protocol registry. */
export function loadDatabaseProjection(registryPath: string = DEFAULT_REGISTRY): ProtocolRules {
    if (!isAbsolute(registryPath)) {
        return projectionError("Protocol registry path must be absolute", { path: registryPath });
    }
    const registry = readJson(registryPath);
    if (typeof registry.database_events !== "string" || registry.database_events.length === 0) {
        return projectionError("Protocol registry must declare database_events", { registryPath });
    }
    const rulePath = resolve(dirname(registryPath), registry.database_events);
    const ruleDoc = readJson(rulePath);
    if (ruleDoc.version !== 1) {
        return projectionError("Unsupported database event protocol version", { rulePath, version: ruleDoc.version });
    }
    const rules = object(ruleDoc.events);
    if (rules === null) return projectionError("Database event rules must be an object", { rulePath });
    const validated: Record<LogicalEvent, SelectorRule> = {
        user: { match: [] }, request_start: { match: [] }, declare_request: { match: [] },
        complete_request: { match: [] }, content: { match: [] }, reasoning: { match: [] },
        tool_call: { match: [] }, tool_result: { match: [] }, generated_image: { match: [] },
        summary: { match: [] }, summary_finished: { match: [] }, compaction_session_current: { match: [] },
    };
    for (const action of ACTIONS) {
        const rule = object(rules[action]);
        if (rule === null || !Array.isArray(rule.match) || rule.match.length === 0) {
            return projectionError("Database event rule has no match predicates", { action });
        }
        const match: Array<{ path: Path; equals?: unknown; nonempty_array?: true }> = [];
        for (const predicate of rule.match) {
            const item = object(predicate);
            if (item === null || Object.keys(item).some(key =>
                key !== "path" && key !== "equals" && key !== "nonempty_array")
                || Object.hasOwn(item, "equals") === Object.hasOwn(item, "nonempty_array")
                || Object.hasOwn(item, "nonempty_array") && item.nonempty_array !== true) {
                return projectionError("Invalid database event match predicate", { action });
            }
            match.push({ path: selectorPath(item.path, `${action}.match.path`),
                ...(Object.hasOwn(item, "equals") ? { equals: item.equals } : { nonempty_array: true }) });
        }
        const entry: SelectorRule = { match };
        for (const field of ["content", "provider", "model_id", "value", "index", "turn_id"]) {
            if (rule[field] !== undefined) {
                const selector = validateAlternatives(rule[field], `${action}.${field}`);
                if (field === "content") entry.content = selector;
                else if (field === "provider") entry.provider = selector;
                else if (field === "model_id") entry.model_id = selector;
                else if (field === "value") entry.value = selector;
                else if (field === "index") entry.index = selector;
                else entry.turn_id = selector;
            }
        }
        if (rule.outputs !== undefined
            && (!Array.isArray(rule.outputs)
                || rule.outputs.length === 0
                || !rule.outputs.every(item => typeof item === "string" && item.length > 0))) {
            return projectionError("Invalid database generic output field list", { action });
        }
        if (rule.outputs !== undefined) entry.outputs = stringList(rule.outputs, `${action}.outputs`);
        validated[action] = entry;
    }
    if (!Array.isArray(ruleDoc.stream_deltas)) {
        return projectionError("Database protocol requires stream_deltas", { rulePath });
    }
    const streams: StreamRule[] = [];
    for (const [index, raw] of ruleDoc.stream_deltas.entries()) {
        const rule = object(raw);
        if (rule === null) return projectionError("Invalid stream delta rule", { index });
        if (Object.hasOwn(rule, "items")) {
            streams.push({
                items: selectorPath(rule.items, `stream_deltas[${index}].items`),
                delta: selectorPath(rule.delta, `stream_deltas[${index}].delta`),
                fields: stringList(rule.fields, `stream_deltas[${index}].fields`),
            });
        } else {
            streams.push({
                event_type: selectorPath(rule.event_type, `stream_deltas[${index}].event_type`),
                values: stringList(rule.values, `stream_deltas[${index}].values`),
            });
        }
    }
    const nativeSnapshots: NativeSnapshotRule[] = [];
    if (ruleDoc.native_snapshots !== undefined) {
        const native = object(ruleDoc.native_snapshots);
        if (native === null || !Array.isArray(native.cases))
            return projectionError("native_snapshots.cases must be an array", { rulePath });
        for (const [index, candidate] of native.cases.entries()) {
            const item = object(candidate);
            if (item === null
                || (item.action !== "content" && item.action !== "reasoning" && item.action !== "tool_call")
                || !Array.isArray(item.match) || item.match.length === 0)
                return projectionError("Invalid native snapshot rule", { index });
            const match = item.match.map((predicate, n) => {
                const p = object(predicate);
                if (p === null || !Object.hasOwn(p, "equals"))
                    return projectionError("Invalid native snapshot predicate", { index, n });
                return { path: selectorPath(p.path, `native_snapshots.cases[${index}].match[${n}]`),
                    equals: p.equals };
            });
            const rule: NativeSnapshotRule = {
                action: item.action, match,
            };
            for (const field of ["parts", "part_text", "id", "name", "arguments", "index"] as const) {
                if (item[field] !== undefined)
                    rule[field] = selectorPath(item[field], `native_snapshots.cases[${index}].${field}`);
            }
            if (item.part_type !== undefined) {
                if (typeof item.part_type !== "string" || !item.part_type)
                    return projectionError("Invalid native part_type", { index });
                rule.part_type = item.part_type;
            }
            if (rule.action === "tool_call" ? !(rule.id && rule.name && rule.arguments)
                : !(rule.parts && rule.part_text && rule.part_type))
                return projectionError("Native snapshot rule lacks required selectors", { index });
            nativeSnapshots.push(rule);
        }
    }
    let nativeResponse: NativeResponseRule | null = null;
    if (ruleDoc.native_response !== undefined) {
        const source = object(ruleDoc.native_response);
        if (source === null || !Array.isArray(source.match) || !source.match.length
            || !Array.isArray(source.cases) || !source.cases.length)
            return projectionError("Invalid native_response protocol", { rulePath });
        const predicates = (raw: unknown, field: string) => {
            if (!Array.isArray(raw) || !raw.length)
                return projectionError("Invalid native response predicates", { field });
            return raw.map((entry, index) => {
                const p = object(entry);
                if (p === null || !Object.hasOwn(p, "equals"))
                    return projectionError("Invalid native response predicate", { field, index });
                return { path: selectorPath(p.path, field + ".path"), equals: p.equals };
            });
        };
        const cases = source.cases.map((raw, index) => {
            const item = object(raw);
            if (item === null || item.action !== "response_output")
                return projectionError("Invalid native response action", { index });
            return {
                action: "response_output" as const,
                match: predicates(item.match, `native_response.cases[${index}].match`),
                value: selectorPath(item.value, `native_response.cases[${index}].value`),
            };
        });
        if (cases.length !== 1)
            return projectionError("Native response must declare exactly one completion rule", { rulePath });
        nativeResponse = {
            match: predicates(source.match, "native_response.match"),
            json: selectorPath(source.json, "native_response.json"),
            authoritativeOutput: selectorPath(source.authoritative_output, "native_response.authoritative_output"),
            cases,
        };
    }
    return { events: validated, streamDeltas: streams, nativeSnapshots, nativeResponse };
}

function stringList(value: unknown, field: string): readonly string[] {
    if (!Array.isArray(value) || value.length === 0) {
        return projectionError("Invalid protocol string list", { field });
    }
    const items: string[] = [];
    for (const item of value) {
        if (typeof item !== "string" || item.length === 0) {
            return projectionError("Invalid protocol string list item", { field, item });
        }
        items.push(item);
    }
    return items;
}

export function pathValue(value: unknown, selector: Path): unknown {
    let current: unknown = value;
    for (const component of selector) {
        if (typeof component === "string") {
            const parent = object(current);
            if (parent === null || !Object.hasOwn(parent, component)) return undefined;
            current = parent[component];
        } else {
            if (!Array.isArray(current) || component >= current.length) return undefined;
            current = current[component];
        }
    }
    return current;
}

function firstPresent(value: unknown, paths: readonly Path[] | undefined): unknown {
    if (paths === undefined) return undefined;
    for (const path of paths) {
        const selected = pathValue(value, path);
        if (selected !== undefined && selected !== null) return selected;
    }
    return undefined;
}

/** One event maps to at most one logical action; unknown events are not history. */
export function projectEvent(event: RuntimeEvent, rules: DatabaseProjection): ProjectedEvent | null {
    let matched: ProjectedEvent | null = null;
    for (const action of ACTIONS) {
        const rule = rules[action];
        if (!rule.match.every(predicate => {
            const selected = pathValue(event, predicate.path);
            return predicate.nonempty_array === true
                ? Array.isArray(selected) && selected.length > 0
                : selected === predicate.equals;
        })) continue;
        if (matched !== null) {
            return projectionError("Ambiguous database event projection", {
                source: event.source, type: event.type,
                first: matched.action, second: action,
            });
        }
        matched = {
            action,
            value: firstPresent(event, rule.value),
            index: firstPresent(event, rule.index),
            turnId: firstPresent(event, rule.turn_id),
            content: firstPresent(event, rule.content),
            provider: firstPresent(event, rule.provider),
            modelId: firstPresent(event, rule.model_id),
            outputs: rule.outputs,
        };
    }
    return matched;
}

/** Reject incomplete stream fragments; final canonical snapshots remain durable. */
export function isStreamFragment(payload: unknown, rules: readonly StreamRule[]): boolean {
    for (const rule of rules) {
        if ("event_type" in rule) {
            if (rule.values.includes(String(pathValue(payload, rule.event_type)))) return true;
        } else {
            const items = pathValue(payload, rule.items);
            if (!Array.isArray(items)) continue;
            for (const item of items) {
                const delta = object(pathValue(item, rule.delta));
                if (delta !== null && rule.fields.some(field =>
                    delta[field] !== undefined && delta[field] !== null)) return true;
            }
        }
    }
    return false;
}
