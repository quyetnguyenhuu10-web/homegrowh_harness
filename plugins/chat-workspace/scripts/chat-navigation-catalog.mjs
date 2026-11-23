/** Chat-owned navigation projection. Root supplies only flat conversation
 * metadata; only Chat knows which repository/vendor each ID belongs to.
 * Never expose Root's conversation directory or database filename to UI. */
export function composeChatNavigationCatalog(flats, links) {
  if (!Array.isArray(flats) || !Array.isArray(links))
    throw TypeError("Chat navigation expects flat conversations and repository links")
  const byId = new Map()
  for (const link of links) {
    if (!link || typeof link !== "object" || Array.isArray(link)
      || typeof link.conversationId !== "string" || !link.conversationId
      || typeof link.repositoryPath !== "string" || !link.repositoryPath
      || byId.has(link.conversationId))
      throw TypeError("Chat navigation contains invalid or duplicate repository links")
    if (link.chat_vendor !== undefined && (!link.chat_vendor
      || typeof link.chat_vendor !== "object" || Array.isArray(link.chat_vendor)
      || typeof link.chat_vendor.extension_id !== "string" || !link.chat_vendor.extension_id))
      throw TypeError("Chat navigation contains an invalid vendor association")
    byId.set(link.conversationId, link)
  }
  const seen = new Set()
  const conversations = flats.flatMap(flat => {
    if (!flat || typeof flat !== "object" || Array.isArray(flat)
      || typeof flat.id !== "string" || !flat.id
      || typeof flat.title !== "string" || !flat.title.trim()
      || seen.has(flat.id))
      throw TypeError("Chat navigation contains invalid or duplicate flat conversations")
    seen.add(flat.id)
    const link = byId.get(flat.id)
    return link ? [{ id: flat.id, title: flat.title, repositoryPath: link.repositoryPath,
      ...(link.chat_vendor ? { chat_vendor: { extension_id: link.chat_vendor.extension_id } } : {}) }] : []
  })
  return conversations
}
