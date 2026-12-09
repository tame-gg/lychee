import { execFile, spawn, type ChildProcess } from 'node:child_process'
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readFileSync,
  rmSync,
  statSync,
  type Stats
} from 'node:fs'
import { userInfo } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { SELF_CONFLICT_MESSAGE, helperOutOfDateMessage } from '../../../shared/mergeMessages'
import type { MergeStatus } from '../../../shared/types'
import { needsStaging, stageHelper } from './linuxStage'
import {
  MAC_CONTROL,
  MAC_HELPER,
  MAC_HELPER_DIR,
  MAC_LAUNCH_ARGS,
  macAdminAppleScript,
  macRemoveShellScript,
  macSetupShellScript,
  osascriptOutcome
} from './macInstall'
import { pipeServerIdentity, systemTool, windowsIdentity } from './windowsPipe'

export { MAC_CONTROL, MAC_HELPER, MAC_HELPER_DIR } from './macInstall'
export { SELF_CONFLICT_MESSAGE }

const execFileAsync = promisify(execFile)

export type LaunchFailure = Extract<
  MergeStatus,
  | 'needs_permission'
  | 'needs_admin'
  | 'not_installed'
  | 'out_of_date'
  | 'unsupported'
  | 'another_tool'
  | 'unavailable'
>

export interface HelperExit {
  code: number | null
  signal: NodeJS.Signals | null
}

export interface HelperProcess {
  readonly pid: number | null
  readonly exit: HelperExit | null
  readonly exited: Promise<HelperExit>
  readonly stderr: string
  kill(): void
}

export interface LaunchedHelper {
  kind: 'launched'
  process: HelperProcess
  path: string
  verify?: () => Promise<void>
  // The launch returned while its administrator prompt (pkexec's or UAC's) may still be up: the
  // helper starts, and makes its control path, only once someone answers it.
  prompting?: true
}

export interface FailedLaunch {
  kind: 'failed'
  status: LaunchFailure
  message: string
  // Exit 4 from lychee-netd's own lock: the last session's helper is still in its grace period.
  selfConflict?: boolean
}

export type LaunchResult = LaunchedHelper | FailedLaunch
export type InstallResult = { kind: 'installed' } | FailedLaunch
export type RemoveResult = { kind: 'removed' } | FailedLaunch

export interface ExistingHelper {
  path: string
  verify?: () => Promise<void>
  // Follows the helper found at `path` once it answered hello. Without it, adoptedHelper(pid).
  watch?: (pid: number) => HelperProcess
  // The launcher only connects to this helper and cannot start another in its place, so one of
  // another version is reported out of date rather than replaced.
  connectOnly?: boolean
}

export interface Launcher {
  launch(): Promise<LaunchResult>
  install?(): Promise<InstallResult>
  uninstall?(): Promise<RemoveResult>
  existing?(): Promise<ExistingHelper[]>
}

export interface PlatformLauncher {
  launch(binary: string, env: HelperEnvironment, log: (line: string) => void): Promise<LaunchResult>
  install?(
    binary: string,
    env: HelperEnvironment,
    log: (line: string) => void
  ): Promise<InstallResult>
  uninstall?(env: HelperEnvironment, log: (line: string) => void): Promise<RemoveResult>
  existing?(env: HelperEnvironment): Promise<ExistingHelper[]>
}

export interface HelperEnvironment {
  platform: NodeJS.Platform
  arch: string
  // The only `lychee-netd version` this Lychee runs: the helper it was built with
  // (__NETD_VERSION__), not Lychee's own version.
  helperVersion: string
  packaged: boolean
  resourcesPath: string
  appRoot: string
  env: NodeJS.ProcessEnv
  uid?: number
}

export interface HelperLocation {
  binary: string
  bundled?: string
}

export const ADMIN_ACCOUNT_MESSAGE =
  'Combining connections system-wide needs an administrator account on this PC'
export const ANOTHER_TOOL_MESSAGE = 'another connection-merging tool is running'
export const WINDOWS_UNSUPPORTED_MESSAGE = 'combining connections is not available on Windows yet'
export const PERMISSION_MESSAGE = 'permission to start the network helper was not given'
export const LINUX_SYSTEM_HELPER = '/usr/lib/lychee/lychee-netd'
export const LINUX_ROOT_CONTROL = '/run/lychee-netd/netd.sock'
export const PKEXEC_PATHS = ['/usr/bin/pkexec', '/run/wrappers/bin/pkexec']
export const PIPE_PREFIX = '\\\\.\\pipe\\lychee-netd-'

const EARLY_EXIT_MS = 1000
const SOCKET_WAIT_MS = 5000
const SOCKET_POLL_MS = 50
const ADOPTED_POLL_MS = 500
const STDERR_KEEP = 8192
const MESSAGE_MAX = 200
const OWN_LOCK = /lychee-netd is already running/
const PKEXEC_ACCESS = /^Error accessing .*$/m
const MAC_ARGV = [MAC_HELPER, ...MAC_LAUNCH_ARGS]
const MAC_TRUSTED_PATHS = [MAC_HELPER, MAC_HELPER_DIR, '/Library', '/']

const ELEVATE_SCRIPT = `
$ErrorActionPreference = 'Stop'
try {
  $p = Start-Process -FilePath $env:LYCHEE_NETD_EXE -ArgumentList @('serve', '--control', $env:LYCHEE_NETD_CONTROL) -Verb RunAs -WindowStyle Hidden -PassThru
} catch {
  $code = 1
  if ($_.Exception.InnerException -and $_.Exception.InnerException.NativeErrorCode) { $code = $_.Exception.InnerException.NativeErrorCode }
  [Console]::Error.WriteLine($_.Exception.Message)
  exit $code
}
[Console]::Out.WriteLine('pid=' + $p.Id)
[Console]::Out.Flush()
$p.WaitForExit()
exit $p.ExitCode
`

function buildDir(arch: string): string {
  return arch === 'arm64' ? 'arm64' : 'x64'
}

function bundledBinary(env: HelperEnvironment, os: 'mac' | 'linux' | 'win', name: string): string {
  return env.packaged
    ? join(env.resourcesPath, 'helper', name)
    : join(env.appRoot, 'build', 'netd', `${os}-${buildDir(env.arch)}`, name)
}

function runnable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function pkexecPath(usable: (path: string) => boolean = runnable): string | null {
  return PKEXEC_PATHS.find(usable) ?? null
}

export function helperLocation(env: HelperEnvironment): HelperLocation | FailedLaunch {
  if (env.platform === 'win32') {
    if (env.arch !== 'x64') {
      return {
        kind: 'failed',
        status: 'unsupported',
        message: 'combining connections is not available on Windows on ARM yet'
      }
    }
    const binary = bundledBinary(env, 'win', 'lychee-netd.exe')
    if (!existsSync(binary)) {
      return {
        kind: 'failed',
        status: 'unsupported',
        message: 'the network helper is not part of this build'
      }
    }
    return { binary }
  }
  if (env.platform === 'darwin') {
    const bundled = bundledBinary(env, 'mac', 'lychee-netd')
    if (!existsSync(bundled)) {
      return {
        kind: 'failed',
        status: 'unsupported',
        message: 'the network helper is not part of this build'
      }
    }
    return { binary: MAC_HELPER, bundled }
  }
  if (env.platform === 'linux') {
    const bundled = bundledBinary(env, 'linux', 'lychee-netd')
    const candidates = env.packaged ? [LINUX_SYSTEM_HELPER, bundled] : [bundled]
    const binary = candidates.find(runnable)
    if (!binary) {
      return {
        kind: 'failed',
        status: 'unsupported',
        message: 'the network helper is not part of this build'
      }
    }
    return { binary, bundled }
  }
  return {
    kind: 'failed',
    status: 'unsupported',
    message: `combining connections is not available on ${env.platform}`
  }
}

function lastLine(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('listening on '))
  const line = lines[lines.length - 1] ?? ''
  return line.replace(/^error:\s*/i, '').slice(0, MESSAGE_MAX)
}

export interface ExitStatus {
  status: LaunchFailure
  message: string
  selfConflict?: boolean
}

export function exitStatus(
  exit: HelperExit,
  stderr: string,
  platform: NodeJS.Platform
): ExitStatus {
  const line = lastLine(stderr)
  const text = (fallback: string): string => line || fallback
  switch (exit.code) {
    case 3:
      return { status: 'not_installed', message: text('the network helper refused to start') }
    case 4:
      if (OWN_LOCK.test(line)) {
        return { status: 'another_tool', message: SELF_CONFLICT_MESSAGE, selfConflict: true }
      }
      return { status: 'another_tool', message: text(ANOTHER_TOOL_MESSAGE) }
    case 5:
      return {
        status: 'unavailable',
        message: text('the network helper could not create its control channel')
      }
    case 6:
      return { status: 'needs_admin', message: ADMIN_ACCOUNT_MESSAGE }
    case -128:
      return { status: 'needs_permission', message: PERMISSION_MESSAGE }
    case 126:
    case 127: {
      // pkexec could not open the helper, so it never asked: asking again would not help.
      const accessing = PKEXEC_ACCESS.exec(stderr)
      if (accessing) {
        return { status: 'unavailable', message: accessing[0].trim().slice(0, MESSAGE_MAX) }
      }
      return { status: 'needs_permission', message: text(PERMISSION_MESSAGE) }
    }
    case 1223:
      return { status: 'needs_permission', message: text(PERMISSION_MESSAGE) }
    case 1:
      if (platform === 'darwin' && /sudo/i.test(stderr)) {
        return {
          status: 'not_installed',
          message: text('Lychee is not allowed to start the network helper without a password')
        }
      }
      break
    case null:
      return {
        status: 'unavailable',
        message: text(
          exit.signal
            ? `the network helper was stopped by ${exit.signal}`
            : 'the network helper could not be started'
        )
      }
  }
  return {
    status: 'unavailable',
    message: text(`the network helper exited with code ${exit.code}`)
  }
}

interface SpawnOptions {
  pidFromStdout?: boolean
}

class SpawnedHelper implements HelperProcess {
  pid: number | null
  exit: HelperExit | null = null
  readonly exited: Promise<HelperExit>
  stderr = ''
  spawnError: NodeJS.ErrnoException | null = null
  private readonly child: ChildProcess
  private readonly ownsPid: boolean
  private stdout = ''

  constructor(child: ChildProcess, options: SpawnOptions, log: (line: string) => void) {
    this.child = child
    this.ownsPid = !options.pidFromStdout
    this.pid = options.pidFromStdout ? null : (child.pid ?? null)
    this.exited = new Promise((resolve) => {
      const finish = (exit: HelperExit): void => {
        if (this.exit) return
        this.exit = exit
        resolve(exit)
      }
      child.on('error', (error: NodeJS.ErrnoException) => {
        this.spawnError = error
        this.append(`${error.message}\n`)
        finish({ code: null, signal: null })
      })
      child.on('close', (code, signal) => finish({ code, signal }))
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = String(chunk)
      this.append(text)
      for (const line of text.split(/\r?\n/)) if (line.trim()) log(line.trim())
    })
    child.stdout?.on('data', (chunk: Buffer) => {
      this.stdout += String(chunk)
      const match = /pid=(\d+)/.exec(this.stdout)
      if (match && options.pidFromStdout) this.pid = Number(match[1])
    })
  }

  exitWithin(ms: number): Promise<HelperExit | null> {
    return Promise.race([this.exited, sleep(ms).then(() => null)])
  }

  kill(): void {
    if (this.exit) return
    if (!this.ownsPid && this.pid !== null) {
      try {
        process.kill(this.pid)
      } catch {
        return
      }
    }
    try {
      this.child.kill()
    } catch {
      return
    }
  }

  private append(text: string): void {
    this.stderr = (this.stderr + text).slice(-STDERR_KEEP)
  }
}

function spawnHelper(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
  options: SpawnOptions = {}
): SpawnedHelper {
  const child = spawn(command, args, {
    env,
    stdio: ['ignore', options.pidFromStdout ? 'pipe' : 'ignore', 'pipe'],
    windowsHide: true
  })
  return new SpawnedHelper(child, options, log)
}

async function succeeds(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    await execFileAsync(command, args, { env, timeout: 5000, windowsHide: true })
    return true
  } catch {
    return false
  }
}

async function reportedVersion(binary: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(binary, ['version'], {
      env,
      timeout: 5000,
      windowsHide: true
    })
    return /lychee-netd\s+(\S+)/.exec(stdout)?.[1] ?? null
  } catch {
    return null
  }
}

function failed(status: LaunchFailure, message: string, selfConflict = false): FailedLaunch {
  return selfConflict
    ? { kind: 'failed', status, message, selfConflict }
    : { kind: 'failed', status, message }
}

function failedExit(exit: HelperExit, stderr: string, platform: NodeJS.Platform): FailedLaunch {
  const { status, message, selfConflict } = exitStatus(exit, stderr, platform)
  return failed(status, message, selfConflict)
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface AdminOutcome {
  code: number | null
  stderr: string
}

interface ExecFailure {
  code?: number | string
  signal?: NodeJS.Signals | null
  stderr?: string
  message: string
}

async function osascriptAdmin(shellScript: string): Promise<AdminOutcome> {
  try {
    await execFileAsync('/usr/bin/osascript', ['-e', macAdminAppleScript(shellScript)])
    return { code: 0, stderr: '' }
  } catch (error) {
    const failure = error as ExecFailure
    if (typeof failure.code !== 'number') return { code: null, stderr: failure.message }
    const outcome = osascriptOutcome(
      { code: failure.code, signal: failure.signal ?? null },
      String(failure.stderr ?? '')
    )
    return { code: outcome.exit.code, stderr: outcome.stderr }
  }
}

function adminFailure(outcome: AdminOutcome, action: string): FailedLaunch | null {
  if (outcome.code === 0) return null
  if (outcome.code === -128) return failed('needs_permission', PERMISSION_MESSAGE)
  return failed(
    'unavailable',
    lastLine(outcome.stderr) || `${action} failed with code ${outcome.code ?? 'none'}`
  )
}

export type FileFacts = Pick<Stats, 'uid' | 'mode' | 'isFile' | 'isDirectory' | 'isSymbolicLink'>

function macTrustProblem(lstat: (path: string) => FileFacts): string | null {
  for (const path of MAC_TRUSTED_PATHS) {
    let stats: FileFacts
    try {
      stats = lstat(path)
    } catch {
      return `${path} is missing`
    }
    if (stats.isSymbolicLink()) return `${path} is a symbolic link`
    if (path === MAC_HELPER ? !stats.isFile() : !stats.isDirectory()) {
      return `${path} is not a ${path === MAC_HELPER ? 'file' : 'directory'}`
    }
    if (stats.uid !== 0) return `${path} is not owned by root`
    if ((stats.mode & 0o022) !== 0) return `${path} is writable by users other than root`
  }
  return null
}

function windowsDevelopment(env: HelperEnvironment): boolean {
  return !env.packaged && env.env.LYCHEE_NETD_WINDOWS === '1'
}

function pipeOwnedBy(path: string, sid: string): () => Promise<void> {
  return async () => {
    const server = await pipeServerIdentity(path)
    if (server.sid !== sid) {
      throw new Error(`${path} belongs to another process (pid ${server.pid})`)
    }
  }
}

function socketIdentity(path: string): string | null {
  try {
    const stats = lstatSync(path)
    return stats.isSocket() ? `${stats.dev}:${stats.ino}:${stats.ctimeMs}` : null
  } catch {
    return null
  }
}

// A helper without capabilities exits 3 before it creates its socket. A slow start must not be
// taken for a running helper, nor a socket left behind by a crashed one for a new socket.
async function exitBeforeListening(
  helper: SpawnedHelper,
  path: string,
  before: string | null
): Promise<HelperExit | null> {
  const deadline = Date.now() + SOCKET_WAIT_MS
  for (;;) {
    const exit = await helper.exitWithin(SOCKET_POLL_MS)
    if (exit) return exit
    const socket = socketIdentity(path)
    if ((socket !== null && socket !== before) || Date.now() >= deadline) return null
  }
}

export interface LauncherOptions {
  pkexec?: () => string | null
  windows?: PlatformLauncher
  runAsAdmin?: (shellScript: string) => Promise<AdminOutcome>
  lstat?: (path: string) => FileFacts
  succeeds?: (command: string, args: string[]) => Promise<boolean>
  reportedVersion?: (binary: string) => Promise<string | null>
}

export class NativeLauncher implements Launcher {
  readonly install?: () => Promise<InstallResult>
  readonly uninstall?: () => Promise<RemoveResult>
  private readonly env: HelperEnvironment
  private readonly log: (line: string) => void
  private readonly pkexec: () => string | null
  private readonly windows: PlatformLauncher | null
  private readonly runAsAdmin: (shellScript: string) => Promise<AdminOutcome>
  private readonly lstat: (path: string) => FileFacts
  private readonly succeeds: (command: string, args: string[]) => Promise<boolean>
  private readonly reportedVersion: (binary: string) => Promise<string | null>

  constructor(
    env: HelperEnvironment,
    log: (line: string) => void = (): void => {},
    options: LauncherOptions = {}
  ) {
    this.env = env
    this.log = log
    this.pkexec = options.pkexec ?? pkexecPath
    this.windows = options.windows ?? null
    this.runAsAdmin = options.runAsAdmin ?? osascriptAdmin
    this.lstat = options.lstat ?? lstatSync
    this.succeeds = options.succeeds ?? ((command, args) => succeeds(command, args, env.env))
    this.reportedVersion = options.reportedVersion ?? ((binary) => reportedVersion(binary, env.env))
    const windows = this.windows
    if (env.platform === 'darwin') {
      this.install = () => this.installDarwin()
      this.uninstall = () => this.uninstallDarwin()
    } else if (env.platform === 'win32' && windows) {
      if (windows.install) this.install = () => this.installWindows(windows)
      if (windows.uninstall) this.uninstall = () => this.uninstallWindows(windows)
    }
  }

  async launch(): Promise<LaunchResult> {
    const location = helperLocation(this.env)
    if ('kind' in location) return location
    switch (this.env.platform) {
      case 'linux':
        return this.launchLinux(location.binary, location.bundled ?? null)
      case 'darwin':
        return this.launchDarwin()
      case 'win32':
        if (this.windows) return this.windows.launch(location.binary, this.env, this.log)
        // The UAC launch below runs the per-user, user-writable copy of the helper elevated.
        // It stays a development path until Windows installs the helper where only
        // administrators can write.
        if (windowsDevelopment(this.env)) return this.launchWindows(location.binary)
        return failed('unsupported', WINDOWS_UNSUPPORTED_MESSAGE)
      default:
        return failed(
          'unsupported',
          `combining connections is not available on ${this.env.platform}`
        )
    }
  }

  async existing(): Promise<ExistingHelper[]> {
    switch (this.env.platform) {
      case 'darwin':
        return [{ path: MAC_CONTROL }]
      case 'linux': {
        const runtimeDir = this.env.env.XDG_RUNTIME_DIR
        const user =
          runtimeDir && isAbsolute(runtimeDir)
            ? [{ path: join(runtimeDir, 'lychee', 'netd.sock') }]
            : []
        return [...user, { path: LINUX_ROOT_CONTROL }]
      }
      case 'win32': {
        if (this.windows) return (await this.windows.existing?.(this.env)) ?? []
        if (!windowsDevelopment(this.env)) return []
        try {
          const identity = await windowsIdentity(this.env.env)
          if (!identity.administrator) return []
          const path = PIPE_PREFIX + identity.sid
          return [{ path, verify: pipeOwnedBy(path, identity.sid) }]
        } catch {
          return []
        }
      }
      default:
        return []
    }
  }

  private async launchLinux(chosen: string, bundled: string | null): Promise<LaunchResult> {
    let binary = chosen
    if (this.env.packaged && chosen !== LINUX_SYSTEM_HELPER && existsSync(LINUX_SYSTEM_HELPER)) {
      this.log(
        `${LINUX_SYSTEM_HELPER} is not executable by this user (only the lychee group may run it); using ${chosen}`
      )
    }
    const installed = await this.reportedVersion(binary)
    if (installed === null) {
      return failed('unavailable', `the network helper at ${binary} could not be run`)
    }
    if (installed !== this.env.helperVersion) {
      const fallback =
        binary !== bundled && bundled && existsSync(bundled)
          ? await this.reportedVersion(bundled)
          : null
      if (fallback !== this.env.helperVersion) {
        return failed(
          'out_of_date',
          helperOutOfDateMessage(
            installed,
            this.env.helperVersion,
            binary === bundled ? 'bundled' : 'installed'
          )
        )
      }
      this.log(`${binary} is version ${installed}; using the packaged copy ${bundled}`)
      binary = bundled as string
    }
    const runtimeDir = this.env.env.XDG_RUNTIME_DIR
    if (runtimeDir && isAbsolute(runtimeDir)) {
      const path = join(runtimeDir, 'lychee', 'netd.sock')
      const before = socketIdentity(path)
      const helper = spawnHelper(binary, ['serve', '--control', path], this.env.env, this.log)
      const early = await exitBeforeListening(helper, path, before)
      if (!early) return { kind: 'launched', process: helper, path }
      if (early.code !== 3) return failedExit(early, helper.stderr, 'linux')
    }
    const pkexec = this.pkexec()
    if (!pkexec) {
      return failed('not_installed', 'the network helper needs pkexec, which is not installed')
    }
    let target = binary
    if (needsStaging(binary, this.env.env)) {
      try {
        target = await stageHelper(
          binary,
          this.env.helperVersion,
          this.env.env,
          this.reportedVersion
        )
      } catch (error) {
        return failed(
          'unavailable',
          `could not copy the network helper out of the AppImage: ${describe(error)}`
        )
      }
      this.log(`root cannot open ${binary}; running the copy at ${target}`)
    }
    const path = LINUX_ROOT_CONTROL
    const helper = spawnHelper(pkexec, [target, 'serve', '--control', path], this.env.env, this.log)
    const early = await helper.exitWithin(EARLY_EXIT_MS)
    if (!early) return { kind: 'launched', process: helper, path, prompting: true }
    if (helper.spawnError?.code === 'ENOENT') {
      return failed('not_installed', 'the network helper needs pkexec, which is not installed')
    }
    return failedExit(early, helper.stderr, 'linux')
  }

  private async launchDarwin(): Promise<LaunchResult> {
    const problem = macTrustProblem(this.lstat)
    if (problem) {
      this.log(`the network helper is not set up: ${problem}`)
      return failed('not_installed', 'the network helper is not set up')
    }
    const installed = await this.reportedVersion(MAC_HELPER)
    if (installed === null) {
      return failed('not_installed', `the network helper at ${MAC_HELPER} could not be run`)
    }
    if (installed !== this.env.helperVersion) {
      return failed(
        'out_of_date',
        helperOutOfDateMessage(installed, this.env.helperVersion, 'installed')
      )
    }
    if (!(await this.ruleAccepted())) {
      return failed('not_installed', 'the network helper is not set up for this user')
    }
    const helper = spawnHelper('/usr/bin/sudo', ['-n', ...MAC_ARGV], this.env.env, this.log)
    const early = await helper.exitWithin(EARLY_EXIT_MS)
    if (!early) return { kind: 'launched', process: helper, path: MAC_CONTROL }
    return failedExit(early, helper.stderr, 'darwin')
  }

  private ruleAccepted(): Promise<boolean> {
    return this.succeeds('/usr/bin/sudo', ['-n', '-l', ...MAC_ARGV])
  }

  private async installDarwin(): Promise<InstallResult> {
    const location = helperLocation(this.env)
    if ('kind' in location) return location
    const bundled = location.bundled ?? location.binary
    // A package carries the helper it was built with (scripts/check-netd-package.mjs), but a
    // development build carries build/netd's, which `npm run dev` does not rebuild, so it can be
    // older than the source Lychee was built from. Installing it would take the password for a
    // copy the next launch refuses as out of date. A helper that cannot be run here is installed
    // as before, and the launch checks the installed copy.
    const found = await this.reportedVersion(bundled)
    if (found !== null && found !== this.env.helperVersion) {
      return failed('unavailable', helperOutOfDateMessage(found, this.env.helperVersion, 'bundled'))
    }
    let script: string
    try {
      script = macSetupShellScript({ user: userInfo().username, bundled })
    } catch (error) {
      return failed('unavailable', `cannot set up the network helper: ${describe(error)}`)
    }
    this.log(`setting up the network helper ${this.env.helperVersion} at ${MAC_HELPER}`)
    const refused = adminFailure(await this.runAsAdmin(script), 'setting up the network helper')
    if (refused) return refused
    if (!(await this.ruleAccepted())) {
      return failed(
        'unavailable',
        'the network helper was set up, but sudo does not accept its rule (does /etc/sudoers include /etc/sudoers.d?)'
      )
    }
    return { kind: 'installed' }
  }

  private async uninstallDarwin(): Promise<RemoveResult> {
    this.log(`removing the network helper at ${MAC_HELPER} and its sudoers rule`)
    const refused = adminFailure(
      await this.runAsAdmin(macRemoveShellScript()),
      'removing the network helper'
    )
    return refused ?? { kind: 'removed' }
  }

  private async installWindows(windows: PlatformLauncher): Promise<InstallResult> {
    const location = helperLocation(this.env)
    if ('kind' in location) return location
    if (!windows.install) return failed('unsupported', WINDOWS_UNSUPPORTED_MESSAGE)
    return windows.install(location.binary, this.env, this.log)
  }

  private async uninstallWindows(windows: PlatformLauncher): Promise<RemoveResult> {
    if (!windows.uninstall) return failed('unsupported', WINDOWS_UNSUPPORTED_MESSAGE)
    return windows.uninstall(this.env, this.log)
  }

  private async launchWindows(binary: string): Promise<LaunchResult> {
    let identity
    try {
      identity = await windowsIdentity(this.env.env)
    } catch (error) {
      return failed('unavailable', `cannot read the Windows user identity: ${String(error)}`)
    }
    if (!identity.administrator) return failed('needs_admin', ADMIN_ACCOUNT_MESSAGE)
    const path = PIPE_PREFIX + identity.sid
    const encoded = Buffer.from(ELEVATE_SCRIPT, 'utf16le').toString('base64')
    const helper = spawnHelper(
      systemTool(this.env.env, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        encoded
      ],
      { ...this.env.env, LYCHEE_NETD_EXE: binary, LYCHEE_NETD_CONTROL: path },
      this.log,
      { pidFromStdout: true }
    )
    const early = await helper.exitWithin(EARLY_EXIT_MS)
    if (early) return failedExit(early, helper.stderr, 'win32')
    return {
      kind: 'launched',
      process: helper,
      path,
      verify: pipeOwnedBy(path, identity.sid),
      prompting: true
    }
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

// A helper that an earlier Lychee session started and this one reconnected to (spec 10.3). EPERM
// from the probe means a live root process.
export function adoptedHelper(pid: number): HelperProcess {
  const trackable = Number.isSafeInteger(pid) && pid > 0
  let exit: HelperExit | null = null
  const exited = new Promise<HelperExit>((resolve) => {
    if (!trackable) return
    const timer = setInterval(() => {
      if (processAlive(pid)) return
      clearInterval(timer)
      exit = { code: null, signal: null }
      resolve(exit)
    }, ADOPTED_POLL_MS)
    timer.unref()
  })
  return {
    pid: trackable ? pid : null,
    get exit() {
      return exit
    },
    exited,
    stderr: '',
    kill() {
      // A root helper stops only through `quit` (spec 10.6), or by itself once nobody is connected.
    }
  }
}

function exitReportPath(controlPath: string): string | null {
  if (controlPath.startsWith('\\\\')) return null
  return `${controlPath}.exit`
}

export function parseExitReport(text: string): { exit: HelperExit; stderr: string } | null {
  if (!text.endsWith('\n')) return null
  const [first, ...rest] = text.slice(0, -1).split('\n')
  const trimmed = first.trim()
  if (trimmed === '' || trimmed === 'null') {
    return { exit: { code: null, signal: null }, stderr: rest.join('\n') }
  }
  const code = Number(trimmed)
  if (!Number.isInteger(code)) return null
  return { exit: { code, signal: null }, stderr: rest.join('\n') }
}

const EXIT_POLL_MS = 250

function watchedHelper(controlPath: string): HelperProcess {
  const report = exitReportPath(controlPath)
  const started = Date.now()
  let exit: HelperExit | null = null
  let stderr = ''
  let settled = false
  let timer: NodeJS.Timeout | null = null
  let resolveExit: (value: HelperExit) => void = () => {}
  const exited = new Promise<HelperExit>((resolve) => {
    resolveExit = resolve
  })
  const finish = (next: HelperExit, errText: string): void => {
    if (settled) return
    settled = true
    exit = next
    stderr = errText
    if (timer) clearInterval(timer)
    timer = null
    resolveExit(next)
  }
  if (report) {
    try {
      rmSync(report, { force: true })
    } catch (error) {
      void error
    }
    timer = setInterval(() => {
      let text: string
      let mtimeMs = 0
      try {
        mtimeMs = statSync(report).mtimeMs
        text = readFileSync(report, 'utf8')
      } catch {
        return
      }
      if (mtimeMs < started - 2000) return
      const parsed = parseExitReport(text)
      if (parsed) finish(parsed.exit, parsed.stderr)
    }, EXIT_POLL_MS)
    timer.unref()
  }
  return {
    pid: null,
    get exit() {
      return exit
    },
    exited,
    get stderr() {
      return stderr
    },
    kill() {
      finish({ code: null, signal: 'SIGTERM' }, stderr)
    }
  }
}

export function connectOnlyLauncher(path: string): Launcher {
  return {
    launch: async () => ({
      kind: 'launched',
      path,
      process: watchedHelper(path)
    }),
    // The helper found there is the one launch() would watch, exit report included.
    existing: async () => [{ path, watch: () => watchedHelper(path), connectOnly: true }]
  }
}
