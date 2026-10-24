import { createHmac } from "node:crypto";

const turnMetadataField = "x-codex-turn-metadata";

function invalid(message) {
  return Object.assign(new Error(message), { status: 400 });
}

/**
 * Compatibility identity for browser-only mode, never an authorization claim.
 * The last human instruction plus its preceding history is a stable turn anchor:
 * tool results appended after it do not change this identity.
 *
 * We do NOT claim any Codex sandbox/workspace authority, and Full/MCP mode must
 * obtain its own proper, proven identity and tool ownership from the host.
 */
export function withBrowserTurnIdentity(body, secret) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("Responses request is not an object");
  if (body.client_metadata?.[turnMetadataField] != null) {
    // Caller-supplied native metadata has its own semantics. Never impersonate,
    // overwrite or synthesize rights from it.
    return body;
  }

  const input = typeof body.input === "string"
    ? [{ type: "message", role: "user", content: body.input }]
    : body.input;
  if (!Array.isArray(input) || input.length === 0) {
    throw invalid("ChatGPT Web requires a canonical user instruction in Responses input");
  }
  let index = -1;
  for (let i = input.length - 1; i >= 0; i--) {
    if (input[i]?.role === "user" && (input[i].type === undefined || input[i].type === "message")) {
      index = i;
      break;
    }
  }
  if (index < 0) throw invalid("ChatGPT Web request has no current user instruction");

  const canonical = input.slice(0, index + 1).map((value, i) => {
    if (i !== index || !value || typeof value !== "object" || Array.isArray(value)) return value;
    const { id: _existingId, internal_chat_message_metadata_passthrough: _native, ...ordinary } = value;
    return ordinary;
  });
  const digest = createHmac("sha256", secret)
    .update(JSON.stringify({ model: body.model, instructions: body.instructions ?? null, input: canonical }))
    .digest("hex");
  const turnId = "hhweb_" + digest.slice(0, 40);
  const active = input[index];
  if (active.id !== undefined || active.internal_chat_message_metadata_passthrough?.turn_id !== undefined) {
    throw invalid("Unowned user message identity cannot be rewritten by ChatGPT Web provider");
  }
  const next = input.map((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    if (i !== index) return item;
    return {
      ...item,
      type: "message",
      id: "hhmsg_" + digest.slice(0, 32),
      internal_chat_message_metadata_passthrough: {
        ...item.internal_chat_message_metadata_passthrough,
        turn_id: turnId,
      },
    };
  });
  return {
    ...body,
    input: next,
    client_metadata: {
      ...body.client_metadata,
      [turnMetadataField]: JSON.stringify({
        thread_id: turnId,
        turn_id: turnId,
        request_kind: "turn",
      }),
    },
  };
}
