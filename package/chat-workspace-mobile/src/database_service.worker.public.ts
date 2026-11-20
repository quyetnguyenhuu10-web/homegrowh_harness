import { createConversationStore } from "@hh/conversation-store"
import { installDatabaseServiceWorker } from "./database_service.worker.js"

/** Real independent Worker entry. Construct exactly one canonical SQLite
 * Conversation Store here, in the worker thread, before accepting native
 * MessagePort requests. No database instance crosses process boundaries. */
installDatabaseServiceWorker(createConversationStore())
