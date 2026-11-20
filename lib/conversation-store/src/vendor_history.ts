import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { isJsonObject } from "./json_object.shared_leaf.js";

/**
 * HH-DB-CANONICAL-20261010: Library counterpart of the formally modelled
 * HistoryRuleJson interpreter. The vendor selection is DATA (URL -> registry
 * rule), not a branch in Session. This TypeScript implementation still needs
 * conformance tests against the Lean fixtures; formal proof is not automatic.
 */
type ObjectValue = Record<string, unknown>;
type Path = readonly (string | number)[];
const DEFAULT_REGISTRY = process.env.HH_DESKTOP_ROOT
    ? resolve(process.env.HH_DESKTOP_ROOT, "configs/model_protocol.json")
    : fileURLToPath(new URL("../../../configs/model_protocol.json", import.meta.url));
const OMIT = Symbol("optional history field absent");

function record(value: unknown, name: string): ObjectValue {
    if (!isJsonObject(value)) {
        throw new TypeError(`${name} must be a JSON object`);
    }
    return value;
}

function text(value: unknown, name: string): string {
    if (typeof value !== "string" || value.length === 0) {
        throw new TypeError(`${name} must be a nonempty string`);
    }
    return value;
}

function path(value: unknown): Path {
    if (!Array.isArray(value)) {
        throw new TypeError("Protocol JSON path must contain only field names or array indices");
    }
    const segments: Array<string | number> = [];
    for (const item of value) {
        if (typeof item !== "string" && !(typeof item === "number"
            && Number.isSafeInteger(item) && item >= 0)) {
            throw new TypeError("Protocol JSON path must contain only field names or array indices");
        }
        segments.push(item);
    }
    return segments;
}

function atPath(root: unknown, selector: Path): unknown {
    let current = root;
    for (const step of selector) {
        if (typeof step === "string" && isJsonObject(current)) {
            if (!Object.hasOwn(current, step)) return OMIT;
            current = current[step];
        } else if (typeof step === "number" && Array.isArray(current)
            && step < current.length && step in current) {
            current = current[step];
        } else return OMIT;
    }
    return current;
}

// Validate the complete rule before executing any history rows, including
// branches not visited by the current content (e.g. scalar text rather than
// multimodal parts). This matches model_protocol's history DSL validation.
function validateExpression(expr: unknown, remaining = 32): void {
    if (remaining < 1) throw new TypeError("History expression nesting limit exceeded");
    const rule = record(expr, "history expression");
    const operators = Object.keys(rule);
    if (operators.length !== 1)
        throw new TypeError("History expression must have exactly one operator");
    switch (operators[0]) {
    case "const":
        return;
    case "path":
    case "optional_path":
    case "root_path":
    case "optional_root_path":
        path(rule[operators[0]]);
        return;
    case "array":
        if (!Array.isArray(rule.array)) throw new TypeError("History array expression requires an array");
        for (const child of rule.array) validateExpression(child, remaining - 1);
        return;
    case "concat":
        if (!Array.isArray(rule.concat) || rule.concat.length === 0)
            throw new TypeError("History concat requires a nonempty array");
        for (const child of rule.concat) validateExpression(child, remaining - 1);
        return;
    case "hash64":
        validateExpression(rule.hash64, remaining - 1);
        return;
    case "after": {
        const spec = record(rule.after, "history expression.after");
        if ((Object.keys(spec).length !== 2 && Object.keys(spec).length !== 3)
            || !Object.hasOwn(spec, "source")
            || typeof spec.delimiter !== "string" || !spec.delimiter)
            throw new TypeError("History after requires source and a nonempty delimiter");
        if (Object.keys(spec).length === 3) {
            const fallback = record(spec.on_missing, "history after on_missing");
            if (Object.keys(fallback).length !== 1 || typeof fallback.preserve_prefix !== "string"
                || !fallback.preserve_prefix)
                throw new TypeError("History after on_missing requires preserve_prefix");
        }
        validateExpression(spec.source, remaining - 1);
        return;
    }
    case "choose": {
        const spec = record(rule.choose, "history expression.choose");
        if (Object.keys(spec).length !== 1 || !Array.isArray(spec.cases) || !spec.cases.length)
            throw new TypeError("History choose requires nonempty cases");
        for (const candidate of spec.cases) {
            const entry = record(candidate, "history choose case");
            if (Object.keys(entry).length !== 2 || !Object.hasOwn(entry, "when")
                || !Object.hasOwn(entry, "emit"))
                throw new TypeError("History choose case requires when and emit");
            const predicate = record(entry.when, "history choose predicate");
            if (Object.keys(predicate).length !== 2 || !Object.hasOwn(predicate, "path")
                || !Object.hasOwn(predicate, "equals"))
                throw new TypeError("History choose predicate requires path and equals");
            path(predicate.path);
            validateExpression(entry.emit, remaining - 1);
        }
        return;
    }
    case "object":
        for (const child of Object.values(record(rule.object, "history expression.object")))
            validateExpression(child, remaining - 1);
        return;
    case "map_if_array": {
        const mapping = record(rule.map_if_array, "history expression.map_if_array");
        if (Object.keys(mapping).some(key => !["source", "cases", "otherwise"].includes(key)))
            throw new TypeError("Unknown history array mapping option");
        if (!Object.hasOwn(mapping, "source"))
            throw new TypeError("History array mapping requires source");
        validateExpression(mapping.source, remaining - 1);
        if (!Array.isArray(mapping.cases) || mapping.cases.length === 0)
            throw new TypeError("History array mapping requires nonempty cases");
        for (const rawCase of mapping.cases) {
            const current = record(rawCase, "history mapping case");
            if (Object.keys(current).length !== 2
                || !Object.hasOwn(current, "when") || !Object.hasOwn(current, "emit"))
                throw new TypeError("History mapping case requires when and emit");
            const predicate = record(current.when, "history mapping case.when");
            if (Object.keys(predicate).length !== 2
                || !Object.hasOwn(predicate, "path") || !Object.hasOwn(predicate, "equals"))
                throw new TypeError("History mapping predicate requires path and equals");
            path(predicate.path);
            validateExpression(current.emit, remaining - 1);
        }
        if (Object.hasOwn(mapping, "otherwise"))
            validateExpression(mapping.otherwise, remaining - 1);
        return;
    }
    default:
        throw new TypeError("Unknown history expression operator");
    }
}

function evaluate(expr: unknown, input: unknown, remaining = 32, root: unknown = input): unknown {
    if (remaining < 1) throw new Error("Protocol expression nesting limit reached");
    const rule = record(expr, "history expression");
    if (Object.hasOwn(rule, "const")) return rule.const;
    if (Object.hasOwn(rule, "path")) {
        const found = atPath(input, path(rule.path));
        if (found === OMIT) throw new Error("Required history field is missing");
        return found;
    }
    if (Object.hasOwn(rule, "optional_path"))
        return atPath(input, path(rule.optional_path));
    if (Object.hasOwn(rule, "root_path"))
    {
        const found = atPath(root, path(rule.root_path));
        if (found === OMIT) throw new Error("Required root history field is missing");
        return found;
    }
    if (Object.hasOwn(rule, "optional_root_path"))
        return atPath(root, path(rule.optional_root_path));
    if (Object.hasOwn(rule, "array")) {
        if (!Array.isArray(rule.array)) throw new TypeError("History array expression requires an array");
        return rule.array.map(child => {
            const value = evaluate(child, input, remaining - 1, root);
            if (value === OMIT) throw new Error("History array expression cannot omit an item");
            return value;
        });
    }
    if (Object.hasOwn(rule, "concat")) {
        if (!Array.isArray(rule.concat)) throw new TypeError("History concat requires an array");
        return rule.concat.map(child => {
            const value = evaluate(child, input, remaining - 1, root);
            if (typeof value !== "string") throw new TypeError("History concat requires string parts");
            return value;
        }).join("");
    }
    if (Object.hasOwn(rule, "hash64")) {
        const source = evaluate(rule.hash64, input, remaining - 1, root);
        if (typeof source !== "string") throw new TypeError("History hash64 requires a string");
        let digest = 14695981039346656037n;
        for (const byte of Buffer.from(source, "utf8")) {
            digest ^= BigInt(byte);
            digest = BigInt.asUintN(64, digest * 1099511628211n);
        }
        return digest.toString(16).padStart(16, "0");
    }
    if (Object.hasOwn(rule, "after")) {
        const spec = record(rule.after, "history expression.after");
        const source = evaluate(spec.source, input, remaining - 1, root);
        if (typeof source !== "string") throw new TypeError("History after source must be a string");
        const delimiter = text(spec.delimiter, "history after delimiter");
        const index = source.indexOf(delimiter);
        if (index < 0 && isJsonObject(spec.on_missing)
            && typeof spec.on_missing.preserve_prefix === "string"
            && source.startsWith(spec.on_missing.preserve_prefix)) return source;
        if (index < 0 || index + delimiter.length === source.length)
            throw new Error("History after delimiter not found or empty suffix");
        return source.slice(index + delimiter.length);
    }
    if (Object.hasOwn(rule, "choose")) {
        const spec = record(rule.choose, "history expression.choose");
        if (!Array.isArray(spec.cases)) throw new TypeError("History choose requires cases");
        for (const raw of spec.cases) {
            const candidate = record(raw, "history choose case");
            const predicate = record(candidate.when, "history choose predicate");
            const found = atPath(input, path(predicate.path));
            if (found !== OMIT && isDeepStrictEqual(found, predicate.equals))
                return evaluate(candidate.emit, input, remaining - 1, root);
        }
        throw new Error("History choose has no matching case");
    }
    if (Object.hasOwn(rule, "map_if_array")) {
        const mapping = record(rule.map_if_array, "history expression.map_if_array");
        const source = evaluate(mapping.source, input, remaining - 1, root);
        if (source === OMIT || !Array.isArray(source)) return source;
        const cases: unknown = mapping.cases;
        if (!Array.isArray(cases) || cases.length === 0)
            throw new TypeError("History array mapping requires nonempty cases");
        const mappingCases: readonly unknown[] = cases;
        return source.map((item: unknown) => {
            let selected: unknown = OMIT;
            for (const rawCase of mappingCases) {
                const current = record(rawCase, "history mapping case");
                const predicate = record(current.when, "history mapping case.when");
                if (!Object.hasOwn(predicate, "equals"))
                    throw new TypeError("History mapping predicate requires equals");
                const found = atPath(item, path(predicate.path));
                if (found !== OMIT && isDeepStrictEqual(found, predicate.equals)) {
                    if (!Object.hasOwn(current, "emit"))
                        throw new TypeError("History mapping case requires emit");
                    selected = current.emit;
                    break;
                }
            }
            if (selected === OMIT) {
                if (!Object.hasOwn(mapping, "otherwise"))
                    throw new Error("History array item has no matching mapping case");
                selected = mapping.otherwise;
            }
            const output = evaluate(selected, item, remaining - 1, root);
            if (output === OMIT) throw new Error("History array mapping cannot omit an item");
            return output;
        });
    }
    const fields = record(rule.object, "history expression.object");
    const output: ObjectValue = {};
    for (const [key, child] of Object.entries(fields)) {
        const value = evaluate(child, input, remaining - 1, root);
        if (value !== OMIT) {
            Object.defineProperty(output, key, {
                value, writable: true, configurable: true, enumerable: true,
            });
        }
    }
    return output;
}

export function convertCanonicalHistory(
    messages: readonly unknown[], historyRule: unknown,
): unknown[] {
    const byRole = record(record(historyRule, "history rule").rules, "history rule.rules");
    for (const [role, rawActions] of Object.entries(byRole)) {
        if (!role || !Array.isArray(rawActions))
            throw new TypeError("Each history role requires an action array");
        for (const rawAction of rawActions) {
            const action = record(rawAction, "history rule action");
            if (Object.keys(action).some(key => !["emit", "each", "when_present", "when_absent", "when_type"].includes(key)))
                throw new TypeError("Unknown history action option");
            if (!Object.hasOwn(action, "emit"))
                throw new TypeError("History rule action requires emit");
            if (Object.hasOwn(action, "each") && Object.hasOwn(action, "when_present"))
                throw new TypeError("History action cannot combine each and when_present");
            if (Object.hasOwn(action, "each")) path(action.each);
            if (Object.hasOwn(action, "when_present")) path(action.when_present);
            if (Object.hasOwn(action, "when_absent")) path(action.when_absent);
            if (Object.hasOwn(action, "when_type")) {
                const predicate = record(action.when_type, "history action.when_type");
                if (Object.keys(predicate).length !== 2 || !Object.hasOwn(predicate, "path")
                    || (predicate.equals !== "array" && predicate.equals !== "not_array"))
                    throw new TypeError("History when_type requires path and array/not_array");
                path(predicate.path);
            }
            validateExpression(action.emit);
        }
    }
    const result: unknown[] = [];
    for (const message of messages) {
        const row = record(message, "canonical message");
        const role = text(row.role, "canonical message.role");
        const actions = byRole[role];
        if (!Array.isArray(actions)) throw new Error(`No history rule for role: ${role}`);
        for (const rawAction of actions) {
            const action = record(rawAction, "history rule action");
            if (!Object.hasOwn(action, "emit"))
                throw new Error("History rule action requires emit");
            if (Object.hasOwn(action, "when_absent")
                && atPath(row, path(action.when_absent)) !== OMIT) continue;
            if (Object.hasOwn(action, "when_type")) {
                const predicate = record(action.when_type, "history action.when_type");
                const selected = atPath(row, path(predicate.path));
                if (selected === OMIT || Array.isArray(selected) !== (predicate.equals === "array")) continue;
            }
            if (Object.hasOwn(action, "each")) {
                const collection = atPath(row, path(action.each));
                if (collection === OMIT) continue;
                if (!Array.isArray(collection))
                    throw new TypeError("History rule each must select an array");
                for (const item of collection) {
                    const emitted = evaluate(action.emit, item, 32, row);
                    if (emitted === OMIT) throw new Error("Top-level history emission omitted");
                    result.push(emitted);
                }
            } else {
                if (Object.hasOwn(action, "when_present")
                    && atPath(row, path(action.when_present)) === OMIT) continue;
                const emitted = evaluate(action.emit, row);
                if (emitted === OMIT) throw new Error("Top-level history emission omitted");
                result.push(emitted);
            }
        }
    }
    return result;
}

function resolveEndpoint(
    endpointUrl: string, registryPath: string = DEFAULT_REGISTRY,
): { rule: unknown; input: "input" | "messages" } {
    const url = new URL(text(endpointUrl, "endpoint_url"));
    if (url.protocol !== "https:" && url.protocol !== "http:")
        throw new Error("endpoint_url must use http or https");
    if (!isAbsolute(registryPath))
        throw new Error("protocol_registry_path must be absolute");
    const registry = record(JSON.parse(readFileSync(registryPath, "utf8")), "protocol registry");
    if (!Array.isArray(registry.routes)) throw new Error("protocol registry routes must be an array");
    const matches = registry.routes
        .map(route => record(route, "protocol route"))
        .filter(route => {
            if (typeof route.url === "string") return route.url === url.href;
            return route.host === url.hostname && typeof route.suffix === "string"
                && url.pathname.endsWith(route.suffix);
        });
    if (matches.length !== 1) throw new Error("endpoint_url must resolve to exactly one protocol");
    const route = matches[0];
    const protocolName = text(route.protocol, "protocol name");
    const protocols = record(registry.protocols, "protocol registry.protocols");
    const protocol = record(protocols[protocolName], "selected protocol");
    const request = record(protocol.request, "protocol.request");
    const endpointKind = text(request.endpoint, "protocol.request.endpoint");
    const ruleFile = text(protocol.history, "protocol.history");
    const resolved = isAbsolute(ruleFile) ? ruleFile : resolve(dirname(registryPath), ruleFile);
    const history = record(JSON.parse(readFileSync(resolved, "utf8")), "history rules");
    if (!Object.hasOwn(history, endpointKind))
        throw new Error(`History rules do not support endpoint ${endpointKind}`);
    const field = text(request.input, "protocol.request.input");
    if (field !== "input" && field !== "messages")
        throw new Error(`Unsupported request history field: ${field}`);
    return { rule: history[endpointKind], input: field };
}

export function historyRuleForUrl(endpointUrl: string, registryPath?: string): unknown {
    return resolveEndpoint(endpointUrl, registryPath).rule;
}

/** Fail before sending an invalid replay to a vendor. No previous_response_id
 * is used by this History API, so every tool output must follow the call that
 * created it in the current full transcript. This is protocol-independent:
 * it accepts both flat Responses items and Chat Completions messages. */
export function assertLinkedFunctionOutputs(items: readonly unknown[]): void {
    const known = new Set<string>();
    const pending = new Set<string>();
    for (const [index, raw] of items.entries()) {
        const item = record(raw, `outgoing history[${index}]`);
        if (item.type === "function_call") {
            const id = text(item.call_id, "function_call.call_id");
            if (known.has(id))
                throw new Error(`Duplicate function_call identity in outgoing history: ${id}`);
            known.add(id);
            pending.add(id);
        } else if (item.type === "function_call_output") {
            const id = text(item.call_id, "function_call_output.call_id");
            if (!known.has(id))
                throw new Error(`Orphan function_call_output references unknown call_id: ${id}`);
            if (!pending.delete(id))
                throw new Error(`Duplicate function_call_output for call_id: ${id}`);
        }
        if (Array.isArray(item.tool_calls)) {
            for (const call of item.tool_calls) {
                const c = record(call, "chat tool call");
                const id = text(c.id, "chat tool call.id");
                if (known.has(id))
                    throw new Error(`Duplicate chat tool call identity in outgoing history: ${id}`);
                known.add(id);
                pending.add(id);
            }
        }
        if (item.role === "tool") {
            const id = text(item.tool_call_id, "chat tool.tool_call_id");
            if (!known.has(id))
                throw new Error(`Orphan tool result references unknown tool_call_id: ${id}`);
            if (!pending.delete(id))
                throw new Error(`Duplicate chat tool result for tool_call_id: ${id}`);
        }
    }
    // Native full-history replay has no previous_response_id. An unanswered
    // function call persisted by a cancelled/failed Send must never be sent
    // as though it had a corresponding output: the provider rejects that
    // transcript later with "No tool output found for function call ...".
    // Only validate at the outgoing protocol boundary, not when reading raw
    // or normalized in-flight diagnostics.
    if (pending.size)
        throw new Error(`Missing tool output for function call: ${[...pending].join(", ")}`);
}

export function decodeCanonicalForEndpoint(
    messages: readonly unknown[], endpointUrl: string, registryPath?: string,
): { messages: unknown[] } | { input: unknown[] } {
    const { rule, input } = resolveEndpoint(endpointUrl, registryPath);
    const result = convertCanonicalHistory(messages, rule);
    assertLinkedFunctionOutputs(result);
    if (input === "input") return { input: result };
    return { messages: result };
}
