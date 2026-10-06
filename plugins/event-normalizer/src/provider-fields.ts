import type { Result } from "./tool-state.js";
import type { SessionEvent } from "./response-state.js";
import { aliasedString, aliasedValue, objectValue } from "./aliases.js";
import { providerDeltas } from "./provider-delta.js";

export type NormalizedToolFragment = {
    index: number;
    id: string | null;
    type: string | null;
    name: string | null;
    argumentsText: string | null;
};

export type NormalizedProviderDelta = {
    reasoning: string | null;
    content: string | null;
    toolCalls: NormalizedToolFragment[];
};

function fail<T>(error: NonNullable<Result<T>["error"]>): Result<never> { return { value: null, error }; }

export function extractProviderFields(event: SessionEvent): Result<NormalizedProviderDelta[]> {
    const parsed = providerDeltas(event);
    if (parsed.error) return parsed;
    const output: NormalizedProviderDelta[] = [];
    for (const delta of parsed.value) {
        const reasoning = aliasedString(delta, "reasoning"); if (reasoning.error) return fail(reasoning.error);
        const content = aliasedString(delta, "content"); if (content.error) return fail(content.error);
        const calls = aliasedValue(delta, "tool_calls"); if (calls.error) return fail(calls.error);
        const toolCalls: NormalizedToolFragment[] = [];
        if (Array.isArray(calls.value)) for (const rawCall of calls.value) {
            const call = objectValue(rawCall); if (!call) continue;
            const index = aliasedValue(call, "tool_index"); if (index.error) return fail(index.error);
            if (!Number.isSafeInteger(index.value) || Number(index.value) < 0) continue;
            const id = aliasedString(call, "tool_id"); if (id.error) return fail(id.error);
            const type = aliasedString(call, "tool_type"); if (type.error) return fail(type.error);
            const fnValue = aliasedValue(call, "tool_function"); if (fnValue.error) return fail(fnValue.error);
            const fn = objectValue(fnValue.value);
            const name = fn ? aliasedString(fn, "tool_name") : { value: null, error: null }; if (name.error) return fail(name.error);
            const args = fn ? aliasedString(fn, "tool_arguments") : { value: null, error: null }; if (args.error) return fail(args.error);
            toolCalls.push({ index: Number(index.value), id: id.value, type: type.value, name: name.value, argumentsText: args.value });
        }
        output.push({ reasoning: reasoning.value, content: content.value, toolCalls });
    }
    return { value: output, error: null };
}
