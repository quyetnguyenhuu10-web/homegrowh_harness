/** Git panel's plugin invocation boundary requires only these two request
 * fields. Keeping the structural input contract here avoids importing the
 * Plugin SDK's entire runtime barrel (and its transitive loader/service graph)
 * solely to type-check an incoming request. The Plugin Service still owns
 * validation, lifecycle and invocation; this is not a local plugin runtime. */
export type GitPanelPluginRequest = {
  api: number
  input?: unknown
}
