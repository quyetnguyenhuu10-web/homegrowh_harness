import type { Result } from "./tool-state.js";
import type { SessionEvent } from "./response-state.js";
import { aliasedString, objectValue } from "./aliases.js";
import { extractProviderFields } from "./provider-fields.js";

function failure(message: string, data: unknown[] = []): Result<never> {
    return { value: null, error: { source: "event-normalizer", operation: "extract_response_text",
        type: "schema_error", message, data, causes: [] } };
}

export function extractResponseText(event: SessionEvent): Result<string | null> {
    if (event === null || typeof event !== "object" || Array.isArray(event)) {
        return failure("Event must be an object", [{ event }]);
    }

    const data = objectValue(event.data);
    if (data !== null) {
        const content = aliasedString(data, "content");
        if (content.error) return content;
        if (content.value !== null) return content;
        const reasoning = aliasedString(data, "reasoning");
        if (reasoning.error) return reasoning;
        if (reasoning.value !== null) return reasoning;
    }

    const parsed = extractProviderFields(event);
    if (parsed.error) return parsed;
    const parts = parsed.value.map(delta => delta.content ?? delta.reasoning ?? "");
    return { value: parts.join("") || null, error: null };
}
