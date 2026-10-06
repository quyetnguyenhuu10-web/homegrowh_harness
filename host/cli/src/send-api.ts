import { normalize_error, type HHError } from "@hh/plugin-loader"

import type { ConversationApi } from "./lib/conversation-api.js"
import type { DatabaseApi, DatabaseHistory, DatabaseSessionCurrent } from "./lib/database-api.js"
import type { ModelApi } from "./lib/model-api.js"
import type { PreparedSessionConfig, SessionConfigApi } from "./lib/session-config-api.js"
import type { RuntimeEvent } from "./runtime.js"

export type SendResult = {
  row_position: bigint
  history: DatabaseHistory
  session_current: DatabaseSessionCurrent
  model_id: string
  credential_signature: string
  access_token: string
  config: PreparedSessionConfig
}

export type SendApi = {
  send(input: string, onUserEvent?: (event: RuntimeEvent) => void): Promise<SendResult>
  setErrorHandler(handler: (error: unknown) => void): void
}

function sendError(type: string, message: string, data: unknown[] = []): HHError {
  return { source: "cli_send", operation: "send", type, message, data, causes: [] }
}

export function createSendApi(
  conversation: ConversationApi,
  database: DatabaseApi,
  model: ModelApi,
  sessionConfig: SessionConfigApi,
): SendApi {
  let errorHandler: ((error: unknown) => void) | null = null

  async function run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation()
    } catch (error) {
      const normalized = normalize_error(error, { source: "cli_send", operation: "send" })
      errorHandler?.(normalized)
      throw normalized
    }
  }

  return {
    async send(input, onUserEvent) {
      return run(async () => {
        const current = conversation.currentConversation()

        // 1. Commit the user's input with the currently selected model.
        const activeModel = await model.activeModel()
        const now = BigInt(Date.now())
        const userEvent: RuntimeEvent = {
          kind: "event",
          sequence: now,
          timestamp_ms: now,
          source: "host_cli",
          level: 2,
          type: "user_message",
          references: [{ type: "conversation_id", value: current.conversation_id }],
          data: { content: input, provider: activeModel.provider, model_id: activeModel.model_id },
        }
        onUserEvent?.(userEvent)
        const appended = await database.appendUser(
          current.db_path,
          current.db_file,
          userEvent,
        )

        // 2. Rebuild history and authoritative session_current from the DB plugin.
        const [historyResult, sessionCurrent] = await Promise.all([
          database.history(current.db_path, current.db_file),
          database.sessionCurrent(current.db_path, current.db_file),
        ])
        if (sessionCurrent === null) {
          throw sendError("state_error", "Database did not return session_current after appending the user row", [
            { conversation_id: current.conversation_id, row_position: appended.row_position },
          ])
        }
        if (typeof sessionCurrent.model_id !== "string" || sessionCurrent.model_id.length === 0) {
          throw sendError("protocol_error", "session_current does not contain a model_id", [
            { conversation_id: current.conversation_id, row_position: appended.row_position },
          ])
        }
        const history: DatabaseHistory = historyResult ?? { messages: [] }

        // 3. From this point onward the model id is the one persisted on the row.
        const modelId = sessionCurrent.model_id

        // 4. Credential setup already stored raw keys securely. From here on
        // the session path uses only the model's credential signature.
        const models = await model.listModels()
        const persistedModel = models.find((entry) => entry.model_id === modelId)
        if (!persistedModel) {
          throw sendError("configuration_error", `Persisted model was not found: ${modelId}`, [
            { model_id: modelId },
          ])
        }
        // 5. Serialize filesystem access for this repository across conversations.
        // Retain the native file lock until the correlated registration outcome.
        const pending = await conversation.acquireAccessPending()

        // 6. Build Session config only. No runtime/provider request is started here.
        let config: PreparedSessionConfig
        try { config = await sessionConfig.build(
          pending.repository.path,
          modelId,
          history.messages,
          sessionCurrent,
          persistedModel.credential_signature,
          pending.repository,
        ) } catch (cause) {
          try { await conversation.completePendingAccess(pending.token) } catch (cleanup) {
            throw { ...sendError("cleanup_error", "Config preparation and access restoration failed"), causes: [normalize_error(cause, { source: "cli_send", operation: "build_config" }), normalize_error(cleanup, { source: "cli_send", operation: "restore_access" })] }
          }
          throw cause
        }

        return {
          row_position: appended.row_position,
          history,
          session_current: sessionCurrent,
          model_id: modelId,
          credential_signature: persistedModel.credential_signature,
          access_token: pending.token,
          config,
        }
      })
    },
    setErrorHandler(handler) {
      errorHandler = handler
    },
  }
}
