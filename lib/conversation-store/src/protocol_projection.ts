import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { RuntimeEvent } from "./types.js";

type JsonObject = Record<string, unknown>;
export type Path = readonly (string | number)[];

export type LogicalEvent =
    | "user" | "request_start" | "declare_request" | "complete_request"
    | "content" | "reasoning" | "tool_call" | "tool_result"
    | "summary" | "summary_finished";

type SelectorRule = {
    match: readonly { path: Path; equals: unknown }[];
    content?: readonly Path[];
    provider?: readonly Path[];
    model_id?: readonly Path[];
    value?: readonly Path[];
    index?: readonly Path[];
    turn_id?: readonly Path[];
    outputs?: readonly string[];
};

export type DatabaseProjection = Readonly<Record<LogicalEvent, SelectorRule>>;
export type StreamRule =
    | { items: Path; delta: Path; fields: readonly string[] }
    | { event_type: Path; values: readonly string[] };

export type ProtocolRules = {
    events: DatabaseProjection;
    streamDeltas: readonly StreamRule[];
    nativeSnapshots: readonly NativeSnapshotRule[];
};

export type NativeSnapshotRule = {
    action: "content" | "reasoning" | "tool_call";
    match: readonly { path: Path; equals: unknown }[];
    parts?: Path;
    part_type?: string;
    part_text?: Path;
    id?: Path;
    name?: Path;
    arguments?: Path;
    index?: Path;
};

export type ProjectedEvent = {
    action: LogicalEvent | "response_output";
    value?: unknown;
    index?: unknown;
    turnId?: unknown;
    content?: unknown;
    provider?: unknown;
    modelId?: unknown;
    outputs?: readonly string[];
};

const DEFAULT_REGISTRY = fileURLToPath(new URL(
    "../../../configs/model_protocol.json", import.meta.url,
));
const ACTIONS: readonly LogicalEvent[] = [
    "user", "request_start", "declare_request", "complete_request",
    "content", "reasoning", "tool_call", "tool_result", "summary", "summary_finished",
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
        tool_call: { match: [] }, tool_result: { match: [] },
        summary: { match: [] }, summary_finished: { match: [] },
    };
    for (const action of ACTIONS) {
        const rule = object(rules[action]);
        if (rule === null || !Array.isArray(rule.match) || rule.match.length === 0) {
            return projectionError("Database event rule has no match predicates", { action });
        }
        const match: Array<{ path: Path; equals: unknown }> = [];
        for (const predicate of rule.match) {
            const item = object(predicate);
            if (item === null || !Object.hasOwn(item, "equals")) {
                return projectionError("Invalid database event match predicate", { action });
            }
            match.push({ path: selectorPath(item.path, `${action}.match.path`), equals: item.equals });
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
    return { events: validated, streamDeltas: streams, nativeSnapshots };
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
        if (!rule.match.every(predicate => pathValue(event, predicate.path) === predicate.equals)) continue;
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
