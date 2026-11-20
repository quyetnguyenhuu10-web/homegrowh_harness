// @shared-leaf-reason: Independent presentation consumers and the published error
// text API need identical readable extraction without importing a renderer.
// @shared-leaf-alternatives: Public cannot precompute text for a later React
// error-boundary render. Merging public vocabulary with that boundary couples
// lifecycles, while private copies duplicate the formatting contract.
export function displayErrorMessage(cause: unknown): string {
  if (typeof cause === "string") return cause
  if (cause !== null && typeof cause === "object" && "message" in cause
    && typeof cause.message === "string") return cause.message
  return "Thrown value"
}
