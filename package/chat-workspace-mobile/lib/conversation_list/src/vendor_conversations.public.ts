/** Query a caller-owned catalog snapshot. This SDK does not own another catalog,
 * navigation source, Session or database. Chat Workspace supplies its live metadata. */
export function queryVendorConversations<T extends {
  repositoryPath: string; chat_vendor?: { extension_id: string }
}>(conversations: readonly T[], input: { extensionId: string; repositoryPath?: string }): T[] {
  if (typeof input.extensionId !== "string" || !/^[a-z][a-z0-9-]{0,79}$/.test(input.extensionId)
    || input.repositoryPath !== undefined && (typeof input.repositoryPath !== "string" || !input.repositoryPath.trim()))
    throw { source: "conversation_list", operation: "query_vendor_conversations", type: "validation_error",
      message: "Invalid vendor conversation query", data: [input], causes: [] }
  const key = (value: string) => {
    const path = value.replace(/\\/g, "/").replace(/\/+$/, "")
    return process.platform === "win32" ? path.toLowerCase() : path
  }
  return conversations.filter(item => item.chat_vendor?.extension_id === input.extensionId
    && (input.repositoryPath === undefined || key(item.repositoryPath) === key(input.repositoryPath)))
}
