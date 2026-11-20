import type { ChatInput } from "./ui-contract.js"
import type { ModelOption } from "../lib/model-api.contract.js";
import type { RuntimeEvent } from "../runtime.js"

let lastUserSequence = 0n

export function userEvent(input: ChatInput, model: ModelOption, conversationId: string): RuntimeEvent {
  const timestamp = BigInt(Date.now())
  const sequence = timestamp > lastUserSequence ? timestamp : lastUserSequence + 1n
  lastUserSequence = sequence
  return {
    kind: "event",
    sequence,
    timestamp_ms: timestamp,
    source: "host_cli",
    level: 2,
    type: "user_message",
    references: [{ type: "conversation_id", value: conversationId }],
    data: {
      content: input.text,
      input_id: input.id,
      provider: model.provider,
      model_id: model.model_id,
    },
  }
}

