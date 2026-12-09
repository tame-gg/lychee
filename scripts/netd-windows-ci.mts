// Runs Lychee's Windows helper install for real (L-7): the elevated install from a source path
// with a non-ASCII name, the launch and verify from a filtered token as an unelevated Lychee would
// do them, the Program Files copy as a standard account sees it, `on` with a Wintun adapter
// through native/netd/scripts/windows-smoke.ps1, and the removal. It also checks that the task XML
// Lychee registers is byte for byte the helper's own (platform.TaskXML).
//
// It needs an elevated administrator with UAC off, which is what GitHub's windows-latest runner
// is, plus Go, and the helper built with Wintun: node scripts/build-netd.mjs --target win-x64. It
// creates and deletes the local account lycheeci, and installs and removes the helper under
// %ProgramFiles%\Lychee Network Helper, so run it on a throwaway machine only.
//
//   node --experimental-strip-types scripts/netd-windows-ci.mts
//
// The elevated install runs its script directly instead of through UAC, which has no prompt to
// show on the runner. Everything else is the code Lychee runs: NativeLauncher with the Windows
// launcher, which shipped builds do not use yet.
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type { HelperEnvironment, LaunchedHelper } from '../src/main/network/merge/elevate.ts'
import type { NetdClient as Client } from '../src/main/network/merge/netdClient.ts'
import { netdVersion } from './netd-version.mjs'

// Lychee's sources import each other without file extensions, as the bundler allows; Node needs
// the .ts spelled out.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (/^\.\.?\//.test(specifier) && !/\.[cm]?[jt]s$/.test(specifier)) {
        return nextResolve(`${specifier}.ts`, context)
      }
      throw error
    }
  }
})

const { NativeLauncher } = await import('../src/main/network/merge/elevate.ts')
const { NetdClient } = await import('../src/main/network/merge/netdClient.ts')
const { WindowsError, windowsIdentity } = await import('../src/main/network/merge/windowsPipe.ts')
const {
  WINDOWS_HELPER_FILES,
  POWERSHELL_ARGS,
  WindowsLauncher,
  decodeTaskXml,
  encodedCommand,
  execTool,
  layoutTaskXml,
  powershellEnv,
  powershellPath,
  runPowerShell,
  sha256File,
  systemTool,
  windowsHelperLayout,
  taskXmlLeaves,
  windowsTaskXmlProblem
} = await import('../src/main/network/merge/windowsInstall.ts')

type Layout = ReturnType<typeof windowsHelperLayout>

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const built = join(root, 'build', 'netd', 'win-x64')
const version = (
  JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }
).version
// The version build-netd.mjs stamped into the helper, which Lychee built from this tree requires.
const helperVersion = netdVersion(root) as string
const account = 'lycheeci'
const probeDir = join(process.env.PUBLIC ?? 'C:\\Users\\Public', 'lychee-netd-ci')
const FILTERED_TIMEOUT_MS = 180_000

function pass(message: string): void {
  console.log(`PASS  ${message}`)
}

function log(line: string): void {
  console.log(`      ${line}`)
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function environment(): HelperEnvironment {
  return {
    platform: 'win32',
    arch: 'x64',
    helperVersion,
    packaged: false,
    resourcesPath: join(root, 'resources'),
    appRoot: root,
    env: process.env
  }
}

// The runner is already elevated, so the elevated script runs as it is; on a user's machine the
// same script goes through UAC (elevateWithUac).
async function elevateDirectly(script: string, env: NodeJS.ProcessEnv): Promise<number | null> {
  const outcome = await runPowerShell(execTool, script, env, 5 * 60_000)
  if (outcome.code !== 0) log(`elevated script exited ${outcome.code}: ${outcome.stderr.trim()}`)
  return outcome.code
}

const direct = new WindowsLauncher({ elevate: elevateDirectly })

function ps(command: string, env: NodeJS.ProcessEnv = process.env): string {
  return execFileSync(
    powershellPath(env),
    [...POWERSHELL_ARGS, '-EncodedCommand', encodedCommand(command)],
    { env: powershellEnv(env), encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 }
  )
}

function elevated(): boolean {
  const groups = execFileSync(systemTool(process.env, 'whoami.exe'), ['/groups'], {
    encoding: 'utf8',
    windowsHide: true
  })
  return groups.includes('S-1-16-12288')
}

function queryTask(layout: Layout): string | null {
  const result = spawnSync(
    systemTool(process.env, 'schtasks.exe'),
    ['/Query', '/TN', layout.task, '/XML'],
    {
      windowsHide: true
    }
  )
  return result.status === 0 ? decodeTaskXml(result.stdout) : null
}

function checkTaskXml(sid: string, layout: Layout): void {
  const xml = layoutTaskXml(layout, sid)
  if (/<Triggers|LogonTrigger/.test(xml)) throw new Error(`the task XML has a trigger\n${xml}`)
  const file = join(mkdtempSync(join(tmpdir(), 'lychee-taskxml-')), 'task.xml')
  writeFileSync(file, xml)
  const go = spawnSync(
    'go',
    ['run', './scripts/taskxml_windows.go', '-check', file, sid, layout.exe, layout.control],
    { cwd: join(root, 'native', 'netd'), encoding: 'utf8' }
  )
  rmSync(dirname(file), { recursive: true, force: true })
  if (go.status !== 0) {
    throw new Error(`windowsTaskXml does not match platform.TaskXML: ${go.stderr}${go.stdout}`)
  }
  pass('the task XML has no triggers and matches platform.TaskXML byte for byte')
}

// Copies the built helper, wintun.dll and its license to a folder whose path is not ASCII, as a
// user's profile can be.
function nonAsciiSource(): { work: string; binary: string } {
  const work = mkdtempSync(join(tmpdir(), 'lychée-ci-'))
  const source = join(work, 'José Müller', 'resources', 'helper')
  mkdirSync(source, { recursive: true })
  for (const name of WINDOWS_HELPER_FILES) copyFileSync(join(built, name), join(source, name))
  return { work, binary: join(source, 'lychee-netd.exe') }
}

async function refusesWrongHash(binary: string, layout: Layout): Promise<void> {
  const wrong = new WindowsLauncher({
    elevate: elevateDirectly,
    hashFile: async (path) => (path === binary ? '0'.repeat(64) : sha256File(path))
  })
  const result = await wrong.install(binary, environment(), log)
  if (result.kind !== 'failed' || !/does not match/.test(result.message)) {
    throw new Error(`a wrong helper hash was not refused: ${JSON.stringify(result)}`)
  }
  if (existsSync(layout.dir)) throw new Error(`a refused install still created ${layout.dir}`)
  pass(`a helper with the wrong hash is refused before anything is installed (${result.message})`)
}

async function installs(binary: string, sid: string, layout: Layout): Promise<string> {
  const result = await direct.install(binary, environment(), log)
  if (result.kind !== 'installed') throw new Error(`install failed: ${JSON.stringify(result)}`)
  const hash = await sha256File(join(built, 'lychee-netd.exe'))
  if ((await sha256File(layout.exe)) !== hash) {
    throw new Error(`${layout.exe} is not the built helper`)
  }
  const registered = queryTask(layout)
  if (registered === null) throw new Error(`the task ${layout.task} is not registered`)
  console.log(`      the task as Windows exports it:\n${registered}`)
  // Windows writes an empty <Triggers />; a trigger is an element inside it.
  if (taskXmlLeaves(registered).some((line) => line.startsWith('Task/Triggers/'))) {
    throw new Error('the registered task has a trigger')
  }
  const problem = windowsTaskXmlProblem(registered, layoutTaskXml(layout, sid), layout.task)
  if (problem) throw new Error(problem)
  pass(`installed from a non-ASCII path into ${layout.dir}, task ${layout.task}`)
  return hash as string
}

function password(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  let out = 'Aa1!'
  for (const byte of randomBytes(24)) out += alphabet[byte % alphabet.length]
  return out
}

// The standard account lycheeci lists the folder, reads its ACL, hashes the helper and runs
// `lychee-netd version`, which only works because Users may read and run the copy. It also runs
// `serve`, which must exit 6: a standard account never gets an elevated helper (spec 2.4 rule 7).
function standardAccount(layout: Layout, hash: string): void {
  rmSync(probeDir, { recursive: true, force: true })
  mkdirSync(probeDir, { recursive: true })
  execFileSync(
    systemTool(process.env, 'icacls.exe'),
    [probeDir, '/grant', '*S-1-5-32-545:(OI)(CI)M'],
    {
      windowsHide: true
    }
  )
  const script = join(probeDir, 'as-standard-user.ps1')
  const out = join(probeDir, 'standard-user.json')
  writeFileSync(
    script,
    [
      'param([string]$Dir, [string]$Out)',
      // Continue, so the helper's stderr is not turned into an error before its exit code is read.
      "$ErrorActionPreference = 'Continue'",
      '$report = [ordered]@{}',
      "$exe = Join-Path $Dir 'lychee-netd.exe'",
      "try { $report.files = (@(Get-ChildItem -LiteralPath $Dir -Force -ErrorAction Stop | ForEach-Object { $_.Name }) | Sort-Object) -join ',' } catch { $report.files = 'error: ' + $_ }",
      "try { $report.owner = (Get-Acl -LiteralPath $exe -ErrorAction Stop).Owner } catch { $report.owner = 'error: ' + $_ }",
      "try { $report.hash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant() } catch { $report.hash = 'error: ' + $_ }",
      '$report.version = (& $exe version 2>&1 | Out-String).Trim()',
      "& $exe serve --control '\\\\.\\pipe\\lychee-netd-needs-admin' 2>&1 | Out-Null",
      '$report.serve = $LASTEXITCODE',
      "try { Set-Content -LiteralPath (Join-Path $Dir 'written.txt') -Value x -ErrorAction Stop; $report.write = 'allowed' } catch { $report.write = 'denied' }",
      '$report | ConvertTo-Json | Set-Content -LiteralPath $Out -Encoding UTF8',
      ''
    ].join('\r\n'),
    'utf8'
  )
  const output = ps(
    [
      "$ErrorActionPreference = 'Stop'",
      "Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security')",
      "Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.LocalAccounts')",
      'Start-Service seclogon -ErrorAction SilentlyContinue',
      '$secret = ConvertTo-SecureString $env:LYCHEE_CI_PASS -AsPlainText -Force',
      'if (Get-LocalUser -Name $env:LYCHEE_CI_USER -ErrorAction SilentlyContinue) { Remove-LocalUser -Name $env:LYCHEE_CI_USER }',
      'New-LocalUser -Name $env:LYCHEE_CI_USER -Password $secret -PasswordNeverExpires -UserMayNotChangePassword | Out-Null',
      "if (Get-LocalGroupMember -SID 'S-1-5-32-544' | Where-Object { $_.Name -like ('*\\' + $env:LYCHEE_CI_USER) }) { throw 'the test account is an administrator' }",
      '$credential = New-Object System.Management.Automation.PSCredential ("$env:COMPUTERNAME\\$env:LYCHEE_CI_USER", $secret)',
      "$powershell = Join-Path $PSHOME 'powershell.exe'",
      // Windows PowerShell joins an argument list without quoting it, and the folder has spaces.
      '$arguments = \'-NoProfile -ExecutionPolicy Bypass -File "{0}" -Dir "{1}" -Out "{2}"\' -f $env:LYCHEE_CI_SCRIPT, $env:LYCHEE_CI_DIR, $env:LYCHEE_CI_OUT',
      '$p = Start-Process -FilePath $powershell -Credential $credential -WorkingDirectory $env:LYCHEE_CI_PROBE -WindowStyle Hidden -PassThru -ArgumentList $arguments',
      "if (-not $p.WaitForExit(60000)) { Stop-Process -Id $p.Id -Force; throw 'the standard account did not finish' }",
      'Get-Content -LiteralPath $env:LYCHEE_CI_OUT -Raw'
    ].join('\n'),
    {
      ...process.env,
      LYCHEE_CI_PASS: password(),
      LYCHEE_CI_USER: account,
      LYCHEE_CI_PROBE: probeDir,
      LYCHEE_CI_SCRIPT: script,
      LYCHEE_CI_DIR: layout.dir,
      LYCHEE_CI_OUT: out
    }
  )
  const report = JSON.parse(output.replace(/^\uFEFF/, '')) as Record<string, unknown>
  console.log(`      as ${account}: ${JSON.stringify(report)}`)
  // PowerShell sorts by culture (wintun.dll before wintun-LICENSE.txt), so sort both sides here.
  const seen = String(report.files).split(',').sort().join(',')
  if (seen !== [...WINDOWS_HELPER_FILES].sort().join(',')) {
    throw new Error(`${account} sees ${String(report.files)} in ${layout.dir}`)
  }
  if (String(report.owner).startsWith('error:')) {
    throw new Error(`${account} cannot read the ACL: ${String(report.owner)}`)
  }
  if (report.hash !== hash) {
    throw new Error(`${account} cannot hash the helper: ${String(report.hash)}`)
  }
  if (report.version !== `lychee-netd ${helperVersion}`) {
    throw new Error(`${account} cannot run lychee-netd version: ${String(report.version)}`)
  }
  if (report.serve !== 6) {
    throw new Error(`serve as ${account} exited ${String(report.serve)}, want 6`)
  }
  if (report.write !== 'denied') throw new Error(`${account} can write to ${layout.dir}`)
  pass(`${account} can list, hash and run the helper, cannot change the folder, and serve exits 6`)
}

function removeAccount(): void {
  ps(
    [
      "Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.LocalAccounts')",
      `if (Get-LocalUser -Name '${account}' -ErrorAction SilentlyContinue) { Remove-LocalUser -Name '${account}' }`
    ].join('\n')
  )
}

interface FilteredReport {
  steps: string[]
  error: string
}

// Starts this script again with `runas /trustlevel:0x20000`, a token whose Administrators group is
// deny-only, as in an unelevated Lychee started by a UAC administrator.
async function fromFilteredToken(): Promise<void> {
  const work = mkdtempSync(join(tmpdir(), 'lychee-ci-filtered-'))
  const result = join(work, 'result.json')
  const output = join(work, 'output.txt')
  // cmd.exe holds output.txt open until node has exited, so the parent waits for this file, which
  // cmd.exe writes only after that, before it reads the output or removes the folder.
  const done = join(work, 'done')
  const command = join(work, 'filtered.cmd')
  const self = fileURLToPath(import.meta.url)
  writeFileSync(
    command,
    `@echo off\r\n"${process.execPath}" --experimental-strip-types "${self}" --filtered "${result}" > "${output}" 2>&1\r\necho done> "${done}"\r\n`
  )
  const runas = spawnSync(
    systemTool(process.env, 'runas.exe'),
    ['/trustlevel:0x20000', `${systemTool(process.env, 'cmd.exe')} /c "${command}"`],
    { encoding: 'utf8', windowsHide: true }
  )
  if (runas.status !== 0) throw new Error(`runas failed: ${runas.stdout}${runas.stderr}`)
  const deadline = Date.now() + FILTERED_TIMEOUT_MS
  while (!existsSync(done) && Date.now() < deadline) await sleep(500)
  const printed = existsSync(output) ? readFileSync(output, 'utf8') : ''
  for (const line of printed.split(/\r?\n/).filter(Boolean)) log(`filtered: ${line}`)
  if (!existsSync(done) || !existsSync(result)) taskDiagnostics()
  if (!existsSync(result)) throw new Error('the filtered-token run did not finish')
  const report = JSON.parse(readFileSync(result, 'utf8')) as FilteredReport
  if (report.error) taskDiagnostics()
  try {
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  } catch (error) {
    log(`could not remove ${work}: ${describe(error)}`)
  }
  for (const step of report.steps) pass(`filtered token: ${step}`)
  if (report.error) throw new Error(`filtered token: ${report.error}`)
}

// What Windows says about the helper's task and process, for a run that went wrong.
function taskDiagnostics(): void {
  const script = [
    "Get-ScheduledTask -TaskPath '\\Lychee\\' -ErrorAction SilentlyContinue | ForEach-Object { $i = $_ | Get-ScheduledTaskInfo; '{0} state={1} last={2:x} at={3}' -f $_.TaskName, $_.State, $i.LastTaskResult, $i.LastRunTime }",
    "Get-CimInstance Win32_Process -Filter \"Name='lychee-netd.exe'\" | ForEach-Object { 'process {0} session={1} {2}' -f $_.ProcessId, $_.SessionId, $_.CommandLine }",
    "Get-ChildItem '\\\\.\\pipe\\' | Where-Object Name -like 'lychee-netd*' | ForEach-Object { 'pipe ' + $_.Name }",
    "'this session: ' + (Get-Process -Id $PID).SessionId",
    "query user 2>&1 | ForEach-Object { 'logon: ' + $_ }"
  ].join('; ')
  const result = spawnSync(
    powershellPath(process.env),
    ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', env: powershellEnv(process.env), windowsHide: true }
  )
  for (const line of `${result.stdout}${result.stderr}`.split(/\r?\n/).filter(Boolean)) {
    log(`task: ${line}`)
  }
}

async function connect(path: string): Promise<Client> {
  const deadline = Date.now() + 30_000
  for (;;) {
    try {
      return await NetdClient.connect({ path, clientVersion: version, connectTimeoutMs: 3000 })
    } catch (error) {
      if (Date.now() >= deadline) throw error
      await sleep(250)
    }
  }
}

async function verified(launched: LaunchedHelper): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await launched.verify?.()
      return
    } catch (error) {
      const busy = error instanceof WindowsError && (error.code === 231 || error.code === 2)
      if (!busy || attempt >= 20) throw error
      await sleep(250)
    }
  }
}

async function exitWithin(launched: LaunchedHelper, ms: number): Promise<{ code: number | null }> {
  // A ref'd timer keeps this process alive while the launcher's own polling is unref'd.
  const exit = await Promise.race([launched.process.exited, sleep(ms).then(() => null)])
  if (!exit) throw new Error(`the helper did not exit within ${ms} ms of quit`)
  return exit
}

// Runs as the filtered token: what an unelevated Lychee does when combining is turned on.
async function filteredMain(out: string): Promise<void> {
  const report: FilteredReport = { steps: [], error: '' }
  // The parent reads this file to see how far a run got that never finished.
  const save = (): void => writeFileSync(out, JSON.stringify(report))
  const doing = (what: string): void => {
    console.log(`${new Date().toISOString()} ${what}`)
    report.error = `stopped while: ${what}`
    save()
  }
  const step = (done: string): void => {
    report.steps.push(done)
    console.log(`${new Date().toISOString()} done: ${done}`)
    save()
  }
  // Lychee runs inside Electron, which never runs out of work. This plain Node process does when
  // it waits only on koffi's worker thread (WaitNamedPipeW in verify), and exited mid-verify.
  const alive = setInterval(() => undefined, 1000)
  try {
    const identity = await windowsIdentity(process.env)
    const layout = windowsHelperLayout(process.env, identity.sid)
    try {
      writeFileSync(join(layout.dir, 'probe.txt'), 'x')
      rmSync(join(layout.dir, 'probe.txt'), { force: true })
      throw new Error(`this token can write to ${layout.dir}, so it is not filtered`)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EPERM' && code !== 'EACCES') throw error
    }
    step(`cannot write to ${layout.dir}`)

    const launcher = new NativeLauncher(environment(), (line) => console.log(line), {
      windows: new WindowsLauncher()
    })
    doing('launching through the task')
    const first = await launcher.launch()
    if (first.kind !== 'launched') throw new Error(`launch: ${JSON.stringify(first)}`)
    if (first.path !== layout.control) throw new Error(`launch gave ${first.path}`)
    step('the install is current and the task started without a prompt')
    doing(`connecting to ${first.path}`)
    const client = await connect(first.path)
    doing('verifying the pipe server')
    await verified(first)
    if (first.process.pid === null) throw new Error('verify did not find the helper pid')
    doing('hello')
    const hello = await client.handshake()
    if (hello.helper_version !== helperVersion) {
      throw new Error(`helper_version ${hello.helper_version}`)
    }
    const auth = hello.auth as { model: string; authorized_sid?: string }
    if (auth.model !== 'windows_pipe_sid' || auth.authorized_sid !== identity.sid) {
      throw new Error(`auth ${JSON.stringify(hello.auth)}`)
    }
    step(
      `verify found pid ${first.process.pid} running ${layout.exe}, hello ${hello.helper_version}`
    )
    doing('quit')
    await client.quit(5000)
    doing('waiting for the helper to exit')
    const exit = await exitWithin(first, 20_000)
    if (exit.code !== 0) throw new Error(`the helper exited ${String(exit.code)} after quit`)
    step('quit, and exit 0 read from the helper process')

    // Without verify the launcher never learns the pid, so the exit code comes from the task.
    doing('launching a second time')
    const second = await launcher.launch()
    if (second.kind !== 'launched') throw new Error(`second launch: ${JSON.stringify(second)}`)
    doing('connecting the second time')
    const again = await connect(second.path)
    doing('second hello')
    await again.handshake()
    doing('second quit')
    await again.quit(5000)
    doing("waiting for the task's LastTaskResult")
    const lastResult = await exitWithin(second, 60_000)
    report.error = ''
    if (lastResult.code !== 0) throw new Error(`LastTaskResult gave ${String(lastResult.code)}`)
    step("exit 0 read from the task's LastTaskResult")
  } catch (error) {
    report.error = describe(error)
  } finally {
    clearInterval(alive)
  }
  save()
}

function smoke(layout: Layout): void {
  const result = spawnSync(
    powershellPath(process.env),
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      join(root, 'native', 'netd', 'scripts', 'windows-smoke.ps1'),
      '-Bin',
      layout.exe
    ],
    { stdio: 'inherit', env: powershellEnv(process.env) }
  )
  if (result.status !== 0) {
    throw new Error(`windows-smoke.ps1 on ${layout.exe} failed (${result.status})`)
  }
  pass('on, the Wintun adapter, routes and quit work from the Program Files copy')
}

async function removes(layout: Layout): Promise<void> {
  const result = await direct.uninstall(environment(), log)
  if (result.kind !== 'removed') throw new Error(`uninstall failed: ${JSON.stringify(result)}`)
  if (existsSync(layout.dir)) throw new Error(`${layout.dir} is still there`)
  if (queryTask(layout) !== null) throw new Error(`the task ${layout.task} is still registered`)
  pass('uninstall removed the task and the folder')
}

async function main(): Promise<void> {
  if (process.platform !== 'win32') throw new Error('this runs on Windows only')
  if (!elevated()) {
    throw new Error('run it from an elevated prompt (the windows-latest runner is one)')
  }
  for (const name of WINDOWS_HELPER_FILES) {
    if (!existsSync(join(built, name))) {
      throw new Error(
        `${join(built, name)} is missing; run node scripts/build-netd.mjs --target win-x64`
      )
    }
  }
  const identity = await windowsIdentity(process.env)
  const layout = windowsHelperLayout(process.env, identity.sid)
  if (existsSync(layout.dir)) await direct.uninstall(environment(), log)
  checkTaskXml(identity.sid, layout)
  const { work, binary } = nonAsciiSource()
  try {
    await refusesWrongHash(binary, layout)
    const hash = await installs(binary, identity.sid, layout)
    standardAccount(layout, hash)
    await fromFilteredToken()
    smoke(layout)
    await removes(layout)
  } finally {
    if (existsSync(layout.dir)) await direct.uninstall(environment(), log).catch(() => undefined)
    try {
      removeAccount()
    } catch (error) {
      log(`cannot remove ${account}: ${describe(error)}`)
    }
    rmSync(probeDir, { recursive: true, force: true })
    rmSync(work, { recursive: true, force: true })
  }
  console.log('ALL CHECKS PASSED')
}

const filtered = process.argv.indexOf('--filtered')
if (filtered >= 0) {
  await filteredMain(process.argv[filtered + 1])
} else {
  try {
    await main()
  } catch (error) {
    console.error(`FAIL  ${describe(error)}`)
    process.exit(1)
  }
}
