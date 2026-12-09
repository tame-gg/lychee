import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect, test as base } from '@playwright/test'
import {
  LINUX_ROOT_CONTROL,
  LINUX_SYSTEM_HELPER,
  MAC_CONTROL,
  MAC_HELPER,
  NativeLauncher
} from '../src/main/network/merge/elevate'
import { mountOf, parseMountinfo, STAGE_PREFIX } from '../src/main/network/merge/linuxStage'
import {
  MAC_CONTROL_DIR,
  MAC_LAUNCH_ARGS,
  MAC_LOCK,
  MAC_SUDOERS,
  macRemoveShellScript,
  macSudoersContent,
  shellQuote
} from '../src/main/network/merge/macInstall'
import { STOPPED_MESSAGE } from '../src/main/network/merge/mergeController'
import type { MergeState } from '../src/shared/types'
import {
  adapterExists,
  buildHelper,
  CAPTURE_ROUTES,
  captureRoutes,
  DOWNLOAD_URL,
  downloads,
  helperEnvironment,
  helperProcesses,
  helperVersion,
  HELPER_VERSION,
  hostTarget,
  httpStatus,
  installed,
  Lab,
  LINUX_TUN,
  policyRules,
  probesSettled,
  processCommand,
  processGone,
  processOwner,
  REPO_ROOT,
  routesVia,
  severable,
  stopHelpers,
  sudo,
  sudoOk,
  usableAdapters,
  within,
  type Session
} from './netd/realHelper'

// Lychee's own path to system-wide merging against the real lychee-netd: NativeLauncher starts the
// helper as the app does, and MergeController drives it through NetdClient (the switch, hello, on,
// stats and the pushes to the window, a crash and Repair network, a restart that reattaches, and
// shutdown). The TUN adapter and its routes are read from the OS.
//
// It changes this machine's routing and runs commands as root, so it runs only with
// LYCHEE_E2E_REAL_NETD=1, as a normal user with passwordless sudo (`sudo -n true` must work from a
// process without a terminal, so on a Mac a cached password is not enough), and with no Lychee
// helper running. Downloads come from speed.cloudflare.com unless LYCHEE_E2E_DOWNLOAD_URL names
// another large file.
//
// One usable uplink is enough (a CI runner): autopause is then held and the check that every uplink
// carries flows covers that one. With two or more, autopause must arm and each of them must take
// flows. LYCHEE_E2E_REAL_NETD_UPLINKS=2 fails a run that finds fewer than two.
//
// Linux: pkexec is replaced by a shim that runs the helper through sudo with PKEXEC_UID set, as
// pkexec would. Capability mode installs a setcap copy of the helper as a deb or rpm does.
// LYCHEE_E2E_APPIMAGE=<path to a built AppImage> adds the AppImage test.
//
// macOS: the one-time setup runs through sudo instead of the administrator prompt. It writes
// /etc/sudoers.d/lychee-netd and /Library/PrivilegedHelperTools/gg.tame.lychee.netd, and each test
// removes them again. The tests refuse to start when either already exists, rather than replace a
// real install.
//
//   Linux: npm run build && LYCHEE_E2E_REAL_NETD=1 LYCHEE_E2E_SKIP_BUILD=1 xvfb-run npx playwright test e2e/netdReal.spec.ts
//   macOS: LYCHEE_E2E_REAL_NETD=1 npx playwright test e2e/netdReal.spec.ts

const BUILD_TIMEOUT_MS = 10 * 60_000
const SETTLE_TIMEOUT_MS = 45_000
const STOP_TIMEOUT_MS = 10_000
// How long a helper whose client went away without quit keeps serving (spec 10.3).
const HELPER_GRACE_MS = 10_000
const PARALLEL_DOWNLOADS = 8
const DOWNLOAD_SECONDS = 20
const MIN_UPLINKS = Math.max(1, Number(process.env.LYCHEE_E2E_REAL_NETD_UPLINKS ?? '1') || 1)

// Set once the machine was found with no helper running and nothing installed, so whatever a
// helper process or an install exists at the end belongs to these tests and may be removed.
let machineClean = false

const test = base.extend<{ lab: Lab }>({
  // eslint-disable-next-line no-empty-pattern
  lab: async ({}, use, testInfo) => {
    const lab = new Lab()
    await use(lab)
    await lab.close()
    if (machineClean) await stopHelpers(lab.log('cleanup'))
    await testInfo.attach('lychee-netd.log', {
      body: lab.lines.join('\n'),
      contentType: 'text/plain'
    })
  }
})

// One helper at a time: the tests share the machine's routing and the helper's lock.
test.describe.configure({ mode: 'default', timeout: 240_000 })
test.skip(
  process.env.LYCHEE_E2E_REAL_NETD !== '1',
  'starts the real lychee-netd with sudo and changes routing; set LYCHEE_E2E_REAL_NETD=1 to run it'
)

async function checkMachine(tools: string[]): Promise<void> {
  expect(
    process.getuid?.(),
    'run this as a normal user with passwordless sudo, not as root'
  ).not.toBe(0)
  for (const tool of tools) expect(await installed(tool), `${tool} is not installed`).toBe(true)
  expect(
    (await sudo(['true'])).code,
    'sudo asks for a password; this test needs passwordless sudo (`sudo -n true` must succeed)'
  ).toBe(0)
  expect(
    await helperProcesses(),
    'a lychee-netd is already running; quit Lychee and wait for its helper to exit'
  ).toEqual([])
}

function helperPid(lab: Lab, state: MergeState): number {
  expect(state.helper, lab.explain(state)).not.toBeNull()
  return (state.helper as NonNullable<MergeState['helper']>).pid
}

function tunName(lab: Lab, state: MergeState): string {
  expect(state.tun?.open, `the TUN adapter is open; ${lab.explain(state)}`).toBe(true)
  return state.tun?.name ?? ''
}

// Merging is on and traffic goes through the helper. Once every adapter has had its internet
// check, autopause is armed with two or more usable adapters and held with one. During parallel
// downloads every usable adapter takes new flows (total_flows counts every flow it ever took), and
// some push reports inbound traffic. A tick where only one adapter moves data is fine.
async function checkMerging(lab: Lab, session: Session): Promise<void> {
  const { controller, pushes } = session
  await expect
    .poll(() => probesSettled(controller.state()), {
      message: 'every present adapter finished its internet check',
      timeout: SETTLE_TIMEOUT_MS
    })
    .toBe(true)
  const settled = controller.state()
  const usable = usableAdapters(settled).map((adapter) => adapter.name)
  const others = settled.adapters
    .filter((adapter) => !usable.includes(adapter.name))
    .map((adapter) => `${adapter.name} (${adapter.state}/${adapter.state6})`)
  const skipped = settled.skipped.map((entry) => `${entry.name}: ${entry.reason}`)
  console.log(
    `usable adapters: ${usable.join(', ') || 'none'}; not usable: ${others.join(', ') || 'none'}; skipped: ${skipped.join(', ') || 'none'}`
  )
  expect(
    usable.length,
    `usable adapters: ${usable.join(', ') || 'none'} (want ${MIN_UPLINKS} or more)`
  ).toBeGreaterThanOrEqual(MIN_UPLINKS)
  if (usable.length >= 2) {
    await expect
      .poll(() => controller.state().autopause?.status, {
        message: 'autopause arms once two adapters are usable',
        timeout: 15_000
      })
      .toBe('armed')
  } else {
    test.info().annotations.push({
      type: 'uplinks',
      description: `one usable adapter (${usable[0]}): the two-uplink check did not run`
    })
    expect(settled.autopause?.status, 'autopause with one usable adapter').toBe('held')
  }
  expect(controller.state().status, lab.explain(controller.state())).toBe('on')

  const start = controller.state()
  const before = new Map(start.adapters.map((adapter) => [adapter.name, adapter.total_flows]))
  const mark = pushes.mark()
  await downloads(DOWNLOAD_URL, PARALLEL_DOWNLOADS, DOWNLOAD_SECONDS)
  const idle = (): string[] => {
    const now = controller.state()
    return usable.filter((name) => {
      const flows = now.adapters.find((adapter) => adapter.name === name)?.total_flows ?? 0
      return flows <= (before.get(name) ?? 0)
    })
  }
  await expect
    .poll(idle, { message: 'usable adapters that took no new flow', timeout: 10_000 })
    .toEqual([])

  const pushed = pushes.since(mark)
  const after = controller.state()
  const evidence = after.adapters.map((adapter) => {
    const peak = Math.max(
      0,
      ...pushed.map(
        (state) => state.adapters.find((a) => a.name === adapter.name)?.link_in_bps ?? 0
      )
    )
    const added = adapter.total_flows - (before.get(adapter.name) ?? adapter.total_flows)
    return (
      `${adapter.name}${usable.includes(adapter.name) ? '' : ' (not usable)'}: ` +
      `total_flows ${adapter.total_flows} (+${added}), failed_flows ${adapter.failed_flows}, ` +
      `bytes_in ${adapter.bytes_in}, peak link_in_bps ${peak}`
    )
  })
  console.log(
    `after ${PARALLEL_DOWNLOADS} parallel downloads:\n  ${evidence.join('\n  ')}\n  ` +
      `peak totals.link_in_bps ${Math.max(0, ...pushed.map((state) => state.totals?.link_in_bps ?? 0))}`
  )
  test.info().annotations.push({ type: 'adapters', description: evidence.join('; ') })
  expect(
    pushed.some((state) => (state.totals?.link_in_bps ?? 0) > 0),
    'some push during the downloads reports totals.link_in_bps > 0'
  ).toBe(true)
  expect(after.status, lab.explain(after)).toBe('on')
}

// After shutdown the helper has exited (0, since quit was acknowledged), its adapter and the
// capture routes are gone, and the internet works without it.
async function checkStopped(session: Session, pid: number, adapter: string): Promise<void> {
  await expect
    .poll(() => processGone(pid), { message: `helper ${pid} exits`, timeout: STOP_TIMEOUT_MS })
    .toBe(true)
  for (const { process: launched } of session.launcher.launched) {
    const exit = launched.exit ?? (await within(launched.exited, STOP_TIMEOUT_MS))
    expect(exit?.code, `exit of the launched process ${launched.pid ?? '?'}`).toBe(0)
  }
  await expect
    .poll(() => adapterExists(adapter), {
      message: `${adapter} is removed`,
      timeout: STOP_TIMEOUT_MS
    })
    .toBe(false)
  await expect
    .poll(() => captureRoutes(), { message: 'capture routes left', timeout: STOP_TIMEOUT_MS })
    .toEqual([])
  expect(await httpStatus(), 'HTTPS with the helper gone').toBe('200')
}

// The launched process exited 0, as the helper does after its shutdown sequence (spec 10.4): sudo
// and pkexec pass on the helper's exit, and a helper killed by a signal, such as SIGPIPE from a
// stderr nobody reads, shows that signal here instead.
async function checkExitedCleanly(session: Session): Promise<void> {
  for (const { process: launched } of session.launcher.launched) {
    const exit = launched.exit ?? (await within(launched.exited, STOP_TIMEOUT_MS))
    expect(exit, `exit of the launched process ${launched.pid ?? '?'}`).toEqual({
      code: 0,
      signal: null
    })
  }
}

// Lychee dies without sending quit while it merges: its control connections and its end of the
// helper's stderr pipe close together. The helper sees the connection drop, logs it to that
// stderr and starts its grace period. It must still be running a second later.
async function lycheeDies(
  lab: Lab,
  session: Session,
  link: ReturnType<typeof severable>,
  pid: number
): Promise<void> {
  link.sever(session.launcher.launched)
  await expect.poll(() => session.controller.state().status).toBe('reconnecting')
  await sleep(1000)
  expect(
    processGone(pid),
    `helper ${pid} outlives the Lychee that launched it; ${lab.lines.slice(-10).join('\n')}`
  ).toBe(false)
}

// A controller as a Lychee that is about to die makes one. A dead Lychee never stops its helper,
// so this controller keeps trying to reconnect for longer than the test runs: it must not end the
// helper by giving up on it.
function doomedSession(
  lab: Lab,
  name: string,
  launcher: NativeLauncher
): { session: Session; link: ReturnType<typeof severable> } {
  const link = severable()
  const session = lab.session(name, launcher, {
    connect: link.connect,
    timing: { graceMs: 120_000 }
  })
  return { session, link }
}

// A Lychee that dies without sending quit leaves its helper serving through its grace period (spec
// 10.3). The next Lychee, with the switch saved on, reattaches to that helper: no launch, so no
// prompt, and the same instance.
async function checkReattach(
  lab: Lab,
  makeLauncher: () => NativeLauncher,
  controlPath: string
): Promise<void> {
  const { session: first, link } = doomedSession(lab, 'first', makeLauncher())
  await first.controller.start()
  await first.controller.setMerging(true)
  const on = first.controller.state()
  expect(on.status, lab.explain(on)).toBe('on')
  expect(first.launcher.launched).toHaveLength(1)
  const pid = helperPid(lab, on)
  const instance = on.helper?.instance
  expect(instance, lab.explain(on)).toBeTruthy()
  // Until the helper has started its grace period, it would answer a new hello with busy.
  await lycheeDies(lab, first, link, pid)

  const second = lab.session('second', makeLauncher(), { settings: { enabled: true } })
  await second.controller.start()
  const state = second.controller.state()
  expect(state.status, lab.explain(state)).toBe('on')
  expect(second.launcher.calls, 'the second controller launched nothing').toBe(0)
  expect(state.helper).toMatchObject({ pid, instance })
  expect(
    lab.logged(`second: reattached to the running network helper at ${controlPath} (pid ${pid})`),
    lab.explain(state)
  ).toBe(true)
  const tun = tunName(lab, state)
  await expect.poll(() => routesVia(tun)).toEqual(expect.arrayContaining(CAPTURE_ROUTES))

  await second.controller.shutdown()
  await expect
    .poll(() => processGone(pid), { message: `helper ${pid} exits`, timeout: STOP_TIMEOUT_MS })
    .toBe(true)
  await checkExitedCleanly(first)
  await expect
    .poll(() => captureRoutes(), { message: 'capture routes left', timeout: STOP_TIMEOUT_MS })
    .toEqual([])
}

// A Lychee that dies and is not started again leaves its helper to finish its grace period, run
// its shutdown sequence and exit 0 by itself (spec 10.3 rule 5): its adapter and routes go, and on
// Linux its policy rules, which only that sequence or a later helper removes.
async function checkGraceShutdown(lab: Lab, makeLauncher: () => NativeLauncher): Promise<void> {
  const { session, link } = doomedSession(lab, 'lychee', makeLauncher())
  await session.controller.start()
  await session.controller.setMerging(true)
  const on = session.controller.state()
  expect(on.status, lab.explain(on)).toBe('on')
  expect(session.launcher.launched).toHaveLength(1)
  const pid = helperPid(lab, on)
  const tun = tunName(lab, on)
  await expect.poll(() => routesVia(tun)).toEqual(expect.arrayContaining(CAPTURE_ROUTES))
  if (process.platform === 'linux') {
    expect(await policyRules(), 'policy rules while merging').not.toEqual([])
  }

  await lycheeDies(lab, session, link, pid)
  await expect
    .poll(() => processGone(pid), {
      message: `helper ${pid} exits once its grace period is over`,
      timeout: HELPER_GRACE_MS + STOP_TIMEOUT_MS
    })
    .toBe(true)
  await checkExitedCleanly(session)
  await expect
    .poll(() => adapterExists(tun), { message: `${tun} is removed`, timeout: STOP_TIMEOUT_MS })
    .toBe(false)
  expect(await captureRoutes(), 'capture routes left after the grace period').toEqual([])
  if (process.platform === 'linux') {
    expect(await policyRules(), 'policy rules left after the grace period').toEqual([])
  }
  expect(await httpStatus(), 'HTTPS with the helper gone').toBe('200')
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function runnable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

test.describe('Linux', () => {
  test.skip(process.platform !== 'linux', 'Linux only')

  let binary = ''
  let work = ''
  let runtimeDir = ''
  let shim = ''
  let shimLog = ''

  // A NativeLauncher as Lychee makes one, with pkexec replaced by the sudo shim. XDG_RUNTIME_DIR
  // is a private 0700 directory, so the launcher first tries the helper without privileges, as
  // for a capability install, and gets exit 3 before it calls pkexec.
  function pkexecLauncher(lab: Lab): NativeLauncher {
    return new NativeLauncher(
      helperEnvironment({ env: { ...process.env, XDG_RUNTIME_DIR: runtimeDir } }),
      lab.log('launcher'),
      { pkexec: () => shim }
    )
  }

  // Each command line the shim was run with, split into its arguments.
  function shimCalls(): string[][] {
    if (!existsSync(shimLog)) return []
    return readFileSync(shimLog, 'utf8')
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => line.split('\t'))
  }

  // A new private directory on a mount that has none of the `unusable` options: the system
  // temporary directory, or else test-results in the checkout. The shim must be able to run, and
  // the kernel ignores file capabilities on a nosuid mount.
  function scratchDirectory(prefix: string, unusable: string[]): string {
    const mounts = parseMountinfo(readFileSync('/proc/self/mountinfo', 'utf8'))
    const bases = [tmpdir(), join(REPO_ROOT, 'test-results')]
    for (const parent of bases) {
      mkdirSync(parent, { recursive: true })
      const options = mountOf(realpathSync(parent), mounts)?.options ?? []
      if (unusable.some((option) => options.includes(option))) continue
      return mkdtempSync(join(parent, prefix))
    }
    throw new Error(`no mount without ${unusable.join(' or ')} under ${bases.join(' or ')}`)
  }

  test.beforeAll(async () => {
    test.setTimeout(BUILD_TIMEOUT_MS)
    await checkMachine(['ip', 'curl', 'pgrep', 'ps'])
    machineClean = true
    binary = await buildHelper()
    // Short, so the socket path in it stays within the 108 bytes a Unix socket path may have.
    runtimeDir = mkdtempSync(join(tmpdir(), 'lychee-netd-xdg-'))
    work = scratchDirectory('lychee-netd-shim-', ['noexec'])
    shimLog = join(work, 'pkexec.log')
    shim = join(work, 'pkexec')
    writeFileSync(
      shim,
      [
        '#!/bin/sh',
        '# Stands in for pkexec: runs the command as root through passwordless sudo, with',
        '# PKEXEC_UID set to the caller as pkexec sets it. Each command line is logged, tab separated.',
        `IFS="$(printf '\\t')"`,
        `printf '%s\\n' "$*" >> ${shellQuote(shimLog)}`,
        'exec sudo -n env "PKEXEC_UID=$(id -u)" "$@"',
        ''
      ].join('\n'),
      { mode: 0o700 }
    )
  })

  test.afterAll(async () => {
    test.setTimeout(120_000)
    if (machineClean) {
      const lab = new Lab()
      await stopHelpers(lab.log('cleanup'))
      // Rules a crash left behind go with Repair network, as they do in the app.
      if ((await policyRules()).length > 0) {
        const session = lab.session('cleanup', pkexecLauncher(lab))
        await session.controller.repair().catch((error: unknown) => {
          lab.log('cleanup')(`repair failed: ${String(error)}`)
        })
        await lab.close()
        await stopHelpers(lab.log('cleanup'))
      }
      if (lab.lines.length > 0) console.log(lab.lines.join('\n'))
    }
    for (const dir of [work, runtimeDir]) if (dir) rmSync(dir, { recursive: true, force: true })
  })

  test('pkexec: the switch starts the helper as root, it merges, and shutdown leaves nothing', async ({
    lab
  }) => {
    const session = lab.session('controller', pkexecLauncher(lab))
    const { controller } = session
    await controller.start()
    expect(controller.state().status).toBe('off')
    expect(session.launcher.calls, 'nothing is launched while the switch is off').toBe(0)

    await controller.setMerging(true)
    const on = controller.state()
    expect(on.status, lab.explain(on)).toBe('on')
    expect(on.helper).toMatchObject({ version: HELPER_VERSION, os: 'linux' })
    expect(on.helper?.capabilities).toContain('link_counters')
    expect(session.launcher.launched.map((launched) => launched.path)).toEqual([LINUX_ROOT_CONTROL])
    // The capability probe ran first and exited 3; pkexec then ran the helper itself, whose
    // self-check refuses a user-writable binary unless pkexec started it.
    expect(lab.logged('needs root or CAP_NET_ADMIN'), lab.explain(on)).toBe(true)
    expect(lab.logged('started with pkexec'), lab.explain(on)).toBe(true)
    expect(shimCalls().at(-1)).toEqual([binary, 'serve', '--control', LINUX_ROOT_CONTROL])
    const pid = helperPid(lab, on)
    expect(await processOwner(pid), 'the helper runs as root').toBe(0)
    expect(tunName(lab, on)).toBe(LINUX_TUN)
    await expect.poll(() => routesVia(LINUX_TUN)).toEqual(expect.arrayContaining(CAPTURE_ROUTES))

    await checkMerging(lab, session)

    await controller.shutdown()
    await checkStopped(session, pid, LINUX_TUN)
  })

  // The TUN adapter and its routes go with a helper that dies; its policy rules stay (spec 10.5).
  // The helper Repair network starts removes them as it starts, before its control socket exists
  // and so before Repair network's `cleanup` reaches it. `cleanup` itself is checked with a rule of
  // exactly the shape the helper owns, added while that helper runs: the next Repair network, sent
  // to the same helper, removes it.
  test('kill -9: the helper is reported stopped, and the helper Repair network starts clears what it left', async ({
    lab
  }) => {
    const session = lab.session('controller', pkexecLauncher(lab))
    const { controller, pushes } = session
    await controller.start()
    await controller.setMerging(true)
    const on = controller.state()
    expect(on.status, lab.explain(on)).toBe('on')
    const pid = helperPid(lab, on)
    await expect.poll(() => routesVia(LINUX_TUN)).toEqual(expect.arrayContaining(CAPTURE_ROUTES))
    expect(await policyRules(), 'policy rules while merging').not.toEqual([])

    const mark = pushes.mark()
    await sudoOk(['kill', '-KILL', String(pid)])
    const stopped = await pushes.waitForState((state) => state.status === 'stopped', 30_000, mark)
    expect(stopped.message).toContain(STOPPED_MESSAGE)
    expect(stopped).toMatchObject({
      helper: null,
      tun: { open: false },
      totals: { link_in_bps: 0, active_flows: 0 },
      settings: { enabled: true }
    })
    expect(processGone(pid)).toBe(true)
    const left = await policyRules()
    lab.log('test')(`policy rules after the crash: ${left.join(' | ') || 'none'}`)
    lab.log('test')(`HTTPS after the crash: ${await httpStatus()}`)
    expect(left, 'kill -9 leaves the policy rules behind').not.toEqual([])

    // Repair network is available only with the switch off, so it goes off first, as the user
    // would turn it.
    await controller.setMerging(false)
    const repairMark = lab.lines.length
    await controller.repair()
    expect(session.launcher.calls, 'Repair network started a new helper').toBe(2)
    // What the startup cleanup removes is logged to stderr only, which the launcher reads, and
    // before the control socket exists, so before the controller logs its session ready. The
    // lines of a `cleanup` command come later: after session ready, as Repair network sends it
    // only then. Lines from before Repair network, such as the first helper's, are left out.
    const repairLines = lab.lines.slice(repairMark)
    const repairLog = repairLines.join('\n')
    const ready = repairLines.findIndex((line) => line.includes(' controller: session ready ('))
    const removed = repairLines.findIndex((line) =>
      / launcher: cleanup: removed ip -[46] rule pref 3270[01] /.test(line)
    )
    expect(ready, `the repairing session is ready; ${repairLog}`).not.toBe(-1)
    expect(removed, `the repairing helper removes the rules; ${repairLog}`).not.toBe(-1)
    expect(removed, `the repairing helper removes them as it starts; ${repairLog}`).toBeLessThan(
      ready
    )
    expect(await policyRules(), 'policy rules left after Repair network').toEqual([])
    expect(await captureRoutes(), 'capture routes left after Repair network').toEqual([])
    expect(await adapterExists(LINUX_TUN)).toBe(false)
    expect(await httpStatus(), 'HTTPS after Repair network').toBe('200')

    // Protocol 108 (0x6c) marks the rules the helper adds, and the only ones it removes.
    const rule = 'pref 32700 from all lookup main suppress_prefixlength 1 protocol 108'
    await sudoOk(['ip', '-4', 'rule', 'add', ...rule.split(' ')])
    expect(await policyRules(), 'the rule the test added').toHaveLength(1)
    const before = lab.lines.length
    await controller.repair()
    expect(session.launcher.calls, 'Repair network reused the running helper').toBe(2)
    expect(await policyRules(), 'policy rules left after cleanup').toEqual([])
    await expect
      .poll(
        () =>
          lab.lines
            .slice(before)
            .some((line) =>
              line.includes(
                'cleanup: removed ip -4 rule pref 32700 from all lookup main suppress_prefixlength 1'
              )
            ),
        { message: 'cleanup logs the rule it removed' }
      )
      .toBe(true)

    const repairer = helperPid(lab, controller.state())
    await controller.shutdown()
    await expect
      .poll(() => processGone(repairer), { message: 'the repairing helper exits' })
      .toBe(true)
  })

  test('capability mode: a setcap helper serves $XDG_RUNTIME_DIR/lychee/netd.sock without pkexec', async ({
    lab
  }) => {
    expect(
      (await sudo(['/bin/sh', '-c', 'command -v setcap'])).code,
      'setcap is not installed (libcap2-bin or libcap)'
    ).toBe(0)
    const root = scratchDirectory('lychee-netd-cap-', ['nosuid', 'noexec'])
    try {
      // As the deb and rpm install it: root-owned, runnable by the user's group only, with
      // the capabilities that let it run without root.
      const copy = join(root, 'build', 'netd', hostTarget(), 'lychee-netd')
      mkdirSync(dirname(copy), { recursive: true })
      const group = String(process.getgid?.() ?? 0)
      await sudoOk(['install', '-o', '0', '-g', group, '-m', '0750', binary, copy])
      await sudoOk(['setcap', 'cap_net_admin,cap_net_raw+ep', copy])

      const launcher = new NativeLauncher(
        helperEnvironment({ appRoot: root, env: { ...process.env, XDG_RUNTIME_DIR: runtimeDir } }),
        lab.log('launcher'),
        { pkexec: () => null }
      )
      const session = lab.session('controller', launcher)
      const calls = shimCalls().length
      await session.controller.start()
      await session.controller.setMerging(true)
      const on = session.controller.state()
      expect(on.status, lab.explain(on)).toBe('on')
      const socket = join(runtimeDir, 'lychee', 'netd.sock')
      expect(session.launcher.launched.map((launched) => launched.path)).toEqual([socket])
      expect(lstatSync(socket).isSocket()).toBe(true)
      expect(shimCalls()).toHaveLength(calls)
      const pid = helperPid(lab, on)
      expect(session.launcher.launched[0].process.pid, 'no wrapper process').toBe(pid)
      expect(await processOwner(pid), 'the helper runs as this user').toBe(process.getuid?.())
      expect(tunName(lab, on)).toBe(LINUX_TUN)
      await expect.poll(() => routesVia(LINUX_TUN)).toEqual(expect.arrayContaining(CAPTURE_ROUTES))

      await session.controller.shutdown()
      await checkStopped(session, pid, LINUX_TUN)
      expect(existsSync(socket), 'the helper removes its socket').toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('AppImage: pkexec runs a copy of the helper staged outside the FUSE mount', async ({
    lab
  }) => {
    const appImage = process.env.LYCHEE_E2E_APPIMAGE ?? ''
    test.skip(!appImage, 'set LYCHEE_E2E_APPIMAGE to a built AppImage to run this')
    test.skip(
      runnable(LINUX_SYSTEM_HELPER),
      `${LINUX_SYSTEM_HELPER} from a deb or rpm install would be used instead`
    )
    const mount = spawn(appImage, ['--appimage-mount'], { stdio: ['ignore', 'pipe', 'pipe'] })
    const ended = new Promise<boolean>((resolve) => mount.once('close', () => resolve(true)))
    mount.stderr.on('data', (chunk: Buffer) => lab.log('appimage')(String(chunk).trim()))
    try {
      const point = await new Promise<string>((resolve, reject) => {
        let output = ''
        const timer = setTimeout(
          () => reject(new Error(`${appImage} --appimage-mount printed no mount point`)),
          30_000
        )
        mount.stdout.on('data', (chunk: Buffer) => {
          output += String(chunk)
          if (!output.includes('\n')) return
          clearTimeout(timer)
          resolve(output.split('\n')[0].trim())
        })
        mount.once('error', reject)
        mount.once('close', (code) =>
          reject(new Error(`${appImage} --appimage-mount exited with ${code}`))
        )
      })
      const resources = join(point, 'resources')
      const mounted = join(resources, 'helper', 'lychee-netd')
      const version = await helperVersion(mounted)
      expect(version, `${mounted} reports a version`).not.toBeNull()
      const rootRead = await sudo(['test', '-r', mounted])
      lab.log('test')(`root ${rootRead.code === 0 ? 'can' : 'cannot'} read ${mounted}`)

      const launcher = new NativeLauncher(
        helperEnvironment({
          packaged: true,
          resourcesPath: resources,
          appRoot: join(resources, 'app.asar'),
          helperVersion: version ?? '',
          env: {
            ...process.env,
            XDG_RUNTIME_DIR: runtimeDir,
            APPIMAGE: appImage,
            APPDIR: point
          }
        }),
        lab.log('launcher'),
        { pkexec: () => shim }
      )
      const session = lab.session('controller', launcher, { helperVersion: version ?? '' })
      const calls = shimCalls().length
      await session.controller.start()
      await session.controller.setMerging(true)
      const on = session.controller.state()
      expect(on.status, lab.explain(on)).toBe('on')

      const ran = shimCalls().slice(calls)
      expect(ran).toHaveLength(1)
      const [target, ...args] = ran[0]
      expect(args).toEqual(['serve', '--control', LINUX_ROOT_CONTROL])
      expect(target.startsWith(`${point}/`), `pkexec was given ${target}, inside ${point}`).toBe(
        false
      )
      expect(basename(target)).toBe(`${STAGE_PREFIX}${version}`)
      expect(sha256(target), 'the staged copy has the bundled helper bytes').toBe(sha256(mounted))
      const pid = helperPid(lab, on)
      const tun = tunName(lab, on)
      await expect.poll(() => routesVia(tun)).toEqual(expect.arrayContaining(CAPTURE_ROUTES))

      await session.controller.shutdown()
      await checkStopped(session, pid, tun)
    } finally {
      mount.kill('SIGTERM')
      if (!(await within(ended, 5000))) mount.kill('SIGKILL')
    }
  })

  test('a restarted controller reattaches to the helper the last session left running', async ({
    lab
  }) => {
    await checkReattach(lab, () => pkexecLauncher(lab), LINUX_ROOT_CONTROL)
  })

  test('a helper whose Lychee died shuts down by itself when its grace period ends', async ({
    lab
  }) => {
    await checkGraceShutdown(lab, () => pkexecLauncher(lab))
  })
})

test.describe('macOS', () => {
  test.skip(process.platform !== 'darwin', 'macOS only')

  let binary = ''

  // A NativeLauncher as Lychee makes one. Its setup step's administrator prompt is answered by
  // passwordless sudo; everything else, the launch through `sudo -n` included, is unchanged.
  function macLauncher(lab: Lab): NativeLauncher {
    return new NativeLauncher(helperEnvironment(), lab.log('launcher'), {
      runAsAdmin: async (script) => {
        const result = await sudo(['/bin/sh', '-c', script], 60_000)
        return { code: result.code, stderr: result.stderr }
      }
    })
  }

  async function install(launcher: NativeLauncher): Promise<void> {
    expect(launcher.install, 'the macOS launcher has a setup step').toBeDefined()
    expect(await launcher.install?.()).toEqual({ kind: 'installed' })
    const helper = lstatSync(MAC_HELPER)
    expect({
      file: helper.isFile(),
      uid: helper.uid,
      gid: helper.gid,
      mode: helper.mode & 0o7777
    }).toEqual({ file: true, uid: 0, gid: 0, mode: 0o755 })
    expect(
      readFileSync(MAC_HELPER).equals(readFileSync(binary)),
      `${MAC_HELPER} is the build`
    ).toBe(true)
    const rule = lstatSync(MAC_SUDOERS)
    expect({ file: rule.isFile(), uid: rule.uid, gid: rule.gid, mode: rule.mode & 0o7777 }).toEqual(
      { file: true, uid: 0, gid: 0, mode: 0o440 }
    )
    expect(await sudoOk(['cat', MAC_SUDOERS])).toBe(macSudoersContent(userInfo().username))
  }

  async function uninstall(launcher: NativeLauncher): Promise<void> {
    expect(await launcher.uninstall?.()).toEqual({ kind: 'removed' })
    for (const path of [MAC_SUDOERS, MAC_HELPER, MAC_CONTROL_DIR, MAC_LOCK]) {
      expect(existsSync(path), `${path} is removed`).toBe(false)
    }
  }

  test.beforeAll(async () => {
    test.setTimeout(BUILD_TIMEOUT_MS)
    await checkMachine(['curl', 'netstat', 'pgrep', 'ps', 'ifconfig'])
    for (const path of [MAC_HELPER, MAC_SUDOERS]) {
      expect(
        existsSync(path),
        `${path} exists and these tests would replace it; remove the network helper in Lychee first`
      ).toBe(false)
    }
    machineClean = true
    binary = await buildHelper()
  })

  test.afterAll(async () => {
    if (!machineClean) return
    const lab = new Lab()
    await stopHelpers(lab.log('cleanup'))
    if ([MAC_SUDOERS, MAC_HELPER, MAC_CONTROL_DIR, MAC_LOCK].some((path) => existsSync(path))) {
      lab.log('cleanup')('removing the helper and the sudoers rule a failed test left')
      const removed = await sudo(['/bin/sh', '-c', macRemoveShellScript()])
      if (removed.code !== 0) lab.log('cleanup')(`removal failed: ${removed.stderr.trim()}`)
    }
    if (lab.lines.length > 0) console.log(lab.lines.join('\n'))
  })

  test('setup installs the helper and its sudoers rule, sudo -n starts it, and removal deletes both', async ({
    lab
  }) => {
    const launcher = macLauncher(lab)
    await test.step('the setup step writes the root-owned helper and the rule', () =>
      install(launcher))
    const session = lab.session('controller', launcher)
    const { controller } = session
    let pid = 0
    let tun = ''
    await test.step('the switch starts the helper through sudo -n', async () => {
      await controller.start()
      await controller.setMerging(true)
      const on = controller.state()
      expect(on.status, lab.explain(on)).toBe('on')
      expect(on.helper).toMatchObject({ version: HELPER_VERSION, os: 'darwin' })
      expect(on.helper?.capabilities).toEqual(
        expect.arrayContaining(['link_counters', 'keep_adapter_on_off'])
      )
      expect(session.launcher.launched.map((launched) => launched.path)).toEqual([MAC_CONTROL])
      const wrapper = session.launcher.launched[0].process.pid ?? 0
      expect(await processCommand(wrapper)).toBe(
        ['/usr/bin/sudo', '-n', MAC_HELPER, ...MAC_LAUNCH_ARGS].join(' ')
      )
      pid = helperPid(lab, on)
      expect(await processOwner(pid), 'the helper runs as root').toBe(0)
      tun = tunName(lab, on)
      expect(tun).toMatch(/^utun\d+$/)
      await expect.poll(() => routesVia(tun)).toEqual(expect.arrayContaining(CAPTURE_ROUTES))
    })
    await test.step('traffic goes through the helper', () => checkMerging(lab, session))
    await test.step('shutdown stops the helper and removes the routes', async () => {
      await controller.shutdown()
      await checkStopped(session, pid, tun)
    })
    await test.step('removal deletes the rule and the helper', () => uninstall(launcher))
  })

  test('the switch sets the helper up, and a restarted controller reattaches to it', async ({
    lab
  }) => {
    // Nothing is installed, so turning the switch on runs the setup step first, as in the app.
    await checkReattach(lab, () => macLauncher(lab), MAC_CONTROL)
    expect(lab.logged('first: setting up the network helper'), lab.lines.join('\n')).toBe(true)
    await uninstall(macLauncher(lab))
  })

  test('a helper whose Lychee died shuts down by itself when its grace period ends', async ({
    lab
  }) => {
    await checkGraceShutdown(lab, () => macLauncher(lab))
    await uninstall(macLauncher(lab))
  })
})
