import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
    AppendConversationArrayInput,
    AppendConversationInput,
    ConversationRepository,
    ConversationValue,
    DeleteConversationArrayInput,
    DeleteConversationInput,
    InsertConversationArrayInput,
    GetConversationInput,
    SetActiveConversationInput,
    ConversationStorage,
    RepoState,
} from "./types.js";

const pluginDirectory = dirname(fileURLToPath(import.meta.url));
export const conversationTomlPath = resolve(pluginDirectory, "../../../configs/conversation.toml");

let mutationTail: Promise<void> = Promise.resolve();

function serializeMutation<T>(operation: () => Promise<T>): Promise<T> {
    const previous = mutationTail;
    let release!: () => void;
    mutationTail = new Promise<void>((done) => { release = done; });
    return previous.then(operation).finally(release);
}

function newlineOf(text: string): string {
    return text.includes("\r\n") ? "\r\n" : "\n";
}

function quote(value: string): string {
    return JSON.stringify(value);
}

function parseQuoted(value: string, field: string): string {
    try {
        const parsed: unknown = JSON.parse(value);
        if (typeof parsed !== "string") throw new Error("not a string");
        return parsed;
    } catch (cause) {
        throw new Error(`invalid TOML string for ${field}`, { cause });
    }
}

function requireKey(value: string, field: string): void {
    if (value.length === 0 || value.includes("\r") || value.includes("\n") || value.includes('"')) {
        throw new Error(`${field} must be a non-empty TOML-safe key without quotes or line breaks`);
    }
}

type Span = { start: number; end: number; id: string };

function tableSpans(text: string, prefix: string): Span[] {
    const headers = [...text.matchAll(/^\[([^\r\n]+)\]\s*$/gm)];
    const spans: Span[] = [];
    for (let index = 0; index < headers.length; ++index) {
        const header = headers[index]!;
        const matched = header[1]!.match(new RegExp(`^${prefix}\\."([^"\\r\\n]+)"$`));
        if (matched === null) continue;
        spans.push({
            start: header.index!,
            end: headers[index + 1]?.index ?? text.length,
            id: matched[1]!,
        });
    }
    return spans;
}

function findSpan(text: string, prefix: string, id: string): Span {
    const matches = tableSpans(text, prefix).filter((span) => span.id === id);
    if (matches.length === 0) throw new Error(`${prefix} not found: ${id}`);
    if (matches.length !== 1) throw new Error(`${prefix} is duplicated: ${id}`);
    return matches[0]!;
}

function replaceSpan(text: string, span: Span, rendered: string): string {
    const newline = newlineOf(text);
    const suffix = text.slice(span.end).replace(/^(?:\r?\n)+/, "");
    return text.slice(0, span.start) + rendered + newline + newline + suffix;
}

function appendBlock(text: string, rendered: string): string {
    const newline = newlineOf(text);
    const prefix = text.endsWith(newline) ? text : text + newline;
    const separator = prefix.endsWith(newline + newline) ? "" : newline;
    return prefix + separator + rendered + newline;
}

function rootTableSpan(text: string, table: string): { start: number; end: number } | null {
    const headers = [...text.matchAll(/^\[([^\r\n]+)\]\s*$/gm)];
    const index = headers.findIndex((header) => header[1] === table);
    if (index < 0) return null;
    return {
        start: headers[index]!.index!,
        end: headers[index + 1]?.index ?? text.length,
    };
}

async function mutateFile<T>(
    path: string,
    operation: (text: string) => { text: string; value: T },
): Promise<T> {
    return serializeMutation(async () => {
        const current = await readFile(path, "utf8");
        const changed = operation(current);
        await writeFile(path, changed.text, "utf8");
        return changed.value;
    });
}

function clearRootValue(text: string, table: string, field: string, value: string): { text: string; cleared: boolean } {
    const span = rootTableSpan(text, table);
    if (span === null) return { text, cleared: false };
    const root = text.slice(span.start, span.end);
    const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const current = root.match(new RegExp(`^([ \\t]*${escaped}[ \\t]*=[ \\t]*)("(?:\\\\.|[^"\\r\\n])*")[ \\t]*$`, "m"));
    if (current === null || parseQuoted(current[2]!, field) !== value) return { text, cleared: false };
    const replacement = root.replace(current[0], `${current[1]}""`);
    return {
        text: text.slice(0, span.start) + replacement + text.slice(span.end),
        cleared: true,
    };
}

function conversationList(block: string, field: "internal_repo" | "external_repo"): Array<{ path: string; access: ConversationRepository["access"] }> {
    const match = block.match(new RegExp(`^\\s*${field}\\s*=\\s*\\[([\\s\\S]*?)^\\s*\\]\\s*$`, "m"));
    if (match === null) throw new Error(`conversation array is missing or invalid: ${field}`);
    const body = match[1]!;
    const pattern = /\{\s*path\s*=\s*("(?:\\.|[^"\r\n])*")\s*,\s*access\s*=\s*("(?:\\.|[^"\r\n])*")\s*\}/g;
    const result: Array<{ path: string; access: ConversationRepository["access"] }> = [];
    let residue = "";
    let cursor = 0;
    for (const entry of body.matchAll(pattern)) {
        residue += body.slice(cursor, entry.index);
        cursor = entry.index! + entry[0].length;
        result.push({
            path: parseQuoted(entry[1]!, `${field}.path`),
            access: parseQuoted(entry[2]!, `${field}.access`) as ConversationRepository["access"],
        });
    }
    residue += body.slice(cursor);
    if (residue.replace(/[\s,]/g, "").length !== 0) throw new Error(`unsupported content in ${field}`);
    return result;
}

function conversationScalar(block: string, field: string): string {
    const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = block.match(new RegExp(`^\\s*${escaped}\\s*=\\s*("(?:\\\\.|[^"\\r\\n])*")\\s*$`, "m"));
    if (match === null) throw new Error(`conversation field is missing or invalid: ${field}`);
    return parseQuoted(match[1]!, field);
}

function parseConversation(text: string, span: Span): ConversationValue {
    const block = text.slice(span.start, span.end);
    const sandbox = block.match(/^\s*sandbox\s*=\s*\{\s*registry_mode\s*=\s*("(?:\\.|[^"\r\n])*")\s*\}\s*$/m);
    if (sandbox === null) throw new Error("conversation sandbox mode is missing or invalid");
    const registryMode = parseQuoted(sandbox[1]!, "sandbox.registry_mode");
    if (registryMode !== "refresh" && registryMode !== "reconcile") {
        throw new Error(`invalid conversation sandbox registry mode: ${registryMode}`);
    }
    return {
        conversation_id: span.id,
        sandbox: { registry_mode: registryMode },
        access_defauls: conversationScalar(block, "access_defauls") as ConversationValue["access_defauls"],
        db_path: conversationScalar(block, "db_path"),
        internal_repo: conversationList(block, "internal_repo"),
        external_repo: conversationList(block, "external_repo"),
    };
}

function storageValue(text: string): ConversationStorage {
    const span = rootTableSpan(text, "storage");
    if (span === null) throw new Error("storage table is missing");
    const block = text.slice(span.start, span.end);
    return {
        conversation_db_directory: conversationScalar(block, "conversation_db_directory"),
    };
}

function setRootString(text: string, table: string, field: string, value: string): string {
    const span = rootTableSpan(text, table);
    if (span === null) {
        const newline = newlineOf(text);
        const rendered = `[${table}]${newline}${field} = ${quote(value)}${newline}${newline}`;
        const child = [...text.matchAll(new RegExp(`^\\[${table}\\.`, "gm"))][0];
        if (child !== undefined) {
            return text.slice(0, child.index) + rendered + text.slice(child.index);
        }
        const prefix = text.endsWith(newline) ? text : text + newline;
        return prefix + (prefix.endsWith(newline + newline) ? "" : newline) + rendered;
    }
    const root = text.slice(span.start, span.end);
    const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const current = root.match(new RegExp(`^([ \\t]*${escaped}[ \\t]*=[ \\t]*)("(?:\\\\.|[^"\\r\\n])*")[ \\t]*$`, "m"));
    if (current === null) throw new Error(`${table}.${field} is missing or invalid`);
    const replacement = root.replace(current[0], `${current[1]}${quote(value)}`);
    return text.slice(0, span.start) + replacement + text.slice(span.end);
}

function validateConversation(value: ConversationValue): void {
    requireKey(value.conversation_id, "conversation_id");
    const paths = new Set<string>();
    for (const repo of [...value.internal_repo, ...value.external_repo]) {
        if (paths.has(repo.path)) throw new Error(`conversation repository path is duplicated: ${repo.path}`);
        paths.add(repo.path);
    }
}

function renderConversationArray(
    name: "internal_repo" | "external_repo",
    values: Array<{ path: string; access: ConversationRepository["access"] }>,
    newline: string,
): string {
    const lines = [`${name} = [`];
    for (const repo of values) lines.push(`    { path = ${quote(repo.path)}, access = ${quote(repo.access)} },`);
    lines.push("]");
    return lines.join(newline);
}

function renderConversation(value: ConversationValue, newline: string): string {
    validateConversation(value);
    return [
        `[conversation.${quote(value.conversation_id)}]`,
        `sandbox = { registry_mode = ${quote(value.sandbox.registry_mode)} }`,
        `access_defauls = ${quote(value.access_defauls)}`,
        `db_path = ${quote(value.db_path)}`,
        "# access = \"default\" dùng giá trị của access_defauls.",
        renderConversationArray("internal_repo", value.internal_repo, newline),
        renderConversationArray("external_repo", value.external_repo, newline),
    ].join(newline);
}

function conversationArray(value: ConversationValue, state: RepoState): Array<{ path: string; access: ConversationRepository["access"] }> {
    return state === "internal" ? value.internal_repo : value.external_repo;
}

export function appendConversation(input: AppendConversationInput): Promise<{ conversation_id: string }> {
    return mutateFile(conversationTomlPath, (text) => {
        if (tableSpans(text, "conversation").some((span) => span.id === input.conversation_id)) {
            throw new Error(`conversation already exists: ${input.conversation_id}`);
        }
        return {
            text: appendBlock(text, renderConversation(input, newlineOf(text))),
            value: { conversation_id: input.conversation_id },
        };
    });
}

export function appendConversationArray(input: AppendConversationArrayInput): Promise<{ conversation_id: string; path: string }> {
    return mutateFile(conversationTomlPath, (text) => {
        const span = findSpan(text, "conversation", input.conversation_id);
        const conversation = parseConversation(text, span);
        if ([...conversation.internal_repo, ...conversation.external_repo].some((repo) => repo.path === input.repository.path)) {
            throw new Error(`conversation repository already exists: ${input.repository.path}`);
        }
        conversationArray(conversation, input.repository.state).push({
            path: input.repository.path,
            access: input.repository.access,
        });
        return {
            text: replaceSpan(text, span, renderConversation(conversation, newlineOf(text))),
            value: { conversation_id: input.conversation_id, path: input.repository.path },
        };
    });
}

export function insertConversationArray(input: InsertConversationArrayInput): Promise<{ conversation_id: string; path: string }> {
    return mutateFile(conversationTomlPath, (text) => {
        const span = findSpan(text, "conversation", input.conversation_id);
        const conversation = parseConversation(text, span);
        if ([...conversation.internal_repo, ...conversation.external_repo].some((repo) => repo.path === input.repository.path)) {
            throw new Error(`conversation repository already exists: ${input.repository.path}`);
        }
        const list = conversationArray(conversation, input.repository.state);
        const index = list.findIndex((repo) => repo.path === input.after_path);
        if (index < 0) throw new Error(`conversation repository insertion anchor not found: ${input.after_path}`);
        list.splice(index + 1, 0, { path: input.repository.path, access: input.repository.access });
        return {
            text: replaceSpan(text, span, renderConversation(conversation, newlineOf(text))),
            value: { conversation_id: input.conversation_id, path: input.repository.path },
        };
    });
}

export function deleteConversationArray(input: DeleteConversationArrayInput): Promise<{ conversation_id: string; path: string }> {
    return mutateFile(conversationTomlPath, (text) => {
        const span = findSpan(text, "conversation", input.conversation_id);
        const conversation = parseConversation(text, span);
        const list = conversationArray(conversation, input.state);
        const index = list.findIndex((repo) => repo.path === input.path);
        if (index < 0) throw new Error(`conversation repository not found: ${input.path}`);
        list.splice(index, 1);
        return {
            text: replaceSpan(text, span, renderConversation(conversation, newlineOf(text))),
            value: { conversation_id: input.conversation_id, path: input.path },
        };
    });
}

export function deleteConversation(input: DeleteConversationInput): Promise<{ conversation_id: string; active_cleared: boolean }> {
    return mutateFile(conversationTomlPath, (text) => {
        const span = findSpan(text, "conversation", input.conversation_id);
        const without = text.slice(0, span.start) + text.slice(span.end).replace(/^(?:\r?\n)+/, "");
        const cleared = clearRootValue(without, "conversation", "active_id", input.conversation_id);
        return {
            text: cleared.text,
            value: { conversation_id: input.conversation_id, active_cleared: cleared.cleared },
        };
    });
}

export async function getConversation(input: GetConversationInput): Promise<ConversationValue> {
    const text = await readFile(conversationTomlPath, "utf8");
    return parseConversation(text, findSpan(text, "conversation", input.conversation_id));
}

export async function getStorage(): Promise<ConversationStorage> {
    const text = await readFile(conversationTomlPath, "utf8");
    return storageValue(text);
}

export function setActiveConversation(input: SetActiveConversationInput): Promise<{ conversation_id: string }> {
    return mutateFile(conversationTomlPath, (text) => {
        findSpan(text, "conversation", input.conversation_id);
        return {
            text: setRootString(text, "conversation", "active_id", input.conversation_id),
            value: { conversation_id: input.conversation_id },
        };
    });
}
