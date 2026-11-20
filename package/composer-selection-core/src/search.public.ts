import type {ModelItem} from './types.js'
function normalized(value: string): string {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
}

function subsequence(needle: string, haystack: string): boolean {
  let index = 0
  for (const character of haystack) {
    if (character === needle[index]) index++
    if (index === needle.length) return true
  }
  return index === needle.length
}

/** Search name, ID, provider and description without hiding configured models. */
export function searchModels<M extends ModelItem>(models: readonly M[], text: string): M[] {
  const tokens = normalized(text.trim()).split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return [...models]
  return models.filter((model) => {
    const fields = [model.name, model.model_id, model.provider, model.description ?? ""].map(normalized)
    return tokens.every((token) => fields.some((field) =>
      field.includes(token) || subsequence(token, field)))
  })
}
