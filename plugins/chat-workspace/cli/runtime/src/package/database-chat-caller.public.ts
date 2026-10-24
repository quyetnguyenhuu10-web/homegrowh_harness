import type {
  ChatPageRequest,
  ChatRenderBufferMutation,
  ChatRequestBuffer,
  MutableChatRenderBuffer,
} from "./ui-contract.js"
import type { DatabaseApi } from "../lib/database-api.js"
import type { RuntimeEvent } from "../runtime.js"
import { hostError } from "../error.js"
import { renderEntries, firstRow, lastRow, type RenderEntry } from "./database-render-projection.js"
import { currentRenderEntries, sameRenderItem, restoreMutations } from "./render-buffer-reconciliation.js"

type DatabaseLocation = {
  directory: string
  file: string
}

export type DatabaseChatCaller = {
  requestBuffer: ChatRequestBuffer
  restoreLatest(): Promise<void>
  refreshLatest(): Promise<void>
  refreshAfterAppend(rowPosition: bigint): Promise<void>
}

export type DatabaseChatCallerOptions = {
  pageSize?: number
  maxPages?: number
  databaseReadLimit?: number
  onError?: (error: unknown) => void
  /** Desktop-only presentation correlation; normal TUI rows stay identical. */
  includeToolCallId?: boolean
}

export function createDatabaseChatCaller(
  database: DatabaseApi,
  location: DatabaseLocation,
  renderBuffer: MutableChatRenderBuffer,
  options: DatabaseChatCallerOptions = {},
): DatabaseChatCaller {
  const pageSize = options.pageSize ?? 120
  const maxPages = options.maxPages ?? 2
  const databaseReadLimit = options.databaseReadLimit ?? 120
  const maxItems = pageSize * maxPages
  if (!Number.isInteger(pageSize) || pageSize <= 0) throw hostError("create_database_chat_caller", "validation_error", "pageSize must be a positive integer", [{ pageSize }])
  if (!Number.isInteger(maxPages) || maxPages <= 0) throw hostError("create_database_chat_caller", "validation_error", "maxPages must be a positive integer", [{ maxPages }])
  if (!Number.isInteger(databaseReadLimit) || databaseReadLimit <= 0) {
    throw hostError("create_database_chat_caller", "validation_error", "databaseReadLimit must be a positive integer", [{ databaseReadLimit }])
  }

  let queue = Promise.resolve()

  // RAM is authoritative for rows already held by the render buffer. DB
  // provides completed ANSI snapshots only when loading a historical row.
  const hydrate = async (entries: RenderEntry[]): Promise<RenderEntry[]> => Promise.all(entries.map(async entry => {
    const item = entry.item
    if (item.type !== "tool" || (item.name !== "TerminalRun" && item.name !== "TerminalWrite")) return entry
    const terminalId = item.payload.result?.terminalId
    const commandId = item.payload.result?.commandId
    if (typeof terminalId !== "string" || !Number.isSafeInteger(commandId)
      || typeof commandId !== "number" || commandId <= 0) return entry
    const retained = renderBuffer.snapshot().find(previous =>
      previous.type === "tool"
      && (previous.name === "TerminalRun" || previous.name === "TerminalWrite")
      && previous.payload.result?.terminalId === terminalId
      && previous.payload.result?.commandId === commandId)
    if (retained?.type === "tool"
      && (retained.name === "TerminalRun" || retained.name === "TerminalWrite")
      && retained.payload.stream !== undefined) {
      return { ...entry, item: { ...item, payload: { ...item.payload, stream: retained.payload.stream } } }
    }
    // The native tool result is the state at command launch, so a persisted
    // "running" commandStatus can already have a finalized stream in DB on
    // a later restart. Never use that snapshot to skip historical hydration.
    if (!database.readTerminalStream) throw hostError("hydrate_terminal", "dependency_error", "Terminal DB API is unavailable")
    const stream = await database.readTerminalStream(location.directory, location.file, terminalId, commandId)
    return { ...entry, item: { ...item, payload: { ...item.payload, stream } } }
  }))

  const directionState = async (window: readonly RenderEntry[]) => {
    const first = window[0]?.row_position
    const last = window.at(-1)?.row_position
    if (first === undefined || last === undefined) {
      return { hasOlder: false, hasNewer: false }
    }
    const [older, newer] = await Promise.all([
      database.page(location.directory, location.file, first, 1),
      database.page(location.directory, location.file, undefined, 1, last),
    ])
    const lastItem = window.at(-1)?.item
    if (lastItem?.type === "tool" && lastItem.name === "cancel") {
      const projected = await fetchNewer(last)
      return {
        hasOlder: older.events.length > 0,
        hasNewer: projected.entries.length > 0 || projected.updates.some((update) => {
          const previous = window.find((entry) => entry.row_position === update.row_position)
          return previous !== undefined && !sameRenderItem(previous.item, update.item)
        }),
      }
    }
    return {
      hasOlder: older.events.length > 0,
      hasNewer: newer.events.length > 0,
    }
  }

  const fetchLatest = async (): Promise<{ entries: RenderEntry[]; hasOlder: boolean }> => {
    let before: bigint | undefined
    let rawEvents: RuntimeEvent[] = []
    let projected = { entries: [] as RenderEntry[], unresolvedCallIds: new Set<string>() }
    let more = true

    while ((projected.entries.length < pageSize || projected.unresolvedCallIds.size > 0) && more) {
      const page = await database.page(location.directory, location.file, before, databaseReadLimit)
      if (page.events.length === 0) {
        more = false
        break
      }
      rawEvents = [...page.events, ...rawEvents]
      projected = renderEntries(rawEvents, options.includeToolCallId)
      const cursor = firstRow(page.events)
      more = page.has_older && cursor !== null
      before = cursor ?? undefined
    }

    const collected = projected.entries
    const overflow = Math.max(0, collected.length - pageSize)
    return {
      entries: await hydrate(overflow === 0 ? collected : collected.slice(overflow)),
      hasOlder: more || overflow > 0,
    }
  }

  const fetchOlder = async (before: bigint): Promise<{ entries: RenderEntry[]; hasOlder: boolean }> => {
    let cursor: bigint | undefined = before
    let rawEvents: RuntimeEvent[] = []
    let projected = { entries: [] as RenderEntry[], unresolvedCallIds: new Set<string>() }
    let more = true

    while ((projected.entries.length < pageSize || projected.unresolvedCallIds.size > 0) && more) {
      const page = await database.page(location.directory, location.file, cursor, databaseReadLimit)
      if (page.events.length === 0) {
        more = false
        break
      }
      rawEvents = [...page.events, ...rawEvents]
      projected = renderEntries(rawEvents, options.includeToolCallId)
      const first = firstRow(page.events)
      more = page.has_older && first !== null
      cursor = first ?? undefined
    }

    const collected = projected.entries
    const overflow = Math.max(0, collected.length - pageSize)
    return {
      entries: await hydrate(overflow === 0 ? collected : collected.slice(overflow)),
      hasOlder: more || overflow > 0,
    }
  }

  const fetchNewer = async (after: bigint): Promise<{ entries: RenderEntry[]; updates: RenderEntry[]; hasNewer: boolean }> => {
    let cursor: bigint | undefined = after
    let forwardEvents: RuntimeEvent[] = []
    let projected = { entries: [] as RenderEntry[], unresolvedCallIds: new Set<string>() }
    let more = true
    let updates: RenderEntry[] = []

    while (projected.entries.length < pageSize && more) {
      const page = await database.page(location.directory, location.file, undefined, databaseReadLimit, cursor)
      if (page.events.length === 0) {
        more = false
        break
      }
      forwardEvents.push(...page.events)
      projected = renderEntries(forwardEvents, options.includeToolCallId)
      const last = lastRow(page.events)
      more = page.has_newer && last !== null
      cursor = last ?? undefined
    }

    if (projected.unresolvedCallIds.size > 0 && forwardEvents.length > 0) {
      let contextBefore = firstRow(forwardEvents)
      let contextEvents: RuntimeEvent[] = []
      let hasContext = contextBefore !== null

      while (projected.unresolvedCallIds.size > 0 && hasContext && contextBefore !== null) {
        const page = await database.page(
          location.directory,
          location.file,
          contextBefore,
          databaseReadLimit,
        )
        if (page.events.length === 0) break
        contextEvents = [...page.events, ...contextEvents]
        const contextProjection = renderEntries([...contextEvents, ...forwardEvents], options.includeToolCallId)
        updates = contextProjection.entries.filter((entry) => entry.row_position <= after
          && entry.item.type === "tool" && entry.item.name === "cancel" && entry.item.payload.status !== "running")
        projected = {
          entries: contextProjection.entries.filter((entry) => entry.row_position > after),
          unresolvedCallIds: contextProjection.unresolvedCallIds,
        }
        contextBefore = firstRow(page.events)
        hasContext = page.has_older && contextBefore !== null
      }
    }

    const collected = projected.entries
    const overflow = Math.max(0, collected.length - pageSize)
    return {
      entries: await hydrate(overflow === 0 ? collected : collected.slice(0, pageSize)),
      updates: await hydrate(updates),
      hasNewer: more || overflow > 0,
    }
  }

  const restoreLatest = async () => {
    const restored = await fetchLatest()
    const current = currentRenderEntries(renderBuffer.snapshot())
    renderBuffer.batch(restoreMutations(current, restored.entries))
  }

  const loadPage = async (request: ChatPageRequest) => {
    const current = currentRenderEntries(renderBuffer.snapshot())
    if (request.direction === "older") {
      const before = current[0]?.row_position
      if (before === undefined) {
        renderBuffer.batch([], "older", {
          requestId: request.requestId,
          hasMore: false,
          hasOlder: false,
          hasNewer: false,
        })
        return
      }

      const loaded = await fetchOlder(before)
      const next = [...loaded.entries, ...current]
      const trimEnd = Math.max(0, next.length - maxItems)
      const window = trimEnd === 0 ? next : next.slice(0, next.length - trimEnd)
      const state = await directionState(window)

      renderBuffer.batch([
        { type: "prepend", items: loaded.entries.map((entry) => entry.item) },
        ...(trimEnd > 0 ? [{ type: "trim_end" as const, count: trimEnd }] : []),
      ], "older", {
        requestId: request.requestId,
        hasMore: state.hasOlder,
        hasOlder: state.hasOlder,
        hasNewer: state.hasNewer,
      })
      return
    }

    const after = current.at(-1)?.row_position
    if (after === undefined) {
      renderBuffer.batch([], "newer", {
        requestId: request.requestId,
        hasMore: false,
        hasOlder: false,
        hasNewer: false,
      })
      return
    }

    const loaded = await fetchNewer(after)
    const updates = loaded.updates.filter((entry) => current.some((previous) => previous.row_position === entry.row_position))
    const updated = current.map((entry) => updates.find((update) => update.row_position === entry.row_position) ?? entry)
    const next = [...updated, ...loaded.entries]
    const trimStart = Math.max(0, next.length - maxItems)
    const window = trimStart === 0 ? next : next.slice(trimStart)
    const state = await directionState(window)

    renderBuffer.batch([
      ...updates.flatMap((entry): ChatRenderBufferMutation[] => typeof entry.item.id === "string"
        ? [{ type: "update", id: entry.item.id, item: entry.item }] : []),
      { type: "append", items: loaded.entries.map((entry) => entry.item) },
      ...(trimStart > 0 ? [{ type: "trim_start" as const, count: trimStart }] : []),
    ], "newer", {
      requestId: request.requestId,
      hasMore: state.hasNewer,
      hasOlder: state.hasOlder,
      hasNewer: state.hasNewer,
    })
  }

  const requestBuffer: ChatRequestBuffer = {
    push(request) {
      queue = queue.then(() => loadPage(request)).catch((error) => {
        try {
          options.onError?.(error)
        } catch {
          // Do not turn reporting failures into a rejected pagination queue.
        }
      })
    },
  }

  return {
    requestBuffer,
    restoreLatest: () => queue = queue.then(restoreLatest),
    refreshLatest: () => queue = queue.then(restoreLatest),
    refreshAfterAppend: (rowPosition) => queue = queue.then(async () => {
      const current = currentRenderEntries(renderBuffer.snapshot())
      const previous = await fetchOlder(rowPosition)
      const currentLast = current.at(-1)?.row_position
      const previousLast = previous.entries.at(-1)?.row_position
      const wasLatest = previousLast === undefined
        ? currentLast === undefined
        : currentLast === previousLast
      if (wasLatest) await restoreLatest()
      return undefined
    }),
  }
}
