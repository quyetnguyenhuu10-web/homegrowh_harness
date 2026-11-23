/** Host-only projection of independent backend catalog identity and Chat
 * Workspace repository link. Neither database stores this merged row. */
export type ConversationOwner = {
  id: string
  title: string
  repositoryPath: string
  chat_vendor?: { extension_id: string }
  directory: string
  repositoryFile: string
  databaseFile: string
}
