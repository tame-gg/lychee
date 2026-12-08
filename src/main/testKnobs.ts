import { app } from 'electron'
import { isIP } from 'node:net'
import type { NetworkInterfaceInfo, NetworkPageMode } from '../shared/types'

// Overrides for the end-to-end suite (e2e/), read from the environment. A packaged build ignores
// all of them, so a shipped app can't be steered through its environment variables.
const env: NodeJS.ProcessEnv = app.isPackaged ? {} : process.env

function positiveNumber(name: string, fallback: number): number {
  const value = Number(env[name])
  return value > 0 ? value : fallback
}

function networkPageMode(value: string | undefined): NetworkPageMode | undefined {
  if (value === '1' || value === 'helper') return 'helper'
  if (value === 'mock' || value?.startsWith('mock:')) return value as NetworkPageMode
  if (value === '0' || value === 'off') return 'off'
  return undefined
}

export const testKnobs = {
  userDataDir: env['LYCHEE_USER_DATA'],
  /** Keeps the window off-screen so a test run doesn't pop windows up over the desktop. */
  hideWindow: env['LYCHEE_E2E_HIDE_WINDOW'] === '1',
  netdControlPath: env['LYCHEE_E2E_NETD'] || undefined,
  /** `LYCHEE_E2E_TAILSCALE_STATUS=none` reports no Tailscale; any other value is the path of a
   * recorded `tailscale status --json`. Keeps the suite from reading the machine's own Tailscale. */
  tailscaleStatus: env['LYCHEE_E2E_TAILSCALE_STATUS'] || undefined,
  diagnosticsPath: env['LYCHEE_E2E_DIAGNOSTICS'] || undefined,
  /** `LYCHEE_NETWORK_PAGE=1` shows the Network page; `mock` (or `mock:<status>`, e.g.
   * `mock:not_installed`) drives it from a simulation instead of the helper. */
  networkPage: networkPageMode(env['LYCHEE_NETWORK_PAGE']),
  blockBytes: positiveNumber('LYCHEE_E2E_BLOCK_BYTES', 8 * 1024 * 1024),
  retryBaseDelayMs: positiveNumber('LYCHEE_E2E_RETRY_BASE_MS', 1000),
  stallTimeoutMs: positiveNumber('LYCHEE_E2E_STALL_MS', 20_000),
  connectTimeoutMs: positiveNumber('LYCHEE_E2E_CONNECT_MS', 10_000),
  /** How long a server that keeps answering busy (429, 503, …) is waited out; see
   * downloadManager.ts. */
  serverBusyForMs: positiveNumber('LYCHEE_E2E_SERVER_BUSY_MS', 5 * 60_000),
  slowWarmupMs: positiveNumber('LYCHEE_E2E_SLOW_WARMUP_MS', 5_000),
  slowForMs: positiveNumber('LYCHEE_E2E_SLOW_FOR_MS', 10_000),
  silentAfterMs: positiveNumber('LYCHEE_E2E_SILENT_MS', 5_000),
  hedgeAfterMs: positiveNumber('LYCHEE_E2E_HEDGE_MS', 2_000),
  /** How long a magnet link may take to find peers that send its metadata. */
  magnetTimeoutMs: positiveNumber('LYCHEE_E2E_MAGNET_MS', 3 * 60_000),
  /** Tests turn the DHT off, so a run never reaches out to the internet's DHT nodes. */
  torrentDht: env['LYCHEE_E2E_DHT'] !== '0'
}

/** `LYCHEE_E2E_STREAMS=2` fixes how many streams each network runs and turns the automatic
 * sizing off, so a test can count requests. Read on every call rather than once, so a test can
 * change it between downloads. */
export function testStreamsPerNetwork(): number | null {
  if (app.isPackaged) return null
  const value = Number(process.env['LYCHEE_E2E_STREAMS'])
  return value > 0 ? value : null
}

/** `LYCHEE_E2E_INTERFACES=a=127.0.0.1,b=192.168.1.5` replaces the real interface list. Read on
 * every call rather than once, so a test can make a network "disappear" mid-download by
 * rewriting process.env in the main process. */
export function testInterfaces(): NetworkInterfaceInfo[] | null {
  if (app.isPackaged) return null
  const raw = process.env['LYCHEE_E2E_INTERFACES']
  if (raw === undefined) return null
  return raw
    .split(',')
    .filter(Boolean)
    .map((entry) => {
      const [id, address, subnet, kind] = entry.split('=')
      const inferredKind =
        kind === 'usb'
          ? ('usb' as const)
          : kind === 'wifi' ||
              id.toLowerCase().includes('wi-fi') ||
              id.toLowerCase().includes('wifi')
            ? ('wifi' as const)
            : ('ethernet' as const)
      return {
        id,
        device: id,
        displayName: id,
        addresses: [{ address, family: isIP(address) === 6 ? 6 : 4, subnet: subnet || undefined }],
        kind: inferredKind
      }
    })
}
