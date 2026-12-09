import { lstat } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { limitExcludeReason, type NetworkLimitFact } from '../../../shared/mergeLimits'
import {
  OTHER_USER_MESSAGE,
  TAILSCALE_EXIT_NODE_MESSAGE,
  helperOutOfDateMessage
} from '../../../shared/mergeMessages'
import {
  DEFAULT_MERGE_SETTINGS,
  validAdapterName,
  validWeight
} from '../../../shared/mergeSettings'
import {
  MERGE_HISTORY_SECONDS,
  type LimitExcludeReason,
  type MergeOptionsPatch,
  type MergeSettings,
  type MergeSkipped,
  type MergeState,
  type MergeStatus
} from '../../../shared/types'
import { detectTailscaleExitNode } from './tailscaleExitNode'
import {
  ADMIN_ACCOUNT_MESSAGE,
  adoptedHelper,
  exitStatus,
  type ExistingHelper,
  type ExitStatus,
  type FailedLaunch,
  type HelperProcess,
  type InstallResult,
  type LaunchedHelper,
  type LaunchResult,
  type Launcher,
  type RemoveResult
} from './elevate'
import { ConnectionClosedError, NetdClient, NetdError, type SocketFactory } from './netdClient'
import {
  DEFAULT_LIMITS,
  type Cmd,
  type HelloResult,
  type Limits,
  type Snapshot,
  type StateInfo,
  type StatsData,
  type StatusResult
} from './protocol'
import { ERROR_FILE_NOT_FOUND, ERROR_PIPE_BUSY, WindowsError } from './windowsPipe'

export interface MergeSettingsStore {
  load(): Promise<MergeSettings>
  save(settings: MergeSettings): Promise<void>
}

export interface MergeTiming {
  connectRetryMs: number
  connectTimeoutMs: number
  // How long a launch whose administrator prompt may still be up is waited for before its helper
  // has made its control path (connectWithin).
  promptTimeoutMs: number
  reconnectEveryMs: number
  graceMs: number | null
  pushEveryMs: number
  quitTimeoutMs: number
  commandTimeoutMs: number
  longCommandTimeoutMs: number
}

export const DEFAULT_MERGE_TIMING: MergeTiming = {
  connectRetryMs: 250,
  connectTimeoutMs: 30000,
  // Five minutes is time to look up a password or fetch an administrator. A prompt still open
  // after that has most likely been forgotten, and it is taken down rather than left to start a
  // helper long after anyone waited for it.
  promptTimeoutMs: 300000,
  reconnectEveryMs: 500,
  graceMs: null,
  pushEveryMs: 1000,
  quitTimeoutMs: 1000,
  commandTimeoutMs: 5000,
  longCommandTimeoutMs: 45000
}

export interface MergeControllerOptions {
  launcher: Launcher
  // Lychee's own version, which hello sends as client_version.
  version: string
  // The only helper_version this Lychee accepts: the helper it was built with (__NETD_VERSION__).
  helperVersion: string
  settings: MergeSettingsStore
  push: (state: MergeState) => void
  log?: (line: string) => void
  connect?: SocketFactory
  platform?: NodeJS.Platform
  // The user Lychee runs as, who owns the control socket of a helper serving it.
  // process.getuid() unless set.
  uid?: number
  timing?: Partial<MergeTiming>
  readTailscaleStatus?: () => Promise<string | null>
}

export const NO_ADAPTERS_MESSAGE = 'No network connection is available to combine'
export const STOPPED_MESSAGE = 'Helper stopped unexpectedly'
export const RECONNECTING_MESSAGE = 'Reconnecting to the network helper'
export const BUSY_MESSAGE = 'Another Lychee is already using the network helper'
export const REPAIR_SWITCHED_ON_MESSAGE = 'Switch Combine connections off first'
// Reported as needs_permission when nobody answered a launch's administrator prompt in time, as
// PERMISSION_MESSAGE is when the prompt was declined.
export const PROMPT_TIMEOUT_MESSAGE = 'the administrator prompt was not answered in time'

function sameMergeSnapshot(before: MergeState, after: MergeState): boolean {
  const view = (state: MergeState): MergeState => ({ ...state, stateSince: null })
  return JSON.stringify(view(before)) === JSON.stringify(view(after))
}

type CommandFailure = { status: 'error' | 'unsupported' | 'needs_permission'; message: string }

type Established =
  | { kind: 'ok'; client: NetdClient; fresh: boolean }
  | { kind: 'retry'; message: string }
  | { kind: 'fatal' }

// A connection whose hello has already completed.
interface Attached {
  client: NetdClient
  hello: HelloResult
}

// What is at a control path when no helper could be reattached there: nothing, another account's
// helper's socket, which this user may not connect to, a socket file nobody accepts on, or
// something that accepted the connection. In this order, a later one says more about whether this
// user's own helper still runs, so it counts over an earlier one.
type Seen = 'gone' | 'other_user' | 'refused' | 'listening'
const SEEN_ORDER: readonly Seen[] = ['gone', 'other_user', 'refused', 'listening']

type Adoption =
  | ({ kind: 'adopted' } & Attached)
  | { kind: 'none'; seen: Seen }
  // Reported as is, with no launch: another client holds the helper's session, or the helper is
  // of another version and the launcher cannot start one of its own.
  | { kind: 'refused'; failure: FailedLaunch }

// Why a session is opened. Repair needs no switch. A start for combining stops before its next
// launch or prompt once the switch goes off, and only one the user has just asked for may run the
// setup step.
type Intent = 'repair' | 'merge' | 'merge_interactive'

// A Set up or Remove network helper request, from when it is asked for until it settles.
interface HelperRequest {
  kind: 'setup' | 'remove'
  done: Promise<void>
}

const STATS_INTERVAL_MS = 1000
const ADOPT_CONNECT_MS = 1000
// How much longer than its grace period a helper from the last session gets to stop by itself.
const SELF_CONFLICT_EXTRA_MS = 2000

// Combining cannot start until the user does something: answer the prompt, use an administrator
// account, quit the other tool. Another tool that is the last session's helper is not one of these.
const USER_MUST_ACT: ReadonlySet<MergeStatus> = new Set<MergeStatus>([
  'needs_permission',
  'needs_admin',
  'unsupported',
  'another_tool'
])
// Launch failures the setup step (or the update of an installed helper) can fix.
const NEEDS_SETUP: ReadonlySet<MergeStatus> = new Set<MergeStatus>(['not_installed', 'out_of_date'])
// A launched process that ends with one of these while the session is up was only a wrapper: its
// helper lost the lock to the one Lychee is talking to (4), or the prompt was cancelled.
const WRAPPER_EXITS: ReadonlySet<number> = new Set([4, -128, 126, 1223])

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function failed(status: FailedLaunch['status'], message: string): FailedLaunch {
  return { kind: 'failed', status, message }
}

// The pipe exists but has no free instance yet, or was between instances (spec 2.4): try again.
function pipeNotReady(error: unknown): boolean {
  return (
    error instanceof WindowsError &&
    (error.code === ERROR_PIPE_BUSY || error.code === ERROR_FILE_NOT_FOUND)
  )
}

function processGone(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

async function socketGone(path: string): Promise<boolean> {
  // A named pipe cannot be looked at without opening it, which would take one of its instances.
  if (path.startsWith('\\\\')) return false
  try {
    await lstat(path)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

export class MergeController {
  private readonly options: MergeControllerOptions
  private readonly timing: MergeTiming
  private readonly platform: NodeJS.Platform
  private readonly log: (line: string) => void
  private settings: MergeSettings = { ...DEFAULT_MERGE_SETTINGS }
  private status: MergeStatus = 'off'
  private message: string | null = null
  private commandFailure: CommandFailure | null = null
  private helper: HelperProcess | null = null
  // The process this controller launched, as opposed to a helper it reattached to.
  private launched: HelperProcess | null = null
  // The status is another_tool because of the helper's own lock (the last session's helper).
  private selfConflict = false
  private controlPath: string | null = null
  private verify: (() => Promise<void>) | null = null
  private client: NetdClient | null = null
  private hello: HelloResult | null = null
  private limits: Limits = DEFAULT_LIMITS
  private lastInstance: string | null = null
  private helperState: StateInfo | null = null
  private snapshot: Snapshot | null = null
  private skipped: MergeSkipped[] = []
  private lastDiscoverySeq: number | null = null
  private readonly history = { down: new Map<string, number[]>(), up: new Map<string, number[]>() }
  private seq = 0
  private pushTimer: NodeJS.Timeout | null = null
  private lastPushAt = 0
  private gate: Promise<NetdClient | null> | null = null
  // The running gate may run the setup step, because the user asked for combining.
  private gateInteractive = false
  // Set up and Remove requests not yet settled, oldest first. Each waits for the one before it,
  // so their administrator prompts never overlap and take effect in the order asked for.
  private readonly requests: HelperRequest[] = []
  // The launcher's setup step while it runs, whether Set up or a start asked for it. Anyone else
  // who needs it gets this one's result, so only one install prompt is ever shown.
  private installing: Promise<InstallResult> | null = null
  // The helper is being stopped and removed; a start waits for that.
  private removal: Promise<void> | null = null
  // Counts switch changes and Removes. A switch-on still waiting, for a removal or for the
  // Tailscale check, gives way to any later one, so the last thing asked for decides the switch.
  private switchChanges = 0
  private pendingOn = 0
  private refreshing = false
  private sessionReady = false
  private shuttingDown = false
  private readonly reapplying = new Set<string>()
  private limited: Record<string, LimitExcludeReason> = {}
  private readonly limitHold = new Set<string>()
  private exitNodeBlocked = false

  constructor(options: MergeControllerOptions) {
    this.options = options
    this.timing = { ...DEFAULT_MERGE_TIMING, ...options.timing }
    this.platform = options.platform ?? process.platform
    this.log = options.log ?? ((): void => {})
  }

  async start(): Promise<void> {
    try {
      this.settings = await this.options.settings.load()
    } catch (error) {
      this.log(`cannot load the merge settings: ${describe(error)}`)
    }
    if (this.settings.enabled && (await this.exitNodeActive())) {
      await this.blockForExitNode()
      return
    }
    this.pushSoon(true)
    // Never the setup step: its administrator prompt waits until the user turns combining on.
    if (this.settings.enabled) await this.enable('merge')
  }

  state(): MergeState {
    const hello = this.hello
    const snapshot = this.snapshot
    const info = this.helperState ?? snapshot
    return {
      seq: this.seq,
      status: this.status,
      message: this.message,
      settings: {
        ...this.settings,
        excluded: [...this.settings.excluded],
        weights: { ...this.settings.weights }
      },
      helper: hello
        ? {
            version: hello.helper_version,
            pid: hello.pid,
            os: hello.os,
            arch: hello.arch,
            instance: hello.instance,
            capabilities: Array.isArray(hello.capabilities) ? [...hello.capabilities] : []
          }
        : null,
      helperState: info?.state ?? null,
      capture: info?.capture ?? hello?.capture ?? null,
      autopause: info?.autopause ?? null,
      ipv6: info?.ipv6 ?? null,
      tun: info?.tun ?? null,
      stateSince: info?.state_since ?? null,
      totals: snapshot?.totals ?? null,
      adapters: snapshot?.adapters ?? [],
      skipped: this.skipped,
      discoverySeq: snapshot?.discovery_seq ?? 0,
      limited: { ...this.limited },
      history: {
        down: Object.fromEntries(
          [...this.history.down].map(([name, series]) => [name, [...series]])
        ),
        up: Object.fromEntries([...this.history.up].map(([name, series]) => [name, [...series]]))
      }
    }
  }

  pushState(): void {
    this.pushSoon(true)
  }

  async setMerging(on: boolean): Promise<void> {
    if (this.shuttingDown) return
    const asked = ++this.switchChanges
    if (!on) {
      this.exitNodeBlocked = false
      this.log('merging disabled')
      await this.saveSettings({ ...this.settings, enabled: false })
      await this.disable()
      return
    }
    // A Remove asked for before this ends first, so the start then finds the helper gone and
    // offers the setup as any switch-on would. Waiting here, not in the start, keeps the removal
    // (which waits for starts) from waiting for this.
    const removing = this.requests.findLast((request) => request.kind === 'remove')
    if (removing) {
      this.log('merging asked for: waiting for the network helper to be removed first')
      await removing.done.catch(() => undefined)
      if (this.replaced(asked)) return
    }
    const exitNode = await this.exitNodeActive()
    if (this.replaced(asked)) return
    if (exitNode) {
      this.log('merging refused: tailscale exit node')
      await this.blockForExitNode()
      return
    }
    // The exit node an earlier switch-on was refused for is gone, so the status follows the
    // helper again.
    this.exitNodeBlocked = false
    this.log('merging enabled')
    await this.saveSettings({ ...this.settings, enabled: true })
    await this.enable('merge_interactive')
  }

  async setOptions(patch: MergeOptionsPatch): Promise<void> {
    const next = { ...this.settings }
    const ipv6 = patch.ipv6
    if (ipv6 !== undefined) {
      if (ipv6 !== 'auto' && ipv6 !== 'on' && ipv6 !== 'off') throw new Error('Unknown IPv6 mode')
      next.ipv6 = ipv6
    }
    if (patch.autoPause !== undefined) next.autoPause = patch.autoPause === true
    await this.saveSettings(next)
    const client = this.session()
    if (!client) return
    if (ipv6 !== undefined) await this.send(client, 'set_ipv6', { mode: next.ipv6 })
    if (patch.autoPause !== undefined) {
      const enabled = next.autoPause
      await this.setAutopause(client, enabled, () =>
        this.send(client, 'set_autopause', { enabled })
      )
    }
  }

  async setNetwork(id: string, enabled: boolean): Promise<void> {
    if (!validAdapterName(id)) throw new Error('Unknown network')
    if (enabled) {
      if (this.limited[id] !== undefined) {
        this.limitHold.add(id)
        const limited = { ...this.limited }
        delete limited[id]
        this.limited = limited
        this.pushSoon(true)
      }
    } else {
      this.limitHold.delete(id)
    }
    const excluded = this.settings.excluded.filter((name) => name !== id)
    if (!enabled) excluded.push(id)
    await this.saveSettings({ ...this.settings, excluded })
    const client = this.session()
    if (!client) return
    await this.send(client, enabled ? 'include' : 'exclude', { adapter: id })
  }

  async setWeight(id: string, weight: number | 'auto'): Promise<void> {
    if (!validAdapterName(id)) throw new Error('Unknown network')
    if (weight !== 'auto' && !validWeight(weight)) throw new Error('Weight out of range')
    const weights = { ...this.settings.weights }
    if (weight === 'auto') delete weights[id]
    else weights[id] = weight
    await this.saveSettings({ ...this.settings, weights })
    const client = this.session()
    if (!client) return
    await this.send(client, 'set_weight', { adapter: id, weight })
  }

  // Runs the helper's cleanup of what a crash left behind, only with the switch off. Cleanup runs
  // only while the helper is off (spec 7.13), so a helper started for it stays off, which is
  // right for a switch that reads off and wrong for one that reads on. With the switch on, Restart
  // helper is the page's way to start a helper again.
  async repair(): Promise<void> {
    if (this.settings.enabled) throw new Error(REPAIR_SWITCHED_ON_MESSAGE)
    const client = await this.ensureSession()
    if (!client) throw new Error(this.message ?? 'The network helper is not available')
    try {
      await client.request('cleanup')
    } catch (error) {
      throw new Error(error instanceof NetdError ? error.message : describe(error))
    }
  }

  // Runs the launcher's setup step: on macOS the one-time install of the helper, or its update
  // after a Lychee update changed it. That asks for an administrator password. Combining then
  // starts if the switch is on. A failure is reported through the status, as for a launch. While
  // a helper is in session, the switch and the status stay as they are and a failure is logged.
  // A removal asked for first ends before the setup starts, and a setup step that a start the
  // switch asked for is already running is shared, not shown a second time.
  async installHelper(): Promise<void> {
    if (this.shuttingDown) return
    if (!this.options.launcher.install) throw new Error('The network helper needs no setup here')
    return this.request('setup', (before) => this.setUpAndStart(before))
  }

  // Queues a Set up or Remove behind the newest request not yet settled. Right behind one of its
  // own kind it gets that one's prompt and outcome; otherwise it waits its turn, so Set up,
  // Remove, Set up shows three prompts in that order and ends set up. A request only ever joins
  // the newest one, so nothing asked for later can undo it before it runs.
  private request(
    kind: HelperRequest['kind'],
    run: (before: Promise<void> | null) => Promise<void>
  ): Promise<void> {
    const newest = this.requests.at(-1)
    if (newest?.kind === kind) return newest.done
    const request: HelperRequest = { kind, done: run(newest?.done ?? null) }
    this.requests.push(request)
    const settled = (): void => {
      const index = this.requests.indexOf(request)
      if (index >= 0) this.requests.splice(index, 1)
    }
    void request.done.then(settled, settled)
    return request.done
  }

  private async setUpAndStart(before: Promise<void> | null): Promise<void> {
    // The removal asked for before this ends before this prompt appears, so the two prompts and
    // their statuses never interleave. Whether it worked does not matter here.
    await before?.catch(() => undefined)
    if (this.shuttingDown) return
    // A helper already in session keeps running through the setup, and its status stays shown.
    if (!this.session()) {
      this.commandFailure = null
      this.setStatus('starting', null)
    }
    const installed = await this.setUpHelper()
    if (this.shuttingDown) return
    if (this.session()) {
      // The running helper is not affected either way, so neither the switch nor the status
      // changes for a setup that failed or was cancelled.
      if (installed.kind === 'failed') {
        this.log(`the network helper was not set up: ${installed.message}`)
      }
      this.refreshStatus()
      return
    }
    if (installed.kind === 'failed') {
      this.fail(installed)
      if (USER_MUST_ACT.has(installed.status)) await this.switchOff(installed.status)
      return
    }
    if (!this.settings.enabled) {
      if (this.exitNodeBlocked) this.refreshStatus()
      else this.setStatus('off', null)
      return
    }
    if (await this.exitNodeActive()) {
      this.log('merging refused: tailscale exit node')
      await this.blockForExitNode()
      return
    }
    // The setup has just run, so the start that follows does not offer it a second time.
    await this.enable('merge')
  }

  // Stops the helper and removes what the setup step installed. Combining is switched off, since
  // it cannot start without the helper, and a switch-on asked for later waits for the removal. A
  // setup asked for first ends before the removal starts. Throws when the removal fails.
  async removeHelper(): Promise<void> {
    const uninstall = this.options.launcher.uninstall
    if (this.shuttingDown) return
    if (!uninstall) throw new Error('The network helper is not installed separately here')
    // Remove turns the switch off, so a switch-on still waiting for an earlier removal gives way.
    this.switchChanges++
    return this.request('remove', (before) =>
      this.remove(() => uninstall.call(this.options.launcher), before)
    )
  }

  private async remove(
    uninstall: () => Promise<RemoveResult>,
    before: Promise<void> | null
  ): Promise<void> {
    this.log('removing the network helper')
    this.exitNodeBlocked = false
    this.commandFailure = null
    await this.saveSettings({ ...this.settings, enabled: false })
    // The setup asked for before this ends before this prompt appears. With the switch now off,
    // it does not start combining when it succeeds.
    await before?.catch(() => undefined)
    // A start or a reconnect in progress settles first, and any setup step still running ends, so
    // the uninstall prompt never shows beside an install prompt. With the switch off, a start
    // stops before its next launch or prompt.
    for (;;) {
      if (this.gate) await this.gate.catch(() => null)
      else if (this.installing) await this.installing
      else break
    }
    if (this.shuttingDown) return
    const removal = this.stopAndRemove(uninstall)
    // A start asked for from here on waits for the removal, and then finds the helper gone.
    this.removal = removal
    try {
      await removal
    } finally {
      if (this.removal === removal) this.removal = null
    }
  }

  private async stopAndRemove(uninstall: () => Promise<RemoveResult>): Promise<void> {
    // Detached before quit, as in shutdown(): a quit that is not acknowledged closes the
    // connection as if it were lost, and nothing may reconnect to the helper being removed.
    const client = this.client
    this.client = null
    this.hello = null
    this.reapplying.clear()
    await this.stopHelper(client, this.helper)
    this.helper = null
    this.launched = null
    this.showIdle('off', null)
    let removed: RemoveResult
    try {
      removed = await uninstall()
    } catch (error) {
      throw new Error(`the network helper could not be removed: ${describe(error)}`)
    }
    if (removed.kind === 'failed') throw new Error(removed.message)
  }

  async syncLimitedNetworks(facts: Record<string, NetworkLimitFact>): Promise<void> {
    if (this.shuttingDown) return
    const previous = this.limited
    const next: Record<string, LimitExcludeReason> = {}
    for (const [id, fact] of Object.entries(facts)) {
      if (!fact.excludeWhenLimited) {
        this.limitHold.delete(id)
        continue
      }
      if (this.limitHold.has(id) || !validAdapterName(id)) continue
      const reason = limitExcludeReason(fact)
      if (reason) next[id] = reason
    }
    this.limited = next
    const names = new Set([...Object.keys(previous), ...Object.keys(next)])
    const changed = [...names].some((id) => previous[id] !== next[id])
    if (changed) this.pushSoon(true)
    const client = this.session()
    if (!client || !this.sessionReady) return
    for (const name of names) {
      if (this.shuttingDown || this.limitHold.has(name)) continue
      const exclude = this.heldOut(name)
      const was = this.settings.excluded.includes(name) || previous[name] !== undefined
      if (exclude === was) continue
      try {
        await this.send(client, exclude ? 'exclude' : 'include', { adapter: name })
      } catch (error) {
        this.log(`${exclude ? 'exclude' : 'include'} ${name} failed: ${describe(error)}`)
      }
    }
  }

  private heldOut(name: string): boolean {
    return this.settings.excluded.includes(name) || this.limited[name] !== undefined
  }

  private async exitNodeActive(): Promise<boolean> {
    try {
      const detection = await detectTailscaleExitNode(this.options.readTailscaleStatus)
      return detection.active
    } catch (error) {
      this.log(`tailscale status failed: ${describe(error)}`)
      return false
    }
  }

  // Lychee is quitting, or a later switch change or Remove has taken the place of the switch-on
  // that was asked for as change `asked`.
  private replaced(asked: number): boolean {
    return this.shuttingDown || asked !== this.switchChanges
  }

  // The saved choice goes off, so the switch reads off and the next app start neither launches
  // nor prompts. The status word stays to say why.
  private async switchOff(reason: string): Promise<void> {
    if (this.shuttingDown || !this.settings.enabled) return
    this.log(`merging switched off: ${reason}`)
    await this.saveSettings({ ...this.settings, enabled: false })
  }

  private async blockForExitNode(): Promise<void> {
    this.exitNodeBlocked = true
    this.commandFailure = null
    if (this.settings.enabled) this.settings = { ...this.settings, enabled: false }
    if (this.status === 'exit_node' && this.message === TAILSCALE_EXIT_NODE_MESSAGE)
      this.pushSoon(true)
    else this.setStatus('exit_node', TAILSCALE_EXIT_NODE_MESSAGE)
    try {
      await this.options.settings.save(this.settings)
    } catch (error) {
      this.log(`cannot save the merge settings: ${describe(error)}`)
    }
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return
    this.shuttingDown = true
    if (this.pushTimer) {
      clearTimeout(this.pushTimer)
      this.pushTimer = null
    }
    const client = this.client
    this.client = null
    await this.stopHelper(client, this.helper)
  }

  private async stopHelper(client: NetdClient | null, helper: HelperProcess | null): Promise<void> {
    if (!client || client.closed) {
      this.log('quit: no session')
    } else {
      this.log('quit: sending')
      const acknowledged = await client.quit(this.timing.quitTimeoutMs)
      this.log(acknowledged ? 'quit: acknowledged' : 'quit: no acknowledgement')
    }
    // A helper this controller reattached to stops only through quit (spec 10.6), or by itself
    // once its grace period runs out.
    if (helper && helper === this.launched && !helper.exit) {
      const exit = await Promise.race([
        helper.exited,
        sleep(Math.min(200, this.timing.quitTimeoutMs)).then(() => null)
      ])
      if (!exit) {
        this.log('quit: killing helper')
        helper.kill()
      } else {
        this.log(`quit: helper exited ${exit.code ?? 'none'}`)
      }
    }
  }

  private session(): NetdClient | null {
    return this.client?.hello && !this.client.closed ? this.client : null
  }

  private async enable(intent: Exclude<Intent, 'repair'>): Promise<void> {
    this.commandFailure = null
    this.pendingOn++
    let client: NetdClient | null = null
    try {
      client = await this.ensureSession(intent)
      if (client && this.settings.enabled && !this.shuttingDown) await this.turnOn(client)
    } finally {
      this.pendingOn--
      this.refreshStatus()
    }
    // The helper from the last session holds the lock only until its grace period runs out.
    if (!client && USER_MUST_ACT.has(this.status) && !this.selfConflict) {
      await this.switchOff(this.status)
    }
  }

  private async disable(): Promise<void> {
    this.commandFailure = null
    const client = this.session()
    if (!client) {
      // A start in progress stops before its next launch or prompt and then reads off; a
      // reconnect that succeeds sends off.
      if (!this.gate) {
        this.showIdle('off', null)
      } else {
        this.dropLiveState()
        this.pushSoon(true)
      }
      return
    }
    try {
      await client.request('off')
    } catch (error) {
      this.commandFailed(error, 'off')
    }
    this.refreshStatus()
  }

  private async turnOn(client: NetdClient): Promise<void> {
    try {
      await client.request('on')
    } catch (error) {
      if (this.commandFailed(error, 'on')) await this.switchOff(`on failed: ${describe(error)}`)
    }
  }

  // Sends set_autopause through `send`. Turning autopause off while the helper has paused itself
  // leaves merging off (spec 7.8), and only `on` starts it again. With the switch on, combining
  // is what the user asked for, so `on` follows, and the status reads starting, not off, until
  // it is answered. The helper's own pause sends its state event only once merging is off, so a
  // request sent while the helper still read on may be answered after that pause: on counts as
  // well as paused_auto, and what decides is that the helper reads off once the request is
  // answered. That is the client's last state event, which for the request's own change comes
  // before its answer (spec 4.4); this.helperState may by then hold an older status result.
  private async setAutopause(
    client: NetdClient,
    enabled: boolean,
    send: () => Promise<void>
  ): Promise<void> {
    const before = client.lastState?.state
    const mayPause = before === 'paused_auto' || before === 'on'
    if (enabled || !this.settings.enabled || !mayPause) return send()
    this.pendingOn++
    try {
      await send()
      // The switch went off, or Pause by itself back on, while the request was answered: then
      // `on` is no longer what the user asks for.
      if (
        client.lastState?.state === 'off' &&
        this.settings.enabled &&
        !this.settings.autoPause &&
        this.session() === client &&
        !this.shuttingDown
      ) {
        this.log('autopause turned off while paused: turning merging on')
        await this.turnOn(client)
      }
    } finally {
      this.pendingOn--
      this.refreshStatus()
    }
  }

  private ensureSession(intent: Intent = 'repair'): Promise<NetdClient | null> {
    const current = this.session()
    if (current) return Promise.resolve(current)
    const interactive = intent === 'merge_interactive'
    const running = this.gate
    if (running && (this.gateInteractive || !interactive)) return running
    // A start that may not run the setup step is in progress. If it ends wanting the setup, run
    // that now: the user has just asked for combining.
    const opened = running
      ? running
          .catch(() => null)
          .then(
            (client) =>
              client ??
              this.session() ??
              (NEEDS_SETUP.has(this.status) ? this.openSession(intent) : null)
          )
      : this.openSession(intent)
    const gate: Promise<NetdClient | null> = opened.finally(() => {
      if (this.gate === gate) this.gate = null
    })
    this.gate = gate
    this.gateInteractive = interactive
    return gate
  }

  private async openSession(intent: Intent): Promise<NetdClient | null> {
    // A removal in progress ends first. So does a setup step in progress, so the launch finds
    // what it installed instead of asking for the setup a second time. Neither waits for a start.
    let shared: InstallResult | null = null
    for (;;) {
      if (this.removal) {
        // What was installed before a removal is gone after it.
        shared = null
        await this.removal.catch(() => undefined)
      } else if (this.installing) shared = await this.installing
      else break
    }
    if (this.shuttingDown) return null
    // The setup step this start waited for counts as its own: a failure is reported as if the
    // start had run it, and the setup is not offered a second time. Repair needs no setup.
    if (shared?.kind === 'failed' && intent !== 'repair') return this.fail(shared)
    const find: Intent = shared && intent === 'merge_interactive' ? 'merge' : intent
    // Switched off while it waited: no 'starting' beside a switch that reads off.
    if (this.abandoned(intent)) return this.stopStarting()
    this.setStatus('starting', null)
    let ready: Attached | NetdClient | null = null
    let prompting = false
    if (!this.helper || this.helper.exit) {
      const found = await this.findHelper(find)
      if (!found) return null
      if ('client' in found) ready = found
      else prompting = found.prompting === true
    }
    ready ??= await this.connectWithin(intent, prompting)
    if (!ready) return null
    const established =
      ready instanceof NetdClient
        ? await this.establish(ready)
        : await this.establish(ready.client, ready.hello)
    if (established.kind === 'retry') {
      this.setStatus('unavailable', `the network helper did not answer: ${established.message}`)
      return null
    }
    return established.kind === 'ok' ? established.client : null
  }

  // Points this.helper at a running helper: one an earlier Lychee session left behind (spec
  // 10.3), or a new one. Returns the connection when it reattached, the launch when it launched a
  // helper to connect to, and null, with the status set, when neither worked.
  private async findHelper(intent: Intent): Promise<Attached | LaunchedHelper | null> {
    const found = await this.adopt()
    if (found.kind === 'adopted') return found
    if (this.abandoned(intent)) return this.stopStarting()
    if (found.kind === 'refused') return this.fail(found.failure)
    let result = await this.launchHelper()
    if (
      result.kind === 'failed' &&
      intent === 'merge_interactive' &&
      NEEDS_SETUP.has(result.status) &&
      this.options.launcher.install &&
      !this.abandoned(intent)
    ) {
      // The status stays 'starting' while the administrator prompt is up.
      this.log(`setting up the network helper: ${result.message}`)
      const installed = await this.setUpHelper()
      if (installed.kind === 'failed') result = installed
      else if (this.abandoned(intent)) return this.stopStarting()
      else result = await this.launchHelper()
    }
    if (result.kind === 'launched') return this.follow(result)
    // Why the start failed no longer matters once the switch is off.
    if (this.abandoned(intent)) return this.stopStarting()
    return result.selfConflict ? this.waitForLastHelper(result, intent) : this.fail(result)
  }

  // The switch went off (or Lychee is quitting) while combining was starting: nothing more is
  // launched, and no prompt appears for a switch that reads off.
  private abandoned(intent: Intent): boolean {
    return this.shuttingDown || (intent !== 'repair' && !this.settings.enabled)
  }

  private stopStarting(): null {
    if (this.shuttingDown) return null
    if (this.exitNodeBlocked) this.refreshStatus()
    else this.setStatus('off', null)
    return null
  }

  // Spec 10.3: a helper whose client went away without quit (Lychee crashed or was force quit)
  // keeps serving for its grace period. Reattaching to it costs no prompt, and a second helper
  // would only exit 4 on its lock.
  private async adopt(): Promise<Adoption> {
    const launcher = this.options.launcher
    let candidates: ExistingHelper[] = []
    try {
      candidates = (await launcher.existing?.()) ?? []
    } catch (error) {
      this.log(`cannot list where a running network helper would be: ${describe(error)}`)
    }
    let seen: Seen = 'gone'
    for (const candidate of candidates) {
      if (this.shuttingDown) break
      const found = await this.adoptFrom(candidate)
      if (found.kind !== 'none') return found
      if (SEEN_ORDER.indexOf(found.seen) > SEEN_ORDER.indexOf(seen)) seen = found.seen
    }
    return { kind: 'none', seen }
  }

  private async adoptFrom(candidate: ExistingHelper): Promise<Adoption> {
    const path = candidate.path
    const opened = await this.openVerified(candidate)
    if (!(opened instanceof NetdClient)) return { kind: 'none', seen: opened }
    const client = opened
    let hello: HelloResult
    try {
      hello = await client.handshake()
    } catch (error) {
      client.close()
      // Another live client: a second helper would only exit 4 on the lock this one holds.
      if (error instanceof NetdError && error.code === 'busy') {
        this.log(`the network helper at ${path} is busy: ${error.message}`)
        return { kind: 'refused', failure: failed('unavailable', BUSY_MESSAGE) }
      }
      // EOF before any byte means the helper's peer check refused this user (spec 3.3).
      this.log(`not reattaching to the network helper at ${path}: ${describe(error)}`)
      return { kind: 'none', seen: 'listening' }
    }
    if (hello.helper_version !== this.options.helperVersion) {
      if (candidate.connectOnly) {
        // No helper of the version this Lychee needs can be started in its place, so this one is
        // reported out of date and told to quit, as establish() does.
        await client.quit(this.timing.quitTimeoutMs)
        const message = helperOutOfDateMessage(hello.helper_version, this.options.helperVersion)
        return { kind: 'refused', failure: failed('out_of_date', message) }
      }
      this.log(
        `the running network helper (pid ${hello.pid}) is version ${hello.helper_version}; this Lychee needs ${this.options.helperVersion}; telling it to quit`
      )
      await client.quit(this.timing.quitTimeoutMs)
      const gone = await this.waitGone(
        hello.pid,
        path,
        this.timing.graceMs ?? hello.limits.grace_ms
      )
      return { kind: 'none', seen: gone ? 'gone' : 'listening' }
    }
    if (this.shuttingDown) {
      client.close()
      return { kind: 'none', seen: 'listening' }
    }
    const helper = (candidate.watch ?? adoptedHelper)(hello.pid)
    this.log(`reattached to the running network helper at ${path} (pid ${hello.pid})`)
    this.helper = helper
    this.launched = null
    this.controlPath = path
    this.verify = candidate.verify ?? null
    this.lastInstance = null
    this.watchHelper(helper)
    return { kind: 'adopted', client, hello }
  }

  // Connects to a candidate path and verifies the server before a byte is sent (spec 2.4 rule 6).
  // A pipe without a free instance is tried again for up to ADOPT_CONNECT_MS.
  private async openVerified(candidate: ExistingHelper): Promise<NetdClient | Seen> {
    const deadline = Date.now() + ADOPT_CONNECT_MS
    for (;;) {
      let client: NetdClient
      try {
        client = await this.connectTo(candidate.path, ADOPT_CONNECT_MS)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT') return 'gone'
        if (code === 'ECONNREFUSED') return 'refused'
        if (
          (code === 'EACCES' || code === 'EPERM') &&
          (await this.ownedByAnotherUser(candidate.path))
        ) {
          this.log(`the network helper at ${candidate.path} belongs to another user`)
          return 'other_user'
        }
        this.log(`not reattaching to the network helper at ${candidate.path}: ${describe(error)}`)
        return 'listening'
      }
      try {
        await candidate.verify?.()
        return client
      } catch (error) {
        client.close()
        if (!pipeNotReady(error) || Date.now() >= deadline) {
          this.log(`not reattaching to the network helper at ${candidate.path}: ${describe(error)}`)
          return 'listening'
        }
      }
      await sleep(this.timing.connectRetryMs)
    }
  }

  // A root helper's control socket belongs to the user it serves, and only they may connect
  // (spec 2.5), so a socket this user may not connect to and does not own is another account's
  // helper. Root owns it only while the helper starts, which says nothing about whose it is.
  private async ownedByAnotherUser(path: string): Promise<boolean> {
    const uid = this.options.uid ?? process.getuid?.()
    // A named pipe cannot be looked at without opening it (see socketGone).
    if (uid === undefined || path.startsWith('\\\\')) return false
    try {
      const stat = await lstat(path)
      return stat.isSocket() && stat.uid !== uid && stat.uid !== 0
    } catch {
      return false
    }
  }

  // After quit a helper closes its socket and exits (spec 10.4). Waits for either, up to `ms`.
  private async waitGone(pid: number, path: string, ms: number): Promise<boolean> {
    const deadline = Date.now() + ms
    for (;;) {
      if (processGone(pid) || (await socketGone(path))) return true
      if (Date.now() >= deadline || this.shuttingDown) return false
      await sleep(this.timing.connectRetryMs)
    }
  }

  // Exit 4 on the helper's own lock: the last session's helper still runs, perhaps in its grace
  // period. Reattach to it if it answers, or launch once more after its control path has gone;
  // report the conflict only after its grace period and a margin.
  private async waitForLastHelper(
    failure: FailedLaunch,
    intent: Intent
  ): Promise<Attached | LaunchedHelper | null> {
    if (!this.options.launcher.existing) return this.fail(failure)
    this.log(`${failure.message}; waiting for it`)
    const deadline = Date.now() + this.graceMs() + SELF_CONFLICT_EXTRA_MS
    let last = failure
    let relaunched = false
    for (;;) {
      await sleep(this.timing.reconnectEveryMs)
      if (this.abandoned(intent)) return this.stopStarting()
      const found = await this.adopt()
      if (found.kind === 'adopted') return found
      if (this.abandoned(intent)) return this.stopStarting()
      if (found.kind === 'refused') return this.fail(found.failure)
      // Another account's helper holds the lock, not the last session's: no wait ends that, so
      // the switch goes off.
      if (found.seen === 'other_user') return this.fail(failed('another_tool', OTHER_USER_MESSAGE))
      const late = Date.now() >= deadline
      // A helper that is shutting down refuses connections while it still holds its lock, so a
      // refused socket counts as gone only once the wait is over.
      if (!relaunched && (found.seen === 'gone' || (late && found.seen === 'refused'))) {
        relaunched = true
        const result = await this.launchHelper()
        if (result.kind === 'launched') return this.follow(result)
        if (this.abandoned(intent)) return this.stopStarting()
        if (!result.selfConflict) return this.fail(result)
        last = result
      }
      if (late) return this.fail(last)
    }
  }

  private async launchHelper(): Promise<LaunchResult> {
    try {
      return await this.options.launcher.launch()
    } catch (error) {
      return {
        kind: 'failed',
        status: 'unavailable',
        message: `the network helper could not be started: ${describe(error)}`
      }
    }
  }

  // One setup step at a time, whoever asks: Set up and a start that needs the setup share it, so
  // a second asker gets the first one's result without a second prompt.
  private setUpHelper(): Promise<InstallResult> {
    if (this.installing) return this.installing
    const installing = this.runSetUp()
    this.installing = installing
    void installing.finally(() => {
      if (this.installing === installing) this.installing = null
    })
    return installing
  }

  private async runSetUp(): Promise<InstallResult> {
    const launcher = this.options.launcher
    if (!launcher.install) {
      return { kind: 'failed', status: 'unsupported', message: 'the network helper needs no setup' }
    }
    try {
      return await launcher.install()
    } catch (error) {
      return {
        kind: 'failed',
        status: 'unavailable',
        message: `the network helper could not be set up: ${describe(error)}`
      }
    }
  }

  private follow(result: LaunchedHelper): LaunchedHelper | null {
    if (this.shuttingDown) {
      result.process.kill()
      return null
    }
    this.helper = result.process
    this.launched = result.process
    this.controlPath = result.path
    this.verify = result.verify ?? null
    this.lastInstance = null
    this.watchHelper(result.process)
    return result
  }

  private fail(failure: FailedLaunch): null {
    this.setStatus(failure.status, failure.message, failure.selfConflict === true)
    return null
  }

  private watchHelper(helper: HelperProcess): void {
    void helper.exited.then((exit) => {
      this.log(
        `helper exited with code ${exit.code ?? 'none'}${exit.signal ? ` (${exit.signal})` : ''}`
      )
      if (this.helper !== helper) return
      const hello = this.session() ? this.hello : null
      if (
        hello &&
        helper === this.launched &&
        exit.code !== null &&
        WRAPPER_EXITS.has(exit.code) &&
        helper.pid !== hello.pid
      ) {
        // The launch was only a wrapper; the session is with a helper an earlier session left
        // running. Follow that one, so a later drop is reconnected within its grace period
        // instead of being taken for a stopped helper.
        this.log(`following the running network helper (pid ${hello.pid}) instead`)
        const adopted = adoptedHelper(hello.pid)
        this.helper = adopted
        this.launched = null
        this.watchHelper(adopted)
        return
      }
      if (!this.client && !this.gate) this.helper = null
    })
  }

  private connectTo(path: string, connectTimeoutMs?: number): Promise<NetdClient> {
    return NetdClient.connect({
      path,
      clientVersion: this.options.version,
      connect: this.options.connect,
      connectTimeoutMs,
      commandTimeoutMs: this.timing.commandTimeoutMs,
      longCommandTimeoutMs: this.timing.longCommandTimeoutMs,
      log: this.log
    })
  }

  private async tryConnect(): Promise<NetdClient | null> {
    if (!this.controlPath) return null
    const client = await this.connectTo(this.controlPath)
    if (!this.verify) return client
    try {
      await this.verify()
    } catch (error) {
      client.close()
      // Thrown on, so the caller connects again; any other failure is a squatted name (spec 2.4).
      if (pipeNotReady(error)) throw error
      this.setStatus('unavailable', `the network helper could not be verified: ${describe(error)}`)
      return null
    }
    return client
  }

  // Connects to the helper this.helper points at. Returns the connection of another helper, with
  // its hello done, when the launched one exited on its lock and that one could be reattached to.
  // A prompting launch (pkexec, UAC) has returned while its prompt may still be up, and its helper
  // makes the control path only once someone answers. So while the launched process runs and
  // nothing of its helper is at the path, the connect timeout keeps starting over, for up to
  // promptTimeoutMs; the status stays 'starting'. The wait stops, and the launched process with it,
  // as soon as the switch goes off.
  private async connectWithin(
    intent: Intent,
    prompting: boolean
  ): Promise<NetdClient | Attached | null> {
    const promptEnds = Date.now() + this.timing.promptTimeoutMs
    let deadline = Date.now() + this.timing.connectTimeoutMs
    for (;;) {
      const helper = this.helper
      if (!helper || this.shuttingDown) return null
      if (helper.exit) return this.helperFailed(helper)
      try {
        return await this.tryConnect()
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (this.platform === 'win32' && (code === 'EACCES' || code === 'EPERM')) {
          this.setStatus('needs_admin', ADMIN_ACCOUNT_MESSAGE)
          return null
        }
        if (prompting && (await this.notListeningYet(error))) {
          if (this.abandoned(intent)) {
            this.log('the start was called off while its administrator prompt was up')
            return this.endPrompt(helper, null)
          }
          if (Date.now() >= promptEnds) {
            this.log(`${PROMPT_TIMEOUT_MESSAGE}; stopping the launch`)
            return this.endPrompt(helper, failed('needs_permission', PROMPT_TIMEOUT_MESSAGE))
          }
          deadline = Date.now() + this.timing.connectTimeoutMs
        } else if (Date.now() >= deadline) {
          this.setStatus(
            'unavailable',
            `could not connect to the network helper: ${describe(error)}`
          )
          return null
        }
        await sleep(this.timing.connectRetryMs)
      }
    }
  }

  // A connect that failed before the launched helper made its control path: nothing is there
  // (ENOENT, also for a pipe), only a socket nobody accepts on, which a crashed helper left and
  // the new one replaces, or another account's helper's socket, which a helper started for this
  // user never takes over (it exits 4 instead).
  private async notListeningYet(error: unknown): Promise<boolean> {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ECONNREFUSED') return true
    if (code !== 'EACCES' && code !== 'EPERM') return false
    return this.controlPath !== null && (await this.ownedByAnotherUser(this.controlPath))
  }

  // Stops a launch whose prompt is still up. Ending pkexec takes its polkit prompt down, since
  // polkit cancels the request of a caller that has gone. A UAC prompt may stay up. A helper
  // started from it later exits when its startup timeout runs out (spec 10.2), unless the switch
  // goes on again before then and adopt() reattaches to it.
  private endPrompt(helper: HelperProcess, failure: FailedLaunch | null): null {
    helper.kill()
    // The process ends a moment later. A start asked for before then launches anew.
    if (this.helper === helper) this.helper = null
    return failure ? this.fail(failure) : this.stopStarting()
  }

  // A launched helper that exited before Lychee reached it. Its exit 4 on the lock can come after
  // the launch returned, since pkexec and UAC return while their prompt is still up. The helper
  // holding the lock is then looked for once, as waitForLastHelper does after a launch that exits
  // 4 at once: this user's that answers now, one busy with another Lychee, or another account's.
  // There is no wait and relaunch here, which would mean a second prompt.
  private async helperFailed(helper: HelperProcess): Promise<Attached | null> {
    const exit = helper.exit ?? { code: null, signal: null }
    let failure: ExitStatus = exitStatus(exit, helper.stderr, this.platform)
    if (failure.selfConflict && this.options.launcher.existing) {
      const found = await this.adopt()
      if (found.kind === 'adopted') return found
      if (found.kind === 'refused') failure = found.failure
      else if (found.seen === 'other_user') failure = failed('another_tool', OTHER_USER_MESSAGE)
    }
    this.showIdle(failure.status, failure.message, failure.selfConflict === true)
    if (this.helper === helper) this.helper = null
    return null
  }

  // `ready` is the hello of a connection adopt() already checked.
  private async establish(client: NetdClient, ready?: HelloResult): Promise<Established> {
    let hello: HelloResult
    if (ready) {
      hello = ready
    } else {
      try {
        hello = await client.handshake()
      } catch (error) {
        client.close()
        if (!(error instanceof NetdError)) return { kind: 'retry', message: describe(error) }
        if (error.code === 'version_unsupported') {
          this.setStatus(
            'out_of_date',
            `the network helper speaks protocol ${JSON.stringify(error.data?.supported ?? [])}, Lychee speaks 1`
          )
        } else if (error.code === 'busy') {
          this.setStatus('unavailable', BUSY_MESSAGE)
        } else {
          this.setStatus(
            'unavailable',
            `the network helper refused the session: ${error.code}: ${error.message}`
          )
        }
        return { kind: 'fatal' }
      }
      if (hello.helper_version !== this.options.helperVersion) {
        this.setStatus(
          'out_of_date',
          helperOutOfDateMessage(hello.helper_version, this.options.helperVersion)
        )
        const closed = await client.quit(this.timing.quitTimeoutMs)
        // Only a process this controller launched is killed: a helper it did not start may be
        // a different process from the launched one, or root, which a kill cannot reach.
        if (!closed && this.helper && this.helper === this.launched) this.helper.kill()
        return { kind: 'fatal' }
      }
    }
    const fresh = hello.instance !== this.lastInstance
    this.lastInstance = hello.instance
    this.attach(client, hello)
    try {
      await this.subscribeAndApply(client, fresh)
    } catch (error) {
      if (!(error instanceof ConnectionClosedError)) {
        this.log(`cannot set up the session: ${describe(error)}`)
      }
    }
    if (client.closed || this.client !== client) return { kind: 'retry', message: 'closed' }
    this.log(`session ready (${hello.helper_version})`)
    this.refreshStatus()
    return { kind: 'ok', client, fresh }
  }

  private attach(client: NetdClient, hello: HelloResult): void {
    this.client = client
    this.hello = hello
    this.limits = hello.limits
    this.helperState = client.lastState
    this.commandFailure = null
    this.sessionReady = false
    client.on('state', (info) => {
      if (this.client !== client) return
      const before = this.state()
      this.helperState = info
      this.refreshStatus()
      if (sameMergeSnapshot(before, this.state())) return
      this.pushSoon(true)
    })
    client.on('stats', (data) => {
      if (this.client !== client) return
      this.onStats(client, data)
    })
    client.on('log', (entry) => this.log(`helper ${entry.level}: ${entry.message}`))
    client.on('close', (error) => {
      if (this.client !== client) return
      this.onClose(error)
    })
  }

  private async subscribeAndApply(client: NetdClient, fresh: boolean): Promise<void> {
    await client.request('subscribe', { interval_ms: STATS_INTERVAL_MS })
    await this.refreshSnapshot(client)
    // Switched off while no session was up, or reattached to a helper still merging: the helper
    // never stops by itself, so it is told to.
    if (!this.settings.enabled && this.helperState && this.helperState.state !== 'off') {
      await this.apply(client, 'off')
    }
    if (!fresh) {
      this.sessionReady = true
      return
    }
    const settings = this.settings
    await this.apply(client, 'set_ipv6', { mode: settings.ipv6 })
    await this.apply(client, 'set_autopause', { enabled: settings.autoPause })
    const present = new Set(
      (this.snapshot?.adapters ?? []).filter((adapter) => adapter.present).map((a) => a.name)
    )
    for (const name of settings.excluded) {
      if (present.has(name)) await this.apply(client, 'exclude', { adapter: name })
    }
    for (const name of Object.keys(this.limited)) {
      if (present.has(name) && !settings.excluded.includes(name)) {
        await this.apply(client, 'exclude', { adapter: name })
      }
    }
    for (const [name, weight] of Object.entries(settings.weights)) {
      if (present.has(name)) await this.apply(client, 'set_weight', { adapter: name, weight })
    }
    this.sessionReady = true
  }

  private async apply(client: NetdClient, cmd: Cmd, args?: object): Promise<void> {
    try {
      await client.request(cmd, args)
    } catch (error) {
      if (error instanceof ConnectionClosedError) throw error
      this.log(`${cmd} ${JSON.stringify(args ?? {})} failed: ${describe(error)}`)
    }
  }

  private async send(client: NetdClient, cmd: Cmd, args: object): Promise<void> {
    try {
      await client.request(cmd, args)
    } catch (error) {
      if (error instanceof ConnectionClosedError) return
      if (error instanceof NetdError && error.code === 'unknown_adapter') return
      throw new Error(describe(error))
    }
  }

  private async refreshSnapshot(client: NetdClient): Promise<void> {
    if (this.refreshing) return
    this.refreshing = true
    try {
      const status = await client.request<StatusResult>('status')
      if (this.client !== client) return
      this.snapshot = status
      this.helperState = status
      this.skipped = Array.isArray(status.skipped) ? status.skipped : []
      this.lastDiscoverySeq = status.discovery_seq
      this.pushSoon(false)
    } catch (error) {
      if (!(error instanceof ConnectionClosedError)) this.log(`status failed: ${describe(error)}`)
    } finally {
      this.refreshing = false
    }
  }

  private onStats(client: NetdClient, data: StatsData): void {
    this.snapshot = data
    this.helperState = data
    this.sample(data)
    if (this.sessionReady) this.reapply(client, data)
    if (this.lastDiscoverySeq !== null && data.discovery_seq !== this.lastDiscoverySeq) {
      this.lastDiscoverySeq = data.discovery_seq
      void this.refreshSnapshot(client)
    }
    this.refreshStatus()
    this.pushSoon(false)
  }

  private sample(data: StatsData): void {
    const names = new Set<string>()
    const length = Math.max(0, ...[...this.history.down.values()].map((series) => series.length))
    const push = (map: Map<string, number[]>, name: string, value: number): void => {
      const series = map.get(name) ?? new Array<number>(length).fill(0)
      series.push(Math.max(0, Math.trunc(value)))
      if (series.length > MERGE_HISTORY_SECONDS)
        series.splice(0, series.length - MERGE_HISTORY_SECONDS)
      map.set(name, series)
    }
    for (const adapter of data.adapters) {
      names.add(adapter.name)
      push(this.history.down, adapter.name, adapter.present ? adapter.link_in_bps : 0)
      push(this.history.up, adapter.name, adapter.present ? adapter.link_out_bps : 0)
    }
    for (const name of [...this.history.down.keys()]) {
      if (names.has(name)) continue
      push(this.history.down, name, 0)
      push(this.history.up, name, 0)
      const quiet = (series: number[] | undefined): boolean =>
        (series ?? []).every((value) => value === 0)
      if (quiet(this.history.down.get(name)) && quiet(this.history.up.get(name))) {
        this.history.down.delete(name)
        this.history.up.delete(name)
      }
    }
  }

  private reapply(client: NetdClient, data: StatsData): void {
    // Options changed while no session was up reach a helper that kept its instance this way.
    if (data.ipv6 && data.ipv6.mode !== this.settings.ipv6) {
      this.reapplyOnce(client, 'set_ipv6', { mode: this.settings.ipv6 }, 'set_ipv6')
    }
    if (data.autopause && data.autopause.enabled !== this.settings.autoPause) {
      const enabled = this.settings.autoPause
      this.once('set_autopause', () =>
        this.setAutopause(client, enabled, () => this.apply(client, 'set_autopause', { enabled }))
      )
    }
    for (const adapter of data.adapters) {
      if (!adapter.present) continue
      const exclude = this.heldOut(adapter.name)
      if (exclude && !adapter.excluded) {
        this.reapplyOnce(client, 'exclude', { adapter: adapter.name })
      } else if (!exclude && adapter.excluded) {
        this.reapplyOnce(client, 'include', { adapter: adapter.name })
      }
      const weight = this.settings.weights[adapter.name]
      if (weight !== undefined && adapter.weight_mode === 'auto' && !adapter.excluded) {
        this.reapplyOnce(client, 'set_weight', { adapter: adapter.name, weight })
      }
    }
  }

  private reapplyOnce(
    client: NetdClient,
    cmd: Cmd,
    args: { adapter: string; weight?: number } | { mode: string },
    key = `${cmd}:${'adapter' in args ? args.adapter : ''}`
  ): void {
    this.once(key, () => this.apply(client, cmd, args))
  }

  // Runs `work` unless the work for the same key has not finished yet.
  private once(key: string, work: () => Promise<void>): void {
    if (this.reapplying.has(key)) return
    this.reapplying.add(key)
    void work()
      .catch(() => undefined)
      .finally(() => this.reapplying.delete(key))
  }

  // No helper is in session, so nothing is measured any more. The adapter list stays, because the
  // kept history and the chart's order follow `present`; every live number, every link state and
  // the helper's own state are cleared.
  private dropLiveState(): void {
    this.helperState = null
    this.lastDiscoverySeq = null
    const snapshot = this.snapshot
    if (!snapshot) return
    this.snapshot = {
      ...snapshot,
      state: 'off',
      error: null,
      tun: { name: null, open: false },
      totals: {
        ...snapshot.totals,
        link_in_bps: 0,
        link_out_bps: 0,
        relayed_in_bps: 0,
        relayed_out_bps: 0,
        active_flows: 0,
        adapters_usable: 0
      },
      adapters: snapshot.adapters.map((adapter) => ({
        ...adapter,
        state: 'none',
        state6: 'none',
        link_in_bps: 0,
        link_out_bps: 0,
        relayed_in_bps: 0,
        relayed_out_bps: 0,
        active_flows: 0
      }))
    }
  }

  private onClose(error: ConnectionClosedError): void {
    this.client = null
    this.hello = null
    this.reapplying.clear()
    if (this.shuttingDown) return
    if (error.reason === 'quit') {
      if (this.status !== 'out_of_date') {
        this.showIdle('off', null)
      } else {
        this.dropLiveState()
        this.pushSoon(true)
      }
      return
    }
    this.log(`connection lost: ${error.message}`)
    const previous = this.gate ?? Promise.resolve(null)
    const run = previous
      .catch(() => null)
      .then(() => (this.shuttingDown || this.session() ? this.session() : this.recover()))
    const gate: Promise<NetdClient | null> = run.finally(() => {
      if (this.gate === gate) this.gate = null
    })
    this.gate = gate
    this.gateInteractive = false
  }

  private graceMs(): number {
    return this.timing.graceMs ?? this.limits.grace_ms
  }

  private async recover(): Promise<NetdClient | null> {
    const helper = this.helper
    this.setStatus('reconnecting', RECONNECTING_MESSAGE)
    const deadline = Date.now() + this.graceMs()
    for (let attempt = 0; !this.shuttingDown; attempt++) {
      if (!helper || helper.exit || !this.controlPath) break
      if (attempt > 0) {
        await sleep(this.timing.reconnectEveryMs)
        if (Date.now() >= deadline || helper.exit || this.shuttingDown) break
      }
      let client: NetdClient | null
      try {
        client = await this.tryConnect()
      } catch {
        continue
      }
      // A squatted name, another live client or another version: the status says which, and
      // nothing live is left from the helper this session had.
      if (!client) return this.endRecovery()
      const established = await this.establish(client)
      if (established.kind === 'fatal') return this.endRecovery()
      if (established.kind === 'retry') continue
      if (established.fresh && this.settings.enabled) {
        this.pendingOn++
        try {
          await this.turnOn(established.client)
        } finally {
          this.pendingOn--
          this.refreshStatus()
        }
      }
      return established.client
    }
    if (!this.shuttingDown) this.helperLost(helper)
    return null
  }

  private endRecovery(): null {
    this.dropLiveState()
    this.pushSoon(true)
    return null
  }

  private helperLost(helper: HelperProcess | null): void {
    const exit = helper?.exit
    let detail: string | null = null
    if (helper && exit && exit.code !== null && exit.code !== 0) {
      detail = exitStatus(exit, helper.stderr, this.platform).message
    }
    const stopped = detail ? `${STOPPED_MESSAGE}: ${detail}` : STOPPED_MESSAGE
    const code = exit && exit.code !== null ? ` (exit ${exit.code})` : ''
    this.log(`watchdog: ${stopped}${code}`)
    this.showIdle('stopped', stopped)
    if (helper && !exit) helper.kill()
    if (this.helper === helper) this.helper = null
  }

  // Returns true when the failure is one the user has to act on before `on` can succeed.
  private commandFailed(error: unknown, cmd: Cmd): boolean {
    if (error instanceof ConnectionClosedError) return false
    if (!(error instanceof NetdError)) {
      this.log(`${cmd} failed: ${describe(error)}`)
      return false
    }
    this.log(`${cmd} failed: ${error.code}: ${error.message}`)
    let mustAct = false
    switch (error.code) {
      case 'unsupported_platform':
        this.commandFailure = {
          status: 'unsupported',
          message: typeof error.data?.error === 'string' ? error.data.error : error.message
        }
        mustAct = true
        break
      case 'no_adapters':
        this.commandFailure = { status: 'error', message: NO_ADAPTERS_MESSAGE }
        break
      case 'permission_denied':
        this.commandFailure = { status: 'needs_permission', message: error.message }
        mustAct = true
        break
      case 'internal':
        break
      default:
        this.commandFailure = { status: 'error', message: error.message }
    }
    this.refreshStatus()
    return mustAct
  }

  private refreshStatus(): void {
    if (this.shuttingDown) return
    if (this.exitNodeBlocked) {
      this.setStatus('exit_node', TAILSCALE_EXIT_NODE_MESSAGE)
      return
    }
    const client = this.session()
    const info = this.helperState
    if (!client || !info) return
    switch (info.state) {
      case 'error':
        return this.setStatus('error', info.error?.message ?? 'Combining connections failed')
      case 'starting':
        return this.setStatus('starting', null)
      case 'on':
        return this.setStatus('on', null)
      case 'paused_auto':
        return this.setStatus('paused_auto', null)
      case 'off':
        if (this.pendingOn > 0) return this.setStatus('starting', null)
        if (this.commandFailure) {
          return this.setStatus(this.commandFailure.status, this.commandFailure.message)
        }
        return this.setStatus('off', null)
      default:
        return this.setStatus('off', null)
    }
  }

  // Shows a status with nothing live in it. setStatus pushes only when the status changes, and
  // the cleared numbers have to reach the window even when it does not.
  private showIdle(status: MergeStatus, message: string | null, selfConflict = false): void {
    this.dropLiveState()
    const unchanged = this.status === status && this.message === message
    this.setStatus(status, message, selfConflict)
    if (unchanged) this.pushSoon(true)
  }

  private setStatus(status: MergeStatus, message: string | null, selfConflict = false): void {
    this.selfConflict = selfConflict
    if (this.status === status && this.message === message) return
    this.status = status
    this.message = message
    this.pushSoon(true)
  }

  private async saveSettings(next: MergeSettings): Promise<void> {
    this.settings = next
    this.pushSoon(true)
    try {
      await this.options.settings.save(next)
    } catch (error) {
      this.log(`cannot save the merge settings: ${describe(error)}`)
    }
  }

  private pushSoon(immediate: boolean): void {
    if (this.shuttingDown) return
    const elapsed = Date.now() - this.lastPushAt
    if (immediate || elapsed >= this.timing.pushEveryMs) return this.pushNow()
    if (this.pushTimer) return
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null
      this.pushNow()
    }, this.timing.pushEveryMs - elapsed)
  }

  private pushNow(): void {
    if (this.pushTimer) {
      clearTimeout(this.pushTimer)
      this.pushTimer = null
    }
    this.seq++
    this.lastPushAt = Date.now()
    this.options.push(this.state())
  }
}
