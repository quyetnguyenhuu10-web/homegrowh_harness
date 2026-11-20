type Json = Record<string, any>
export type QuotaEntry = {
  key: string; name: string; category: "weekly" | "session" | "model"
  remainingPercent: number; resetAt: string | null
}
export type QuotaResult = {
  plan: string | null; entries: QuotaEntry[]; warnings: QuotaError[]
}
export type QuotaError = {
  source: string; operation: string; type: string; message: string;
  data: unknown[]; causes: QuotaError[]
}
const BASE = "https://daily-cloudcode-pa.googleapis.com"
const LOAD = "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist"
const MAX_MODELS = 256

function failure(operation: string, type: string, message: string,
  data: unknown[] = [], causes: QuotaError[] = []): QuotaError {
  return { source: "antigravity.quota", operation, type, message, data, causes }
}
function normalize(error: unknown, operation: string): QuotaError {
  const cause = error as Partial<QuotaError> | null
  if (cause && typeof cause.source === "string" && typeof cause.operation === "string" &&
      typeof cause.type === "string" && typeof cause.message === "string" &&
      Array.isArray(cause.data) && Array.isArray(cause.causes)) return cause as QuotaError
  // Don't include upstream errors, bodies or fetch error strings: they may contain secrets.
  return failure(operation, "dependency_error", "Antigravity quota request failed",
    [{ code: (error as { code?: unknown } | null)?.code ?? null, details_redacted: true }])
}
function percentage(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) return null
  return value * 100
}
function resetTime(value: unknown): string | null {
  if (typeof value !== "string") return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

export function parseWeeklyQuotaSummary(data: unknown): QuotaEntry[] {
  const source = data as Json | null
  const groups = Array.isArray(source?.groups) ? source.groups
    : Array.isArray(source?.quotaSummary?.groups) ? source.quotaSummary.groups : []
  const result: QuotaEntry[] = []
  const families = [
    { pattern: /argon/i, id: "gemini-argon", name: "Gemini 4 Argon" },
    { pattern: /gemini/i, id: "gemini", name: "Gemini" },
    { pattern: /claude|gpt/i, id: "claude-gpt", name: "Claude & GPT" },
  ]
  const seen = new Set<string>()
  for (const group of groups) {
    const name = typeof group?.displayName === "string" ? group.displayName : ""
    const family = families.find(item => item.pattern.test(name))
    if (!family || !Array.isArray(group.buckets)) continue
    for (const bucket of group.buckets) {
      if (!bucket || typeof bucket !== "object") continue
      const window = typeof bucket.window === "string" ? bucket.window.toLowerCase() : ""
      const label = String(bucket.bucketId ?? "") + " " + String(bucket.displayName ?? "")
      const weekly = window === "weekly" || /weekly/i.test(label)
      const session = window === "5h" || window === "daily" || /five hour|5h|daily/i.test(label)
      if (!weekly && !session) continue
      // A disabled weekly row is not a numeric 0% quota.
      if (weekly && bucket.disabled === true) continue
      const percent = bucket.disabled === true ? 0 : percentage(bucket.remainingFraction)
      if (percent === null) continue
      const category = weekly ? "weekly" : "session"
      const key = family.id + "-" + category
      if (seen.has(key)) continue
      seen.add(key)
      result.push({ key, category, name: family.name + (weekly ? " · Hằng tuần" : " · 5 giờ"),
        remainingPercent: percent, resetAt: resetTime(bucket.resetTime) })
    }
  }
  return result
}

export function parseModelQuota(data: unknown): QuotaEntry[] {
  const models = (data as Json | null)?.models
  if (!models || typeof models !== "object" || Array.isArray(models)) return []
  const all = Object.entries(models)
  if (all.length > MAX_MODELS) throw failure("parse_models", "protocol_error",
    "Antigravity returned too many model quota records", [{ count: all.length }])
  const result: QuotaEntry[] = []
  for (const [key, value] of all) {
    if (!/^(gemini|claude|gpt)-[a-z0-9.-]+$/i.test(key) || !value ||
        typeof value !== "object" || Array.isArray(value)) continue
    const info = value as Json
    if (info.isInternal === true) continue
    const percent = percentage(info.quotaInfo?.remainingFraction)
    // Never treat an absent remainingFraction as exhausted.
    if (percent === null) continue
    result.push({ key: "model:" + key, category: "model",
      name: typeof info.displayName === "string" && info.displayName.trim()
        ? info.displayName.trim() : key,
      remainingPercent: percent, resetAt: resetTime(info.quotaInfo.resetTime) })
  }
  return result
}

/** Read-only quota. The token comes from the existing auth owner and is never returned. */
export async function readAntigravityQuota({
  token, projectId, userAgent, fetchImpl = fetch,
}: { token: string; projectId: string | null; userAgent: string;
  fetchImpl?: typeof fetch }): Promise<QuotaResult> {
  if (!token) throw failure("read", "validation_error", "OAuth access token is required")
  if (!userAgent) throw failure("read", "validation_error", "IDE User-Agent is required")
  const headers = {
    Authorization: "Bearer " + token, "Content-Type": "application/json",
    "User-Agent": userAgent,
    "X-Client-Name": "antigravity", "X-Client-Version": "2.24.0",
  }
  const post = async (operation: string, url: string, body: Json): Promise<Json> => {
    let reply: Response
    try {
      reply = await fetchImpl(url, {
        method: "POST", headers, redirect: "error",
        body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
      })
    } catch (cause) { throw normalize(cause, operation) }
    if (!reply.ok) throw failure(operation, "http_error", "Antigravity quota HTTP " + reply.status,
      [{ status_code: reply.status, retry_after: reply.headers.get("retry-after") }])
    try {
      const parsed = await reply.json()
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw failure(operation, "protocol_error", "Antigravity quota JSON has invalid shape")
      return parsed as Json
    } catch (cause) {
      if ((cause as QuotaError)?.source === "antigravity.quota") throw cause
      throw failure(operation, "protocol_error", "Antigravity quota JSON is invalid")
    }
  }
  const warnings: QuotaError[] = []
  let subscription: Json | null = null
  let resolvedProject = projectId
  const platform = process.platform === "win32" ? 5 :
    process.platform === "darwin" ? (process.arch === "arm64" ? 2 : 1) :
    process.platform === "linux" ? (process.arch === "arm64" ? 4 : 3) : 0
  try {
    subscription = await post("subscription", LOAD, {
      metadata: { ideType: 9, platform, pluginType: 2 }, mode: 1,
    })
    const remoteProject = subscription.cloudaicompanionProject
    if (typeof remoteProject === "string" && remoteProject.trim()) resolvedProject = remoteProject
  } catch (cause) { warnings.push(normalize(cause, "subscription")) }
  const payload = resolvedProject ? { project: resolvedProject } : {}
  const [models, summary] = await Promise.allSettled([
    post("fetch_models", BASE + "/v1internal:fetchAvailableModels", payload),
    post("quota_summary", BASE + "/v1internal:retrieveUserQuotaSummary", payload),
  ])
  const isFree = subscription !== null &&
    (!subscription.paidTier?.id || subscription.paidTier.id === "free-tier")
  const entries: QuotaEntry[] = []
  if (summary.status === "fulfilled") {
    entries.push(...parseWeeklyQuotaSummary(summary.value)
      .filter(entry => !isFree || entry.category === "weekly"))
  } else warnings.push(normalize(summary.reason, "quota_summary"))
  if (models.status === "fulfilled") {
    if (!isFree) {
      try { entries.push(...parseModelQuota(models.value)) }
      catch (cause) { warnings.push(normalize(cause, "parse_models")) }
    }
  } else warnings.push(normalize(models.reason, "fetch_models"))
  if (models.status === "rejected" && summary.status === "rejected")
    throw failure("read", "dependency_error", "Không đọc được hạn mức Antigravity",
      [], warnings)
  const planName = subscription?.currentTier?.name
  return { plan: typeof planName === "string" && planName.trim() ? planName.trim() : null,
    entries, warnings }
}
