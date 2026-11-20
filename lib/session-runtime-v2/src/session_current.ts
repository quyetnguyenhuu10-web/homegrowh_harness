import { failure, makeError, success } from "./error.shared_leaf.js";
import type { Result } from "./error.contract.js";
import type { SessionCurrent } from "./session_current.contract.js";


export type { OpenAIUserMessage } from "./session_current.contract.js";

export type { SessionCurrent } from "./session_current.contract.js";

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
