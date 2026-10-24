import { useCallback, useEffect, useRef, useState } from "react"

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
