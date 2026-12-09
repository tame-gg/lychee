import { spawn } from 'node:child_process'
import { chmodSync, lstatSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createConnection, createServer, Socket } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { OTHER_USER_MESSAGE, TAILSCALE_EXIT_NODE_MESSAGE } from '../src/shared/mergeMessages'
import { DEFAULT_MERGE_SETTINGS } from '../src/shared/mergeSettings'
import type { MergeSettings, MergeState } from '../src/shared/types'
import {
  ADMIN_ACCOUNT_MESSAGE,
  PERMISSION_MESSAGE,
  SELF_CONFLICT_MESSAGE,
  type ExistingHelper,
  type FailedLaunch,
  type HelperExit,
  type HelperProcess,
  type InstallResult,
  type LaunchedHelper,
  type Launcher,
  type LaunchResult,
  type RemoveResult
} from '../src/main/network/merge/elevate'
import {
  BUSY_MESSAGE,
  MergeController,
  NO_ADAPTERS_MESSAGE,
  PROMPT_TIMEOUT_MESSAGE,
  REPAIR_SWITCHED_ON_MESSAGE,
  STOPPED_MESSAGE,
  type MergeTiming
} from '../src/main/network/merge/mergeController'
import {
  ERROR_FILE_NOT_FOUND,
  ERROR_PIPE_BUSY,
  WindowsError
} from '../src/main/network/merge/windowsPipe'
import {
  fakeNetdLaunch,
  type FakeNetdProcess,
  type LaunchOptions,
  type LaunchOutcome
} from './netd/fakeLaunch'
import type { FakeNetd } from './netd/fakeNetd'
import { expect, test as base, type NetdHarness } from './netd/harness'

// Lychee's own version, which hello sends as client_version, and the helper version it was built
// with, the only one it runs. They differ, so a test that mixes them up fails.
const VERSION = '0.2.0'
const HELPER_VERSION = 'netd-0123456789ab'

function wrap(proc: FakeNetdProcess): HelperProcess {
  let exit: HelperExit | null = null
  const exited = proc.exited.then((info) => {
    exit = { code: info.code, signal: null }
    return exit
  })
  return {
    get pid() {
      return proc.pid
    },
    get exit() {
      return exit
    },
    exited,
    get stderr() {
      return proc.stderr
    },
    kill: () => void proc.kill()
  }
}

// A launched process the test ends by hand, like a prompt that outlives the launch call.
function manualProcess(
  pid: number | null,
  stderr = ''
): {
  process: HelperProcess
  end: (code: number) => void
} {
  let ended: HelperExit | null = null
  let resolve!: (exit: HelperExit) => void
  const exited = new Promise<HelperExit>((done) => (resolve = done))
  return {
    process: {
      pid,
      get exit() {
        return ended
      },
      exited,
      stderr,
      kill: () => {}
    },
    end: (code) => {
      if (ended) return
      ended = { code, signal: null }
      resolve(ended)
    }
  }
}

// A pkexec or UAC launch that returned while its prompt is still up. It runs until the test ends
// it, as the helper started from an answered prompt would end, or until it is stopped, which ends
// it a moment later, as SIGTERM ends pkexec while the prompt waits.
function promptProcess(stderr = ''): {
  process: HelperProcess
  end: (code: number) => void
  kills: () => number
} {
  let ended: HelperExit | null = null
  let kills = 0
  let resolve!: (exit: HelperExit) => void
  const exited = new Promise<HelperExit>((done) => (resolve = done))
  const finish = (exit: HelperExit): void => {
    if (ended) return
    ended = exit
    resolve(exit)
  }
  return {
    process: {
      pid: null,
      get exit() {
        return ended
      },
      exited,
      stderr,
      kill: () => {
        kills++
        setTimeout(() => finish({ code: null, signal: 'SIGTERM' }), 50)
      }
    },
    end: (code) => finish({ code, signal: null }),
    kills: () => kills
  }
}

// A socket factory whose connections the test can cut, after which every connect is refused
// until it is restored: a Lychee that died without sending quit, or one that cannot reach the
// helper for a while.
function severable(): {
  connect: (path: string) => Socket
  sever: () => void
  restore: () => void
} {
  const sockets: Socket[] = []
  let severed = false
  return {
    connect: (path) => {
      if (!severed) {
        const socket = createConnection(path)
        sockets.push(socket)
        return socket
      }
      const socket = new Socket()
      process.nextTick(() =>
        socket.emit('error', Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }))
      )
      return socket
    },
    sever: () => {
      severed = true
      for (const socket of sockets) socket.destroy()
    },
    restore: () => {
      severed = false
    }
  }
}

// A listening Unix socket this user may not connect to (EACCES), as another account's helper's
// control socket is to it. The test owns it, so the controller is told it runs as someone else.
async function lockedSocket(path: string): Promise<{
  path: string
  accepted: () => number
  close: () => Promise<void>
}> {
  let accepted = 0
  const server = createServer((socket) => {
    accepted++
    socket.destroy()
  })
  await new Promise<void>((resolve) => server.listen(path, resolve))
  chmodSync(path, 0)
  return {
    path,
    accepted: () => accepted,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

// A Unix socket file nobody accepts on, as a helper killed with -9 leaves it: a connect to it is
// refused.
async function staleSocket(path: string): Promise<void> {
  const listen = `require('node:net').createServer().listen(process.argv[1], () => console.log('up'))`
  const crashed = spawn(process.execPath, ['-e', listen, path], {
    stdio: ['ignore', 'pipe', 'ignore']
  })
  await new Promise((resolve) => crashed.stdout?.once('data', resolve))
  crashed.kill('SIGKILL')
  await new Promise((resolve) => crashed.once('exit', resolve))
  expect(lstatSync(path).isSocket()).toBe(true)
}

// A launcher step held until the test releases it, like an administrator prompt nobody has
// answered yet. Each call's start and end go into `events`, in the order they happen.
interface HeldStep<T> {
  readonly calls: number
  // Calls not yet released: prompts on screen.
  readonly waiting: number
  run: () => Promise<T>
  release: (result: T) => void
}

function heldStep<T>(name: string, events: string[]): HeldStep<T> {
  const waiting: Array<(result: T) => void> = []
  let calls = 0
  return {
    get calls() {
      return calls
    },
    get waiting() {
      return waiting.length
    },
    run: async () => {
      calls++
      events.push(`${name} start`)
      const result = await new Promise<T>((resolve) => waiting.push(resolve))
      events.push(`${name} end`)
      return result
    },
    release: (result) => {
      const resolve = waiting.shift()
      if (!resolve) throw new Error(`no ${name} call is waiting`)
      resolve(result)
    }
  }
}

function exitNodeStatus(): string {
  return readFileSync(
    join(__dirname, '../src/main/network/merge/fixtures/tailscale-exit-node-on.json'),
    'utf8'
  )
}

/** A FailedLaunch is returned as is, as NativeLauncher does for a helper that exits at once. */
type Scripted = LaunchOutcome | FailedLaunch

class ScriptedLauncher implements Launcher {
  readonly processes: FakeNetdProcess[] = []
  calls = 0
  outcomes: Scripted[] = ['serve']
  options: Partial<LaunchOptions> = {}
  existing?: () => Promise<ExistingHelper[]>
  install?: () => Promise<InstallResult>
  uninstall?: () => Promise<RemoveResult>

  constructor(private readonly netd: NetdHarness) {}

  get fake(): FakeNetd {
    const current = this.processes.at(-1)?.netd
    if (!current) throw new Error('no fake helper is running')
    return current
  }

  async launch(): Promise<LaunchResult> {
    const outcome = this.outcomes[Math.min(this.calls, this.outcomes.length - 1)]
    this.calls++
    if (typeof outcome === 'object') return outcome
    const proc = await fakeNetdLaunch({
      helperVersion: HELPER_VERSION,
      ...this.options,
      outcome,
      path: this.netd.path,
      clock: this.netd.clock
    })
    this.processes.push(proc)
    const launched: LaunchResult = { kind: 'launched', path: proc.path, process: wrap(proc) }
    if (outcome === 'squatted') {
      launched.verify = async () => {
        throw new Error(
          `the pipe belongs to another process (pid ${proc.connect.kind === 'ok' ? proc.connect.serverPid : '?'})`
        )
      }
    }
    return launched
  }
}

interface Harness {
  launcher: ScriptedLauncher
  controller: MergeController
  pushes: MergeState[]
  saved: MergeSettings[]
  logs: string[]
  stored: () => MergeSettings
  status: () => string
}

interface HarnessOptions {
  settings?: Partial<MergeSettings>
  timing?: Partial<MergeTiming>
  platform?: NodeJS.Platform
  uid?: number
  connect?: (path: string) => Socket
  readTailscaleStatus?: () => Promise<string | null>
}

const test = base.extend<{ make: (options?: HarnessOptions) => Harness }>({
  make: async ({ netd }, use) => {
    const made: Harness[] = []
    await use((options = {}) => {
      const launcher = new ScriptedLauncher(netd)
      const pushes: MergeState[] = []
      const saved: MergeSettings[] = []
      const logs: string[] = []
      let stored: MergeSettings = { ...DEFAULT_MERGE_SETTINGS, ...options.settings }
      const controller = new MergeController({
        launcher,
        version: VERSION,
        helperVersion: HELPER_VERSION,
        settings: {
          load: async () => stored,
          save: async (settings) => {
            stored = settings
            saved.push(settings)
          }
        },
        push: (state) => pushes.push(state),
        log: (line) => logs.push(line),
        platform: options.platform ?? 'linux',
        uid: options.uid,
        connect: options.connect,
        readTailscaleStatus: options.readTailscaleStatus ?? (async () => null),
        timing: {
          connectRetryMs: 20,
          connectTimeoutMs: 1500,
          reconnectEveryMs: 40,
          graceMs: 800,
          pushEveryMs: 100,
          quitTimeoutMs: 300,
          commandTimeoutMs: 2000,
          longCommandTimeoutMs: 2000,
          ...options.timing
        }
      })
      const harness: Harness = {
        launcher,
        controller,
        pushes,
        saved,
        logs,
        stored: () => stored,
        status: () => controller.state().status
      }
      made.push(harness)
      return harness
    })
    for (const harness of made) {
      await harness.controller.shutdown()
      for (const proc of harness.launcher.processes) await proc.kill()
    }
  }
})

function requests(harness: Harness): string[] {
  const seen: string[] = []
  harness.launcher.fake.on('request', (req: { cmd: string }) => seen.push(req.cmd))
  return seen
}

const NOT_INSTALLED: FailedLaunch = {
  kind: 'failed',
  status: 'not_installed',
  message: 'the network helper is not set up'
}

// The launcher's setup step and removal, each held like an unanswered administrator prompt, and
// a launch that finds the helper only while it is installed, as on macOS.
interface Prompts {
  events: string[]
  install: HeldStep<InstallResult>
  uninstall: HeldStep<RemoveResult>
  installed: () => boolean
}

function prompts(harness: Harness, installed = false): Prompts {
  const events: string[] = []
  const install = heldStep<InstallResult>('install', events)
  const uninstall = heldStep<RemoveResult>('uninstall', events)
  let present = installed
  const launcher = harness.launcher
  launcher.install = async () => {
    const result = await install.run()
    if (result.kind === 'installed') present = true
    return result
  }
  launcher.uninstall = async () => {
    const result = await uninstall.run()
    if (result.kind === 'removed') present = false
    return result
  }
  const launch = launcher.launch.bind(launcher)
  launcher.launch = async () => {
    if (present) return launch()
    launcher.calls++
    return NOT_INSTALLED
  }
  return { events, install, uninstall, installed: () => present }
}

// Notes in `settled` when each request settles and how, in the order they do.
function settlements(): {
  settled: string[]
  track: (name: string, request: Promise<void>) => Promise<void>
} {
  const settled: string[] = []
  return {
    settled,
    track: (name, request) =>
      request.then(
        () => void settled.push(`${name} done`),
        (error: Error) => void settled.push(`${name} failed: ${error.message}`)
      )
  }
}

// mulberry32: the same numbers for the same seed on every run.
function seeded(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = state
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

test('merging is off by default and nothing is launched', async ({ make }) => {
  const h = make()
  await h.controller.start()
  expect(h.launcher.calls).toBe(0)
  expect(h.controller.state()).toMatchObject({
    status: 'off',
    message: null,
    settings: { enabled: false, ipv6: 'auto', autoPause: true },
    helper: null,
    adapters: []
  })
  expect(h.pushes).toHaveLength(1)
})

test('turning merging on launches the helper, applies the saved settings and turns it on', async ({
  make,
  netd
}) => {
  const h = make({
    settings: { ipv6: 'off', autoPause: false, excluded: ['en7'], weights: { en0: 3 } }
  })
  await h.controller.start()
  const seen: string[] = []
  const original = h.launcher.launch.bind(h.launcher)
  h.launcher.launch = async () => {
    const result = await original()
    if (result.kind === 'launched') seen.push(...requests(h).splice(0))
    h.launcher.fake.on('request', (req: { cmd: string }) => seen.push(req.cmd))
    return result
  }

  await h.controller.setMerging(true)

  expect(h.launcher.calls).toBe(1)
  expect(h.status()).toBe('on')
  expect(seen).toEqual([
    'hello',
    'subscribe',
    'status',
    'set_ipv6',
    'set_autopause',
    'exclude',
    'set_weight',
    'on'
  ])
  expect(h.launcher.fake.view).toMatchObject({
    state: 'on',
    autopause: 'disabled',
    excluded: ['en7'],
    weights: { en0: 3 },
    subscriptionMs: 1000
  })
  expect(h.stored().enabled).toBe(true)
  const statuses = h.pushes.map((push) => push.status)
  expect(statuses.filter((status, index) => status !== statuses[index - 1])).toEqual([
    'off',
    'starting',
    'on'
  ])

  const state = h.controller.state()
  expect(state.helper).toMatchObject({
    version: HELPER_VERSION,
    pid: 5120,
    os: 'darwin',
    arch: 'arm64'
  })
  expect(state.adapters.map((adapter) => adapter.name)).toEqual(['en0', 'en7'])
  expect(state.ipv6?.mode).toBe('off')
  expect(state.autopause).toEqual({ enabled: false, status: 'disabled' })
  expect(state.tun).toEqual({ name: 'utun5', open: true })

  netd.clock.advance(1000)
  netd.clock.advance(1000)
  await expect.poll(() => h.controller.state().history.down.en0?.length).toBe(3)
  const latest = h.controller.state()
  expect(latest.history.up.en7).toHaveLength(3)
  expect(latest.totals?.adapters_present).toBe(2)
})

test('with merging enabled, start launches the helper and turns merging on', async ({ make }) => {
  const h = make({ settings: { enabled: true } })
  await h.controller.start()
  expect(h.launcher.calls).toBe(1)
  expect(h.status()).toBe('on')
  expect(h.launcher.fake.view.state).toBe('on')
})

test('turning merging off sends off and keeps the helper for its stats', async ({ make }) => {
  const h = make()
  await h.controller.start()
  await h.controller.setMerging(true)
  await h.controller.setMerging(false)
  expect(h.status()).toBe('off')
  expect(h.launcher.fake.view).toMatchObject({ state: 'off', autopause: 'manual_off' })
  expect(h.launcher.processes[0].exitCode).toBeNull()
  expect(h.stored().enabled).toBe(false)
  await h.controller.setMerging(true)
  expect(h.launcher.calls).toBe(1)
  expect(h.status()).toBe('on')
})

test.describe('launch outcomes', () => {
  // The last column: whether the switch stays on. It goes off only when the user has to act first.
  const cases: Array<[LaunchOutcome, string, string, boolean]> = [
    ['usage', 'unavailable', 'usage: lychee-netd serve --control <path>', true],
    ['refused', 'not_installed', 'permission_denied: lychee-netd needs root', true],
    ['another_tool', 'another_tool', 'another connection-merging tool is running', false],
    ['transport_failed', 'unavailable', 'cannot create control transport', true],
    ['needs_admin', 'needs_admin', ADMIN_ACCOUNT_MESSAGE, false],
    ['peer_rejected', 'unavailable', 'did not answer', true],
    ['squatted', 'unavailable', 'belongs to another process (pid 7777)', true]
  ]
  for (const [outcome, status, message, enabled] of cases) {
    test(`${outcome} is reported as ${status}`, async ({ make }) => {
      const h = make()
      h.launcher.outcomes = [outcome]
      await h.controller.start()
      await h.controller.setMerging(true)
      expect(h.status()).toBe(status)
      expect(h.controller.state().message).toContain(message)
      expect(h.stored().enabled).toBe(enabled)
      expect(h.controller.state().settings.enabled).toBe(enabled)
    })
  }

  test('a helper that is not installed keeps the switch on after a start at launch', async ({
    make
  }) => {
    const h = make({ settings: { enabled: true } })
    h.launcher.outcomes = ['refused']
    await h.controller.start()
    expect(h.status()).toBe('not_installed')
    expect(h.stored().enabled).toBe(true)
  })

  for (const [how, launch] of [
    ['before the launch returns', 'failed'],
    ['after the launch returned', 'later']
  ] as const) {
    test(`a prompt declined ${how} turns the switch off, and the next start does not ask again`, async ({
      make,
      netd
    }) => {
      const h = make()
      if (launch === 'failed') {
        h.launcher.outcomes = [
          { kind: 'failed', status: 'needs_permission', message: PERMISSION_MESSAGE }
        ]
      } else {
        // osascript, pkexec and UAC can still be prompting when the launch returns.
        h.launcher.launch = async () => {
          h.launcher.calls++
          const prompt = manualProcess(null)
          setTimeout(() => prompt.end(-128), 50)
          return { kind: 'launched', path: netd.path, process: prompt.process }
        }
      }
      await h.controller.start()
      await h.controller.setMerging(true)
      expect(h.status()).toBe('needs_permission')
      expect(h.controller.state().message).toBe(PERMISSION_MESSAGE)
      expect(h.stored().enabled).toBe(false)
      expect(h.controller.state().settings.enabled).toBe(false)
      await h.controller.start()
      expect(h.launcher.calls).toBe(1)
    })
  }

  test('a pipe the user cannot open on Windows means the helper belongs to another administrator', async ({
    make
  }) => {
    const h = make({
      platform: 'win32',
      connect: () => {
        const socket = new Socket()
        process.nextTick(() =>
          socket.emit('error', Object.assign(new Error('EACCES'), { code: 'EACCES' }))
        )
        return socket
      }
    })
    await h.controller.start()
    await h.controller.setMerging(true)
    expect(h.status()).toBe('needs_admin')
    expect(h.controller.state().message).toBe(ADMIN_ACCOUNT_MESSAGE)
  })

  test('a launched helper that exits before it listens is mapped by its exit code', async ({
    make
  }) => {
    const h = make()
    await h.controller.start()
    const original = h.launcher.launch.bind(h.launcher)
    h.launcher.launch = async () => {
      const result = await original()
      h.launcher.fake.crash(4)
      return result
    }
    await h.controller.setMerging(true)
    expect(h.status()).toBe('another_tool')
    expect(h.launcher.calls).toBe(1)
  })

  test('a helper of another version is out of date and is told to quit', async ({ make }) => {
    const h = make()
    h.launcher.options = { helperVersion: 'netd-a1b2c3d4e5f6' }
    await h.controller.start()
    await h.controller.setMerging(true)
    expect(h.status()).toBe('out_of_date')
    expect(h.controller.state().message).toBe(
      `the network helper is version netd-a1b2c3d4e5f6; this Lychee needs ${HELPER_VERSION}`
    )
    expect((await h.launcher.processes[0].exited).code).toBe(0)
  })

  // A helper stamped with Lychee's own version, as helpers were before they got versions of their
  // own, is not the helper this Lychee was built with.
  test("a helper that reports Lychee's own version is out of date", async ({ make }) => {
    const h = make()
    h.launcher.options = { helperVersion: VERSION }
    await h.controller.start()
    await h.controller.setMerging(true)
    expect(h.status()).toBe('out_of_date')
    expect(h.controller.state().message).toBe(
      `the network helper is version ${VERSION}; this Lychee needs ${HELPER_VERSION}`
    )
  })

  test("hello sends Lychee's own version as client_version, not the helper's", async ({ make }) => {
    const sent: string[] = []
    const h = make({
      connect: (path) => {
        const socket = createConnection(path)
        const write = socket.write.bind(socket) as (chunk: unknown, ...rest: unknown[]) => boolean
        socket.write = ((chunk: unknown, ...rest: unknown[]) => {
          sent.push(Buffer.from(chunk as Uint8Array).toString('utf8'))
          return write(chunk, ...rest)
        }) as Socket['write']
        return socket
      }
    })
    await h.controller.start()
    await h.controller.setMerging(true)
    expect(h.status()).toBe('on')
    // The client writes one JSON frame per line (spec 4.1).
    const frames = sent
      .join('')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { cmd: string; args?: object })
    expect(frames.find((frame) => frame.cmd === 'hello')?.args).toMatchObject({
      client: 'lychee',
      client_version: VERSION
    })
  })

  test('a helper already taken by another client is unavailable', async ({ make, netd }) => {
    const h = make()
    await h.controller.start()
    const other = make()
    await other.controller.start()
    await other.controller.setMerging(true)
    expect(other.status()).toBe('on')
    h.launcher.launch = async () => ({
      kind: 'launched',
      path: netd.path,
      process: wrap(other.launcher.processes[0])
    })
    await h.controller.setMerging(true)
    expect(h.status()).toBe('unavailable')
    expect(h.controller.state().message).toBe(BUSY_MESSAGE)
  })
})

// pkexec, and UAC in a development build on Windows, return from the launch while their prompt
// is still up, and the helper makes its control path only once someone answers it.
test.describe('a launch whose administrator prompt is still up', () => {
  // A connect timeout this short shows that the wait for the prompt goes on past it.
  const timing = { connectTimeoutMs: 300, promptTimeoutMs: 60000 }

  type Prompt = ReturnType<typeof promptProcess>

  // Each launch returns a new prompt for `path`, as NativeLauncher does for pkexec.
  function promptedLaunches(h: Harness, path: string, prompting = true, stderr = ''): Prompt[] {
    const prompts: Prompt[] = []
    h.launcher.launch = async () => {
      h.launcher.calls++
      const prompt = promptProcess(stderr)
      prompts.push(prompt)
      const launched: LaunchedHelper = { kind: 'launched', path, process: prompt.process }
      if (prompting) launched.prompting = true
      return launched
    }
    return prompts
  }

  test('is waited for past the connect timeout, and its helper is turned on once it is answered', async ({
    make,
    netd
  }) => {
    const h = make({ timing })
    const prompts = promptedLaunches(h, netd.path)
    await h.controller.start()
    const turningOn = h.controller.setMerging(true)
    await sleep(1000)
    expect(h.status()).toBe('starting')
    // The password is typed: the helper starts and makes its control path.
    await netd.start({ helperVersion: HELPER_VERSION })
    await turningOn
    expect(h.controller.state()).toMatchObject({
      status: 'on',
      helperState: 'on',
      settings: { enabled: true }
    })
    expect(new Set(h.pushes.map((push) => push.status))).toEqual(new Set(['off', 'starting', 'on']))
    expect(h.launcher.calls).toBe(1)
    expect(prompts[0].kills()).toBe(0)
  })

  test('nobody answering it in time stops the launch and turns the switch off', async ({
    make,
    netd
  }) => {
    const h = make({ timing: { ...timing, promptTimeoutMs: 1000 } })
    const prompts = promptedLaunches(h, netd.path)
    await h.controller.start()
    const started = Date.now()
    await h.controller.setMerging(true)
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000)
    expect(h.controller.state()).toMatchObject({
      status: 'needs_permission',
      message: PROMPT_TIMEOUT_MESSAGE,
      settings: { enabled: false }
    })
    expect(h.stored().enabled).toBe(false)
    expect(prompts[0].kills()).toBe(1)
    expect(new Set(h.pushes.map((push) => push.status))).toEqual(
      new Set(['off', 'starting', 'needs_permission'])
    )
    // As after a declined prompt, the next start of Lychee does not ask again.
    await h.controller.start()
    expect(h.launcher.calls).toBe(1)
  })

  test('switching off while it is up stops the launch at once', async ({ make, netd }) => {
    const h = make({ timing })
    const prompts = promptedLaunches(h, netd.path)
    await h.controller.start()
    const turningOn = h.controller.setMerging(true)
    await sleep(600)
    const off = Date.now()
    await h.controller.setMerging(false)
    await turningOn
    expect(Date.now() - off).toBeLessThan(1000)
    expect(prompts[0].kills()).toBe(1)
    expect(h.controller.state()).toMatchObject({
      status: 'off',
      message: null,
      settings: { enabled: false }
    })
    // Switching on again asks again, and that prompt's helper is the one turned on.
    const again = h.controller.setMerging(true)
    await expect.poll(() => h.launcher.calls).toBe(2)
    await netd.start({ helperVersion: HELPER_VERSION })
    await again
    expect(h.status()).toBe('on')
    expect(prompts[1].kills()).toBe(0)
  })

  test('quitting while it is up stops the launch', async ({ make, netd }) => {
    const h = make({ timing })
    const prompts = promptedLaunches(h, netd.path)
    await h.controller.start()
    const turningOn = h.controller.setMerging(true)
    await sleep(600)
    const quit = Date.now()
    await h.controller.shutdown()
    await turningOn
    expect(Date.now() - quit).toBeLessThan(1000)
    await expect.poll(() => prompts[0].process.exit).toEqual({ code: null, signal: 'SIGTERM' })
    expect(prompts[0].kills()).toBe(1)
  })

  test('a launch that does not prompt gets only the connect timeout', async ({ make, netd }) => {
    const h = make({ timing })
    const prompts = promptedLaunches(h, netd.path, false)
    await h.controller.start()
    const started = Date.now()
    await h.controller.setMerging(true)
    expect(Date.now() - started).toBeLessThan(3000)
    expect(h.status()).toBe('unavailable')
    expect(h.controller.state().message).toMatch(/^could not connect to the network helper: /)
    expect(prompts[0].kills()).toBe(0)
  })

  test('a socket a crashed helper left at the control path does not end the wait', async ({
    make,
    netd
  }) => {
    test.skip(process.platform === 'win32', 'needs a Unix socket nobody listens on')
    await staleSocket(netd.path)
    const h = make({ timing })
    promptedLaunches(h, netd.path)
    await h.controller.start()
    const turningOn = h.controller.setMerging(true)
    await sleep(1000)
    expect(h.status()).toBe('starting')
    // The helper replaces the stale socket once the prompt is answered.
    rmSync(netd.path)
    await netd.start({ helperVersion: HELPER_VERSION })
    await turningOn
    expect(h.status()).toBe('on')
  })

  test('another user’s socket at the control path does not end the wait, and the exit 4 says whose it is', async ({
    make,
    netd
  }) => {
    test.skip(
      process.platform === 'win32' || process.getuid?.() === 0,
      'needs a Unix socket this user may not connect to'
    )
    const locked = await lockedSocket(`${netd.path}.locked`)
    try {
      const h = make({ timing, uid: process.getuid!() + 1 })
      h.launcher.existing = async () => [{ path: locked.path }]
      const prompts = promptedLaunches(
        h,
        locked.path,
        true,
        'error: lychee-netd is already running\n'
      )
      await h.controller.start()
      const turningOn = h.controller.setMerging(true)
      await sleep(1000)
      expect(h.status()).toBe('starting')
      // The password is typed, and the new helper finds the lock taken.
      prompts[0].end(4)
      await turningOn
      expect(h.controller.state()).toMatchObject({
        status: 'another_tool',
        message: OTHER_USER_MESSAGE,
        settings: { enabled: false }
      })
      expect(locked.accepted()).toBe(0)
      expect(h.launcher.calls).toBe(1)
    } finally {
      await locked.close()
    }
  })

  test('a socket of this user’s at the control path that refuses it gets only the connect timeout', async ({
    make,
    netd
  }) => {
    test.skip(
      process.platform === 'win32' || process.getuid?.() === 0,
      'needs a Unix socket this user may not connect to'
    )
    // The socket is this user's, so it is not one the new helper is kept from: something already
    // answers there, and no prompt is still waiting to start it.
    const locked = await lockedSocket(`${netd.path}.locked`)
    try {
      const h = make({ timing: { ...timing, promptTimeoutMs: 5000 } })
      const prompts = promptedLaunches(h, locked.path)
      await h.controller.start()
      const started = Date.now()
      await h.controller.setMerging(true)
      expect(Date.now() - started).toBeLessThan(3000)
      expect(h.status()).toBe('unavailable')
      expect(h.controller.state().message).toMatch(/^could not connect to the network helper: /)
      expect(prompts[0].kills()).toBe(0)
    } finally {
      await locked.close()
    }
  })
})

test.describe('helper errors', () => {
  test('a failed on is shown as an error until merging is turned off', async ({ make }) => {
    const h = make()
    await h.controller.start()
    const original = h.launcher.launch.bind(h.launcher)
    h.launcher.launch = async () => {
      const result = await original()
      h.launcher.fake.setOnFailure('route 0.0.0.0/1: file exists')
      return result
    }
    await h.controller.setMerging(true)
    expect(h.status()).toBe('error')
    expect(h.controller.state().message).toBe('route 0.0.0.0/1: file exists')
    await h.controller.setMerging(false)
    expect(h.status()).toBe('off')
    expect(h.controller.state().message).toBeNull()
  })

  test('no capture driver is unsupported, with the driver message', async ({ make }) => {
    const h = make()
    h.launcher.options = { capture: { available: false, error: 'no /dev/net/tun' } }
    await h.controller.start()
    await h.controller.setMerging(true)
    expect(h.status()).toBe('unsupported')
    expect(h.controller.state().message).toBe('no /dev/net/tun')
    expect(h.controller.state().capture).toEqual({ available: false, error: 'no /dev/net/tun' })
    // Nothing the next start could change: the switch goes off.
    expect(h.stored().enabled).toBe(false)
  })

  test('no usable adapter is an error with a plain message', async ({ make }) => {
    const h = make()
    h.launcher.options = { adapters: [] }
    await h.controller.start()
    await h.controller.setMerging(true)
    expect(h.status()).toBe('error')
    expect(h.controller.state().message).toBe(NO_ADAPTERS_MESSAGE)
  })
})

test.describe('options', () => {
  test('options, networks and weights reach the helper and are saved', async ({ make }) => {
    const h = make()
    await h.controller.start()
    await h.controller.setMerging(true)
    const fake = h.launcher.fake

    await h.controller.setOptions({ ipv6: 'on', autoPause: false })
    expect(fake.view.autopause).toBe('disabled')
    expect(h.controller.state().ipv6?.mode).toBe('on')
    expect(h.stored()).toMatchObject({ ipv6: 'on', autoPause: false })

    await h.controller.setNetwork('en7', false)
    expect(fake.view.excluded).toEqual(['en7'])
    expect(h.stored().excluded).toEqual(['en7'])
    await h.controller.setNetwork('en7', true)
    expect(fake.view.excluded).toEqual([])
    expect(h.stored().excluded).toEqual([])

    await h.controller.setWeight('en0', 2.5)
    expect(fake.view.weights).toEqual({ en0: 2.5 })
    expect(h.stored().weights).toEqual({ en0: 2.5 })
    await h.controller.setWeight('en0', 'auto')
    expect(fake.view.weights).toEqual({})
    expect(h.stored().weights).toEqual({})

    await h.controller.setNetwork('en9', false)
    expect(h.stored().excluded).toEqual(['en9'])
    expect(fake.view.excluded).toEqual([])

    await expect(h.controller.setWeight('en0', 1000)).rejects.toThrow('Weight out of range')
    await expect(h.controller.setNetwork('bad\nname', false)).rejects.toThrow('Unknown network')
  })

  test('a saved exclusion is re-sent when its adapter appears', async ({ make, netd }) => {
    const h = make({ settings: { excluded: ['en9'] } })
    await h.controller.start()
    await h.controller.setMerging(true)
    const fake = h.launcher.fake
    expect(fake.view.excluded).toEqual([])
    fake.addAdapter({
      name: 'en9',
      index: 20,
      ip: '10.0.0.2',
      ip6: null,
      state: 'up',
      state6: 'none'
    })
    netd.clock.advance(1000)
    await expect.poll(() => fake.view.excluded).toEqual(['en9'])
    await expect
      .poll(() => h.controller.state().adapters.map((a) => a.name))
      .toEqual(['en0', 'en7', 'en9'])
  })

  test('options are saved even while no helper runs', async ({ make }) => {
    const h = make()
    await h.controller.start()
    await h.controller.setOptions({ ipv6: 'off' })
    await h.controller.setNetwork('en7', false)
    await h.controller.setWeight('en0', 4)
    expect(h.launcher.calls).toBe(0)
    expect(h.stored()).toMatchObject({ ipv6: 'off', excluded: ['en7'], weights: { en0: 4 } })
    expect(h.controller.state().settings).toMatchObject({ ipv6: 'off', excluded: ['en7'] })
  })

  test('repair asks for the switch off first, then runs cleanup', async ({ make }) => {
    const h = make()
    await h.controller.start()
    await h.controller.setMerging(true)
    const seen = requests(h)
    await expect(h.controller.repair()).rejects.toThrow(REPAIR_SWITCHED_ON_MESSAGE)
    expect(seen).toEqual([])
    await h.controller.setMerging(false)
    await expect(h.controller.repair()).resolves.toBeUndefined()
    expect(seen).toEqual(['off', 'cleanup'])
  })

  test('after a crash with the switch on, repair starts no helper until the switch is off', async ({
    make
  }) => {
    const h = make()
    await h.controller.start()
    await h.controller.setMerging(true)
    h.launcher.fake.crash()
    await expect.poll(() => h.status()).toBe('stopped')
    // A helper started for the repair would stay off while the switch reads on.
    await expect(h.controller.repair()).rejects.toThrow(REPAIR_SWITCHED_ON_MESSAGE)
    expect(h.launcher.calls).toBe(1)
    expect(h.controller.state()).toMatchObject({
      status: 'stopped',
      helper: null,
      settings: { enabled: true }
    })

    await h.controller.setMerging(false)
    await h.controller.repair()
    expect(h.launcher.calls).toBe(2)
    expect(h.launcher.fake.view.state).toBe('off')
    expect(h.controller.state()).toMatchObject({ status: 'off', settings: { enabled: false } })
  })

  test('turning Pause by itself off while paused combines again', async ({ make }) => {
    const h = make()
    await h.controller.start()
    await h.controller.setMerging(true)
    const fake = h.launcher.fake
    expect(fake.view.autopause).toBe('armed')
    expect(fake.autoPause()).toBe(true)
    await expect.poll(() => h.status()).toBe('paused_auto')
    const seen = requests(h)
    const from = h.pushes.length

    await h.controller.setOptions({ autoPause: false })
    expect(seen).toEqual(['set_autopause', 'on'])
    expect(fake.view).toMatchObject({ state: 'on', autopause: 'disabled' })
    expect(h.controller.state()).toMatchObject({
      status: 'on',
      helperState: 'on',
      settings: { enabled: true, autoPause: false }
    })
    // Starting, never off, between the pause and merging again.
    const statuses = h.pushes.slice(from).map((push) => push.status)
    expect(statuses.filter((status, index) => status !== statuses[index - 1])).toEqual([
      'paused_auto',
      'starting',
      'on'
    ])

    // Only a helper that paused itself is turned on.
    await h.controller.setOptions({ autoPause: true })
    await h.controller.setOptions({ autoPause: false })
    expect(seen).toEqual(['set_autopause', 'on', 'set_autopause', 'set_autopause'])
    expect(fake.view.state).toBe('on')
  })

  test('Pause by itself turned off just as the helper pauses itself combines again', async ({
    make,
    netd
  }) => {
    const h = make()
    await h.controller.start()
    await h.controller.setMerging(true)
    const fake = h.launcher.fake
    const seen = requests(h)
    // The helper is busy answering a status request, so set_autopause waits behind it, as it
    // would behind the helper's own pause.
    const status = fake.holdNext('status')
    fake.setSkipped([])
    netd.clock.advance(1000)
    await fake.nextRequest('status')
    const from = h.pushes.length
    const setting = h.controller.setOptions({ autoPause: false })
    // Once the pending promise callbacks have run, Lychee has read the helper as on and sent
    // set_autopause.
    await new Promise((resolve) => setImmediate(resolve))
    expect(h.controller.state().helperState).toBe('on')
    // The helper pauses itself before it gets to set_autopause, which then leaves it off
    // rather than paused.
    expect(fake.autoPause()).toBe(true)
    status.release()
    await setting
    expect(seen).toEqual(['status', 'set_autopause', 'on'])
    expect(fake.view).toMatchObject({ state: 'on', autopause: 'disabled' })
    expect(h.status()).toBe('on')
    expect(h.pushes.slice(from).map((push) => push.status)).not.toContain('off')
  })

  test('Pause by itself turned off and back on while paused stays paused', async ({ make }) => {
    const h = make()
    await h.controller.start()
    await h.controller.setMerging(true)
    const fake = h.launcher.fake
    expect(fake.autoPause()).toBe(true)
    await expect.poll(() => h.status()).toBe('paused_auto')
    const seen = requests(h)
    // The second change is saved before the first is answered, and its set_autopause goes out
    // only after set_ipv6 is answered, so the helper reads off when the first one is answered.
    await Promise.all([
      h.controller.setOptions({ autoPause: false }),
      h.controller.setOptions({ ipv6: 'off', autoPause: true })
    ])
    expect(seen).toEqual(['set_autopause', 'set_ipv6', 'set_autopause'])
    expect(fake.view).toMatchObject({ state: 'paused_auto', autopause: 'waiting' })
    expect(h.controller.state()).toMatchObject({
      status: 'paused_auto',
      settings: { enabled: true, autoPause: true, ipv6: 'off' }
    })
  })
})

test.describe('reconnect', () => {
  test('a dropped session is reconnected within the grace period with its state intact', async ({
    make
  }) => {
    const h = make()
    await h.controller.start()
    await h.controller.setMerging(true)
    const fake = h.launcher.fake
    const instance = h.controller.state().helper?.instance
    const seen = requests(h)
    fake.disconnect()
    await expect.poll(() => fake.view.session).toBe(2)
    // The state event after hello can already read 'on'; the session is set up after status.
    await expect
      .poll(() => h.logs.filter((line) => line.startsWith('session ready')).length)
      .toBe(2)
    expect(h.status()).toBe('on')
    expect(seen).toEqual(['hello', 'subscribe', 'status'])
    expect(h.controller.state().helper?.instance).toBe(instance)
    const statuses = h.pushes.map((push) => push.status)
    const changes = statuses.filter((status, index) => status !== statuses[index - 1])
    expect(changes.slice(-2)).toEqual(['reconnecting', 'on'])
  })

  test('a state event that stays on still pushes when autopause or capture changes', async ({
    make
  }) => {
    const h = make()
    await h.controller.start()
    h.launcher.options = {
      adapters: [
        {
          name: 'en0',
          index: 4,
          ip: '192.168.1.23',
          ip6: null,
          description: 'Wi-Fi',
          state: 'up',
          state6: 'none'
        }
      ]
    }
    await h.controller.setMerging(true)
    const fake = h.launcher.fake
    expect(h.status()).toBe('on')
    expect(h.controller.state().autopause?.status).toBe('held')

    const beforeAutopause = h.pushes.length
    fake.addAdapter({
      name: 'en7',
      index: 12,
      ip: '192.168.2.5',
      ip6: null,
      description: 'USB 10/100/1000 LAN',
      state: 'up',
      state6: 'none'
    })
    await expect
      .poll(() =>
        h.pushes.slice(beforeAutopause).some((push) => push.autopause?.status === 'armed')
      )
      .toBe(true)
    expect(h.controller.state().helperState).toBe('on')

    const beforeCapture = h.pushes.length
    fake.setCapture(false, 'wintun.dll not found')
    await expect
      .poll(() =>
        h.pushes
          .slice(beforeCapture)
          .some((push) => push.capture?.available === false && push.helperState === 'on')
      )
      .toBe(true)
    expect(h.pushes.at(-1)?.capture).toEqual({ available: false, error: 'wintun.dll not found' })
  })

  test('a crashed helper is reported as stopped, the history is kept and the next enable relaunches', async ({
    make,
    netd
  }) => {
    const h = make()
    await h.controller.start()
    await h.controller.setMerging(true)
    netd.clock.advance(1000)
    await expect.poll(() => h.controller.state().history.down.en0?.length).toBe(2)
    h.launcher.fake.crash()
    await expect.poll(() => h.status()).toBe('stopped')
    expect(h.controller.state().message).toBe(STOPPED_MESSAGE)
    expect(h.controller.state().history.down.en0).toHaveLength(2)
    expect(h.controller.state().helper).toBeNull()
    expect(h.stored().enabled).toBe(true)
    // The rows stay for the kept history, with nothing live left in them.
    const idle = h.controller.state()
    expect(idle.adapters.map((adapter) => [adapter.name, adapter.present])).toEqual([
      ['en0', true],
      ['en7', true]
    ])
    for (const adapter of idle.adapters) {
      expect(adapter).toMatchObject({
        state: 'none',
        state6: 'none',
        link_in_bps: 0,
        link_out_bps: 0,
        relayed_in_bps: 0,
        relayed_out_bps: 0,
        active_flows: 0,
        weight: 1
      })
    }
    expect(idle.totals).toMatchObject({
      link_in_bps: 0,
      link_out_bps: 0,
      relayed_in_bps: 0,
      relayed_out_bps: 0,
      active_flows: 0,
      adapters_present: 2
    })
    expect(idle.helperState).toBe('off')
    expect(idle.tun).toEqual({ name: null, open: false })

    await h.controller.setMerging(true)
    expect(h.launcher.calls).toBe(2)
    expect(h.status()).toBe('on')
    expect(h.launcher.fake.view.state).toBe('on')
  })

  test('a helper that stays unreachable past the grace period is reported as stopped', async ({
    make
  }) => {
    const h = make()
    await h.controller.start()
    await h.controller.setMerging(true)
    const fake = h.launcher.fake
    fake.setRejectPeers(true)
    fake.disconnect()
    await expect.poll(() => h.status()).toBe('reconnecting')
    await expect.poll(() => h.status(), { timeout: 5000 }).toBe('stopped')
    expect(fake.connections).toBeGreaterThan(3)
  })

  test('exit 4 while merging is stopped with the helper stderr mapped in', async ({
    make,
    netd
  }) => {
    const h = make()
    await h.controller.start()
    await h.controller.setMerging(true)
    netd.clock.advance(1000)
    await expect.poll(() => h.controller.state().history.down.en0?.length).toBe(2)
    const kept = h.controller.state().history.down.en0
    h.launcher.fake.crash(4)
    await expect.poll(() => h.status()).toBe('stopped')
    expect(h.controller.state().message).toBe(`${STOPPED_MESSAGE}: crash`)
    expect(h.controller.state().history.down.en0).toEqual(kept)
    expect(h.logs.some((line) => line.startsWith('watchdog:') && line.includes('exit 4'))).toBe(
      true
    )
  })

  test('exit 6 while merging is stopped with the administrator-account message', async ({
    make,
    netd
  }) => {
    const h = make()
    await h.controller.start()
    await h.controller.setMerging(true)
    netd.clock.advance(1000)
    await expect.poll(() => h.controller.state().history.down.en0?.length).toBe(2)
    h.launcher.fake.crash(6)
    await expect.poll(() => h.status()).toBe('stopped')
    expect(h.controller.state().message).toBe(`${STOPPED_MESSAGE}: ${ADMIN_ACCOUNT_MESSAGE}`)
    expect(h.controller.state().history.down.en0).toHaveLength(2)
  })

  test('a new helper after a crash gets the settings applied again', async ({ make }) => {
    const h = make({ settings: { ipv6: 'off', excluded: ['en7'] } })
    await h.controller.start()
    await h.controller.setMerging(true)
    h.launcher.fake.crash()
    await expect.poll(() => h.status()).toBe('stopped')
    await h.controller.setMerging(true)
    expect(h.launcher.fake.view).toMatchObject({ state: 'on', excluded: ['en7'] })
    expect(h.controller.state().ipv6?.mode).toBe('off')
  })

  test('options changed while reconnecting reach the same helper once it is back', async ({
    make,
    netd
  }) => {
    const h = make({ timing: { graceMs: 5000 } })
    await h.controller.start()
    await h.controller.setMerging(true)
    const fake = h.launcher.fake
    expect(fake.view.autopause).toBe('armed')
    fake.setRejectPeers(true)
    fake.disconnect()
    await expect.poll(() => h.status()).toBe('reconnecting')
    await h.controller.setOptions({ ipv6: 'off', autoPause: false })
    const seen = requests(h)
    fake.setRejectPeers(false)
    await expect
      .poll(() => h.logs.filter((line) => line.startsWith('session ready')).length)
      .toBe(2)
    expect(fake.view.session).toBe(2)
    // The same instance: nothing is applied at hello, the next stats show what differs.
    expect(seen).toEqual(['hello', 'subscribe', 'status'])
    netd.clock.advance(1000)
    await expect.poll(() => fake.view.autopause).toBe('disabled')
    expect(seen).toEqual(['hello', 'subscribe', 'status', 'set_ipv6', 'set_autopause'])
    netd.clock.advance(1000)
    // One stats event before the drop, then the one after subscribe and two ticks.
    await expect.poll(() => h.controller.state().history.down.en0?.length).toBe(4)
    expect(h.controller.state().ipv6?.mode).toBe('off')
    expect(h.controller.state().autopause).toEqual({ enabled: false, status: 'disabled' })
    // Once the helper agrees, nothing is sent again; a request answered in order shows that.
    await h.controller.setWeight('en0', 2)
    expect(seen).toEqual([
      'hello',
      'subscribe',
      'status',
      'set_ipv6',
      'set_autopause',
      'set_weight'
    ])
  })

  test('Pause by itself turned off while reconnecting to a paused helper combines once it is back', async ({
    make,
    netd
  }) => {
    const h = make({ timing: { graceMs: 5000 } })
    await h.controller.start()
    await h.controller.setMerging(true)
    const fake = h.launcher.fake
    const instance = h.controller.state().helper?.instance
    expect(fake.autoPause()).toBe(true)
    await expect.poll(() => h.status()).toBe('paused_auto')
    fake.setRejectPeers(true)
    fake.disconnect()
    await expect.poll(() => h.status()).toBe('reconnecting')
    await h.controller.setOptions({ autoPause: false })
    const seen = requests(h)
    fake.setRejectPeers(false)
    await expect
      .poll(() => h.logs.filter((line) => line.startsWith('session ready')).length)
      .toBe(2)
    expect(fake.view).toMatchObject({ session: 2, state: 'paused_auto' })
    // The same instance: the next stats show what differs, and the helper paused itself.
    netd.clock.advance(1000)
    await expect.poll(() => fake.view.state).toBe('on')
    expect(seen).toEqual(['hello', 'subscribe', 'status', 'set_autopause', 'on'])
    await expect.poll(() => h.status()).toBe('on')
    expect(fake.view.autopause).toBe('disabled')
    expect(h.controller.state().helper?.instance).toBe(instance)
    expect(h.launcher.calls).toBe(1)
  })

  test('switching off while reconnecting turns the same helper off once it is back', async ({
    make
  }) => {
    const h = make({ timing: { graceMs: 5000 } })
    await h.controller.start()
    await h.controller.setMerging(true)
    const fake = h.launcher.fake
    fake.setRejectPeers(true)
    fake.disconnect()
    await expect.poll(() => h.status()).toBe('reconnecting')
    await h.controller.setMerging(false)
    expect(h.stored().enabled).toBe(false)
    // Nothing live is shown for a switch that reads off, whatever the helper does meanwhile.
    for (const state of [h.controller.state(), h.pushes.at(-1)]) {
      expect(state).toMatchObject({ helperState: 'off', tun: { name: null, open: false } })
      expect(state?.totals?.link_in_bps).toBe(0)
      expect(state?.adapters.map((adapter) => [adapter.link_in_bps, adapter.state])).toEqual([
        [0, 'none'],
        [0, 'none']
      ])
    }
    fake.setRejectPeers(false)
    await expect.poll(() => fake.view.session).toBe(2)
    await expect.poll(() => fake.view.state).toBe('off')
    await expect.poll(() => h.status()).toBe('off')
    expect(fake.view.autopause).toBe('manual_off')

    await h.controller.setMerging(true)
    expect(h.status()).toBe('on')
    expect(h.launcher.calls).toBe(1)
  })

  test('a helper another client takes while reconnecting is unavailable, with nothing live left', async ({
    make,
    netd
  }) => {
    const link = severable()
    const h = make({ connect: link.connect, timing: { graceMs: 5000 } })
    await h.controller.start()
    await h.controller.setMerging(true)
    expect(h.controller.state().adapters[0].link_in_bps).toBeGreaterThan(0)
    link.sever()
    await expect.poll(() => h.status()).toBe('reconnecting')
    const holder = await netd.connect()
    await netd.hello(holder)
    link.restore()
    await expect.poll(() => h.status()).toBe('unavailable')
    expect(h.controller.state().message).toBe(BUSY_MESSAGE)
    for (const state of [h.controller.state(), h.pushes.at(-1)]) {
      expect(state).toMatchObject({
        helper: null,
        helperState: 'off',
        tun: { name: null, open: false },
        totals: { link_in_bps: 0, active_flows: 0 }
      })
      expect(state?.adapters.map((adapter) => [adapter.link_in_bps, adapter.state])).toEqual([
        [0, 'none'],
        [0, 'none']
      ])
    }
    expect(h.stored().enabled).toBe(true)
  })

  test('a launched wrapper that exits 4 while attached hands over to the helper it reached', async ({
    make,
    netd
  }) => {
    const running = await netd.start({ helperVersion: HELPER_VERSION, pid: process.pid })
    const wrapper = manualProcess(4242)
    const h = make()
    h.launcher.launch = async () => {
      h.launcher.calls++
      return { kind: 'launched', path: netd.path, process: wrapper.process }
    }
    await h.controller.start()
    await h.controller.setMerging(true)
    expect(h.status()).toBe('on')
    // The new helper lost the lock to the one Lychee already talks to.
    wrapper.end(4)
    await expect
      .poll(() => h.logs)
      .toContain(`following the running network helper (pid ${process.pid}) instead`)
    running.disconnect()
    await expect.poll(() => running.view.session).toBe(2)
    await expect.poll(() => h.status()).toBe('on')
    expect(h.pushes.map((push) => push.status)).not.toContain('stopped')
    expect(h.launcher.calls).toBe(1)
  })

  for (const code of [ERROR_PIPE_BUSY, ERROR_FILE_NOT_FOUND]) {
    test(`a pipe check failing with Windows error ${code} is tried again`, async ({ make }) => {
      const h = make({ platform: 'win32' })
      let checks = 0
      let failures = 2
      const original = h.launcher.launch.bind(h.launcher)
      h.launcher.launch = async () => {
        const result = await original()
        if (result.kind === 'launched') {
          result.verify = async () => {
            checks++
            if (failures > 0) {
              failures--
              throw new WindowsError(code, 'cannot open \\\\.\\pipe\\lychee-netd-S-1-5-21-1')
            }
          }
        }
        return result
      }
      await h.controller.start()
      await h.controller.setMerging(true)
      expect(h.status()).toBe('on')
      expect(checks).toBe(3)
      expect(h.launcher.fake.connections).toBe(3)

      failures = 1
      h.launcher.fake.disconnect()
      await expect.poll(() => h.launcher.fake.view.session).toBe(2)
      await expect.poll(() => h.status()).toBe('on')
      expect(checks).toBe(5)
    })
  }
})

test.describe('reattaching', () => {
  test('a restarted controller reattaches to the helper the last session left running', async ({
    make
  }) => {
    const link = severable()
    const first = make({ connect: link.connect, timing: { graceMs: 60000 } })
    first.launcher.options = { pid: process.pid }
    await first.controller.start()
    await first.controller.setMerging(true)
    const running = first.launcher.fake
    const instance = first.controller.state().helper?.instance
    // The first Lychee dies: its connection drops without quit and nothing reconnects.
    link.sever()
    await expect.poll(() => running.view.graceRunning).toBe(true)
    const seen: string[] = []
    running.on('request', (req: { cmd: string }) => seen.push(req.cmd))

    const second = make({
      settings: {
        enabled: true,
        ipv6: 'off',
        autoPause: false,
        excluded: ['en7'],
        weights: { en0: 3 }
      }
    })
    second.launcher.existing = async () => [{ path: running.path }]
    await second.controller.start()

    expect(second.launcher.calls).toBe(0)
    expect(second.status()).toBe('on')
    expect(second.controller.state().helper).toMatchObject({ instance, pid: process.pid })
    expect(seen).toEqual([
      'hello',
      'subscribe',
      'status',
      'set_ipv6',
      'set_autopause',
      'exclude',
      'set_weight',
      'on'
    ])
    expect(running.view).toMatchObject({
      state: 'on',
      autopause: 'disabled',
      excluded: ['en7'],
      weights: { en0: 3 },
      session: 2,
      graceRunning: false
    })
    expect(second.logs).toContain(
      `reattached to the running network helper at ${running.path} (pid ${process.pid})`
    )
  })

  test('nothing at the control path means a launch, without a wait', async ({ make, netd }) => {
    const h = make()
    h.launcher.existing = async () => [{ path: `${netd.path}.gone` }]
    await h.controller.start()
    const started = Date.now()
    await h.controller.setMerging(true)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(h.launcher.calls).toBe(1)
    expect(h.status()).toBe('on')
  })

  test('a running helper of another version is told to quit, then a new one is launched', async ({
    make,
    netd
  }) => {
    // A live pid, so only the socket going away can end the wait.
    const old = await netd.start({ helperVersion: 'netd-a1b2c3d4e5f6', pid: process.pid })
    const quit = old.holdNext('quit')
    const order: string[] = []
    void old.exited.then(() => order.push('old exited'))
    const h = make({ timing: { graceMs: 5000 } })
    h.launcher.existing = async () => [{ path: netd.path }]
    const original = h.launcher.launch.bind(h.launcher)
    h.launcher.launch = async () => {
      order.push('launch')
      return original()
    }
    await h.controller.start()
    const turnedOn = h.controller.setMerging(true)
    await old.nextRequest('quit')
    // Past the quit timeout: the old helper still listens, so nothing is launched yet.
    await sleep(500)
    expect(h.launcher.calls).toBe(0)
    quit.release()
    await turnedOn
    expect((await old.exited).code).toBe(0)
    expect(order).toEqual(['old exited', 'launch'])
    expect(h.launcher.calls).toBe(1)
    expect(h.status()).toBe('on')
    expect(h.launcher.fake).not.toBe(old)
    expect(h.launcher.fake.view.state).toBe('on')
  })

  test('a connect-only helper of another version is out of date, with nothing launched', async ({
    make,
    netd
  }) => {
    const old = await netd.start({ helperVersion: 'netd-a1b2c3d4e5f6' })
    const h = make()
    h.launcher.existing = async () => [{ path: netd.path, connectOnly: true }]
    await h.controller.start()
    const started = Date.now()
    await h.controller.setMerging(true)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(h.status()).toBe('out_of_date')
    expect(h.controller.state().message).toBe(
      `the network helper is version netd-a1b2c3d4e5f6; this Lychee needs ${HELPER_VERSION}`
    )
    expect(h.launcher.calls).toBe(0)
    expect((await old.exited).code).toBe(0)
    expect(h.stored().enabled).toBe(true)
  })

  test('a helper whose session another client holds is reported busy at once, with nothing launched', async ({
    make,
    netd
  }) => {
    await netd.start({ helperVersion: HELPER_VERSION })
    const holder = await netd.connect()
    await netd.hello(holder)
    const h = make()
    h.launcher.existing = async () => [{ path: netd.path }]
    await h.controller.start()
    const started = Date.now()
    await h.controller.setMerging(true)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(h.status()).toBe('unavailable')
    expect(h.controller.state().message).toBe(BUSY_MESSAGE)
    expect(h.launcher.calls).toBe(0)
    expect(h.stored().enabled).toBe(true)
  })

  test('a pipe check failing with ERROR_PIPE_BUSY while reattaching is tried again', async ({
    make,
    netd
  }) => {
    const running = await netd.start({ helperVersion: HELPER_VERSION, pid: process.pid })
    const h = make({ platform: 'win32' })
    let checks = 0
    h.launcher.existing = async () => [
      {
        path: netd.path,
        verify: async () => {
          checks++
          if (checks === 1) {
            throw new WindowsError(
              ERROR_PIPE_BUSY,
              'cannot open \\\\.\\pipe\\lychee-netd-S-1-5-21-1'
            )
          }
        }
      }
    ]
    await h.controller.start()
    await h.controller.setMerging(true)
    expect(checks).toBe(2)
    expect(running.connections).toBe(2)
    expect(h.launcher.calls).toBe(0)
    expect(h.status()).toBe('on')
    expect(running.view.state).toBe('on')
  })

  test('a candidate whose pipe belongs to another process is left alone, and a helper is launched', async ({
    make,
    netd
  }) => {
    const squatted = `${netd.path}.squat`
    const accepted: Socket[] = []
    const squatter = createServer((socket) => accepted.push(socket))
    await new Promise<void>((resolve) => squatter.listen(squatted, resolve))
    try {
      const h = make({ platform: 'win32' })
      const received: Buffer[] = []
      squatter.on('connection', (socket) => socket.on('data', (chunk) => received.push(chunk)))
      h.launcher.existing = async () => [
        {
          path: squatted,
          verify: async () => {
            throw new Error('the pipe belongs to another process (pid 7777)')
          }
        }
      ]
      await h.controller.start()
      await h.controller.setMerging(true)
      expect(accepted).toHaveLength(1)
      expect(received).toEqual([])
      expect(h.launcher.calls).toBe(1)
      expect(h.status()).toBe('on')
      expect(h.logs).toContain(
        `not reattaching to the network helper at ${squatted}: the pipe belongs to another process (pid 7777)`
      )
    } finally {
      for (const socket of accepted) socket.destroy()
      await new Promise<void>((resolve) => squatter.close(() => resolve()))
    }
  })

  test('a launch that hits the last session helper waits for it and launches again once it is gone', async ({
    make,
    netd
  }) => {
    const running = await netd.start({ helperVersion: HELPER_VERSION })
    // It closes every connection before hello, as while it shuts down: nothing to reattach to.
    running.setRejectPeers(true)
    const h = make()
    h.launcher.existing = async () => [{ path: netd.path }]
    h.launcher.outcomes = [
      {
        kind: 'failed',
        status: 'another_tool',
        message: SELF_CONFLICT_MESSAGE,
        selfConflict: true
      },
      'serve'
    ]
    await h.controller.start()
    const turnedOn = h.controller.setMerging(true)
    await expect.poll(() => h.launcher.calls).toBe(1)
    // The first try before the launch, then at least one while waiting.
    await running.waitForConnections(3)
    expect(h.launcher.calls).toBe(1)
    running.crash(0)
    expect((await running.exited).code).toBe(0)
    await turnedOn
    expect(h.launcher.calls).toBe(2)
    expect(h.status()).toBe('on')
    expect(h.launcher.fake.view.state).toBe('on')
    expect(h.pushes.map((push) => push.status)).not.toContain('another_tool')
    expect(h.stored().enabled).toBe(true)
  })

  test('the last session helper still running after its grace period is reported, and the switch stays on', async ({
    make,
    netd
  }) => {
    const running = await netd.start({ helperVersion: HELPER_VERSION })
    running.setRejectPeers(true)
    const h = make()
    h.launcher.existing = async () => [{ path: netd.path }]
    h.launcher.outcomes = [
      { kind: 'failed', status: 'another_tool', message: SELF_CONFLICT_MESSAGE, selfConflict: true }
    ]
    await h.controller.start()
    const started = Date.now()
    await h.controller.setMerging(true)
    expect(Date.now() - started).toBeGreaterThanOrEqual(2800)
    expect(h.status()).toBe('another_tool')
    expect(h.controller.state().message).toBe(SELF_CONFLICT_MESSAGE)
    expect(h.launcher.calls).toBe(1)
    expect(h.stored().enabled).toBe(true)
  })

  test('switching off while waiting for the last session helper launches nothing more', async ({
    make,
    netd
  }) => {
    const running = await netd.start({ helperVersion: HELPER_VERSION })
    running.setRejectPeers(true)
    const h = make()
    h.launcher.existing = async () => [{ path: netd.path }]
    h.launcher.outcomes = [
      {
        kind: 'failed',
        status: 'another_tool',
        message: SELF_CONFLICT_MESSAGE,
        selfConflict: true
      },
      'serve'
    ]
    await h.controller.start()
    const turnedOn = h.controller.setMerging(true)
    await running.waitForConnections(2)
    await h.controller.setMerging(false)
    running.crash(0)
    await turnedOn
    expect(h.launcher.calls).toBe(1)
    expect(h.status()).toBe('off')
    expect(h.stored().enabled).toBe(false)
  })

  const LOCKED_CASES = [
    {
      name: 'another user’s helper holding the lock is reported at once, and the switch goes off',
      theirs: true,
      ownHelper: false
    },
    {
      name: 'a socket of this user’s that it may not open is still waited for as the last session helper',
      theirs: false,
      ownHelper: false
    },
    {
      name: 'this user’s last session helper at another path counts over another user’s socket',
      theirs: true,
      ownHelper: true
    }
  ]
  for (const { name, theirs, ownHelper } of LOCKED_CASES) {
    test(name, async ({ make, netd }) => {
      test.skip(
        process.platform === 'win32' || process.getuid?.() === 0,
        'needs a Unix socket this user may not connect to'
      )
      const uid = process.getuid!()
      const locked = await lockedSocket(`${netd.path}.locked`)
      try {
        // The last session's helper, closing every connection before hello as while it stops.
        if (ownHelper) (await netd.start({ helperVersion: HELPER_VERSION })).setRejectPeers(true)
        const h = make({ uid: theirs ? uid + 1 : uid })
        // As on Linux: this user's own control path first, then the root helper's.
        h.launcher.existing = async () => [
          ...(ownHelper ? [{ path: netd.path }] : []),
          { path: locked.path }
        ]
        h.launcher.outcomes = [
          {
            kind: 'failed',
            status: 'another_tool',
            message: SELF_CONFLICT_MESSAGE,
            selfConflict: true
          }
        ]
        await h.controller.start()
        const started = Date.now()
        await h.controller.setMerging(true)
        const elapsed = Date.now() - started
        expect(locked.accepted()).toBe(0)
        expect(h.launcher.calls).toBe(1)
        if (theirs && !ownHelper) {
          // No wait for a helper that is not the last session's, and the switch goes off, as
          // for any other tool.
          expect(elapsed).toBeLessThan(2000)
          expect(h.controller.state()).toMatchObject({
            status: 'another_tool',
            message: OTHER_USER_MESSAGE,
            settings: { enabled: false }
          })
          expect(h.stored().enabled).toBe(false)
          expect(h.logs).toContain(`the network helper at ${locked.path} belongs to another user`)
        } else {
          expect(elapsed).toBeGreaterThanOrEqual(2800)
          expect(h.controller.state()).toMatchObject({
            status: 'another_tool',
            message: SELF_CONFLICT_MESSAGE,
            settings: { enabled: true }
          })
        }
      } finally {
        await locked.close()
      }
    })
  }

  // pkexec's launch returns while its password prompt is still up, so on Linux the root
  // helper's exit 4 on its lock comes after the launch was reported, while Lychee is connecting.
  const LATE_LOCK_CASES = [
    {
      name: 'another user’s helper found once a prompted launch exits 4 is reported, and the switch goes off',
      holder: 'other_user'
    },
    {
      name: 'a prompted launch that exits 4 beside this user’s own socket is the last session helper',
      holder: 'this_user'
    },
    {
      name: 'a prompted launch that exits 4 reattaches to this user’s helper that answers by then',
      holder: 'answering'
    }
  ] as const
  for (const { name, holder } of LATE_LOCK_CASES) {
    test(name, async ({ make, netd }) => {
      test.skip(
        process.platform === 'win32' || process.getuid?.() === 0,
        'needs a Unix socket this user may not connect to'
      )
      const uid = process.getuid!()
      const locked = await lockedSocket(`${netd.path}.locked`)
      try {
        const h = make({ uid: holder === 'other_user' ? uid + 1 : uid })
        h.launcher.existing = async () => [
          ...(holder === 'answering' ? [{ path: netd.path }] : []),
          { path: locked.path }
        ]
        const prompt = manualProcess(null, 'error: lychee-netd is already running\n')
        h.launcher.launch = async () => {
          h.launcher.calls++
          // The password is typed after the launch returned. By then the last session's helper,
          // which held the lock before it listened, may answer.
          setTimeout(async () => {
            if (holder === 'answering') await netd.start({ helperVersion: HELPER_VERSION })
            prompt.end(4)
          }, 200)
          return { kind: 'launched', path: locked.path, process: prompt.process }
        }
        await h.controller.start()
        await h.controller.setMerging(true)
        expect(locked.accepted()).toBe(0)
        expect(h.launcher.calls).toBe(1)
        if (holder === 'other_user') {
          expect(h.controller.state()).toMatchObject({
            status: 'another_tool',
            message: OTHER_USER_MESSAGE,
            settings: { enabled: false }
          })
          expect(h.stored().enabled).toBe(false)
          expect(h.logs).toContain(`the network helper at ${locked.path} belongs to another user`)
        } else if (holder === 'this_user') {
          expect(h.controller.state()).toMatchObject({
            status: 'another_tool',
            message: SELF_CONFLICT_MESSAGE,
            settings: { enabled: true }
          })
        } else {
          const reattached = `reattached to the running network helper at ${netd.path} `
          expect(h.logs.some((line) => line.startsWith(reattached))).toBe(true)
          expect(h.controller.state()).toMatchObject({
            status: 'on',
            helperState: 'on',
            settings: { enabled: true }
          })
        }
      } finally {
        await locked.close()
      }
    })
  }
})

test.describe('setup', () => {
  for (const status of ['not_installed', 'out_of_date'] as const) {
    test(`turning merging on runs the setup step once when the helper is ${status}`, async ({
      make
    }) => {
      const h = make()
      let installs = 0
      h.launcher.install = async () => {
        installs++
        return { kind: 'installed' }
      }
      h.launcher.outcomes = [
        { kind: 'failed', status, message: 'the network helper is not set up' },
        'serve'
      ]
      await h.controller.start()
      await h.controller.setMerging(true)
      expect(installs).toBe(1)
      expect(h.launcher.calls).toBe(2)
      expect(h.status()).toBe('on')
      const statuses = h.pushes.map((push) => push.status)
      expect(statuses.filter((value, index) => value !== statuses[index - 1])).toEqual([
        'off',
        'starting',
        'on'
      ])
    })
  }

  test('a start at launch never runs the setup step; Set up runs it and starts combining', async ({
    make
  }) => {
    const h = make({ settings: { enabled: true } })
    let installs = 0
    h.launcher.install = async () => {
      installs++
      return { kind: 'installed' }
    }
    h.launcher.outcomes = [
      { kind: 'failed', status: 'not_installed', message: 'the network helper is not set up' },
      'serve'
    ]
    await h.controller.start()
    expect(installs).toBe(0)
    expect(h.status()).toBe('not_installed')
    expect(h.stored().enabled).toBe(true)

    await h.controller.installHelper()
    expect(installs).toBe(1)
    expect(h.launcher.calls).toBe(2)
    expect(h.status()).toBe('on')
  })

  test('a declined setup turns the switch off and is not retried', async ({ make }) => {
    const h = make()
    let installs = 0
    h.launcher.install = async () => {
      installs++
      return { kind: 'failed', status: 'needs_permission', message: PERMISSION_MESSAGE }
    }
    h.launcher.outcomes = [
      { kind: 'failed', status: 'not_installed', message: 'the network helper is not set up' }
    ]
    await h.controller.start()
    await h.controller.setMerging(true)
    expect(installs).toBe(1)
    expect(h.launcher.calls).toBe(1)
    expect(h.status()).toBe('needs_permission')
    expect(h.stored().enabled).toBe(false)
    await h.controller.start()
    expect(installs).toBe(1)
    expect(h.launcher.calls).toBe(1)
  })

  test('no setup prompt appears once the switch went off during the launch', async ({ make }) => {
    const h = make()
    let installs = 0
    h.launcher.install = async () => {
      installs++
      return { kind: 'installed' }
    }
    let launched!: () => void
    const launching = new Promise<void>((resolve) => (launched = resolve))
    h.launcher.launch = async () => {
      h.launcher.calls++
      launched()
      await sleep(200)
      return {
        kind: 'failed',
        status: 'not_installed',
        message: 'the network helper is not set up'
      }
    }
    await h.controller.start()
    const turnedOn = h.controller.setMerging(true)
    await launching
    await h.controller.setMerging(false)
    await turnedOn
    expect(installs).toBe(0)
    expect(h.launcher.calls).toBe(1)
    expect(h.status()).toBe('off')
    expect(h.stored().enabled).toBe(false)
  })

  test('Set up while merging keeps merging, even when the prompt is cancelled', async ({
    make,
    netd
  }) => {
    const h = make()
    h.launcher.install = async () => ({
      kind: 'failed',
      status: 'needs_permission',
      message: PERMISSION_MESSAGE
    })
    await h.controller.start()
    await h.controller.setMerging(true)
    const before = h.pushes.length
    await h.controller.installHelper()
    expect(h.status()).toBe('on')
    expect(h.stored().enabled).toBe(true)
    expect(h.pushes.slice(before).map((push) => push.status)).not.toContain('starting')
    netd.clock.advance(1000)
    await expect.poll(() => h.controller.state().history.down.en0?.length).toBe(2)
    expect(h.status()).toBe('on')
    expect(h.launcher.fake.view.state).toBe('on')
    expect(h.logs).toContain(`the network helper was not set up: ${PERMISSION_MESSAGE}`)
  })

  test('Set up does not start combining while a Tailscale exit node is in use', async ({
    make
  }) => {
    let tailscale: string | null = null
    const h = make({ settings: { enabled: true }, readTailscaleStatus: async () => tailscale })
    let installs = 0
    h.launcher.install = async () => {
      installs++
      return { kind: 'installed' }
    }
    h.launcher.outcomes = [
      { kind: 'failed', status: 'not_installed', message: 'the network helper is not set up' },
      'serve'
    ]
    await h.controller.start()
    expect(h.status()).toBe('not_installed')
    tailscale = exitNodeStatus()
    await h.controller.installHelper()
    expect(installs).toBe(1)
    expect(h.launcher.calls).toBe(1)
    expect(h.status()).toBe('exit_node')
    expect(h.controller.state().message).toBe(TAILSCALE_EXIT_NODE_MESSAGE)
    expect(h.stored().enabled).toBe(false)
  })

  test('Set up with the switch off sets up only', async ({ make }) => {
    const h = make()
    let installs = 0
    h.launcher.install = async () => {
      installs++
      return { kind: 'installed' }
    }
    await h.controller.start()
    await h.controller.installHelper()
    expect(installs).toBe(1)
    expect(h.launcher.calls).toBe(0)
    expect(h.status()).toBe('off')
  })

  test('removing the helper stops it, switches combining off and removes it', async ({ make }) => {
    const h = make()
    let removals = 0
    h.launcher.uninstall = async () => {
      removals++
      return { kind: 'removed' }
    }
    await h.controller.start()
    await h.controller.setMerging(true)
    const fake = h.launcher.fake
    await h.controller.removeHelper()
    expect(fake.view.exited).toBe(true)
    expect((await h.launcher.processes[0].exited).code).toBe(0)
    expect(removals).toBe(1)
    expect(h.status()).toBe('off')
    expect(h.stored().enabled).toBe(false)
    expect(h.controller.state().helper).toBeNull()

    h.launcher.uninstall = async () => ({
      kind: 'failed',
      status: 'needs_permission',
      message: PERMISSION_MESSAGE
    })
    await expect(h.controller.removeHelper()).rejects.toThrow(PERMISSION_MESSAGE)
  })

  test('removing the helper with the switch off shows that nothing runs any more', async ({
    make,
    netd
  }) => {
    const h = make()
    h.launcher.uninstall = async () => ({ kind: 'removed' })
    await h.controller.start()
    await h.controller.setMerging(true)
    await h.controller.setMerging(false)
    netd.clock.advance(1000)
    await expect.poll(() => h.controller.state().history.down.en0?.length).toBe(2)
    expect(h.pushes.at(-1)?.helper).not.toBeNull()
    await h.controller.removeHelper()
    for (const state of [h.controller.state(), h.pushes.at(-1)]) {
      expect(state).toMatchObject({
        status: 'off',
        helper: null,
        helperState: 'off',
        tun: { name: null, open: false },
        totals: { link_in_bps: 0, link_out_bps: 0, active_flows: 0 }
      })
      expect(state?.adapters.map((adapter) => adapter.link_in_bps)).toEqual([0, 0])
    }
  })

  test('removing a helper that does not acknowledge quit never reconnects to it', async ({
    make
  }) => {
    const h = make()
    let removals = 0
    h.launcher.uninstall = async () => {
      removals++
      return { kind: 'removed' }
    }
    await h.controller.start()
    await h.controller.setMerging(true)
    const fake = h.launcher.fake
    fake.holdNext('quit')
    await h.controller.removeHelper()
    expect(removals).toBe(1)
    expect(h.logs).toContain('quit: no acknowledgement')
    expect(h.logs).toContain('quit: killing helper')
    expect(h.status()).toBe('off')
    expect(h.controller.state().helper).toBeNull()
    // Longer than a reconnect attempt and the helper's exit report.
    await sleep(500)
    expect(fake.connections).toBe(1)
    expect(h.controller.state().helper).toBeNull()
    expect(h.status()).toBe('off')
    expect(h.pushes.map((push) => push.status)).not.toContain('reconnecting')
    expect(h.pushes.map((push) => push.status)).not.toContain('stopped')
  })

  test('turning merging on while the helper is being removed waits for the removal', async ({
    make
  }) => {
    const h = make()
    let removing!: () => void
    const removed = new Promise<void>((resolve) => (removing = resolve))
    let finish!: () => void
    h.launcher.uninstall = async () => {
      removing()
      await new Promise<void>((resolve) => (finish = resolve))
      return { kind: 'removed' }
    }
    await h.controller.start()
    await h.controller.setMerging(true)
    const removal = h.controller.removeHelper()
    await removed
    const turnedOn = h.controller.setMerging(true)
    await sleep(200)
    expect(h.launcher.calls).toBe(1)
    finish()
    await removal
    await turnedOn
    expect(h.launcher.calls).toBe(2)
    expect(h.status()).toBe('on')
  })

  test('Remove asked for while Set up waits on its prompt runs after it, and combining does not start', async ({
    make
  }) => {
    const h = make({ settings: { enabled: true } })
    const events: string[] = []
    const install = heldStep<InstallResult>('install', events)
    const uninstall = heldStep<RemoveResult>('uninstall', events)
    h.launcher.install = install.run
    h.launcher.uninstall = uninstall.run
    h.launcher.outcomes = [
      { kind: 'failed', status: 'not_installed', message: 'the network helper is not set up' },
      'serve'
    ]
    await h.controller.start()
    expect(h.status()).toBe('not_installed')
    const setup = h.controller.installHelper()
    await expect.poll(() => install.calls).toBe(1)
    const removal = h.controller.removeHelper()
    await sleep(200)
    expect(uninstall.calls).toBe(0)
    expect(h.stored().enabled).toBe(false)
    const answered = h.pushes.length
    install.release({ kind: 'installed' })
    await setup
    await expect.poll(() => uninstall.calls).toBe(1)
    uninstall.release({ kind: 'removed' })
    await removal
    expect(events).toEqual(['install start', 'install end', 'uninstall start', 'uninstall end'])
    // The setup found the switch off, so nothing was launched after it.
    expect(h.launcher.calls).toBe(1)
    expect(h.launcher.processes).toHaveLength(0)
    expect(h.pushes.length).toBeGreaterThan(answered)
    expect(h.pushes.slice(answered).filter((push) => push.status !== 'off')).toEqual([])
    expect(h.controller.state()).toMatchObject({
      status: 'off',
      helper: null,
      settings: { enabled: false }
    })
    expect(h.stored().enabled).toBe(false)
  })

  test('Set up asked for while the helper is being removed waits for the removal', async ({
    make
  }) => {
    const h = make()
    const events: string[] = []
    const install = heldStep<InstallResult>('install', events)
    const uninstall = heldStep<RemoveResult>('uninstall', events)
    h.launcher.install = install.run
    h.launcher.uninstall = uninstall.run
    await h.controller.start()
    await h.controller.setMerging(true)
    const removal = h.controller.removeHelper()
    await expect.poll(() => uninstall.calls).toBe(1)
    const setup = h.controller.installHelper()
    await sleep(200)
    expect(install.calls).toBe(0)
    // The waiting setup has not shown itself starting over the removal.
    expect(h.status()).toBe('off')
    uninstall.release({ kind: 'removed' })
    await removal
    await expect.poll(() => install.calls).toBe(1)
    install.release({ kind: 'installed' })
    await setup
    expect(events).toEqual(['uninstall start', 'uninstall end', 'install start', 'install end'])
    expect(h.launcher.calls).toBe(1)
    expect(h.status()).toBe('off')
    expect(h.stored().enabled).toBe(false)
  })

  test('a second Set up while one waits on its prompt gets its outcome, without a second prompt', async ({
    make
  }) => {
    const h = make({ settings: { enabled: true } })
    const events: string[] = []
    const install = heldStep<InstallResult>('install', events)
    h.launcher.install = install.run
    h.launcher.outcomes = [
      { kind: 'failed', status: 'not_installed', message: 'the network helper is not set up' },
      'serve'
    ]
    await h.controller.start()
    const first = h.controller.installHelper()
    await expect.poll(() => install.calls).toBe(1)
    const second = h.controller.installHelper()
    await sleep(200)
    expect(install.calls).toBe(1)
    install.release({ kind: 'installed' })
    await second
    // The second request settled only once the first had started combining.
    expect(h.status()).toBe('on')
    await first
    expect(events).toEqual(['install start', 'install end'])
    expect(h.launcher.calls).toBe(2)
  })

  test('Set up asked for during a removal that fails runs once, after the failure', async ({
    make
  }) => {
    const h = make()
    const events: string[] = []
    const install = heldStep<InstallResult>('install', events)
    const uninstall = heldStep<RemoveResult>('uninstall', events)
    h.launcher.install = install.run
    h.launcher.uninstall = uninstall.run
    await h.controller.start()
    await h.controller.setMerging(true)
    const removal = h.controller.removeHelper()
    await expect.poll(() => uninstall.calls).toBe(1)
    const setup = h.controller.installHelper()
    await sleep(200)
    expect(install.calls).toBe(0)
    uninstall.release({ kind: 'failed', status: 'needs_permission', message: PERMISSION_MESSAGE })
    await expect(removal).rejects.toThrow(PERMISSION_MESSAGE)
    await expect.poll(() => install.calls).toBe(1)
    install.release({ kind: 'installed' })
    await setup
    await sleep(100)
    expect(events).toEqual(['uninstall start', 'uninstall end', 'install start', 'install end'])
    expect(h.status()).toBe('off')
    expect(h.stored().enabled).toBe(false)
  })

  test('Set up asked for while Remove waits for a start runs after the removal', async ({
    make
  }) => {
    const h = make()
    const events: string[] = []
    const install = heldStep<InstallResult>('install', events)
    const uninstall = heldStep<RemoveResult>('uninstall', events)
    h.launcher.install = install.run
    h.launcher.uninstall = uninstall.run
    const launch = h.launcher.launch.bind(h.launcher)
    let launching = false
    let go!: () => void
    const held = new Promise<void>((resolve) => (go = resolve))
    h.launcher.launch = async () => {
      launching = true
      await held
      return launch()
    }
    await h.controller.start()
    const turnedOn = h.controller.setMerging(true)
    await expect.poll(() => launching).toBe(true)
    const removal = h.controller.removeHelper()
    const setup = h.controller.installHelper()
    await sleep(200)
    expect(uninstall.calls).toBe(0)
    expect(install.calls).toBe(0)
    go()
    await expect.poll(() => uninstall.calls).toBe(1)
    await sleep(100)
    expect(install.calls).toBe(0)
    uninstall.release({ kind: 'removed' })
    await removal
    await expect.poll(() => install.calls).toBe(1)
    install.release({ kind: 'installed' })
    await setup
    await turnedOn
    expect(events).toEqual(['uninstall start', 'uninstall end', 'install start', 'install end'])
    expect(h.launcher.calls).toBe(1)
    expect(h.controller.state()).toMatchObject({ status: 'off', helper: null })
    expect(h.stored().enabled).toBe(false)
  })

  test('a second Remove while one waits for Set up gets its outcome, without a second prompt', async ({
    make
  }) => {
    const h = make()
    const events: string[] = []
    const install = heldStep<InstallResult>('install', events)
    const uninstall = heldStep<RemoveResult>('uninstall', events)
    h.launcher.install = install.run
    h.launcher.uninstall = uninstall.run
    await h.controller.start()
    const setup = h.controller.installHelper()
    await expect.poll(() => install.calls).toBe(1)
    const outcomes = Promise.allSettled([h.controller.removeHelper(), h.controller.removeHelper()])
    install.release({ kind: 'installed' })
    await setup
    await expect.poll(() => uninstall.calls).toBe(1)
    await sleep(200)
    expect(uninstall.calls).toBe(1)
    uninstall.release({ kind: 'failed', status: 'needs_permission', message: PERMISSION_MESSAGE })
    for (const outcome of await outcomes) {
      expect(outcome).toMatchObject({ status: 'rejected', reason: { message: PERMISSION_MESSAGE } })
    }
    expect(events).toEqual(['install start', 'install end', 'uninstall start', 'uninstall end'])
  })

  test('quitting while Set up waits for a removal shows no setup prompt', async ({ make }) => {
    const h = make()
    const events: string[] = []
    const install = heldStep<InstallResult>('install', events)
    const uninstall = heldStep<RemoveResult>('uninstall', events)
    h.launcher.install = install.run
    h.launcher.uninstall = uninstall.run
    await h.controller.start()
    await h.controller.setMerging(true)
    const removal = h.controller.removeHelper()
    await expect.poll(() => uninstall.calls).toBe(1)
    const setup = h.controller.installHelper()
    await h.controller.shutdown()
    uninstall.release({ kind: 'removed' })
    await removal
    await sleep(100)
    expect(install.calls).toBe(0)
    await setup
    expect(events).toEqual(['uninstall start', 'uninstall end'])
  })

  test('quitting while Remove waits for Set up shows no removal prompt', async ({ make }) => {
    const h = make()
    const events: string[] = []
    const install = heldStep<InstallResult>('install', events)
    const uninstall = heldStep<RemoveResult>('uninstall', events)
    h.launcher.install = install.run
    h.launcher.uninstall = uninstall.run
    await h.controller.start()
    const setup = h.controller.installHelper()
    await expect.poll(() => install.calls).toBe(1)
    const removal = h.controller.removeHelper()
    await h.controller.shutdown()
    install.release({ kind: 'installed' })
    await setup
    await sleep(100)
    expect(uninstall.calls).toBe(0)
    await removal
    expect(events).toEqual(['install start', 'install end'])
  })

  test('a launcher without a setup step refuses Set up and Remove', async ({ make }) => {
    const h = make()
    await h.controller.start()
    await expect(h.controller.installHelper()).rejects.toThrow('needs no setup')
    await expect(h.controller.removeHelper()).rejects.toThrow('not installed separately')
  })
})

test.describe('Set up, Remove and the switch together', () => {
  test('Set up, then the switch while its prompt is up: one prompt, then combining starts', async ({
    make
  }) => {
    const h = make()
    const p = prompts(h)
    await h.controller.start()
    const setup = h.controller.installHelper()
    await expect.poll(() => p.install.calls).toBe(1)
    const turnedOn = h.controller.setMerging(true)
    await sleep(200)
    expect(p.install.calls).toBe(1)
    // The start waits for the setup step instead of launching while it runs.
    expect(h.launcher.calls).toBe(0)
    expect(h.stored().enabled).toBe(true)
    expect(h.status()).toBe('starting')
    p.install.release({ kind: 'installed' })
    await Promise.all([setup, turnedOn])
    expect(p.events).toEqual(['install start', 'install end'])
    expect(h.launcher.calls).toBe(1)
    expect(h.status()).toBe('on')
    expect(h.launcher.fake.view.state).toBe('on')
  })

  test('the switch, then Set up while the switch shows its setup prompt: one prompt', async ({
    make
  }) => {
    const h = make()
    const p = prompts(h)
    await h.controller.start()
    const turnedOn = h.controller.setMerging(true)
    await expect.poll(() => p.install.calls).toBe(1)
    expect(h.launcher.calls).toBe(1)
    const setup = h.controller.installHelper()
    await sleep(200)
    expect(p.install.calls).toBe(1)
    p.install.release({ kind: 'installed' })
    await Promise.all([turnedOn, setup])
    expect(p.events).toEqual(['install start', 'install end'])
    expect(h.launcher.calls).toBe(2)
    expect(h.status()).toBe('on')
    expect(h.launcher.fake.view.state).toBe('on')
  })

  // A shared prompt that fails ends the same whichever was asked for first, as either would
  // alone: one prompt, the failure's own status, and the switch off only for a failure the user
  // has to act on.
  for (const failure of [
    { status: 'unavailable', message: 'the setup script failed', enabled: true },
    { status: 'needs_permission', message: PERMISSION_MESSAGE, enabled: false }
  ] as const) {
    for (const switchFirst of [false, true]) {
      const order = switchFirst ? 'the switch, then Set up' : 'Set up, then the switch'
      test(`${order}, and the shared prompt ends ${failure.status}: no second prompt`, async ({
        make
      }) => {
        const h = make()
        const p = prompts(h)
        const { settled, track } = settlements()
        await h.controller.start()
        const ask = [
          (): Promise<void> => track('setup', h.controller.installHelper()),
          (): Promise<void> => track('switch', h.controller.setMerging(true))
        ]
        if (switchFirst) ask.reverse()
        const asked = [ask[0]()]
        await expect.poll(() => p.install.calls).toBe(1)
        asked.push(ask[1]())
        await sleep(200)
        const launches = h.launcher.calls
        p.install.release({ kind: 'failed', status: failure.status, message: failure.message })
        await expect.poll(() => settled.length === 2 || p.install.calls > 1).toBe(true)
        expect(p.install.calls).toBe(1)
        await Promise.all(asked)
        await sleep(100)
        expect(p.events).toEqual(['install start', 'install end'])
        expect(h.launcher.calls).toBe(launches)
        expect(h.controller.state()).toMatchObject({
          status: failure.status,
          message: failure.message,
          helper: null,
          settings: { enabled: failure.enabled }
        })
        expect(h.stored().enabled).toBe(failure.enabled)
        expect(h.pushes.at(-1)).toMatchObject({
          status: failure.status,
          message: failure.message,
          settings: { enabled: failure.enabled }
        })
      })
    }
  }

  test('Set up, then the switch, and the launch still needs the setup after it: no second prompt', async ({
    make
  }) => {
    const h = make()
    const p = prompts(h)
    const stale: FailedLaunch = {
      kind: 'failed',
      status: 'out_of_date',
      message: `the installed network helper is version netd-a1b2c3d4e5f6; this Lychee needs ${HELPER_VERSION}`
    }
    h.launcher.launch = async () => {
      h.launcher.calls++
      return stale
    }
    const { settled, track } = settlements()
    await h.controller.start()
    const setup = track('setup', h.controller.installHelper())
    await expect.poll(() => p.install.calls).toBe(1)
    const turnedOn = track('switch', h.controller.setMerging(true))
    await sleep(200)
    p.install.release({ kind: 'installed' })
    await expect.poll(() => settled.length === 2 || p.install.calls > 1).toBe(true)
    expect(p.install.calls).toBe(1)
    await Promise.all([setup, turnedOn])
    expect(h.launcher.calls).toBe(1)
    expect(h.controller.state()).toMatchObject({
      status: 'out_of_date',
      message: stale.message,
      settings: { enabled: true }
    })
  })

  test('the switch turned off while a switch-on waits for Set up shows no starting after off', async ({
    make
  }) => {
    const h = make()
    const p = prompts(h)
    await h.controller.start()
    const setup = h.controller.installHelper()
    await expect.poll(() => p.install.calls).toBe(1)
    const turnedOn = h.controller.setMerging(true)
    await sleep(100)
    await h.controller.setMerging(false)
    const before = h.pushes.length
    p.install.release({ kind: 'installed' })
    await Promise.all([setup, turnedOn])
    await sleep(100)
    // Set up still ran, and combining did not start.
    expect(p.installed()).toBe(true)
    expect(h.launcher.calls).toBe(0)
    expect(h.pushes.slice(before).map((push) => push.status)).not.toContain('starting')
    expect(h.pushes.at(-1)).toMatchObject({ status: 'off', settings: { enabled: false } })
    expect(h.stored().enabled).toBe(false)
  })

  test('the switch turned on while Remove waits for Set up takes effect after the removal', async ({
    make
  }) => {
    const h = make()
    const p = prompts(h)
    await h.controller.start()
    const setup = h.controller.installHelper()
    await expect.poll(() => p.install.calls).toBe(1)
    const removal = h.controller.removeHelper()
    const turnedOn = h.controller.setMerging(true)
    await sleep(200)
    expect(p.install.calls).toBe(1)
    expect(p.uninstall.calls).toBe(0)
    // Saved on only once the removal asked for before it is over.
    expect(h.stored().enabled).toBe(false)
    p.install.release({ kind: 'installed' })
    await setup
    await expect.poll(() => p.uninstall.calls).toBe(1)
    await sleep(100)
    expect(p.install.calls).toBe(1)
    expect(h.launcher.calls).toBe(0)
    expect(h.stored().enabled).toBe(false)
    p.uninstall.release({ kind: 'removed' })
    await removal
    // The helper is gone, so the switch offers the setup as any switch-on does.
    await expect.poll(() => p.install.calls).toBe(2)
    expect(h.stored().enabled).toBe(true)
    expect(h.status()).toBe('starting')
    p.install.release({ kind: 'installed' })
    await turnedOn
    expect(p.events).toEqual([
      'install start',
      'install end',
      'uninstall start',
      'uninstall end',
      'install start',
      'install end'
    ])
    expect(h.launcher.calls).toBe(2)
    expect(h.status()).toBe('on')
    expect(h.stored().enabled).toBe(true)
    expect(h.launcher.fake.view.state).toBe('on')
    expect(h.pushes.at(-1)).toMatchObject({ status: 'on', settings: { enabled: true } })
  })

  test('the switch turned on while Remove waits for a reconnect takes effect after the removal', async ({
    make
  }) => {
    const h = make({ timing: { graceMs: 5000 } })
    const p = prompts(h, true)
    await h.controller.start()
    await h.controller.setMerging(true)
    const fake = h.launcher.fake
    fake.setRejectPeers(true)
    fake.disconnect()
    await expect.poll(() => h.status()).toBe('reconnecting')
    const removal = h.controller.removeHelper()
    const turnedOn = h.controller.setMerging(true)
    await sleep(200)
    expect(p.uninstall.calls).toBe(0)
    expect(h.stored().enabled).toBe(false)
    fake.setRejectPeers(false)
    await expect.poll(() => p.uninstall.calls).toBe(1)
    // The reconnected helper was stopped for the removal, and nothing turned it back on.
    expect(fake.view.exited).toBe(true)
    expect(fake.view.state).toBe('off')
    expect(h.stored().enabled).toBe(false)
    p.uninstall.release({ kind: 'removed' })
    await removal
    await expect.poll(() => p.install.calls).toBe(1)
    p.install.release({ kind: 'installed' })
    await turnedOn
    expect(p.events).toEqual(['uninstall start', 'uninstall end', 'install start', 'install end'])
    expect(h.launcher.processes).toHaveLength(2)
    expect(h.status()).toBe('on')
    expect(h.launcher.fake.view.state).toBe('on')
  })

  test('Repair network during Set up waits for its prompt, and a Remove asked for later runs last', async ({
    make
  }) => {
    const h = make()
    const p = prompts(h)
    await h.controller.start()
    const setup = h.controller.installHelper()
    await expect.poll(() => p.install.calls).toBe(1)
    const repaired = h.controller.repair()
    const removal = h.controller.removeHelper()
    await sleep(200)
    // Nothing is launched while the setup step runs.
    expect(h.launcher.calls).toBe(0)
    p.install.release({ kind: 'installed' })
    await setup
    await repaired
    await expect.poll(() => p.uninstall.calls).toBe(1)
    expect((await h.launcher.processes[0].exited).code).toBe(0)
    p.uninstall.release({ kind: 'removed' })
    await removal
    expect(p.events).toEqual(['install start', 'install end', 'uninstall start', 'uninstall end'])
    expect(h.launcher.calls).toBe(1)
    expect(h.controller.state()).toMatchObject({
      status: 'off',
      helper: null,
      settings: { enabled: false }
    })
  })

  test('the switch turned off while a switch-on checks for an exit node stays off', async ({
    make
  }) => {
    let reads = 0
    let answer!: (status: string | null) => void
    const h = make({
      readTailscaleStatus: () => {
        reads++
        return new Promise<string | null>((resolve) => (answer = resolve))
      }
    })
    await h.controller.start()
    const turnedOn = h.controller.setMerging(true)
    await expect.poll(() => reads).toBe(1)
    await h.controller.setMerging(false)
    answer(null)
    await turnedOn
    expect(h.launcher.calls).toBe(0)
    expect(h.status()).toBe('off')
    expect(h.stored().enabled).toBe(false)
    expect(h.pushes.at(-1)).toMatchObject({ status: 'off', settings: { enabled: false } })
  })

  test('Set up, Remove, Set up asked for during the first prompt run in that order', async ({
    make
  }) => {
    const h = make()
    const p = prompts(h)
    const { settled, track } = settlements()
    await h.controller.start()
    const first = track('first setup', h.controller.installHelper())
    await expect.poll(() => p.install.calls).toBe(1)
    const removal = track('remove', h.controller.removeHelper())
    const second = track('second setup', h.controller.installHelper())
    await sleep(200)
    expect(p.install.calls).toBe(1)
    p.install.release({ kind: 'installed' })
    await expect.poll(() => p.uninstall.calls).toBe(1)
    expect(settled).toEqual(['first setup done'])
    p.uninstall.release({ kind: 'removed' })
    await expect.poll(() => p.install.calls).toBe(2)
    expect(settled).toEqual(['first setup done', 'remove done'])
    p.install.release({ kind: 'installed' })
    await Promise.all([first, removal, second])
    expect(settled).toEqual(['first setup done', 'remove done', 'second setup done'])
    expect(p.events).toEqual([
      'install start',
      'install end',
      'uninstall start',
      'uninstall end',
      'install start',
      'install end'
    ])
    expect(p.installed()).toBe(true)
    // Remove turned the switch off, and Set up does not turn it on.
    expect(h.status()).toBe('off')
    expect(h.stored().enabled).toBe(false)
    expect(h.launcher.calls).toBe(0)
  })

  test('a request joins only the newest one: Set up, Set up, Remove, Set up shows three prompts', async ({
    make
  }) => {
    const h = make()
    const p = prompts(h)
    const { settled, track } = settlements()
    await h.controller.start()
    const first = track('first setup', h.controller.installHelper())
    await expect.poll(() => p.install.calls).toBe(1)
    const again = track('second setup', h.controller.installHelper())
    const removal = track('remove', h.controller.removeHelper())
    const last = track('third setup', h.controller.installHelper())
    await sleep(200)
    p.install.release({ kind: 'installed' })
    await expect.poll(() => p.uninstall.calls).toBe(1)
    // The second Set up shared the first one's prompt and outcome.
    expect(settled).toEqual(['first setup done', 'second setup done'])
    p.uninstall.release({ kind: 'removed' })
    await expect.poll(() => p.install.calls).toBe(2)
    p.install.release({ kind: 'installed' })
    await Promise.all([first, again, removal, last])
    expect(settled).toEqual([
      'first setup done',
      'second setup done',
      'remove done',
      'third setup done'
    ])
    expect(p.install.calls).toBe(2)
    expect(p.uninstall.calls).toBe(1)
    expect(p.installed()).toBe(true)
  })

  test('Remove, Set up, Remove asked for during the first prompt run in that order', async ({
    make
  }) => {
    const h = make()
    const p = prompts(h, true)
    const { settled, track } = settlements()
    await h.controller.start()
    await h.controller.setMerging(true)
    const first = track('first remove', h.controller.removeHelper())
    await expect.poll(() => p.uninstall.calls).toBe(1)
    const setup = track('setup', h.controller.installHelper())
    const second = track('second remove', h.controller.removeHelper())
    await sleep(200)
    expect(p.install.calls).toBe(0)
    expect(p.uninstall.calls).toBe(1)
    p.uninstall.release({ kind: 'failed', status: 'needs_permission', message: PERMISSION_MESSAGE })
    await expect.poll(() => p.install.calls).toBe(1)
    // Each request settles with its own outcome.
    expect(settled).toEqual([`first remove failed: ${PERMISSION_MESSAGE}`])
    p.install.release({ kind: 'installed' })
    await expect.poll(() => p.uninstall.calls).toBe(2)
    expect(settled).toEqual([`first remove failed: ${PERMISSION_MESSAGE}`, 'setup done'])
    p.uninstall.release({ kind: 'removed' })
    await Promise.all([first, setup, second])
    expect(settled).toEqual([
      `first remove failed: ${PERMISSION_MESSAGE}`,
      'setup done',
      'second remove done'
    ])
    expect(p.events).toEqual([
      'uninstall start',
      'uninstall end',
      'install start',
      'install end',
      'uninstall start',
      'uninstall end'
    ])
    expect(p.installed()).toBe(false)
    expect(h.controller.state()).toMatchObject({
      status: 'off',
      helper: null,
      settings: { enabled: false }
    })
    expect(h.stored().enabled).toBe(false)
    expect(h.launcher.calls).toBe(1)
  })

  test('quitting with requests queued behind the switch setup prompt shows no other prompt', async ({
    make
  }) => {
    const h = make()
    const p = prompts(h)
    await h.controller.start()
    const turnedOn = h.controller.setMerging(true)
    await expect.poll(() => p.install.calls).toBe(1)
    // Three requests: a Set up sharing the switch's prompt, a Remove and a Set up behind it,
    // and a switch-on waiting for that Remove.
    const asked = [
      h.controller.installHelper(),
      h.controller.removeHelper(),
      h.controller.installHelper(),
      h.controller.setMerging(true)
    ]
    await sleep(200)
    expect(p.install.calls).toBe(1)
    await h.controller.shutdown()
    p.install.release({ kind: 'installed' })
    const outcomes = await Promise.allSettled([turnedOn, ...asked])
    expect(outcomes.map((outcome) => outcome.status)).toEqual(Array(5).fill('fulfilled'))
    await sleep(100)
    expect(p.events).toEqual(['install start', 'install end'])
    expect(p.uninstall.calls).toBe(0)
    // Nothing launched after the one that found the helper not installed.
    expect(h.launcher.calls).toBe(1)
  })

  // Every case holds the first request's prompt, asks for the rest, then answers each prompt
  // yes as it appears. The end state follows the last thing asked for: the switch ends on only
  // if the last of the switch changes and Removes was a switch-on, and then combining runs.
  // Otherwise it is off, with the helper installed if the last Set up or Remove was a Set up.
  type Action = 'setup' | 'remove' | 'on' | 'off'
  const ACTIONS: readonly Action[] = ['setup', 'remove', 'on', 'off']
  const FIRST: readonly Action[] = ['setup', 'remove', 'on']
  for (let seed = 1; seed <= 24; seed++) {
    const random = seeded(seed)
    const actions: Action[] = [FIRST[seed % FIRST.length]]
    const count = 3 + Math.floor(random() * 4)
    for (let index = 0; index < count; index++) {
      actions.push(ACTIONS[Math.floor(random() * ACTIONS.length)])
    }
    test(`interleaving ${seed}: ${actions.join(', ')}`, async ({ make }) => {
      const h = make()
      const p = prompts(h, actions[0] === 'remove')
      await h.controller.start()
      // A first Remove has combining running to stop.
      if (actions[0] === 'remove') await h.controller.setMerging(true)
      const ask = (action: Action): Promise<void> => {
        if (action === 'setup') return h.controller.installHelper()
        if (action === 'remove') return h.controller.removeHelper()
        return h.controller.setMerging(action === 'on')
      }
      const asked = [ask(actions[0])]
      await expect.poll(() => p.install.waiting + p.uninstall.waiting).toBe(1)
      for (const action of actions.slice(1)) {
        asked.push(ask(action))
        await sleep(20)
      }
      let settled = false
      void Promise.allSettled(asked).then(() => (settled = true))
      for (;;) {
        await expect.poll(() => settled || p.install.waiting + p.uninstall.waiting > 0).toBe(true)
        expect(p.install.waiting + p.uninstall.waiting).toBeLessThanOrEqual(1)
        if (p.install.waiting > 0) p.install.release({ kind: 'installed' })
        else if (p.uninstall.waiting > 0) p.uninstall.release({ kind: 'removed' })
        else break
      }
      for (const outcome of await Promise.allSettled(asked))
        expect(outcome.status).toBe('fulfilled')
      // One prompt at a time: each start is followed by its own end.
      for (let index = 0; index < p.events.length; index += 2) {
        expect(p.events[index + 1]).toBe(p.events[index].replace(/ start$/, ' end'))
      }
      const enabled = actions.filter((action) => action !== 'setup').at(-1) === 'on'
      // A first switch-on shows its own setup prompt, so it counts as a Set up here.
      const lastChange = actions
        .map((action, index) => (index === 0 && action === 'on' ? 'setup' : action))
        .filter((action) => action === 'setup' || action === 'remove')
        .at(-1)
      const status = enabled ? 'on' : 'off'
      await expect.poll(() => h.status()).toBe(status)
      expect(h.stored().enabled).toBe(enabled)
      expect(p.installed()).toBe(enabled || lastChange === 'setup')
      expect(h.controller.state().helper !== null).toBe(enabled)
      if (enabled) expect(h.launcher.fake.view.state).toBe('on')
      expect(h.pushes.at(-1)).toMatchObject({ status, settings: { enabled } })
    })
  }
})

test.describe('pushes', () => {
  test('stats are pushed at most once per interval, status changes at once', async ({
    make,
    netd
  }) => {
    const h = make({ timing: { pushEveryMs: 300 } })
    await h.controller.start()
    await h.controller.setMerging(true)
    await sleep(350)
    const before = h.pushes.length
    for (let tick = 0; tick < 5; tick++) netd.clock.advance(1000)
    expect(h.pushes.length - before).toBeLessThanOrEqual(1)
    await sleep(400)
    expect(h.pushes.length - before).toBeLessThanOrEqual(2)
    expect(h.pushes.at(-1)?.history.down.en0?.length).toBe(
      h.controller.state().history.down.en0?.length
    )
    const seqs = h.pushes.map((push) => push.seq)
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
    expect(new Set(seqs).size).toBe(seqs.length)

    const count = h.pushes.length
    await h.controller.setMerging(false)
    expect(h.pushes.length).toBeGreaterThan(count)
    expect(h.pushes.at(-1)?.status).toBe('off')
  })
})

test('an active Tailscale exit node refuses to merge and does not start the helper', async ({
  make
}) => {
  const status = exitNodeStatus()
  const h = make({ readTailscaleStatus: async () => status, settings: { enabled: true } })
  await h.controller.start()
  expect(h.launcher.calls).toBe(0)
  expect(h.status()).toBe('exit_node')
  expect(h.controller.state().message).toBe(TAILSCALE_EXIT_NODE_MESSAGE)
  expect(h.stored().enabled).toBe(false)

  await h.controller.setMerging(true)
  expect(h.launcher.calls).toBe(0)
  expect(h.status()).toBe('exit_node')
  expect(h.stored().enabled).toBe(false)
})

test('switching on again once the exit node is off combines and says so', async ({ make }) => {
  let status: string | null = exitNodeStatus()
  const h = make({ readTailscaleStatus: async () => status })
  await h.controller.start()
  await h.controller.setMerging(true)
  expect(h.status()).toBe('exit_node')
  expect(h.stored().enabled).toBe(false)

  // The user turns the exit node off in Tailscale, then the switch back on, as the hint says.
  status = null
  await h.controller.setMerging(true)
  expect(h.launcher.calls).toBe(1)
  expect(h.launcher.fake.view.state).toBe('on')
  expect(h.controller.state()).toMatchObject({
    status: 'on',
    message: null,
    helperState: 'on',
    settings: { enabled: true }
  })
  expect(h.pushes.at(-1)?.status).toBe('on')
})

test('a metered or capped network is left out of merging only when that option is on', async ({
  make
}) => {
  const h = make()
  await h.controller.start()
  await h.controller.setMerging(true)
  await h.controller.syncLimitedNetworks({
    en0: { metered: true, excludeWhenLimited: false, used: 50, dataLimit: 10 },
    en7: { metered: false, excludeWhenLimited: true, used: 3, dataLimit: 10 }
  })
  expect(h.launcher.fake.view.excluded).toEqual([])
  expect(h.controller.state().limited).toEqual({})

  await h.controller.syncLimitedNetworks({
    en0: { metered: true, excludeWhenLimited: true, used: 0 }
  })
  await expect.poll(() => h.launcher.fake.view.excluded).toEqual(['en0'])
  expect(h.controller.state().limited).toEqual({ en0: 'metered' })
  expect(h.stored().excluded).toEqual([])

  await h.controller.syncLimitedNetworks({
    en0: { metered: false, excludeWhenLimited: true, dataLimit: 100, used: 100 }
  })
  expect(h.controller.state().limited).toEqual({ en0: 'cap' })
  expect(h.launcher.fake.view.excluded).toEqual(['en0'])

  await h.controller.syncLimitedNetworks({
    en0: { metered: false, excludeWhenLimited: true, dataLimit: 100, used: 40 }
  })
  await expect.poll(() => h.launcher.fake.view.excluded).toEqual([])
  expect(h.controller.state().limited).toEqual({})
})

test('turning a network back on does not keep a later data cap from leaving it out', async ({
  make
}) => {
  const h = make()
  await h.controller.start()
  await h.controller.setMerging(true)
  await h.controller.setNetwork('en0', false)
  await h.controller.setNetwork('en0', true)
  await h.controller.syncLimitedNetworks({
    en0: { metered: false, excludeWhenLimited: true, dataLimit: 100, used: 100 }
  })
  await expect.poll(() => h.launcher.fake.view.excluded).toEqual(['en0'])
  expect(h.controller.state().limited).toEqual({ en0: 'cap' })

  await h.controller.setNetwork('en0', true)
  expect(h.controller.state().limited).toEqual({})
  await h.controller.syncLimitedNetworks({
    en0: { metered: false, excludeWhenLimited: true, dataLimit: 100, used: 100 }
  })
  expect(h.controller.state().limited).toEqual({})
  expect(h.launcher.fake.view.excluded).toEqual([])
})

test.describe('shutdown', () => {
  test('shutdown tells the helper to quit and waits for it', async ({ make }) => {
    const h = make()
    await h.controller.start()
    await h.controller.setMerging(true)
    await h.controller.shutdown()
    expect((await h.launcher.processes[0].exited).code).toBe(0)
    expect(h.launcher.fake.view.exited).toBe(true)
  })

  test('a helper that ignores quit is killed within the budget', async ({ make }) => {
    const h = make({ timing: { quitTimeoutMs: 200 } })
    await h.controller.start()
    await h.controller.setMerging(true)
    h.launcher.fake.holdNext('quit')
    const started = Date.now()
    await h.controller.shutdown()
    expect(Date.now() - started).toBeLessThan(1500)
    expect((await h.launcher.processes[0].exited).code).toBeNull()
  })

  test('commands after shutdown do nothing', async ({ make }) => {
    const h = make()
    await h.controller.start()
    await h.controller.shutdown()
    await h.controller.setMerging(true)
    expect(h.launcher.calls).toBe(0)
  })
})
