/** One fixed retry policy for a failed Request: each consecutive failure
 * consumes one retry, followed by an increasing delay measured from that failure.
 * A successful Request resets the counter in the Session orchestrator. */
export function nextRetry(failedRetries: number, maximum: number):
  { attempt: number; waitMs: number } | null {
  if (!Number.isInteger(failedRetries) || !Number.isInteger(maximum)
    || failedRetries < 0 || maximum < 0 || maximum > 5)
    throw new TypeError("Invalid Request retry count")
  if (failedRetries >= maximum) return null
  const attempt = failedRetries + 1
  return { attempt, waitMs: attempt * 5000 }
}
