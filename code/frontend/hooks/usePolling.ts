import { useEffect, useRef, useCallback, useState } from 'react'

/**
 * Generic polling hook. Calls `fn` every `intervalMs` until `shouldStop` returns true
 * or `maxDurationMs` elapses. Shared across tools (OAuth detection, job status, etc.).
 */
export function usePolling<T>(opts: {
  fn: () => Promise<T>
  shouldStop: (result: T) => boolean
  onComplete?: (result: T) => void
  onTimeout?: () => void
  intervalMs?: number
  maxDurationMs?: number
  enabled?: boolean
}) {
  const {
    fn,
    shouldStop,
    onComplete,
    onTimeout,
    intervalMs = 2000,
    maxDurationMs = 60000,
    enabled = false
  } = opts

  const [polling, setPolling] = useState(false)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const startRef = useRef(0)

  const stop = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current)
      timerRef.current = null
    }
    setPolling(false)
  }, [])

  useEffect(() => {
    if (!enabled) {
      stop()
      return
    }

    setPolling(true)
    startRef.current = Date.now()

    timerRef.current = setInterval(async () => {
      if (Date.now() - startRef.current > maxDurationMs) {
        stop()
        onTimeout?.()
        return
      }
      try {
        const result = await fn()
        if (shouldStop(result)) {
          stop()
          onComplete?.(result)
        }
      } catch {
        // Keep polling on transient errors
      }
    }, intervalMs)

    return stop
  }, [enabled, intervalMs, maxDurationMs]) // eslint-disable-line react-hooks/exhaustive-deps

  return { polling, stop }
}
