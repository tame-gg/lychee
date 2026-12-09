import { mergeStatusLabel } from '../../../shared/mergeStatusText'
import type { MergeState, MergeStatus } from '../../../shared/types'

const ALIVE: ReadonlySet<MergeStatus> = new Set(['on', 'paused_auto', 'starting', 'reconnecting'])

export function mergeKeepsAlive(state: MergeState): boolean {
  return state.settings.enabled && ALIVE.has(state.status)
}

/** The status word the Network page shows, so a failure never reads 'Off' in the tray. */
export function mergeTrayLabel(state: MergeState): string {
  return mergeStatusLabel(state)
}
