/** Provider-neutral text-delta interpreter. SSE framing and tokenization are
 * outside this library: one call consumes one already-decoded JSON event.
 */
export type TokenChannel = "content" | "reasoning"
export type TokenDelta = {
  channel: TokenChannel
  text: string
  scope: string
}
export type ParseTokenError = {
  source: "parse_token"
  operation: "compile_rules" | "parse_delta"
  type: "validation_error" | "protocol_error"
  message: string
  data: Record<string, unknown>[]
  causes: []
}

type Path = readonly (string | number)[]
type GroupPath = readonly (string | number | "*")[]
type Condition = { path: Path; equals?: unknown; exists?: true }
type Selector = {
  channel: TokenChannel
  group: GroupPath
  value: Path
  when: readonly Condition[]
  whenGroup?: Condition
  unless?: Condition
  scope?: Path
}
type Profile = { vendor: string; endpoint: string; selectors: readonly Selector[] }
type Group = { value: unknown; index?: number }

function fail(operation: ParseTokenError["operation"], type: ParseTokenError["type"],
  message: string, data: Record<string, unknown> = {}): never {
  throw { source: "parse_token", operation, type, message, data: [data], causes: [] } satisfies ParseTokenError
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function path(value: unknown, field: string, wildcard: boolean): Path {
  if (!Array.isArray(value) || value.some(step =>
    !(typeof step === "string" && step.length > 0
      && (wildcard || step !== "*") || Number.isSafeInteger(step) && step >= 0)))
    fail("compile_rules", "validation_error", "Invalid selector path", { field })
  return value as Path
}

function condition(value: unknown, field: string): Condition {
  if (!record(value)) fail("compile_rules", "validation_error", "Invalid condition", { field })
  const selected = path(value.path, field + ".path", false)
  if (selected.length === 0) fail("compile_rules", "validation_error", "Empty condition path", { field })
  const equals = Object.hasOwn(value, "equals")
  const exists = value.exists === true
  if (equals === exists)
    fail("compile_rules", "validation_error", "Condition must specify exactly one predicate", { field })
  return equals ? { path: selected, equals: value.equals } : { path: selected, exists: true }
}

function selector(value: unknown): Selector {
  if (!record(value) || (value.channel !== "content" && value.channel !== "reasoning"))
    fail("compile_rules", "validation_error", "Invalid channel", { value })
  const group = path(value.group, "group", true)
  const text = path(value.value, "value", false)
  if (text.length === 0) fail("compile_rules", "validation_error", "Empty value path")
  const when = value.when === undefined ? [] : Array.isArray(value.when)
    ? value.when.map((item: unknown) => condition(item, "when"))
    : fail("compile_rules", "validation_error", "when must be an array")
  const whenGroup = value.when_group === undefined ? undefined : condition(value.when_group, "when_group")
  const unless = value.unless === undefined ? undefined : condition(value.unless, "unless")
  const scope = value.scope === undefined ? undefined : path(value.scope, "scope", false)
  return { channel: value.channel, group, value: text, when, whenGroup, unless, scope }
}

function read(value: unknown, selected: Path): unknown {
  let current = value
  for (const step of selected) {
    if (typeof step === "string") {
      if (!record(current) || !Object.hasOwn(current, step)) return undefined
      current = current[step]
    } else {
      if (!Array.isArray(current) || step >= current.length) return undefined
      current = current[step]
    }
  }
  return current
}

function matches(rule: Condition, value: unknown): boolean {
  const selected = read(value, rule.path)
  if (Object.hasOwn(rule, "exists")) return selected !== undefined && selected !== null
  return selected === rule.equals
}

function groups(input: unknown, steps: GroupPath): Group[] {
  let result: Group[] = [{ value: input }]
  for (const step of steps) {
    const next: Group[] = []
    for (const group of result) {
      if (step === "*") {
        if (!Array.isArray(group.value))
          fail("parse_delta", "protocol_error", "Expected array at wildcard", { step })
        group.value.forEach((value: unknown, index: number) =>
          next.push({ value, index: group.index ?? index }))
      } else {
        const selected = read(group.value, [step])
        if (selected !== undefined && selected !== null)
          next.push({ value: selected, index: group.index })
      }
    }
    result = next
  }
  return result
}

/** Compile once. A missing/duplicate vendor or invalid rule is an error,
 * never an implicit OpenAI-compatible fallback.
 */
export function createTokenDeltaParser(document: unknown) {
  if (!record(document) || document.version !== 1 || !Array.isArray(document.profiles))
    fail("compile_rules", "validation_error", "Expected token DSL version 1")
  const profiles = new Map<string, Profile>()
  for (const candidate of document.profiles) {
    if (!record(candidate) || typeof candidate.vendor !== "string" || !candidate.vendor
      || typeof candidate.endpoint !== "string" || !candidate.endpoint
      || !Array.isArray(candidate.selectors) || candidate.selectors.length === 0)
      fail("compile_rules", "validation_error", "Invalid vendor/endpoint profile")
    const key = JSON.stringify([candidate.vendor, candidate.endpoint])
    if (profiles.has(key))
      fail("compile_rules", "validation_error", "Duplicate vendor/endpoint profile", {
        vendor: candidate.vendor, endpoint: candidate.endpoint,
      })
    profiles.set(key, {
      vendor: candidate.vendor,
      endpoint: candidate.endpoint,
      selectors: candidate.selectors.map(selector),
    })
  }
  if (profiles.size === 0) fail("compile_rules", "validation_error", "No profiles configured")

  return {
    /** One JSON SSE payload => zero or more ordered text fragments.
     * Scope is provider output_index / content index / array choice index,
     * defaulting to 0. Caller keys running output by (request, scope, channel).
     */
    parse(vendor: string, endpoint: string, payload: unknown): TokenDelta[] {
      const profile = profiles.get(JSON.stringify([vendor, endpoint]))
      if (!profile) fail("parse_delta", "validation_error", "Unregistered vendor/endpoint", { vendor, endpoint })
      if (!record(payload))
        fail("parse_delta", "protocol_error", "Expected decoded SSE JSON object", { vendor, endpoint })
      const fragments: TokenDelta[] = []
      for (const rule of profile.selectors) {
        if (!rule.when.every(marker => matches(marker, payload))) continue
        for (const group of groups(payload, rule.group)) {
          if (rule.whenGroup && !matches(rule.whenGroup, group.value)) continue
          if (rule.unless && matches(rule.unless, group.value)) continue
          const text = read(group.value, rule.value)
          if (text === undefined || text === null || text === "") continue
          if (typeof text !== "string")
            fail("parse_delta", "protocol_error", "Matched text delta must be a string",
              { vendor, endpoint, channel: rule.channel })
          const fromPayload = rule.scope === undefined ? undefined : read(payload, rule.scope)
          if (fromPayload !== undefined && fromPayload !== null
            && typeof fromPayload !== "string" && !Number.isSafeInteger(fromPayload))
            fail("parse_delta", "protocol_error", "Delta scope must be an integer or string",
              { vendor, endpoint })
          const scope = fromPayload === undefined || fromPayload === null
            ? String(group.index ?? 0) : String(fromPayload)
          fragments.push({ channel: rule.channel, text, scope })
        }
      }
      return fragments
    },
  }
}
