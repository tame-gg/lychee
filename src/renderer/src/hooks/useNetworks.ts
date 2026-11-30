import { useEffect, useState } from 'react'
import { useAppStore } from '../store/useAppStore'

/** Keeps the network list current for the lifetime of the app: the main process watches the
 * networks and says whenever one comes, goes or changes. */
export function useNetworkEvents(): void {
  const loadInterfaces = useAppStore((store) => store.loadInterfaces)
  const receiveInterfaces = useAppStore((store) => store.receiveInterfaces)

  useEffect(() => {
    const unsubscribe = window.lychee.onNetworksChanged(receiveInterfaces)
    void loadInterfaces()
    return unsubscribe
  }, [loadInterfaces, receiveInterfaces])
}

const USAGE_POLL_MS = 2000

function sameUsage(current: Record<string, number>, next: Record<string, number>): boolean {
  const keys = Object.keys(current)
  return keys.length === Object.keys(next).length && keys.every((key) => current[key] === next[key])
}

/** What each network has received in its selected calendar period, by id, kept fresh while `active` (a screen that
 * shows data limits is open). */
export function useNetworkUsage(active: boolean, revision = 0): Record<string, number> {
  const preferences = useAppStore((store) => store.networkPreferences)
  const [usage, setUsage] = useState<Record<string, number>>({})

  useEffect(() => {
    if (!active) return
    let disposed = false
    const load = (): void => {
      void window.lychee
        .networkUsage()
        .then((next) => {
          if (disposed) return
          // An unchanged poll must not re-render: the schedule calendar rebuilds if its parent does.
          setUsage((current) => (sameUsage(current, next) ? current : next))
        })
        .catch(() => {})
    }
    load()
    const interval = setInterval(load, USAGE_POLL_MS)
    return () => {
      disposed = true
      clearInterval(interval)
    }
  }, [active, preferences, revision])

  return usage
}
