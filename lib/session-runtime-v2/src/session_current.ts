import { failure, makeError, success, type Result } from "./error.shared_leaf.js";

export type OpenAIUserMessage = {
    role: "user";
    content: string;
};

export type SessionCurrent = {
    messages: [OpenAIUserMessage];
};

export function sessionCurrentFromText(text: unknown): Result<SessionCurrent> {
    if (typeof text !== "string") {
        return failure(makeError(
            "session_current_from_text",
            "validation_error",
            "text must be a string",
            [{ field: "text", value: text ?? null }],
        ));
    }

    return success({
        messages: [{ role: "user", content: text }],
    });
}
