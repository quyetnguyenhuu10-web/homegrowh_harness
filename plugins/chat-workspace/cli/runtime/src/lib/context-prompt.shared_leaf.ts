/** Pure, source-independent guide prompt normalization.
 *
 * @shared-leaf-reason: Session configuration and the independent public
 * context-prompt validation API must use the same canonical nonempty rule
 * and literal failure message, without importing each other's leaf owner.
 * @shared-leaf-alternatives: A Public owner would couple a configuration
 * leaf to renderer/Session lifecycle; duplicating the rule can diverge on
 * whitespace and violate the original Session prompt contract.
 *
 * The caller owns its own six-field native error source and operation.
 */
export function normalizedGuideToolPrompt(
  input: unknown,
  invalid: (message: string) => never,
): string {
  if (typeof input !== "string" || input.trim().length === 0) {
    return invalid("context_prompt.guideToolPrompt must be non-empty")
  }
  return input.trim()
}
