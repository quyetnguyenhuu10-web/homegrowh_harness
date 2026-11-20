const hidden = "[REDACTED]"
const sensitive = (key: string) => /^(?:authorization|proxyauthorization|apikey|xapikey|accesskey|accesstoken|refreshtoken|idtoken|password|clientsecret|secret|token|credentials|cookie|setcookie)$/
  .test(key.toLowerCase().replace(/[^a-z0-9]/g, ""))

function snapshot(value: unknown, key = ""): unknown {
  if (sensitive(key)) return hidden
  if (Array.isArray(value)) return value.map(item => snapshot(item))
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, snapshot(item, name)]))
  if (typeof value === "string" && /(?:^|_)(?:url|endpoint)$/.test(key)
    && /^https?:\/\//i.test(value)) {
    const url = new URL(value)
    let changed = false
    if (url.username || url.password) { url.username = ""; url.password = ""; changed = true }
    for (const name of new Set(url.searchParams.keys())) if (sensitive(name)) {
      url.searchParams.set(name, hidden)
      changed = true
    }
    return changed ? url.href : value
  }
  return value
}

/** Audit metadata only: not a model message, UI row or another Session config
 * authority. Keep opaque credential_signature references, never secret values. */
export function sessionConfigEvent(conversationId: string, sendId: string,
  config: Record<string, unknown>, sequence: number | bigint,
  timestampMs: number | bigint = Date.now()) {
  return { kind: "event", sequence, timestamp_ms: timestampMs, level: 2,
    source: "chat_workspace", type: "session_config",
    references: [{ type: "conversation_id", value: conversationId },
      { type: "desktop_run_id", value: sendId }, { type: "input_id", value: sendId }],
    data: { version: 1, config: snapshot(config) } }
}
