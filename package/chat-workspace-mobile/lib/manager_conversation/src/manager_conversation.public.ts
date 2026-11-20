import { normalize_error } from "@hh/error-contract"
import { createManagedConversationOwner } from "./manager_conversation.shared_leaf.js"

/** Source-pinned original API; full behavior lives in one shared owner with a
 * canonical error normalizer supplied by the Public application boundary. */
export type { ManagedConversation } from "./manager_conversation.contract.js"
export const { addRepo } = createManagedConversationOwner(normalize_error)
