/** Pure text projection. The caller supplies the verified sending owner ID;
 * this label does not change the provider message role or grant authority. */
export function agentMessageText(sourceConversationId: string, text: string,
  invalid: (message: string) => unknown): string {
  if (typeof text !== "string" || !text.trim() || text.includes("\0")
    || Buffer.byteLength(text, "utf8") > 65536)
    throw invalid("Message must be nonempty text of at most 65536 UTF-8 bytes without NUL")
  const delivered = `id hội thoại: ${sourceConversationId}\nrole: agent\n\n${text}`
  // Intervention and normal Send must admit the same payload. Reject before
  // creating a target if the added source would overflow the existing queue cap.
  if (Buffer.byteLength(delivered, "utf8") > 65536)
    throw invalid("Message including its automatic agent source must fit 65536 UTF-8 bytes")
  return delivered
}
