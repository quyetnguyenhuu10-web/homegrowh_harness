import { timingSafeEqual } from "node:crypto"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { openViewCommandTransport } from "@hh/harness-gateway/view-command"
import { openServerApp, ServerAppFault } from "@hh/server/app"
import { loadServerConfig } from "@hh/server/config"
import { startPrivateGatewayHttp } from "@hh/server/private-http"
import { startBackendProcess } from "@hh/server/backend-process"
import { openBackendEventRelay } from "@hh/server/backend-events"
import { openServerViewRuntime } from "@hh/server/view-runtime"

/**
 * Thin server executable. Auth lives at HTTP ingress; the backend bearer,
 * journal pathname, backend ownership and client principal all come from the
 * trusted local environment/JSON. No public interface or Host dependency.
 */
export async function startServerMain(env: Readonly<NodeJS.ProcessEnv> = process.env) {
  const configured = await loadServerConfig(env)
  let fatal: unknown = null
  let listener: Awaited<ReturnType<typeof startPrivateGatewayHttp>> | null = null
  const managedBackends: {
    backendId: string; process: Awaited<ReturnType<typeof startBackendProcess>>
  }[] = []
  const resolvedBackends: {
    backendId: string; apiUrl: string; timeoutMs?: number; ownerToken?: string
  }[] = []
  let cleanupTask: Promise<void> | null = null
  const cleanupBackends = (): Promise<void> => {
    if (!cleanupTask) cleanupTask = (async () => {
      const outcomes = await Promise.allSettled(
        managedBackends.map(owned => owned.process.stop()))
      if (outcomes.some(outcome => outcome.status === "rejected"))
        throw new ServerAppFault("backend_stop", "process_lingering",
          "One or more owned backend processes could not be terminated")
    })()
    return cleanupTask
  }
  function backendUnavailable() {
    if (fatal !== null) return
    reportFatal(new ServerAppFault("backend", "unavailable",
      "An owned Chat Workspace backend exited unexpectedly"))
  }
  try {
    for (const configuredBackend of configured.app.backends) {
      if (configuredBackend.spawn) {
        const managed = await startBackendProcess(configuredBackend.spawn, {
          onUnavailable: backendUnavailable,
        })
        managedBackends.push({ backendId: configuredBackend.backendId, process: managed })
        if (managed.status !== "ready")
          throw new ServerAppFault("backend", "unavailable",
            "Managed backend exited before server composition")
        resolvedBackends.push({
          backendId: configuredBackend.backendId,
          apiUrl: managed.apiUrl,
          ownerToken: managed.ownerToken,
          ...(configuredBackend.timeoutMs !== undefined
            ? { timeoutMs: configuredBackend.timeoutMs } : {}),
        })
      } else if (configuredBackend.apiUrl) {
        // Migration compatibility only. New production server-owned
        // backends MUST provide spawn; never trust stale apiUrl for a spawned
        // backend even if the JSON includes it.
        resolvedBackends.push({
          backendId: configuredBackend.backendId, apiUrl: configuredBackend.apiUrl,
          ...(configuredBackend.timeoutMs !== undefined
            ? { timeoutMs: configuredBackend.timeoutMs } : {}),
        })
      } else {
        throw new ServerAppFault("backend", "invalid_argument",
          "No backend process or explicitly configured migration URL")
      }
    }
    if (fatal !== null)
      throw new ServerAppFault("backend", "unavailable",
        "Backend became unavailable before Gateway startup")
  } catch (cause) {
    await cleanupBackends()
    throw cause
  }
  let app: ReturnType<typeof openServerApp> | null = null
  let eventRelay: ReturnType<typeof openBackendEventRelay> | null = null
  let viewRuntime: ReturnType<typeof openServerViewRuntime> | null = null
  let viewTransport: ReturnType<typeof openViewCommandTransport> | null = null
  try {
    // Legacy external Backend URL is a migration-only configuration: it
    // cannot safely support per-device View mutations without an owner token.
    // Normal Server-owned children all provide that token.
    if (resolvedBackends.every(item => !!item.ownerToken)) {
      viewRuntime = openServerViewRuntime({
        dbFile: configured.app.dbFile,
        backends: resolvedBackends, users: configured.app.users,
      })
      // The View command journal is a distinct device-scoped stream, but it
      // contributes tasks to the SAME app priority arbiter and dispatch pump.
      // No View Page HTTP command ingress exists during this integration.
      viewTransport = openViewCommandTransport({
        dbFile: configured.app.dbFile + ".view-commands.sqlite",
        viewPage: request => viewRuntime!.pageFromGateway(request),
      })
    }
    app = openServerApp({ ...configured.app, backends: resolvedBackends,
      ...(viewTransport ? {
        viewTransport,
        authorizeViewPage: (principal: { userId: string; clientId: string },
          query: { conversationId: string; viewId: string }) =>
          viewRuntime!.authorizeGatewayPage(principal, query),
      } : {}),
      // Callback is invoked only after the event relay is fully initialized
      // and before ingress has accepted any proof request. Never synthesize
      // a negative result when the source has no matching Send event.
      sendEvidence: query => eventRelay?.sendEvidence(query) ?? { state: "unknown" },
      draftEvidence: query => eventRelay?.draftEvidence(query) ?? { state: "unknown" },
      confirmEvidence: query => eventRelay?.confirmEvidence(query) ?? { state: "unknown" },
    })
    if (configured.eventRelay.enabled) {
      // This journal is distinct from Gateway's request/receipt journal, but
      // each backend intake batch commits its upstream cursor and all
      // authorized downstream client envelopes in ONE SQLite transaction.
      // Never synthesize events from HTTP command admission/ACK.
      eventRelay = openBackendEventRelay({
        dbFile: configured.app.dbFile + ".events.sqlite",
        streamEpoch: configured.app.streamEpoch,
        backends: resolvedBackends,
        users: configured.app.users,
        viewOwner: query => viewRuntime?.viewOwner(query) ?? null,
      })
      // A ready Gateway must first reconcile persisted Backend→Gateway
      // cursors. In particular, never skip bootstrap events on initial open.
      for (const backend of resolvedBackends)
        await eventRelay.catchUp(backend.backendId)
    }
  } catch (cause) {
    try { eventRelay?.close() }
    finally {
      try { viewRuntime?.close() }
      finally {
        try { app?.close() }
        finally {
          if (!app) viewTransport?.close()
          await cleanupBackends()
        }
      }
    }
    throw cause
  }
  // From this point on, both the command Gateway and the event relay exist.
  const gateway = app
  let relayTimer: ReturnType<typeof setInterval> | null = null
  let relayPump: Promise<void> | null = null
  const expectedToken = Buffer.from(configured.token, "utf8")
  let closing = false
  let scheduled = false
  let normalWorkers = 0
  let reservedStopWorker = 0
  let stopPending = false
  // Two ordinary dispatchers plus one reserved P0 worker: an intervention
  // HTTP timeout cannot occupy every server dispatch slot and block Stop.
  const MAX_NORMAL_WORKERS = 2
  const workers = new Set<Promise<void>>()

  function failed(): never {
    throw new ServerAppFault("dispatch", "unresolved",
      "Backend dispatch failed; manual journal reconciliation is required")
  }
  function reportFatal(cause: unknown) {
    if (fatal !== null) return
    fatal = cause
    if (relayTimer) { clearInterval(relayTimer); relayTimer = null }
    // Never emit exception .message: URL/path bearer may be embedded in
    // unexpected upstream errors. The journal remains authoritative.
    process.stderr.write("Gateway dispatch failed; reconciliation required\n")
    if (listener) void listener.close().catch(() => {
      process.stderr.write("Gateway loopback listener shutdown failed\n")
    })
    // Fatal dispatch or backend crash means every other backend becomes
    // unavailable for this server instance. Stop all owned children NOW,
    // not merely when an operator later calls close().
    void cleanupBackends().catch(() => {
      process.stderr.write("Backend child cleanup failed; inspect service status\n")
    })
  }
  function queuePump(stop: boolean) {
    if (fatal !== null) return
    if (stop) stopPending = true
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      schedulePump()
    })
  }
  function launch(reserved: boolean) {
    if (reserved) reservedStopWorker++
    else normalWorkers++
    const job = (async () => {
      let delivered = false
      try {
        const dispatch = await gateway.dispatchOne()
        delivered = dispatch !== null
        if (dispatch?.claim.priority === "P0"
          && dispatch.claim.direction === "app_to_gateway")
          stopPending = true // Keep one reserve slot for Stop's downstream hop.
      } catch (cause) {
        reportFatal(cause)
      } finally {
        if (reserved) reservedStopWorker--
        else normalWorkers--
        if (fatal === null && delivered) queuePump(false)
      }
    })()
    workers.add(job)
    void job.finally(() => workers.delete(job))
  }
  function schedulePump() {
    if (fatal !== null) return
    if (stopPending && reservedStopWorker === 0) {
      stopPending = false
      launch(true)
    }
    while (normalWorkers < MAX_NORMAL_WORKERS) launch(false)
  }

  try {
    listener = await startPrivateGatewayHttp({
      port: configured.port,
      authenticate(token) {
        const provided = Buffer.from(token, "utf8")
        return provided.length === expectedToken.length
          && timingSafeEqual(provided, expectedToken) ? configured.principal : null
      },
      // Return journal admission immediately. HTTP handler never waits for
      // Chat Workspace /api, pause completion or Session finalization.
      async submit(principal, request) {
        if (closing || fatal !== null) return failed()
        const admitted = gateway.submit(principal, request)
        if (admitted.status === "queued") queuePump(request.command.method === "cancel")
        return admitted
      },
      receipt: async (principal, requestId) => {
        if (fatal !== null) return failed()
        return gateway.readReceipt(principal, requestId)
      },
      ...(viewRuntime ? {
        views: {
          open: (principal: { userId: string; clientId: string },
            input: { conversationId: string }) => {
            if (closing || fatal !== null) return failed()
            return viewRuntime!.open(principal, input)
          },
          page: (principal: { userId: string; clientId: string },
            input: { conversationId: string; viewId: string; page: {
              type: "page"; requestId: number; direction: "older" | "newer" } }) => {
            if (closing || fatal !== null) return failed()
            return viewRuntime!.page(principal, input)
          },
          resync: (principal: { userId: string; clientId: string },
            input: { conversationId: string; viewId: string }) => {
            if (closing || fatal !== null) return failed()
            return viewRuntime!.resync(principal, input)
          },
          release: (principal: { userId: string; clientId: string },
            input: { conversationId: string; viewId: string }) => {
            if (closing || fatal !== null) return failed()
            return viewRuntime!.release(principal, input)
          },
        },
      } : {}),
      ...(eventRelay ? {
        events: (principal: { userId: string; clientId: string },
          query: { conversationId: string; after?: string; limit?: number }) => {
          if (closing || fatal !== null) return failed()
          return eventRelay!.read(principal, query)
        },
        eventAck: (principal: { userId: string; clientId: string },
          command: { conversationId: string; sequence: string; bodyHash: string }) => {
          if (closing || fatal !== null) return failed()
          const cursor = eventRelay!.ack(principal, command)
          // This ACK is only a persisted client delivery cursor, never a
          // claim that a native Send, Pause or Stop has finalized.
          return { status: "cursor_applied" as const, cursor }
        },
        sendEvidence: (principal: { userId: string; clientId: string },
          query: { conversationId: string; sendId: string }) => {
          if (closing || fatal !== null) return failed()
          return gateway.readSendEvidence(principal, query)
        },
        draftEvidence: (principal: { userId: string; clientId: string },
          query: { conversationId: string; draftId: string }) => {
          if (closing || fatal !== null) return failed()
          return gateway.readDraftEvidence(principal, query)
        },
      } : {}),
    })
  } catch (cause) {
    try { eventRelay?.close() }
    finally {
      try { viewRuntime?.close() }
      finally { try { gateway.close() } finally { await cleanupBackends() } }
    }
    throw cause
  }
  if (eventRelay) {
    // Poll READ-ONLY immutable event log at an explicit bounded cadence.
    // Poll failure fails the ingress closed; no business mutation is retried.
    // A later slice may use SSE ids as wake-up hints; source replay remains
    // authoritative and durable rather than trusting unverified live frames.
    relayTimer = setInterval(() => {
      if (closing || fatal !== null || relayPump !== null) return
      const pending = (async () => {
        for (const backend of resolvedBackends)
          await eventRelay!.catchUp(backend.backendId)
      })()
      relayPump = pending
      void pending.catch(() => {
        reportFatal(new ServerAppFault("backend_events", "unavailable",
          "Backend event replay could not be reconciled"))
      }).finally(() => {
        if (relayPump === pending) relayPump = null
      })
    }, configured.eventRelay.pollMs)
    relayTimer.unref()
  }

  return {
    url: listener.url,
    app: gateway,
    /** Gracefully block new admissions and settle started handoffs. */
    async close() {
      if (closing) return
      closing = true
      if (relayTimer) { clearInterval(relayTimer); relayTimer = null }
      let failure: unknown = null
      try {
        await listener.close()
        // The worker loop is bounded (and HTTP backend has its own timeout).
        // Do not pretend an unresolved Session finished.
        while (workers.size) await Promise.all([...workers])
        // Never close the event SQLite while a read-only replay reconciliation
        // is writing its verified intake batch. It may fail on backend crash;
        // the last committed upstream cursor remains authoritative.
        await relayPump?.catch(() => undefined)
        eventRelay?.close()
        viewRuntime?.close()
        // Close the SQLite journal even when a backend has crashed. Without
        // this, an idle failed server holds a Windows DB file handle forever.
        // If there are pending handoffs, close() itself refuses and recovery
        // must be performed from the durable journal after process exit.
        gateway.close()
        if (fatal !== null) failed()
      } catch (cause) {
        failure = cause
      } finally {
        // On exceptional shutdown, still close every server-owned SQLite
        // handle; never leave a Windows file lock or orphaned backend.
        try { eventRelay?.close() }
        catch (cause) { failure ??= cause }
        try { viewRuntime?.close() }
        catch (cause) { failure ??= cause }
        // The server owns its children even if a journal fail-fast exception
        // prevents full Gateway settlement. Never leave an orphaned backend.
        try { await cleanupBackends() }
        catch (cause) { failure ??= cause }
      }
      if (failure !== null) throw failure
    },
    /** Explicit read-only health, never Session status. */
    stats() { return { ...gateway.stats(), fatal: fatal !== null } },
    /** Local supervisor inspection only. No bearer URLs or secrets exposed. */
    backendStatuses() {
      return managedBackends.map(item => ({
        backendId: item.backendId, pid: item.process.pid,
        status: item.process.status,
      }))
    },
  }
}

/** Run only when invoked as the CLI, not when imported by integration tests. */
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  void startServerMain().then(service => {
    process.stdout.write("Gateway private loopback listening at " + service.url + "\n")
    const shutdown = () => {
      void service.close().then(() => {
        process.exitCode = 0
          return undefined
      }, () => {
        process.stderr.write("Gateway shutdown requires journal reconciliation\n")
        process.exitCode = 1
          return undefined
      })
    }
    process.once("SIGINT", shutdown)
    process.once("SIGTERM", shutdown)
    return undefined
  }, () => {
    // Do not log upstream error messages or secret-bearing config values.
    process.stderr.write("Gateway server startup failed; check trusted config\n")
    process.exitCode = 1
    return undefined
  })
}
