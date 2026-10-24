import type { ModelMenuItem } from "../chat_container/types.js"
export type { ModelMenuItem }

const normalize = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
const subsequence = (needle: string, haystack: string): boolean => {
  let index = 0
  for (const char of haystack) {
    if (char === needle[index]) index++
    if (index === needle.length) return true
  }
  return index === needle.length
}
/** Exactly the TUI's name/ID/provider/description match rules. */
export function searchModels(models: readonly ModelMenuItem[], text: string): ModelMenuItem[] {
  const tokens = normalize(text.trim()).split(/\s+/).filter(Boolean)
  if (!tokens.length) return [...models]
  return models.filter((model) => {
    const fields = [model.name, model.model_id, model.provider, model.description ?? ""].map(normalize)
    return tokens.every((token) => fields.some((field) => field.includes(token) || subsequence(token, field)))
  })
}
