import { useCallback, useEffect, useRef, useState } from "react"

/**
 * @shared-leaf-reason: Each independent tool button needs the same isolated
 * React hook for a transient copy-success indicator. Hook state and timers are
 * per mounted caller and are cleaned up by React; no shared/global owner exists.
 * @shared-leaf-alternatives: Tool renderer injection changes all action interfaces;
 * per-tool clones drift timer and cleanup behavior and duplicate DOM semantics.
 */
/** Per-button presentation only; clipboard execution and errors stay with the caller. */
export function useCopyFeedback(): readonly [boolean, (copied: boolean) => void] {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (timer.current !== null) clearTimeout(timer.current)
      timer.current = null
    }
  }, [])

  const update = useCallback((success: boolean) => {
    if (!mounted.current) return
    if (timer.current !== null) clearTimeout(timer.current)
    timer.current = null
    setCopied(success)
    if (success) {
      timer.current = setTimeout(() => {
        timer.current = null
        setCopied(false)
      }, 1500)
    }
  }, [])

  return [copied, update]
}
