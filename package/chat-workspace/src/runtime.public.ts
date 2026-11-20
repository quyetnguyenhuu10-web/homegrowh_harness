/** Legacy compatibility facade. The sole runtime/DB/worker implementation now
 * lives in root backend/; UI consumers must not create a second Session owner. */
export * from "@hh/chat-workspace-backend/runtime"
