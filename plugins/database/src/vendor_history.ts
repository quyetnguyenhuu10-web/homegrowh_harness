import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isJsonObject } from "./json_object.js";

/**
 * HH-DB-CANONICAL-20261010: Plugin-only counterpart of the formally modelled
 * HistoryRuleJson interpreter. The vendor selection is DATA (URL -> registry
 * rule), not a branch in Session. This TypeScript implementation still needs
 * conformance tests against the Lean fixtures; formal proof is not automatic.
 */
type ObjectValue = Record<string, unknown>;
type Path = readonly (string | number)[];
const DEFAULT_REGISTRY = fileURLToPath(
    new URL("../../../configs/model_protocol.json", import.meta.url),
);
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

function evaluate(expr: unknown, input: unknown, remaining = 32): unknown {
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
    const fields = record(rule.object, "history expression.object");
    const output: ObjectValue = {};
    for (const [key, child] of Object.entries(fields)) {
        const value = evaluate(child, input, remaining - 1);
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
            if (Object.hasOwn(action, "each")) {
                const collection = atPath(row, path(action.each));
                if (collection === OMIT) continue;
                if (!Array.isArray(collection))
                    throw new TypeError("History rule each must select an array");
                for (const item of collection) {
                    const emitted = evaluate(action.emit, item);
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
