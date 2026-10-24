/** Homegrowh's browser continuation wire contract, adapted from the
 * source/destination marker pattern of Chat On Steroids (MIT).
 * The marker names an exact transaction, never authorizes a tool.
 * Session V2 remains the only compaction/tool/sandbox authority. */
export const CONTINUATION_TOKEN = /^[A-Za-z0-9_-]{16,64}$/;

export function handoffPrompt(token, instruction) {
  if (!CONTINUATION_TOKEN.test(token) || typeof instruction !== "string" || !instruction.trim())
    throw new TypeError("Invalid browser handoff");
  return `[[HH-HANDOFF:${token}]]\n\n${instruction.trim()}\n\n`
    + "Write the final handoff brief directly in this reply, using the conversation and verified tool outcomes you have seen. "
    + "Do not call tools. The next chat will continue the same task from your brief.";
}

export function resumePrefix(token) {
  if (!CONTINUATION_TOKEN.test(token)) throw new TypeError("Invalid browser resume token");
  return `[[HH-RESUME:${token}]]\n\n`;
}
