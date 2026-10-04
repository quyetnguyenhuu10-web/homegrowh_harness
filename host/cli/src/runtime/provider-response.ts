import type { RuntimeEvent } from "./types.js"
import { objectValue } from "./value.js"

type ResponseText = {
  content: string
  reasoning: string
}

function streamId(event: RuntimeEvent) {
  return event.references.find((reference) => reference.type === "stream_id")?.value ?? "provider"
}

export class ProviderResponseCollector {
  #responses = new Map<string, ResponseText>()
  #lastFinished: ResponseText | null = null

  event(event: RuntimeEvent) {
    if (event.source !== "provider") return
    const data = objectValue(event.data)
    if (data?.phase !== "request") return
    const id = streamId(event)

    if (event.type === "data" && typeof data.raw === "string" && data.raw !== "[DONE]") {
      let root: Record<string, unknown> | null = null
      try { root = objectValue(JSON.parse(data.raw)) } catch {}
      if (!Array.isArray(root?.choices)) return
      const response = this.#responses.get(id) ?? { content: "", reasoning: "" }
      for (const rawChoice of root.choices) {
        const choice = objectValue(rawChoice)
        const delta = objectValue(choice?.delta)
        if (typeof delta?.reasoning_content === "string") response.reasoning += delta.reasoning_content
        if (typeof delta?.content === "string") response.content += delta.content
      }
      this.#responses.set(id, response)
      return
    }

    if (event.type === "finished") {
      const response = this.#responses.get(id) ?? { content: "", reasoning: "" }
      this.#lastFinished = { ...response }
    }
  }

  finalAssistantMessage(): Record<string, unknown> | null {
    const response = this.#lastFinished
    if (!response || (!response.content && !response.reasoning)) return null
    return {
      role: "assistant",
      content: response.content,
      ...(response.reasoning ? { reasoning_content: response.reasoning } : {}),
    }
  }
}
