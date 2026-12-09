import { lastHelperStopping } from '@shared/mergeStatusText'
import { MERGE_HISTORY_SECONDS } from '@shared/types'
import { AlertTriangle, ChevronLeft } from 'lucide-react'
import { useEffect, useState } from 'react'
import { BigStat } from '../components/BigStat'
import { CombineDiagram } from '../components/CombineDiagram'
import { HeroBand } from '../components/HeroBand'
import { MERGE_ROW_GRID_COLUMNS, MergeNetworkRow } from '../components/MergeNetworkRow'
import { ScreenFooter } from '../components/ScreenFooter'
import { ThroughputChart } from '../components/ThroughputChart'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '../components/ui/alert-dialog'
import { Button, buttonVariants } from '../components/ui/button'
import { Switch } from '../components/ui/switch'
import { useFormatSpeed } from '../hooks/useFormatSpeed'
import { useNetworkVisuals } from '../hooks/useNetworkVisuals'
import { mergeBackend, useAppStore } from '../store/useAppStore'
import { lycheeBytesPerSec, mergeRows, mergeStatusView, type MergeTone } from '../utils/merge'

const TONE_CLASS: Record<MergeTone, string> = {
  active: 'text-[var(--color-wifi-text)]',
  busy: 'text-muted-foreground',
  idle: 'text-muted-foreground',
  attention: 'text-[var(--color-usb-text)]',
  error: 'text-destructive'
}

/** An IPC failure as the user should read it, without Electron's wrapper. */
function failureText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+': (Error: )?/,
    ''
  )
}

const sectionLabelClass =
  'font-mono text-[9.5px] leading-none font-medium tracking-[0.12em] text-muted-foreground uppercase'

function Option({
  label,
  hint,
  checked,
  onChange
}: {
  label: string
  hint: string
  checked: boolean
  onChange: (checked: boolean) => void
}): React.JSX.Element {
  return (
    <label className="flex items-start justify-between gap-6 py-2.5">
      <span className="flex min-w-0 flex-col gap-1">
        <span className="text-[12.5px] leading-[1.2] font-medium text-foreground">{label}</span>
        <span className="text-[11.5px] leading-[1.35] text-muted-foreground">{hint}</span>
      </span>
      <Switch checked={checked} onCheckedChange={(next) => onChange(next)} />
    </label>
  )
}

/** Combining connections system-wide (lychee-netd): every app's traffic over every connection at
 * once, as opposed to Lychee's own downloads, which use them without it. The switch, the
 * combined speed and each connection's share, and the few choices the helper has. */
export function NetworkScreen(): React.JSX.Element {
  const merging = useAppStore((store) => store.merging)
  const interfaces = useAppStore((store) => store.interfaces)
  const preferences = useAppStore((store) => store.networkPreferences)
  const downloads = useAppStore((store) => store.downloads)
  const setView = useAppStore((store) => store.setView)
  const setMerging = useAppStore((store) => store.setMerging)
  const setMergeOptions = useAppStore((store) => store.setMergeOptions)
  const setMergeNetwork = useAppStore((store) => store.setMergeNetwork)
  const setMergeWeight = useAppStore((store) => store.setMergeWeight)
  const setNetworkPreference = useAppStore((store) => store.setNetworkPreference)
  const mergeError = useAppStore((store) => store.mergeError)
  const formatSpeed = useFormatSpeed()
  const networkVisual = useNetworkVisuals()
  const [repair, setRepair] = useState<{ busy: boolean; error: string | null }>({
    busy: false,
    error: null
  })
  const [diagnostics, setDiagnostics] = useState<{ busy: boolean; note: string | null }>({
    busy: false,
    note: null
  })
  // The macOS setup step, and its removal, which both wait on an administrator prompt.
  const [setup, setSetup] = useState<{ busy: boolean; error: string | null }>({
    busy: false,
    error: null
  })
  const [removal, setRemoval] = useState<{
    open: boolean
    busy: boolean
    error: string | null
  }>({ open: false, busy: false, error: null })
  // Without per-device binding (Linux before 5.7) the helper captures Lychee's own downloads too.
  const [bindingSupported, setBindingSupported] = useState(true)

  useEffect(() => {
    document.title = 'Lychee — Network'
    return () => {
      document.title = 'Lychee'
    }
  }, [])

  useEffect(() => {
    let current = true
    window.lychee.deviceBindingSupported().then(
      (supported) => {
        if (current) setBindingSupported(supported)
      },
      () => {}
    )
    return () => {
      current = false
    }
  }, [])

  const status = mergeStatusView(merging)
  const running = merging.helper !== null && merging.totals !== null
  const merged = merging.status === 'on'
  const rows = mergeRows(merging, interfaces, preferences)
  const lycheeSpeeds = lycheeBytesPerSec(downloads)
  const visuals = rows.map((row) => networkVisual(row.id, row.kind, row.osName))
  // The diagram and chart draw the connections the OS counts traffic on, combined or not.
  const present = rows
    .map((row, index) => ({ row, visual: visuals[index] }))
    .filter(({ row }) => row.adapter?.present)
  const combined = present.filter(({ row }) => !row.excluded)
  const [downValue, downUnit] = running
    ? formatSpeed(merging.totals!.link_in_bps).split(' ')
    : ['—', undefined]
  const problem = status.tone === 'attention' || status.tone === 'error'
  const error = repair.error ?? setup.error ?? mergeError
  // Only macOS installs the helper in a separate step, which these buttons run.
  const separateSetup = window.lychee.platform === 'darwin'
  // A helper that stopped, could not be reached, or was held up by the last session's: with the
  // switch still on, starting it again is all there is to do.
  const restartable =
    merging.settings.enabled &&
    (merging.status === 'stopped' ||
      merging.status === 'unavailable' ||
      lastHelperStopping(merging))
  // A helper started for a repair stays off, so Repair is for combining switched off, as the About
  // text says, and for a helper that is off. With the switch on, Restart helper starts one again.
  const repairable =
    !merging.settings.enabled && (merging.helper === null || merging.helperState === 'off')
  // Each asks for an administrator password, and a removal must not race a setup.
  const helperBusy = setup.busy || removal.busy
  const setupLabel = !separateSetup
    ? null
    : merging.status === 'not_installed'
      ? 'Set up network helper'
      : merging.status === 'out_of_date'
        ? 'Update network helper'
        : null

  const exportDiagnostics = (): void => {
    setDiagnostics({ busy: true, note: null })
    void window.lychee
      .exportDiagnostics()
      .then((saved) => setDiagnostics({ busy: false, note: saved ? 'Diagnostics saved' : null }))
      .catch((error: unknown) => setDiagnostics({ busy: false, note: failureText(error) }))
  }

  const runRepair = (): void => {
    setRepair({ busy: true, error: null })
    mergeBackend
      .repairNetwork()
      .then(() => setRepair({ busy: false, error: null }))
      .catch((error: unknown) => setRepair({ busy: false, error: failureText(error) }))
  }

  // How the setup went shows in the status; only a refusal to run it at all lands here.
  const runSetup = (): void => {
    setSetup({ busy: true, error: null })
    mergeBackend
      .installHelper()
      .then(() => setSetup({ busy: false, error: null }))
      .catch((error: unknown) => setSetup({ busy: false, error: failureText(error) }))
  }

  const runRemoval = (): void => {
    setRemoval({ open: true, busy: true, error: null })
    mergeBackend
      .removeHelper()
      .then(() => setRemoval({ open: false, busy: false, error: null }))
      .catch((error: unknown) => setRemoval({ open: true, busy: false, error: failureText(error) }))
  }

  return (
    <div className="flex h-full flex-col bg-background">
      <div className="flex h-12 shrink-0 items-center gap-3 border-b-[0.5px] border-border px-5">
        <button
          type="button"
          onClick={() => setView({ name: 'list' })}
          className="-ml-2 flex min-w-0 items-center gap-1 rounded-md px-1.5 py-1 font-sans text-[15px] leading-none font-medium text-[var(--text-secondary)] hover:text-foreground"
        >
          <ChevronLeft className="size-4.5 shrink-0" />
          <span className="truncate">Downloads</span>
        </button>
        <h1 className="shrink-0 font-sans text-[14px] leading-none font-semibold">Network</h1>
        <div className="flex-1" />
        <span
          role="status"
          aria-label="Combining status"
          className={`min-w-0 truncate font-mono text-[11px] leading-none font-medium ${TONE_CLASS[status.tone]}`}
        >
          {status.label}
        </span>
        <label className="flex shrink-0 items-center gap-2 text-[12.5px] font-medium">
          Combine connections
          <Switch
            checked={merging.settings.enabled}
            onCheckedChange={(on) => setMerging(on)}
            aria-label="Combine connections"
          />
        </label>
      </div>

      <HeroBand>
        <div className="flex items-center gap-[14px]">
          <CombineDiagram
            networks={(present.length > 0
              ? combined
              : rows.map((row, index) => ({ row, visual: visuals[index] }))
            ).map(({ row, visual }) => ({
              solid: visual.solid,
              label: visual.name,
              speedBytesPerSec: running ? row.adapter?.link_in_bps : undefined
            }))}
            muted={!running}
            paused={running && !merged}
          />
          <div
            role="group"
            aria-label="Combined speed"
            className="flex min-w-[130px] shrink-0 flex-col gap-[7px]"
          >
            <BigStat
              label="TOTAL ↓"
              value={downValue}
              unit={downUnit}
              valueClass={running ? 'text-foreground' : 'text-muted-foreground'}
            />
            <div className="flex items-center gap-2 font-mono text-[10px] leading-none font-medium tabular-nums text-muted-foreground">
              <span>
                ↑{' '}
                <span className="font-semibold text-foreground">
                  {running ? formatSpeed(merging.totals!.link_out_bps) : '—'}
                </span>
              </span>
              <span className="opacity-35">·</span>
              <span>
                FLOWS{' '}
                <span className="font-semibold text-foreground">
                  {running ? merging.totals!.active_flows : '—'}
                </span>
              </span>
            </div>
            <div
              className={`font-mono text-[10px] leading-none font-medium tracking-[0.08em] uppercase ${TONE_CLASS[status.tone]}`}
            >
              {status.tone === 'error' ? 'Error' : status.label}
            </div>
          </div>
          <div
            className={`ml-auto min-w-0 max-w-[640px] flex-1 transition-opacity duration-200 ${
              running ? 'opacity-100' : 'opacity-45'
            }`}
          >
            <div className="font-mono text-[9.5px] leading-none font-medium tracking-[0.12em] text-muted-foreground">
              ALL APPS · LAST {MERGE_HISTORY_SECONDS}S
            </div>
            <ThroughputChart
              order={present.map(({ row, visual }) => ({
                interfaceId: row.id,
                solid: visual.solid,
                name: visual.name
              }))}
              historyByInterface={merging.history.down}
              endsAt={running ? 'now' : 'pause'}
            />
          </div>
        </div>
      </HeroBand>

      {(status.hint || error || restartable || setupLabel) && (
        <div
          role={problem || error ? 'alert' : 'status'}
          className={`flex items-start gap-2 border-b-[0.5px] border-border px-5 py-2.5 text-[12px] leading-[1.4] ${
            problem || error ? 'text-foreground' : 'text-muted-foreground'
          }`}
        >
          {(problem || error) && (
            <AlertTriangle
              aria-hidden
              className={`mt-px size-3.5 shrink-0 ${status.tone === 'error' || error ? 'text-destructive' : 'text-[var(--swatch-amber)]'}`}
            />
          )}
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span>{error ?? status.hint}</span>
            {!error && status.detail && (
              <span className="text-[11.5px] leading-[1.35] text-muted-foreground">
                {status.detail}
              </span>
            )}
          </div>
          {restartable && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="shrink-0"
              onClick={() => setMerging(true)}
            >
              Restart helper
            </Button>
          )}
          {setupLabel && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="shrink-0"
              disabled={helperBusy}
              onClick={runSetup}
            >
              {setupLabel}
            </Button>
          )}
        </div>
      )}
      {merging.status === 'off' && !merging.helper && (
        <p className="border-b-[0.5px] border-border px-5 py-2.5 text-[12px] leading-[1.4] text-muted-foreground">
          Combining is off. It sends every app’s traffic over the connections below. Lychee’s own
          downloads already use them without it.
        </p>
      )}

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto pb-4">
        <div
          role="table"
          aria-label="Connections"
          className="grid gap-x-3"
          style={{ gridTemplateColumns: MERGE_ROW_GRID_COLUMNS }}
        >
          <div
            role="row"
            className="sticky top-0 z-10 col-span-full grid grid-cols-subgrid gap-x-3 border-b border-border bg-background pt-2.5 pb-[7px] font-mono text-[9.5px] leading-none tracking-[0.12em] text-muted-foreground uppercase"
          >
            <div role="columnheader" aria-label="Status" />
            <div role="columnheader">Connection</div>
            <div role="columnheader">Internet</div>
            <div role="columnheader" className="text-right">
              Flows
            </div>
            <div role="columnheader" className="text-right">
              Weight
            </div>
            <div role="columnheader" className="pr-5 text-right">
              Speed
            </div>
          </div>
          {rows.map((row, index) => (
            <MergeNetworkRow
              key={row.id}
              row={row}
              visual={visuals[index]}
              live={running}
              lycheeBytesPerSec={lycheeSpeeds.get(row.id) ?? 0}
              showLycheeShare={bindingSupported}
              onSwitch={(enabled) => {
                if (
                  enabled &&
                  (row.limitReason || preferences[row.id]?.excludeFromMergeWhenLimited)
                ) {
                  setNetworkPreference(row.id, { excludeFromMergeWhenLimited: undefined })
                }
                setMergeNetwork(row.id, enabled)
              }}
              onExcludeWhenLimited={(on) =>
                setNetworkPreference(row.id, {
                  excludeFromMergeWhenLimited: on ? true : undefined
                })
              }
              onWeight={(weight) => setMergeWeight(row.id, weight)}
            />
          ))}
        </div>
        {rows.length === 0 && (
          <p role="status" className="px-5 py-6 text-center text-[12.5px] text-muted-foreground">
            No connections found.
          </p>
        )}

        {merging.skipped.length > 0 && (
          <section aria-label="Also seen but not used" className="px-5 pt-5">
            <h2 className={sectionLabelClass}>Also seen but not used</h2>
            <ul className="mt-2 flex flex-col gap-1.5">
              {merging.skipped.map((entry) => (
                <li
                  key={entry.name}
                  className="flex items-baseline gap-2 text-[12px] leading-[1.3]"
                >
                  <span className="font-mono text-[11px] font-medium text-[var(--text-secondary)]">
                    {entry.name}
                  </span>
                  <span className="text-muted-foreground">{entry.reason}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section aria-label="Options" className="px-5 pt-5">
          <h2 className={sectionLabelClass}>Options</h2>
          <div className="mt-1 flex max-w-[560px] flex-col divide-y-[0.5px] divide-border">
            <Option
              label="Pause by itself when only one connection works"
              hint="Combining one connection only slows it down. It picks up again once two work."
              checked={merging.settings.autoPause}
              onChange={(autoPause) => setMergeOptions({ autoPause })}
            />
            <Option
              label="Use IPv6 only when every connection has it"
              hint={
                merging.ipv6?.detail ??
                'Otherwise apps that prefer IPv6 would only use the connections that have it.'
              }
              checked={merging.settings.ipv6 === 'auto'}
              onChange={(auto) => setMergeOptions({ ipv6: auto ? 'auto' : 'on' })}
            />
          </div>
        </section>

        <section aria-label="About combining connections" className="px-5 pt-5">
          <h2 className={sectionLabelClass}>About combining connections</h2>
          <div className="mt-2 flex max-w-[640px] flex-col gap-2 text-[12px] leading-[1.45] text-muted-foreground">
            <p>
              Combining connections sends the internet traffic of every app on this computer across
              the connections above, instead of leaving all of it on one. Lychee’s own downloads
              already split a file across the connections you pick, and they do that with combining
              switched off.
            </p>
            {!bindingSupported && (
              <p>
                On this system Lychee’s own downloads are combined too, so per-network limits and
                the Lychee share are approximate.
              </p>
            )}
            <p>
              It stays off until you switch Combine connections on. On Mac, setting up the network
              helper the first time asks for an administrator password, and a Lychee update asks
              again only when it changes the network helper. Windows asks the same way, through a
              User Account Control prompt; Windows on ARM is not supported yet. The Linux AppImage
              asks each time Lychee starts the helper; Linux deb and rpm installs need nothing extra
              once you are in the lychee group. You can say no. Combining stays off, and Lychee’s
              downloads are unchanged.
            </p>
            <p>
              While combining is on, closing the window keeps Lychee in the tray. Switch Combine
              connections off to stop. If the network seems stuck afterwards, switch combining off
              and use Repair network settings. That clears routes the helper added.
            </p>
            <p>
              Each connection can see the traffic sent through it, including part of the DNS
              lookups. A site can see more than one public address, because different connections
              leave through different providers.
            </p>
            <p>
              A data limit counts only what Lychee downloads. Other apps are not counted, so a phone
              hotspot can still use a lot of data while combining is on. Mark that connection as
              metered under Speed &amp; data limits, and turn on Leave out when metered or at its
              data limit if it should drop out of combining once it is metered or the allowance is
              used up. That choice is off until you turn it on.
            </p>
            <p>
              If Tailscale is using an exit node, combining stays off and this page says so. An exit
              node already sends traffic out through Tailscale, and combining would try to take the
              same routes. Ordinary Tailscale use, without an exit node, is left alone.
            </p>
          </div>
        </section>
      </div>

      <ScreenFooter className="justify-between">
        <span className="min-w-0 truncate font-mono text-[10.5px] text-muted-foreground">
          {merging.helper
            ? `Network helper ${merging.helper.version} · ${merging.helper.os}/${merging.helper.arch}`
            : 'Network helper not running'}
        </span>
        <span className="flex shrink-0 items-center gap-2">
          {diagnostics.note && (
            <span className="max-w-[220px] truncate font-mono text-[10.5px] text-muted-foreground">
              {diagnostics.note}
            </span>
          )}
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={diagnostics.busy}
            onClick={exportDiagnostics}
          >
            {diagnostics.busy ? 'Exporting…' : 'Export diagnostics'}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={!repairable || repair.busy}
            onClick={runRepair}
          >
            {repair.busy ? 'Repairing…' : 'Repair network settings'}
          </Button>
          {separateSetup && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={helperBusy}
              onClick={() => setRemoval({ open: true, busy: false, error: null })}
            >
              Remove network helper
            </Button>
          )}
        </span>
      </ScreenFooter>

      <AlertDialog
        open={removal.open}
        // Reads the latest state, not this render's, so nothing closes it while the removal runs.
        onOpenChange={(open) =>
          setRemoval((current) => (current.busy ? current : { open, busy: false, error: null }))
        }
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove network helper?</AlertDialogTitle>
            <AlertDialogDescription>
              Combining switches off, and the network helper and the rule that lets it start without
              a password are removed from this Mac. That asks for an administrator password.
              Switching Combine connections on later sets it up again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            {removal.error && (
              <p role="alert" className="text-[13px] text-destructive">
                {removal.error}
              </p>
            )}
            <AlertDialogCancel disabled={removal.busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={helperBusy}
              className={buttonVariants({ variant: 'destructive', size: 'sm' })}
              onClick={(event) => {
                // Skips Base UI's own close: the confirmation stays open until the removal is done,
                // and stays open if it fails.
                event.preventBaseUIHandler()
                runRemoval()
              }}
            >
              {removal.busy ? 'Removing…' : 'Remove helper'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
