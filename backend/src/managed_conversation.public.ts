import { normalize_error } from "@hh/error-contract"
import { createManagedConversationOwner } from "./backend/manager_conversation.shared_leaf.js"

/** One backend-owned repository validation/creation/rollback implementation. */
export type { ManagedConversation } from "./backend/manager_conversation.contract.js"
export const { addRepo } = createManagedConversationOwner(normalize_error)
