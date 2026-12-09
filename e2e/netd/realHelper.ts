import { execFile, type ChildProcess } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { connect, Socket } from 'node:net'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { DEFAULT_MERGE_SETTINGS } from '../../src/shared/mergeSettings'
import type { MergeAdapter, MergeSettings, MergeState } from '../../src/shared/types'
import type {
  ExistingHelper,
  HelperEnvironment,
  HelperProcess,
  InstallResult,
  LaunchedHelper,
  Launcher,
  LaunchResult,
  RemoveResult
} from '../../src/main/network/merge/elevate'
import {
  MergeController,
  type MergeSettingsStore,
  type MergeTiming
} from '../../src/main/network/merge/mergeController'
import type { SocketFactory } from '../../src/main/network/merge/netdClient'
import { HELPER_VERSION } from './helperVersion'

// Tools for e2e/netdReal.spec.ts, which runs the real lychee-netd with sudo. They build the
// helper, keep the controller's settings in memory, collect what the controller pushes to the
// window, and read the routes and the TUN adapter the helper sets up from the OS. Nothing here
// speaks the control protocol itself: the tests go through Lychee's own NativeLauncher,
// MergeController and NetdClient.

export const REPO_ROOT = join(__dirname, '..', '..')
// Lychee's own version, which the controller sends as client_version, and the helper version it
// requires, which build-netd.mjs stamps into the helper it builds from this tree.
export const VERSION: string = JSON.parse(
  readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')
).version
export { HELPER_VERSION }

// The Linux TUN adapter's fixed name. On macOS the helper gets the next free utun.
export const LINUX_TUN = 'lychee-netd'
// The two halves of the IPv4 space the helper routes into its adapter while merging.
export const CAPTURE_ROUTES = ['0.0.0.0/1', '128.0.0.0/1']

const DEFAULT_TIMEOUT_MS = 30_000
const BUILD_TIMEOUT_MS = 10 * 60_000
const STOP_WAIT_MS = 5000
const POLL_MS = 100
// A helper process, by its command line: the binary under any of its names (the build and the
// deb copy, the copy staged out of an AppImage, the macOS install), started with serve. Anchored
// at the start, so the sudo and pkexec processes that started it do not match.
const HELPER_COMMAND = '^[^ ]*/(lychee-netd[^ /]*|gg\\.tame\\.lychee\\.netd) serve( |$)'

export interface RunResult {
  code: number | null
  stdout: string
  stderr: string
}

// Runs a command and reports how it ended; it never throws. A command that could not be started
// or that ran out of time has no exit code.
export function run(
  command: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs?: number } = {}
): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        encoding: 'utf8'
      },
      (error, stdout, stderr) => {
        if (!error) return resolve({ code: 0, stdout, stderr })
        const code = typeof error.code === 'number' ? error.code : null
        resolve({ code, stdout, stderr: stderr || error.message })
      }
    )
  })
}

// Runs a command as root through passwordless sudo. It never prompts.
export function sudo(args: readonly string[], timeoutMs?: number): Promise<RunResult> {
  return run('sudo', ['-n', ...args], { timeoutMs })
}

export async function sudoOk(args: readonly string[]): Promise<string> {
  const result = await sudo(args)
  if (result.code !== 0) {
    throw new Error(
      `sudo ${args.join(' ')} failed (${result.code ?? 'no exit code'}): ${result.stderr.trim()}`
    )
  }
  return result.stdout
}

export async function installed(tool: string): Promise<boolean> {
  return (await run('/bin/sh', ['-c', 'command -v "$1"', 'sh', tool])).code === 0
}

export function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms)
  })
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

// --- The helper binary ---

// electron-builder's <os>-<arch> name for this machine, which build-netd.mjs builds into
// build/netd/<target>/ and the launcher of an unpackaged build reads from there.
export function hostTarget(): string {
  const names: Record<string, string> = { darwin: 'mac', win32: 'win' }
  const os = names[process.platform] ?? 'linux'
  return `${os}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`
}

export function bundledHelper(): string {
  const name = process.platform === 'win32' ? 'lychee-netd.exe' : 'lychee-netd'
  return join(REPO_ROOT, 'build', 'netd', hostTarget(), name)
}

export async function helperVersion(binary: string): Promise<string | null> {
  const result = await run(binary, ['version'], { timeoutMs: 10_000 })
  return result.code === 0 ? (/lychee-netd\s+(\S+)/.exec(result.stdout)?.[1] ?? null) : null
}

// Builds the helper for this machine with `node scripts/build-netd.mjs --target <host>`. With
// LYCHEE_E2E_SKIP_BUILD=1 a helper already built from this tree's helper source is used as it is.
export async function buildHelper(): Promise<string> {
  const binary = bundledHelper()
  if (
    process.env.LYCHEE_E2E_SKIP_BUILD === '1' &&
    (await helperVersion(binary)) === HELPER_VERSION
  ) {
    return binary
  }
  const built = await run(
    process.execPath,
    [join(REPO_ROOT, 'scripts', 'build-netd.mjs'), '--target', hostTarget()],
    { cwd: REPO_ROOT, timeoutMs: BUILD_TIMEOUT_MS }
  )
  if (built.code !== 0) {
    throw new Error(
      `build-netd.mjs --target ${hostTarget()} failed (${built.code ?? 'no exit code'}):\n${built.stderr.trim()}`
    )
  }
  const version = await helperVersion(binary)
  if (version !== HELPER_VERSION) {
    throw new Error(`${binary} reports version ${version ?? 'none'}, not ${HELPER_VERSION}`)
  }
  return binary
}

// What an unpackaged Lychee on this machine passes to NativeLauncher: the helper comes from
// <appRoot>/build/netd/<target>/.
export function helperEnvironment(overrides: Partial<HelperEnvironment> = {}): HelperEnvironment {
  return {
    platform: process.platform,
    arch: process.arch,
    helperVersion: HELPER_VERSION,
    packaged: false,
    resourcesPath: join(REPO_ROOT, 'resources'),
    appRoot: REPO_ROOT,
    env: process.env,
    uid: process.getuid?.(),
    ...overrides
  }
}

// --- Processes ---

// Pids of running helpers, whoever started them.
export async function helperProcesses(): Promise<number[]> {
  const found = await run('pgrep', ['-f', HELPER_COMMAND])
  return found.stdout
    .split('\n')
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid)
}

export function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    // EPERM: alive, and owned by root.
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

export async function processOwner(pid: number): Promise<number | null> {
  const result = await run('ps', ['-o', 'uid=', '-p', String(pid)])
  const uid = Number(result.stdout.trim())
  return result.code === 0 && result.stdout.trim() !== '' && Number.isInteger(uid) ? uid : null
}

export async function processCommand(pid: number): Promise<string | null> {
  const result = await run('ps', ['-o', 'command=', '-p', String(pid)])
  return result.code === 0 ? result.stdout.trim() : null
}

// Ends every helper still running: politely first, then with SIGKILL. Only for a machine that ran
// no helper before the tests started, so every one found is the tests' own.
export async function stopHelpers(log: (line: string) => void): Promise<void> {
  for (const signal of ['TERM', 'KILL']) {
    const pids = await helperProcesses()
    if (pids.length === 0) return
    log(`sending SIG${signal} to the helper processes left running: ${pids.join(' ')}`)
    await sudo(['kill', `-${signal}`, ...pids.map(String)])
    const deadline = Date.now() + STOP_WAIT_MS
    while (Date.now() < deadline && !pids.every(processGone)) await sleep(POLL_MS)
  }
}

// --- What the OS shows ---

export interface Route {
  destination: string
  device: string
}

// netstat abbreviates network destinations: 128.0/1 is 128.0.0.0/1, and default is 0.0.0.0/0.
function darwinDestination(text: string): string {
  if (text === 'default') return '0.0.0.0/0'
  const [address, length] = text.split('/')
  if (length === undefined) return text
  const octets = address.split('.')
  while (octets.length < 4) octets.push('0')
  return `${octets.join('.')}/${length}`
}

async function darwinRoutes(): Promise<Route[]> {
  const result = await run('netstat', ['-rn', '-f', 'inet'])
  if (result.code !== 0) throw new Error(`netstat -rn -f inet failed: ${result.stderr.trim()}`)
  const routes: Route[] = []
  let device = -1
  for (const line of result.stdout.split('\n')) {
    const fields = line.trim().split(/\s+/)
    if (fields[0] === 'Destination') {
      device = fields.indexOf('Netif')
      continue
    }
    if (device < 0 || fields.length <= device) continue
    routes.push({ destination: darwinDestination(fields[0]), device: fields[device] })
  }
  return routes
}

function linuxRoute(line: string): Route | null {
  const fields = line.trim().split(/\s+/)
  if (!fields[0]) return null
  const at = fields.indexOf('dev')
  return {
    destination: fields[0] === 'default' ? '0.0.0.0/0' : fields[0],
    device: at >= 0 ? (fields[at + 1] ?? '') : ''
  }
}

// IPv4 destinations routed through `device`: `ip -4 route show dev <device>` on Linux, the rows of
// `netstat -rn -f inet` whose Netif is `device` on macOS. A device that does not exist has none.
export async function routesVia(device: string): Promise<string[]> {
  if (process.platform === 'darwin') {
    return (await darwinRoutes())
      .filter((route) => route.device === device)
      .map((route) => route.destination)
  }
  const result = await run('ip', ['-4', 'route', 'show', 'dev', device])
  if (result.code !== 0) return []
  return result.stdout
    .split('\n')
    .map(linuxRoute)
    .filter((route): route is Route => route !== null)
    .map((route) => route.destination)
}

// Every 0.0.0.0/1 and 128.0.0.0/1 route in the main table, whatever device it uses.
export async function captureRoutes(): Promise<Route[]> {
  let routes: Route[]
  if (process.platform === 'darwin') {
    routes = await darwinRoutes()
  } else {
    const result = await run('ip', ['-4', 'route', 'show'])
    if (result.code !== 0) throw new Error(`ip -4 route show failed: ${result.stderr.trim()}`)
    routes = result.stdout
      .split('\n')
      .map(linuxRoute)
      .filter((route): route is Route => route !== null)
  }
  return routes.filter((route) => CAPTURE_ROUTES.includes(route.destination))
}

export async function adapterExists(name: string): Promise<boolean> {
  const result =
    process.platform === 'darwin'
      ? await run('ifconfig', [name])
      : await run('ip', ['link', 'show', name])
  return result.code === 0
}

// The helper's Linux policy rules (priorities 32700 and 32701), which a crash leaves behind
// until the helper next starts, or until `cleanup`.
export async function policyRules(): Promise<string[]> {
  const rules: string[] = []
  for (const family of ['-4', '-6']) {
    const result = await run('ip', [family, 'rule', 'show'])
    if (result.code !== 0) continue
    rules.push(...result.stdout.split('\n').filter((line) => /^3270[01]:/.test(line.trim())))
  }
  return rules
}

// --- Traffic ---

export const DOWNLOAD_URL =
  process.env.LYCHEE_E2E_DOWNLOAD_URL || 'https://speed.cloudflare.com/__down?bytes=20000000'

// Fetches `url` with `count` parallel IPv4 curls, each cut off after `seconds`. The outcome of a
// single download does not matter; the helper's counters say whether traffic went through it.
export async function downloads(url: string, count: number, seconds: number): Promise<void> {
  const args = ['-4', '-s', '-o', '/dev/null', '--max-time', String(seconds), url]
  await Promise.all(
    Array.from({ length: count }, () => run('curl', args, { timeoutMs: (seconds + 10) * 1000 }))
  )
}

// The HTTP status of an IPv4 request to example.com, or curl's complaint when it got none.
export async function httpStatus(): Promise<string> {
  const result = await run('curl', [
    '-4',
    '-s',
    '-S',
    '--max-time',
    '10',
    '-o',
    '/dev/null',
    '-w',
    '%{http_code}',
    'https://example.com'
  ])
  return result.code === 0 ? result.stdout.trim() : `curl exit ${result.code}: ${result.stderr}`
}

// --- The controller's surroundings ---

export class MemorySettings implements MergeSettingsStore {
  current: MergeSettings
  readonly saved: MergeSettings[] = []

  constructor(initial: Partial<MergeSettings> = {}) {
    this.current = { ...DEFAULT_MERGE_SETTINGS, excluded: [], weights: {}, ...initial }
  }

  async load(): Promise<MergeSettings> {
    return structuredClone(this.current)
  }

  async save(settings: MergeSettings): Promise<void> {
    this.current = structuredClone(settings)
    this.saved.push(this.current)
  }
}

export function describeState(state: MergeState | undefined): string {
  if (!state) return 'nothing'
  return `${state.status}${state.message ? ` (${state.message})` : ''}`
}

// Keeps every state the controller pushes to the window, in order.
export class PushCollector {
  readonly states: MergeState[] = []
  private readonly waiters = new Set<() => void>()

  readonly push = (state: MergeState): void => {
    this.states.push(state)
    for (const wake of [...this.waiters]) wake()
  }

  // The position of the next push, to wait for or read pushes from there on.
  mark(): number {
    return this.states.length
  }

  since(mark: number): MergeState[] {
    return this.states.slice(mark)
  }

  // The first push from `since` on that matches, including those already received.
  waitForState(
    pred: (state: MergeState) => boolean,
    timeoutMs: number,
    since = 0
  ): Promise<MergeState> {
    return new Promise((resolve, reject) => {
      let next = since
      const check = (): void => {
        for (; next < this.states.length; next++) {
          const state = this.states[next]
          if (!pred(state)) continue
          clearTimeout(timer)
          this.waiters.delete(check)
          resolve(state)
          return
        }
      }
      const timer = setTimeout(() => {
        this.waiters.delete(check)
        reject(
          new Error(
            `no pushed state matched within ${timeoutMs} ms; the last was ${describeState(this.states.at(-1))}`
          )
        )
      }, timeoutMs)
      this.waiters.add(check)
      check()
    })
  }
}

// Passes everything to the launcher it wraps and keeps what launch() returned.
export class RecordingLauncher implements Launcher {
  calls = 0
  readonly results: LaunchResult[] = []
  readonly install?: () => Promise<InstallResult>
  readonly uninstall?: () => Promise<RemoveResult>
  readonly existing?: () => Promise<ExistingHelper[]>

  constructor(private readonly inner: Launcher) {
    const { install, uninstall, existing } = inner
    if (install) this.install = () => install.call(inner)
    if (uninstall) this.uninstall = () => uninstall.call(inner)
    if (existing) this.existing = () => existing.call(inner)
  }

  get launched(): LaunchedHelper[] {
    return this.results.filter((result): result is LaunchedHelper => result.kind === 'launched')
  }

  async launch(): Promise<LaunchResult> {
    this.calls++
    const result = await this.inner.launch()
    this.results.push(result)
    return result
  }
}

// Lychee's end of the stderr pipe of a helper it launched. Only Lychee holds it (Node opens it
// close-on-exec, and sudo and pkexec pass the helper the other end), so it closes when Lychee dies,
// and the helper's next log line then has no reader. The launcher keeps its child process private,
// so this reaches into it, and throws rather than do nothing should the pipe no longer be there.
function stderrPipe(helper: HelperProcess): Readable {
  const pipe = (helper as unknown as { child?: ChildProcess }).child?.stderr
  if (!pipe) {
    throw new Error(`the launched process ${helper.pid ?? '?'} has no stderr pipe to close`)
  }
  return pipe
}

// Connections the test can cut, as when Lychee dies without sending quit. Every later connect is
// refused, so the controller cannot reconnect either. A dead Lychee also stops reading the stderr
// of the helpers it launched: sever(launched) closes those pipes before the connections, so the
// line a helper logs when it sees its connection drop is written with nobody reading, as after a
// real crash.
export function severable(): {
  connect: SocketFactory
  sever: (launched?: readonly LaunchedHelper[]) => void
} {
  const sockets: Socket[] = []
  let severed = false
  return {
    connect: (path) => {
      if (!severed) {
        const socket = connect(path)
        sockets.push(socket)
        return socket
      }
      const socket = new Socket()
      process.nextTick(() =>
        socket.emit('error', Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }))
      )
      return socket
    },
    sever: (launched = []) => {
      const pipes = launched.map(({ process: helper }) => stderrPipe(helper))
      for (const pipe of pipes) pipe.destroy()
      severed = true
      for (const socket of sockets) socket.destroy()
    }
  }
}

export interface Session {
  name: string
  controller: MergeController
  launcher: RecordingLauncher
  settings: MemorySettings
  pushes: PushCollector
}

export interface SessionOptions {
  settings?: Partial<MergeSettings>
  connect?: SocketFactory
  timing?: Partial<MergeTiming>
  // The helper version the controller requires; the helper must report the same.
  helperVersion?: string
}

// One test's controllers and the log of everything they and their launchers said.
export class Lab {
  readonly lines: string[] = []
  private readonly sessions: Session[] = []
  private readonly started = Date.now()

  log(source: string): (line: string) => void {
    return (line) => {
      const at = ((Date.now() - this.started) / 1000).toFixed(1).padStart(6)
      this.lines.push(`${at}s ${source}: ${line}`)
    }
  }

  // A controller as Lychee's main process makes one, around `launcher`. Tailscale is taken to be
  // absent, so a machine's exit node cannot change what the test sees.
  session(name: string, launcher: Launcher, options: SessionOptions = {}): Session {
    const recording = new RecordingLauncher(launcher)
    const settings = new MemorySettings(options.settings)
    const pushes = new PushCollector()
    const controller = new MergeController({
      launcher: recording,
      version: VERSION,
      helperVersion: options.helperVersion ?? HELPER_VERSION,
      settings,
      push: pushes.push,
      log: this.log(name),
      connect: options.connect,
      readTailscaleStatus: async () => null,
      timing: options.timing
    })
    const session = { name, controller, launcher: recording, settings, pushes }
    this.sessions.push(session)
    return session
  }

  logged(text: string): boolean {
    return this.lines.some((line) => line.includes(text))
  }

  // For assertion messages: what the controller says, then the latest log lines.
  explain(state: MergeState): string {
    return `status ${describeState(state)}; latest log lines:\n${this.lines.slice(-25).join('\n')}`
  }

  // Shuts the controllers down, the last made first, and waits for every process they launched.
  async close(): Promise<void> {
    for (const session of [...this.sessions].reverse()) {
      await session.controller.shutdown().catch((error: unknown) => {
        this.log(session.name)(`shutdown failed: ${String(error)}`)
      })
    }
    for (const session of this.sessions) {
      for (const { process: helper } of session.launcher.launched) {
        if (helper.exit || (await within(helper.exited, STOP_WAIT_MS))) continue
        this.log(session.name)(`killing launched process ${helper.pid ?? '?'}`)
        helper.kill()
        await within(helper.exited, STOP_WAIT_MS)
      }
    }
  }
}

// --- Adapters ---

// Usable as the helper counts it: present, not excluded, and up on either family.
export function usableAdapters(state: MergeState): MergeAdapter[] {
  return state.adapters.filter(
    (adapter) =>
      adapter.present && !adapter.excluded && (adapter.state === 'up' || adapter.state6 === 'up')
  )
}

// Every present adapter has had its internet check, on each family it has an address for.
export function probesSettled(state: MergeState): boolean {
  const present = state.adapters.filter((adapter) => adapter.present)
  return (
    present.length > 0 &&
    present.every((adapter) => adapter.state !== 'checking' && adapter.state6 !== 'checking')
  )
}
