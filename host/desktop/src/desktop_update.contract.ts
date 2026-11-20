/** Host IPC shape. The owning caller supplies the canonical error type. */
export type DesktopUpdateStatus<E extends { message: string }> = {
  phase: "unavailable" | "checking" | "check_unavailable" | "current" | "available" | "downloading" | "verifying" | "ready" | "installing" | "error"
  currentVersion: string
  latestVersion?: string
  progress?: number
  message: string
  /** Preserve the canonical six-field error through Host IPC and renderer. */
  error?: E
  /** Checking GitHub is not the same operation as downloading/installing. */
  reason?: "rate_limit" | "request_error"
}
