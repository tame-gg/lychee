import {
  mergeStatusView as sharedStatusView,
  type MergeStatusFacts,
  type MergeStatusView,
  type MergeTone
} from '@shared/mergeStatusText'
import type {
  DownloadState,
  LimitExcludeReason,
  MergeAdapter,
  MergeLinkState,
  MergeState,
  NetworkInterfaceInfo,
  NetworkInterfaceKind,
  NetworkPreferences
} from '@shared/types'

export type { MergeStatusView, MergeTone }

/** A status as the page and the sidebar show it (see mergeStatusText.ts), worded for the OS
 * Lychee runs on. */
export function mergeStatusView(state: MergeStatusFacts): MergeStatusView {
  return sharedStatusView(state, window.lychee.platform)
}

/** The sidebar dot: teal merging, amber needing the user, red failed, grey otherwise. */
export function mergeToneColor(tone: MergeTone): string {
  switch (tone) {
    case 'active':
      return 'var(--color-wifi)'
    case 'attention':
      return 'var(--swatch-amber)'
    case 'error':
      return 'var(--color-danger)'
    default:
      return 'var(--icon-muted)'
  }
}

/** The kind of an adapter the helper names that Lychee's own list doesn't have (yet), from its
 * name, as the test interface list guesses it. */
export function guessKind(name: string): NetworkInterfaceKind {
  const lower = name.toLowerCase()
  if (/wi-?fi|wlan|wlp|airport|wireless/.test(lower)) return 'wifi'
  if (/usb|iphone|android|rndis|tether|enx/.test(lower)) return 'usb'
  return 'ethernet'
}

/** The helper's own adapter, which must never be offered as a connection to combine (L-5 hides it
 * from the interface list for good; until then, here). */
export function isMergeTun(iface: NetworkInterfaceInfo, tunName: string | null): boolean {
  if (tunName && iface.id === tunName) return true
  if (iface.id === 'lychee-netd') return true
  return iface.addresses.some(
    (address) =>
      address.address.startsWith('198.18.0.') ||
      address.address.toLowerCase().startsWith('fd6e:6d65:7267:')
  )
}

/** One row of the page: an adapter the helper reports, or before it has run, a network Lychee
 * sees — keyed by name, which is the interface id on every OS. */
export interface MergeRowModel {
  id: string
  kind: NetworkInterfaceKind
  osName: string
  adapter: MergeAdapter | null
  /** In the saved exclusion list: changes at once on a click, the helper's flag a tick later. */
  excluded: boolean
  /** A pinned weight, from the settings. */
  manualWeight: number | undefined
  excludeWhenLimited: boolean
  limitReason: LimitExcludeReason | null
}

export function lycheeBytesPerSec(downloads: Record<string, DownloadState>): Map<string, number> {
  const speeds = new Map<string, number>()
  for (const download of Object.values(downloads)) {
    if (download.status !== 'downloading') continue
    for (const network of download.networks) {
      speeds.set(network.id, (speeds.get(network.id) ?? 0) + network.speedBytesPerSec)
    }
  }
  return speeds
}

export function limitExcludeText(reason: LimitExcludeReason): string {
  return reason === 'metered'
    ? 'Left out of combining: this connection is metered'
    : 'Left out of combining: its data limit is reached'
}

export function mergeRows(
  merging: MergeState,
  interfaces: NetworkInterfaceInfo[],
  preferences: NetworkPreferences = {}
): MergeRowModel[] {
  const byId = new Map(interfaces.map((iface) => [iface.id, iface]))
  const row = (id: string, adapter: MergeAdapter | null): MergeRowModel => {
    const iface = byId.get(id)
    return {
      id,
      kind: iface?.kind ?? guessKind(id),
      osName: iface?.displayName ?? id,
      adapter,
      excluded: merging.settings.excluded.includes(id) || merging.limited[id] !== undefined,
      manualWeight: merging.settings.weights[id],
      excludeWhenLimited: preferences[id]?.excludeFromMergeWhenLimited === true,
      limitReason: merging.limited[id] ?? null
    }
  }
  if (merging.adapters.length > 0) {
    return merging.adapters
      .filter((adapter) => adapter.present || adapter.active_flows > 0)
      .map((adapter) => row(adapter.name, adapter))
      .sort((a, b) => a.id.localeCompare(b.id))
  }
  return interfaces
    .filter((iface) => !isMergeTun(iface, merging.tun?.name ?? null))
    .map((iface) => row(iface.id, null))
}

export const LINK_STATE_TEXT: Record<MergeLinkState, string> = {
  none: '—',
  checking: 'Checking…',
  up: 'Online',
  down: 'No internet'
}

/** A weight as the table shows it: "1.0×", two decimals below one. */
export function formatWeight(weight: number): string {
  return `${weight >= 1 ? weight.toFixed(1) : weight.toFixed(2)}×`
}
