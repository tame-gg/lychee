import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import {
  ADMIN_ACCOUNT_MESSAGE,
  NativeLauncher,
  PERMISSION_MESSAGE,
  PIPE_PREFIX,
  type HelperEnvironment,
  type LaunchedHelper
} from '../src/main/network/merge/elevate'
import {
  WINDOWS_FILE_GRANTS,
  WINDOWS_FOLDER_GRANTS,
  WINDOWS_HELPER_FOLDER,
  WINDOWS_REMOVE_ALL_ARGUMENTS,
  WINDOWS_REMOVE_ALL_SCRIPT,
  WindowsLauncher,
  canonicalTaskScript,
  canonicalTaskXml,
  decodeCommand,
  decodeTaskXml,
  elevateWithUac,
  encodedCommand,
  installedAclProblem,
  parseInspectReport,
  powershellEnv,
  psQuote,
  taskResultExit,
  taskRunExit,
  taskXmlLeaves,
  windowsAclProblem,
  windowsHelperLayout,
  windowsInspectScript,
  windowsInstallScript,
  windowsRemoveScript,
  windowsTaskRunScript,
  windowsTaskXml,
  windowsTaskXmlProblem,
  type Exec,
  type ExecOutcome,
  type TaskRun,
  type WindowsLauncherDeps
} from '../src/main/network/merge/windowsInstall'
import {
  pipeServerIdentity,
  windowsIdentity,
  type ProcessHandle
} from '../src/main/network/merge/windowsPipe'

// Pure tests of the Windows helper install (L-7). They run on every OS against a fake Windows:
// schtasks, PowerShell and UAC are an injected exec, and the files are hashes in a table. The
// tests marked Windows-only run the real tools.

const SID = 'S-1-5-21-1004336348-1177238915-682003330-1001'
const OTHER_SID = 'S-1-5-21-1004336348-1177238915-682003330-1002'
const PROGRAM_FILES = 'C:\\Program Files'
const WINDOWS_ENV = { SystemRoot: 'C:\\Windows', ProgramFiles: PROGRAM_FILES }
const LAYOUT = windowsHelperLayout(WINDOWS_ENV, SID)
const RESOURCES = 'C:\\Users\\José\\AppData\\Local\\Programs\\Lychee\\resources'
const BUNDLED = `${RESOURCES}\\helper\\lychee-netd.exe`
const EXE_HASH = 'a'.repeat(64)
const WINTUN_HASH = 'b'.repeat(64)
const READ_EXECUTE = 0x1200a9
const MODIFY = 0x1301bf
const FULL = 0x1f01ff
const root = join(__dirname, '..')

function environment(overrides: Partial<HelperEnvironment> = {}): HelperEnvironment {
  return {
    platform: 'win32',
    arch: 'x64',
    helperVersion: 'netd-0123456789ab',
    packaged: true,
    resourcesPath: RESOURCES,
    appRoot: `${RESOURCES}\\app.asar`,
    env: WINDOWS_ENV,
    ...overrides
  }
}

function utf16WithBom(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
}

// What Task Scheduler gives back for the task Lychee registers: every element on its own line,
// the task's URI and some settings written out at their defaults.
function exported(xml: string, task: string): string {
  return xml
    .replace(
      '<Description>',
      '\n    <Date>2026-12-08T10:00:00</Date>\n    <Author>PC\\José</Author>\n    <Description>'
    )
    .replace('</Description>', `</Description>\n    <URI>${task}</URI>\n  `)
    .replace(/><(Principal |UserId|LogonType|RunLevel|\/Principal>)/g, '>\n      <$1')
    .replace('<Enabled>true</Enabled>', '<Enabled>true</Enabled>\n    <Hidden>false</Hidden>')
    .replace(
      '<AllowHardTerminate>true</AllowHardTerminate>',
      '<IdleSettings>\n      <StopOnIdleEnd>true</StopOnIdleEnd>\n      <RestartOnIdle>false</RestartOnIdle>\n    </IdleSettings>\n    <AllowHardTerminate>true</AllowHardTerminate>'
    )
    .replace(/'/g, '&apos;')
}

interface FakeAce {
  sid: string
  type: string
  rights: number
}

class FakeWindows {
  administrator = true
  installed = false
  installedExe = EXE_HASH
  installedWintun = WINTUN_HASH
  registered: string | null = null
  acl: Record<string, { owner: string; aces: FakeAce[] }> = {}
  run: TaskRun = { state: 'Ready', lastResult: 0x41303, lastRunMs: 0 }
  installedVersion = 'netd-0123456789ab'
  readonly calls: string[] = []
  readonly elevated: string[] = []
  elevateCode: number | null = 0
  pipeServer = { pid: 4242, sid: SID }
  serverImage = LAYOUT.exe
  processExit: number | null = null
  now = 1_000_000
  // Ways a check can fail without saying anything about the install.
  exeError: NodeJS.ErrnoException | null = null
  inspectError: string | null = null
  queryError: string | null = null
  folderDenied = false

  deps(): Partial<WindowsLauncherDeps> {
    return {
      exec: this.exec,
      identity: async () => ({ sid: SID, administrator: this.administrator }),
      hashFile: async (path) => {
        if (path === LAYOUT.exe && this.exeError) throw this.exeError
        return this.hashOf(path)
      },
      readText: async (path) => {
        if (path !== join(RESOURCES, 'app.asar', 'out', 'main', 'netd-helper.json')) {
          throw new Error(`no file ${path}`)
        }
        return JSON.stringify({ target: 'win-x64', sha256: EXE_HASH, wintunSha256: WINTUN_HASH })
      },
      pipeServerIdentity: async () => this.pipeServer,
      processImagePath: async () => this.serverImage,
      openProcess: async (pid): Promise<ProcessHandle> => ({
        pid,
        imagePath: this.serverImage,
        exitCode: () => this.processExit,
        close: () => {}
      }),
      elevate: async (script) => {
        this.elevated.push(script)
        const result = /\$resultPath = '([^']*)'/.exec(script)?.[1]
        if (this.elevateCode === 0 && script.includes('Register-ScheduledTask')) this.install()
        if (result && this.elevateCode !== null) writeFileSync(result, `${this.elevateCode}\n`)
        return this.elevateCode
      },
      now: () => this.now
    }
  }

  hashOf(path: string): string | null {
    if (path === BUNDLED) return EXE_HASH
    if (path === LAYOUT.exe) return this.installed ? this.installedExe : null
    if (path === LAYOUT.wintun) return this.installed ? this.installedWintun : null
    return null
  }

  install(): void {
    this.installed = true
    this.registered = exported(windowsTaskXml(SID, LAYOUT.exe, LAYOUT.control), LAYOUT.task)
    const admins = [
      { sid: 'S-1-5-18', type: 'Allow', rights: FULL },
      { sid: 'S-1-5-32-544', type: 'Allow', rights: FULL },
      { sid: 'S-1-5-32-545', type: 'Allow', rights: READ_EXECUTE }
    ]
    this.acl = {}
    for (const name of ['.', 'lychee-netd.exe', 'wintun.dll', 'wintun-LICENSE.txt']) {
      this.acl[name] = { owner: 'S-1-5-32-544', aces: admins.map((ace) => ({ ...ace })) }
    }
  }

  readonly exec: Exec = async (file, args) => {
    const line = [file, ...args].join(' ')
    this.calls.push(line)
    const ok = (stdout: string | Buffer): ExecOutcome => ({
      code: 0,
      stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout),
      stderr: ''
    })
    if (file === 'C:\\Windows\\System32\\schtasks.exe') {
      if (args[0] === '/Query') {
        if (this.queryError) return { code: 1, stdout: Buffer.alloc(0), stderr: this.queryError }
        if (!this.registered) return { code: 1, stdout: Buffer.alloc(0), stderr: 'ERROR' }
        return ok(utf16WithBom(this.registered))
      }
      if (args[0] === '/Run') return ok('SUCCESS')
    }
    if (file === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe') {
      const at = args.indexOf('-EncodedCommand')
      const script = at >= 0 ? decodeCommand(args[at + 1]) : ''
      const task = this.registered
        ? `task\t${this.run.state}\t${this.run.lastResult}\t${this.run.lastRunMs}`
        : 'task\tmissing'
      if (script.includes('GetAccessControl')) {
        if (this.inspectError) {
          return { code: 1, stdout: Buffer.alloc(0), stderr: this.inspectError }
        }
        if (!this.installed) return ok(`folder\tmissing\n${task}\n`)
        if (this.folderDenied) return ok(`entry\t.\tS-1-5-32-544\nfolder\tdenied\n${task}\n`)
        const lines = Object.entries(this.acl).flatMap(([name, { owner, aces }]) => [
          `entry\t${name}\t${owner}`,
          ...aces.map((ace) => `ace\t${name}\t${ace.sid}\t${ace.type}\t${ace.rights}`)
        ])
        return ok([...lines, task, ''].join('\r\n'))
      }
      if (script.includes('Get-ScheduledTaskInfo')) return ok(`${task}\n`)
    }
    if (file === LAYOUT.exe && args[0] === 'version') {
      return ok(`lychee-netd ${this.installedVersion}\n`)
    }
    return { code: 1, stdout: Buffer.alloc(0), stderr: `unexpected ${line}` }
  }
}

function launcherFor(windows: FakeWindows): WindowsLauncher {
  return new WindowsLauncher(windows.deps())
}

test.describe('the scheduled task', () => {
  test('has no triggers, starts on demand only and runs as the SID', () => {
    const xml = windowsTaskXml(SID, LAYOUT.exe, LAYOUT.control)
    expect(xml).not.toMatch(
      /<Triggers|LogonTrigger|BootTrigger|RestartOnFailure|StartWhenAvailable/
    )
    expect(xml).toContain('<AllowStartOnDemand>true</AllowStartOnDemand>')
    expect(xml).toContain(`<UserId>${SID}</UserId>`)
    expect(xml).toContain('<RunLevel>HighestAvailable</RunLevel>')
    expect(xml).toContain(
      `<Command>${PROGRAM_FILES}\\${WINDOWS_HELPER_FOLDER}\\lychee-netd.exe</Command>`
    )
    expect(xml).toContain(`<Arguments>serve --control ${PIPE_PREFIX}${SID}</Arguments>`)
    expect(LAYOUT.task).toBe(`\\Lychee\\lychee-netd-${SID}`)
    expect(LAYOUT.dir).toBe(`${PROGRAM_FILES}\\Lychee Network Helper`)
    expect(windowsTaskXml('a&b', 'c<d', 'e"f')).toContain('<UserId>a&amp;b</UserId>')
    expect(windowsTaskXml('a&b', 'c<d', 'e"f')).toContain('<Command>c&lt;d</Command>')
    expect(() => windowsHelperLayout(WINDOWS_ENV, 'S-1-5-21-1\\..\\x')).toThrow(/not a user SID/)
  })

  test('is the text of platform.TaskXML in task_windows.go', () => {
    // Evaluates the Go function's return expression: raw strings joined with xmlEscape calls.
    // A Windows checkout has CRLF line endings; Go drops carriage returns from raw strings too.
    const source = readFileSync(
      join(root, 'native', 'netd', 'internal', 'platform', 'task_windows.go'),
      'utf8'
    ).replace(/\r\n/g, '\n')
    const body =
      /func TaskXML\(user, exe, control string\) string \{\n\treturn ([\s\S]*?)\n\}/.exec(
        source
      )?.[1]
    expect(body, 'TaskXML is no longer one return of raw strings; update this test').toBeTruthy()
    const values: Record<string, string> = {
      user: 'DOMAIN\\A&B "<x>"',
      exe: 'C:\\Program Files\\Lychee Network Helper\\lychee-netd.exe',
      control: `${PIPE_PREFIX}${SID}`
    }
    const escape = (value: string): string =>
      value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
    let text = ''
    for (const part of (body as string).split(/\s*\+\s*(?=`|xmlEscape)/)) {
      const raw = /^`([^`]*)`$/.exec(part)
      const call = /^xmlEscape\((user|exe|control)\)$/.exec(part)
      if (raw) text += raw[1]
      else if (call) text += escape(values[call[1]])
      else throw new Error(`cannot read ${JSON.stringify(part)} in TaskXML`)
    }
    expect(windowsTaskXml(values.user, values.exe, values.control)).toBe(text)
  })

  test('matches the Go helper when Go runs it', () => {
    test.skip(process.platform !== 'win32', 'taskxml_windows.go builds only for Windows')
    const dir = mkdtempSync(join(tmpdir(), 'lychee-taskxml-'))
    try {
      const values = [SID, LAYOUT.exe.replace('Program Files', 'Prögram & <Files>'), LAYOUT.control]
      const file = join(dir, 'task.xml')
      writeFileSync(file, windowsTaskXml(values[0], values[1], values[2]))
      execFileSync('go', ['run', './scripts/taskxml_windows.go', '-check', file, ...values], {
        cwd: join(root, 'native', 'netd'),
        stdio: 'pipe'
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('an export with what Task Scheduler adds is still the same task', () => {
    const xml = windowsTaskXml(SID, LAYOUT.exe, LAYOUT.control)
    const back = exported(xml, LAYOUT.task)
    expect(back).not.toBe(xml)
    expect(windowsTaskXmlProblem(back, xml, LAYOUT.task)).toBeNull()
    expect(windowsTaskXmlProblem(xml, xml, LAYOUT.task)).toBeNull()
    expect(canonicalTaskXml(back, LAYOUT.task)).toBe(canonicalTaskXml(xml, LAYOUT.task))
    expect(windowsTaskXmlProblem(decodeTaskXml(utf16WithBom(back)), xml, LAYOUT.task)).toBeNull()
    expect(decodeTaskXml(Buffer.from(back, 'utf16le'))).toBe(back)
    expect(decodeTaskXml(Buffer.from(back, 'utf8'))).toBe(back)
    expect(taskXmlLeaves(xml)).toContain('Task/Principals/Principal@id=Author')
    expect(taskXmlLeaves(xml)).toContain(
      "Task/RegistrationInfo/Description=Starts Lychee's network helper (lychee-netd) when Lychee asks."
    )
  })

  test('the export windows-latest writes is still the same task', () => {
    // Seen on windows-latest: an empty <Triggers />, and the settings left at their default left out.
    const xml = windowsTaskXml(SID, LAYOUT.exe, LAYOUT.control)
    const back = exported(xml, LAYOUT.task)
      .replace('<Principals>', '<Triggers /><Principals>')
      .replace(/<(AllowHardTerminate|AllowStartOnDemand|Enabled)>true<\/\1>/g, '')
    expect(back).not.toContain('AllowStartOnDemand')
    expect(windowsTaskXmlProblem(back, xml, LAYOUT.task)).toBeNull()
    for (const setting of ['AllowHardTerminate', 'AllowStartOnDemand', 'Enabled']) {
      const off = xml.replace(`<${setting}>true</${setting}>`, `<${setting}>false</${setting}>`)
      expect(windowsTaskXmlProblem(off, xml, LAYOUT.task)).toContain(
        `has Task/Settings/${setting}=false`
      )
    }
    const triggered = back.replace(
      '<Triggers />',
      '<Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers>'
    )
    expect(windowsTaskXmlProblem(triggered, xml, LAYOUT.task)).toContain(
      'has Task/Triggers/LogonTrigger/Enabled=true'
    )
  })

  test('anything else in the registered task is a difference', () => {
    const xml = windowsTaskXml(SID, LAYOUT.exe, LAYOUT.control)
    const back = exported(xml, LAYOUT.task)
    const changed: [string, string][] = [
      [
        '<Principals>',
        '<Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers><Principals>'
      ],
      [
        '</Settings>',
        '<RestartOnFailure><Interval>PT1M</Interval><Count>5</Count></RestartOnFailure></Settings>'
      ],
      ['</Exec>', '</Exec><Exec><Command>C:\\Users\\x\\evil.exe</Command></Exec>'],
      ['HighestAvailable', 'LeastPrivilege'],
      [LAYOUT.exe, 'C:\\Users\\José\\lychee-netd.exe'],
      [`<UserId>${SID}</UserId>`, `<UserId>${OTHER_SID}</UserId>`],
      ['<Hidden>false</Hidden>', '<Hidden>true</Hidden>'],
      [`<URI>${LAYOUT.task}</URI>`, '<URI>\\other</URI>'],
      [
        '<AllowStartOnDemand>true</AllowStartOnDemand>',
        '<AllowStartOnDemand>false</AllowStartOnDemand>'
      ]
    ]
    for (const [from, to] of changed) {
      expect(back).toContain(from)
      expect(windowsTaskXmlProblem(back.replace(from, to), xml, LAYOUT.task), to).not.toBeNull()
    }
    expect(
      windowsTaskXmlProblem(xml.replace('<Exec>', '<Exec>'.repeat(2)), xml, LAYOUT.task)
    ).toMatch(/cannot be read/)
    expect(
      windowsTaskXmlProblem(back.replace(/<Hidden>false<\/Hidden>/, '$&$&'), xml, LAYOUT.task)
    ).toBeNull()
    expect(
      windowsTaskXmlProblem(
        back.replace(/<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/, '$&$&'),
        xml,
        LAYOUT.task
      )
    ).toMatch(/repeats a value/)
  })
})

test.describe('the helper folder', () => {
  test('Users may read and run it, and only SYSTEM and Administrators may change it', () => {
    expect(WINDOWS_FOLDER_GRANTS).toContain('*S-1-5-32-545:(OI)(CI)(RX)')
    expect(WINDOWS_FILE_GRANTS).toContain('*S-1-5-32-545:(RX)')
    for (const grant of [...WINDOWS_FOLDER_GRANTS, ...WINDOWS_FILE_GRANTS]) {
      if (grant.startsWith('*S-1-5-32-545:')) expect(grant).not.toMatch(/\((M|W|F)\)/)
      else expect(grant).toMatch(/^\*S-1-5-(18|32-544):(\(OI\)\(CI\))?\(F\)$/)
    }
    const script = windowsInstallScript({
      source: `${RESOURCES}\\helper`,
      layout: LAYOUT,
      sid: SID,
      exeSha256: EXE_HASH,
      wintunSha256: WINTUN_HASH,
      resultPath: 'C:\\Temp\\r\\result.txt'
    })
    for (const grant of [...WINDOWS_FOLDER_GRANTS, ...WINDOWS_FILE_GRANTS]) {
      expect(script).toContain(psQuote(grant))
    }
    // Users get nothing until the copies have been checked.
    expect(script.indexOf('Lock $dest $stagingGrants')).toBeLessThan(
      script.indexOf('Get-AuthenticodeSignature')
    )
    expect(script.indexOf('Get-AuthenticodeSignature')).toBeLessThan(
      script.indexOf('Lock $dest $folderGrants')
    )
    expect(script.indexOf('Lock $dest $folderGrants')).toBeLessThan(
      script.indexOf('Register-ScheduledTask')
    )

    const admins = [
      { sid: 'S-1-5-18', type: 'Allow', rights: FULL },
      { sid: 'S-1-5-32-544', type: 'Allow', rights: FULL }
    ]
    const users = { sid: 'S-1-5-32-545', type: 'Allow', rights: READ_EXECUTE }
    expect(windowsAclProblem('S-1-5-32-544', [...admins, users])).toBeNull()
    expect(windowsAclProblem('S-1-5-32-544', [...admins, { ...users, rights: MODIFY }])).toBe(
      'S-1-5-32-545 can write'
    )
    expect(windowsAclProblem('S-1-5-32-544', [{ ...users, rights: 0x10000000 }])).toBe(
      'S-1-5-32-545 can write'
    )
    expect(windowsAclProblem('S-1-5-32-544', [{ ...users, type: 'Deny', rights: FULL }])).toBeNull()
    expect(windowsAclProblem(SID, admins)).toMatch(/owner/)
    expect(windowsAclProblem('S-1-5-80-956008885-3418522649', admins)).toMatch(/owner/)
  })

  test('holds the three files the install put there and nothing else', () => {
    const report = parseInspectReport(
      [
        'entry\t.\tS-1-5-32-544',
        `ace\t.\tS-1-5-32-545\tAllow\t${READ_EXECUTE}`,
        'entry\tlychee-netd.exe\tS-1-5-32-544',
        'ace\tlychee-netd.exe\tS-1-5-18\tAllow\t-2147483648',
        'entry\twintun.dll\tS-1-5-32-544',
        'task\tReady\t0\t1765188000000',
        ''
      ].join('\r\n')
    )
    expect(report.run).toEqual({ state: 'Ready', lastResult: 0, lastRunMs: 1765188000000 })
    expect(installedAclProblem(report.entries)).toBeNull()
    expect(
      installedAclProblem([
        ...report.entries,
        { name: 'version.dll', owner: 'S-1-5-32-544', aces: [] }
      ])
    ).toBe('version.dll does not belong in the folder')
    expect(installedAclProblem(report.entries.filter((entry) => entry.name !== '.'))).toMatch(
      /cannot be read/
    )
    expect(parseInspectReport('folder\tmissing\ntask\tmissing\n')).toEqual({
      folder: false,
      folderDenied: false,
      entries: [],
      run: null,
      taskMissing: true
    })
    expect(parseInspectReport('folder\tdenied\n')).toMatchObject({
      folder: true,
      folderDenied: true
    })
    expect(parseInspectReport('task\tRunning\tx\t0\n')).toMatchObject({
      run: null,
      taskMissing: false
    })
  })
})

test.describe('the Windows launcher', () => {
  test('asks for UAC only in install, and a current install starts without it', async () => {
    const windows = new FakeWindows()
    const launcher = launcherFor(windows)
    const log: string[] = []
    const write = (line: string): void => void log.push(line)

    expect(await launcher.launch(BUNDLED, environment(), write)).toEqual({
      kind: 'failed',
      status: 'not_installed',
      message: 'the network helper is not set up'
    })
    expect(windows.elevated).toHaveLength(0)

    expect(await launcher.install(BUNDLED, environment(), write)).toEqual({ kind: 'installed' })
    expect(windows.elevated).toHaveLength(1)
    const script = windows.elevated[0]
    expect(script).toContain(psQuote(`${RESOURCES}\\helper`))
    expect(script).toContain(psQuote(EXE_HASH))
    expect(script).toContain(psQuote(WINTUN_HASH))
    expect(script).toContain(psQuote(windowsTaskXml(SID, LAYOUT.exe, LAYOUT.control)))

    for (let round = 0; round < 2; round++) {
      windows.calls.length = 0
      const launched = await launcher.launch(BUNDLED, environment(), write)
      expect(launched).toMatchObject({ kind: 'launched', path: `${PIPE_PREFIX}${SID}` })
      expect(windows.calls).toContain(`C:\\Windows\\System32\\schtasks.exe /Run /TN ${LAYOUT.task}`)
      expect(windows.calls.join('\n')).not.toMatch(/RunAs|Start-Process|-Command/)
    }
    expect(windows.elevated).toHaveLength(1)
  })

  test('says what differs from this build', async () => {
    const windows = new FakeWindows()
    windows.install()
    const launcher = launcherFor(windows)
    const log: string[] = []
    const write = (line: string): void => void log.push(line)

    windows.installedExe = 'c'.repeat(64)
    windows.installedVersion = 'netd-a1b2c3d4e5f6'
    expect(await launcher.launch(BUNDLED, environment(), write)).toEqual({
      kind: 'failed',
      status: 'out_of_date',
      message:
        'the installed network helper is version netd-a1b2c3d4e5f6; this Lychee needs netd-0123456789ab'
    })
    windows.installedExe = EXE_HASH

    windows.installedWintun = 'c'.repeat(64)
    expect(await launcher.launch(BUNDLED, environment(), write)).toMatchObject({
      status: 'out_of_date'
    })
    windows.installedWintun = WINTUN_HASH

    const task = windows.registered as string
    windows.registered = task.replace(
      '<Principals>',
      '<Triggers><LogonTrigger/></Triggers><Principals>'
    )
    expect(await launcher.launch(BUNDLED, environment(), write)).toMatchObject({
      status: 'out_of_date',
      message: "the network helper's scheduled task does not match this version of Lychee"
    })
    expect(log.pop()).toMatch(/has Task\/Triggers\/LogonTrigger=/)
    windows.registered = null
    expect(await launcher.launch(BUNDLED, environment(), write)).toMatchObject({
      status: 'not_installed'
    })
    windows.registered = task

    windows.acl['wintun.dll'].aces.push({ sid: 'S-1-5-32-545', type: 'Allow', rights: MODIFY })
    expect(await launcher.launch(BUNDLED, environment(), write)).toMatchObject({
      status: 'not_installed'
    })
    expect(log.pop()).toMatch(/wintun.dll: S-1-5-32-545 can write/)
    windows.acl['wintun.dll'].aces.pop()

    expect(await launcher.launch(BUNDLED, environment(), write)).toMatchObject({ kind: 'launched' })
    expect(windows.elevated).toHaveLength(0)
  })

  test('a check that cannot run is not a reason to install again', async () => {
    const windows = new FakeWindows()
    windows.install()
    const launcher = launcherFor(windows)
    const log: string[] = []
    const write = (line: string): void => void log.push(line)
    const cannotCheck = {
      kind: 'failed',
      status: 'unavailable',
      message: "the network helper's setup cannot be checked"
    }

    windows.inspectError =
      'Cannot invoke method. Method invocation is supported only on core types.'
    expect(await launcher.launch(BUNDLED, environment(), write)).toEqual(cannotCheck)
    expect(log.pop()).toMatch(/cannot be read: Cannot invoke method/)
    windows.inspectError = null

    windows.queryError = 'ERROR: Access is denied.'
    expect(await launcher.launch(BUNDLED, environment(), write)).toEqual(cannotCheck)
    expect(log.pop()).toMatch(/schtasks cannot read the task .*: ERROR: Access is denied\./)
    windows.queryError = null

    windows.exeError = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    expect(await launcher.launch(BUNDLED, environment(), write)).toEqual(cannotCheck)
    // What an interrupted install leaves: copies only SYSTEM and Administrators can read.
    windows.exeError = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
    expect(await launcher.launch(BUNDLED, environment(), write)).toMatchObject({
      status: 'not_installed'
    })
    windows.exeError = null
    windows.folderDenied = true
    expect(await launcher.launch(BUNDLED, environment(), write)).toMatchObject({
      status: 'not_installed'
    })
    expect(log.pop()).toMatch(/Lychee Network Helper cannot be read by this user/)
    windows.folderDenied = false

    // After an install, a check that still cannot run reports it once instead of prompting again.
    windows.inspectError = 'Cannot invoke method.'
    expect(await launcher.install(BUNDLED, environment(), write)).toMatchObject({
      status: 'unavailable',
      message: expect.stringMatching(/^the network helper was set up, but /)
    })
    expect(await launcher.launch(BUNDLED, environment(), write)).toEqual(cannotCheck)
    expect(windows.elevated).toHaveLength(1)
    windows.inspectError = null
    expect(await launcher.launch(BUNDLED, environment(), write)).toMatchObject({ kind: 'launched' })
  })

  test('a standard account gets the administrator message and no prompt', async () => {
    const windows = new FakeWindows()
    windows.administrator = false
    const launcher = launcherFor(windows)
    const expected = { kind: 'failed', status: 'needs_admin', message: ADMIN_ACCOUNT_MESSAGE }
    expect(await launcher.launch(BUNDLED, environment(), () => {})).toEqual(expected)
    expect(await launcher.install(BUNDLED, environment(), () => {})).toEqual(expected)
    expect(await launcher.uninstall(environment(), () => {})).toEqual(expected)
    expect(await launcher.existing(environment())).toEqual([])
    expect(windows.calls).toEqual([])
    expect(windows.elevated).toEqual([])
  })

  test('a declined prompt, a failed install and a removal', async () => {
    const windows = new FakeWindows()
    const launcher = launcherFor(windows)
    windows.elevateCode = 1223
    expect(await launcher.install(BUNDLED, environment(), () => {})).toEqual({
      kind: 'failed',
      status: 'needs_permission',
      message: PERMISSION_MESSAGE
    })
    windows.elevateCode = 13
    expect(await launcher.install(BUNDLED, environment(), () => {})).toEqual({
      kind: 'failed',
      status: 'unavailable',
      message:
        'setting up the network helper failed: wintun.dll is missing or does not match this Lychee build'
    })
    windows.elevateCode = 0
    expect(await launcher.uninstall(environment(), () => {})).toEqual({ kind: 'removed' })
    const removal = windows.elevated[windows.elevated.length - 1]
    expect(removal).toContain(psQuote(LAYOUT.dir))
    expect(removal).toContain(psQuote(LAYOUT.taskName))
    expect(removal).not.toContain('Register-ScheduledTask')
  })

  test('a packaged build without the helper hashes refuses to start', async () => {
    const windows = new FakeWindows()
    windows.install()
    const launcher = new WindowsLauncher({
      ...windows.deps(),
      readText: async () => JSON.stringify({ target: 'win-x64', sha256: null, wintunSha256: null })
    })
    expect(await launcher.launch(BUNDLED, environment(), () => {})).toEqual({
      kind: 'failed',
      status: 'unavailable',
      message: "this Lychee build does not record the network helper's hashes"
    })
    expect(windows.calls).toEqual([])
  })

  test('verify checks the pipe server and follows the helper to its exit code', async () => {
    const windows = new FakeWindows()
    windows.install()
    const launched = (await launcherFor(windows).launch(
      BUNDLED,
      environment(),
      () => {}
    )) as LaunchedHelper
    expect(launched.kind).toBe('launched')
    const verify = launched.verify as () => Promise<void>

    windows.pipeServer = { pid: 4242, sid: OTHER_SID }
    await expect(verify()).rejects.toThrow(/belongs to another process \(pid 4242\)/)
    windows.pipeServer = { pid: 4242, sid: SID }
    windows.serverImage = 'C:\\Users\\José\\lychee-netd.exe'
    await expect(verify()).rejects.toThrow(/is served by C:\\Users\\José\\lychee-netd.exe/)
    expect(launched.process.pid).toBeNull()

    windows.serverImage = LAYOUT.exe.toUpperCase()
    await verify()
    expect(launched.process.pid).toBe(4242)
    expect(launched.process.exit).toBeNull()
    launched.process.kill()
    windows.processExit = 4
    expect(await launched.process.exited).toEqual({ code: 4, signal: null })
    expect(launched.process.exit).toEqual({ code: 4, signal: null })

    const [existing] = await launcherFor(windows).existing(environment())
    expect(existing.path).toBe(`${PIPE_PREFIX}${SID}`)
    await existing.verify?.()
  })

  test('a helper that exits before its pipe exists reports the code through the task', async () => {
    const windows = new FakeWindows()
    windows.install()
    windows.run = { state: 'Ready', lastResult: 0, lastRunMs: 900_000 }
    const launched = (await launcherFor(windows).launch(
      BUNDLED,
      environment(),
      () => {}
    )) as LaunchedHelper
    windows.run = { state: 'Ready', lastResult: 6, lastRunMs: 1_000_000 }
    expect(await launched.process.exited).toEqual({ code: 6, signal: null })
    expect(launched.process.stderr).toBe('')
  })

  test('launch keeps the main process free while Windows tools run', async () => {
    const windows = new FakeWindows()
    windows.install()
    const pending = new WindowsLauncher({ ...windows.deps(), exec: () => new Promise(() => {}) })
    let settled = false
    void pending
      .launch(BUNDLED, environment(), () => {})
      .finally(() => {
        settled = true
      })
    let ticked = false
    await new Promise<void>((resolve) =>
      setImmediate(() => {
        ticked = true
        resolve()
      })
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(ticked).toBe(true)
    expect(settled).toBe(false)
  })

  test('NativeLauncher hands a development build to it', async () => {
    const appRoot = mkdtempSync(join(tmpdir(), 'lychee-win32-'))
    try {
      const binary = join(appRoot, 'build', 'netd', 'win-x64', 'lychee-netd.exe')
      mkdirSync(join(appRoot, 'build', 'netd', 'win-x64'), { recursive: true })
      writeFileSync(binary, '')
      const windows = new FakeWindows()
      windows.install()
      const hashed: string[] = []
      const windowsLauncher = new WindowsLauncher({
        ...windows.deps(),
        // A development build expects the hashes of the files it would install.
        hashFile: async (path) => {
          hashed.push(path)
          if (path === binary) return EXE_HASH
          if (/[\\/]win-x64[\\/]wintun\.dll$/.test(path)) return WINTUN_HASH
          return windows.hashOf(path)
        }
      })
      const launcher = new NativeLauncher(environment({ packaged: false, appRoot }), () => {}, {
        windows: windowsLauncher
      })
      expect(await launcher.launch()).toMatchObject({ kind: 'launched' })
      expect(hashed).toContain(binary)
      expect(launcher.install).toBeDefined()
      expect(launcher.uninstall).toBeDefined()
    } finally {
      rmSync(appRoot, { recursive: true, force: true })
    }
  })
})

test.describe('LastTaskResult', () => {
  test('maps to the exit codes the controller knows', () => {
    for (const code of [0, 3, 4, 5, 6]) {
      expect(taskResultExit(code)).toEqual({ exit: { code, signal: null }, stderr: '' })
    }
    expect(taskResultExit(0x41301)).toBeNull()
    expect(taskResultExit(0x41303)).toBeNull()
    expect(taskResultExit(0x41325)).toBeNull()
    expect(taskResultExit(0x41306)).toEqual({
      exit: { code: null, signal: null },
      stderr: 'the network helper was stopped through its scheduled task\n'
    })
    expect(taskResultExit(0x80070002)).toEqual({
      exit: { code: null, signal: null },
      stderr: 'the scheduled task could not run the network helper (0x80070002)\n'
    })
  })

  test('belongs to the run Lychee started', () => {
    const before: TaskRun = { state: 'Ready', lastResult: 0, lastRunMs: 5000 }
    const after = (state: string, lastResult: number, lastRunMs: number): TaskRun => ({
      state,
      lastResult,
      lastRunMs
    })
    expect(taskRunExit(after('Ready', 0, 5000), before, 9000)).toBeNull()
    expect(taskRunExit(after('Running', 0x41301, 9000), before, 9000)).toBeNull()
    expect(taskRunExit(after('Queued', 0, 9000), before, 9000)).toBeNull()
    expect(taskRunExit(after('Ready', 5, 9000), before, 9000)?.exit).toEqual({
      code: 5,
      signal: null
    })
    // A start while the task still ran an earlier helper gets that helper.
    const running = after('Running', 0x41301, 5000)
    expect(taskRunExit(after('Ready', 4, 5000), running, 9000)?.exit.code).toBe(4)
    // Without a baseline, only a run since the start counts.
    expect(taskRunExit(after('Ready', 6, 1000), null, 9000)).toBeNull()
    expect(taskRunExit(after('Ready', 6, 8000), null, 9000)?.exit.code).toBe(6)
  })
})

test.describe('the elevated step', () => {
  const script = (source: string): string =>
    windowsInstallScript({
      source,
      layout: LAYOUT,
      sid: SID,
      exeSha256: EXE_HASH,
      wintunSha256: WINTUN_HASH,
      resultPath: 'C:\\Users\\José\\AppData\\Local\\Temp\\lychee-netd-x\\result.txt'
    })

  test('travels in the command line, non-ASCII paths included', async () => {
    const source =
      'C:\\Users\\José Müller’s PC\\AppData\\Local\\Programs\\Lychee\\resources\\helper'
    const install = script(source)
    expect(decodeCommand(encodedCommand(install))).toBe(install)
    expect(install).toContain(`$source = 'C:\\Users\\José Müller’’s PC\\AppData`)
    expect(psQuote("it's")).toBe("'it''s'")
    expect(psQuote('a‘b’c‚d‛e')).toBe("'a‘‘b’’c‚‚d‛‛e'")

    let seen: string[] = []
    const exec: Exec = async (file, args) => {
      seen = [file, ...args]
      return { code: 0, stdout: Buffer.alloc(0), stderr: '' }
    }
    expect(
      await elevateWithUac(exec, install, { SystemRoot: 'C:\\Windows', PSModulePath: 'x' })
    ).toBe(0)
    expect(seen[0]).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(seen.slice(-2, -1)).toEqual(['-Command'])
    const outer = seen[seen.length - 1]
    expect(outer).not.toContain('"')
    expect(outer).toMatch(/-Verb RunAs -Wait -PassThru -WindowStyle Hidden/)
    const inner = /-EncodedCommand ([A-Za-z0-9+/=]+)'/.exec(outer)?.[1] as string
    expect(decodeCommand(inner)).toBe(install)
    expect(outer.length).toBeLessThan(32_000)
  })

  test('reads nothing from %TEMP% and pins PowerShell to its own modules', async () => {
    let outer = ''
    const exec: Exec = async (_file, args) => {
      outer = args[args.length - 1]
      return { code: 0, stdout: Buffer.alloc(0), stderr: '' }
    }
    await elevateWithUac(exec, 'exit 0', WINDOWS_ENV)
    // The command that asks UAC holds no double quotes, so it pins the path without them.
    expect(outer.split('; ')[0]).toBe("$env:PSModulePath = $PSHOME + '\\Modules'")
    expect(outer).not.toMatch(/-File\b|Get-Content|ReadAll|\$env:TEMP|\$env:TMP/i)
    const scripts = [
      script(`${RESOURCES}\\helper`),
      windowsRemoveScript({ layout: LAYOUT, resultPath: 'C:\\Temp\\x\\result.txt' }),
      windowsInspectScript(LAYOUT),
      windowsTaskRunScript(LAYOUT),
      WINDOWS_REMOVE_ALL_SCRIPT
    ]
    for (const text of scripts) {
      expect(text.split('\n')[0].replace(/\s/g, '')).toBe('$env:PSModulePath="$PSHOME\\Modules"')
      expect(text).not.toMatch(/-File|Get-Content|ReadAll|\$env:TEMP|\$env:TMP/i)
    }
    const install = scripts[0]
    expect(install).toMatch(/Fail 13/)
    expect(install).toMatch(/WireGuard LLC/)
    expect(install).toContain(
      "Import-Module ([IO.Path]::Combine($PSHOME, 'Modules', 'Microsoft.PowerShell.Security'))"
    )
    expect(install).toContain(
      'Register-ScheduledTask -TaskPath $taskPath -TaskName $taskName -Xml $xml -Force'
    )
    expect(install).toContain('Export-ScheduledTask')
    expect(install).toContain('[IO.FileMode]::CreateNew')
  })

  test('the uninstaller runs the same removal, short enough for NSIS', () => {
    const nsh = readFileSync(join(root, 'build', 'installer.nsh'), 'utf8')
    expect(nsh).toContain('!macro customFinishPage')
    expect(nsh).toContain('!macro customUnInstall')
    expect(nsh).toContain('${ifNot} ${isUpdated}')
    expect(nsh).toContain('${ifNot} ${Silent}')
    expect(nsh).toContain(
      `ExecShellWait "runas" "$SYSDIR\\WindowsPowerShell\\v1.0\\powershell.exe" "${WINDOWS_REMOVE_ALL_ARGUMENTS}" SW_HIDE`
    )
    // NSIS_MAX_STRLEN is 1024 in a standard NSIS build, terminator included.
    expect(WINDOWS_REMOVE_ALL_ARGUMENTS.length).toBeLessThan(1024)
    for (const line of WINDOWS_REMOVE_ALL_SCRIPT.split('\n')) expect(nsh).toContain(`#   ${line}`)
    // The folder it removes comes from HKLM: the user can set any variable an elevated process sees.
    expect(WINDOWS_REMOVE_ALL_SCRIPT).toContain(
      "(gp HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion).ProgramW6432Dir+'\\Lychee Network Helper'"
    )
    expect(WINDOWS_REMOVE_ALL_SCRIPT.replace(/^\$env:PSModulePath=/, '')).not.toMatch(/\$env:/i)
  })

  test('PowerShell parses every script', () => {
    test.skip(process.platform !== 'win32', 'needs Windows PowerShell')
    const outer = { value: '' }
    const exec: Exec = async (_file, args) => {
      outer.value = args[args.length - 1]
      return { code: 0, stdout: Buffer.alloc(0), stderr: '' }
    }
    void elevateWithUac(exec, 'exit 0', process.env)
    const scripts = [
      script('C:\\Users\\José\\helper'),
      windowsRemoveScript({ layout: LAYOUT, resultPath: 'C:\\Temp\\x\\result.txt' }),
      windowsInspectScript(LAYOUT),
      windowsTaskRunScript(LAYOUT),
      WINDOWS_REMOVE_ALL_SCRIPT,
      outer.value
    ]
    for (const text of scripts) {
      const result = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '$errors = $null; [void][Management.Automation.Language.Parser]::ParseInput([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($env:LYCHEE_SCRIPT)), [ref]$null, [ref]$errors); $errors | ForEach-Object { $_.ToString() }; exit $errors.Count'
        ],
        {
          env: { ...powershellEnv(process.env), LYCHEE_SCRIPT: encodedCommand(text) },
          encoding: 'utf8'
        }
      )
      expect(result.status, `${result.stdout}\n${text.slice(0, 200)}`).toBe(0)
    }
  })

  test('PowerShell reads a task the way Lychee does', () => {
    test.skip(process.platform !== 'win32', 'needs Windows PowerShell')
    const xml = windowsTaskXml(SID, LAYOUT.exe, LAYOUT.control)
    for (const text of [xml, exported(xml, LAYOUT.task)]) {
      const program = [
        ...canonicalTaskScript(LAYOUT.task),
        '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
        '[Console]::Out.Write((Canon ([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($env:LYCHEE_XML)))))'
      ].join('\n')
      const result = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedCommand(program)],
        {
          env: { ...powershellEnv(process.env), LYCHEE_XML: encodedCommand(text) },
          encoding: 'utf8'
        }
      )
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toBe(canonicalTaskXml(text, LAYOUT.task))
    }
  })
})

test.describe('the pipe server check', () => {
  test('reads the pid and user of a real pipe server through Windows', async () => {
    test.skip(process.platform !== 'win32', 'calls kernel32 and advapi32')
    // The same native calls verify makes on the helper's pipe, made on this process's own pipe:
    // GetNamedPipeServerProcessId, OpenProcessToken and GetTokenInformation.
    const path = `\\\\.\\pipe\\lychee-e2e-${process.pid}-${Date.now()}`
    const server = createServer((socket) => socket.end())
    await new Promise<void>((resolve) => server.listen(path, resolve))
    try {
      const identity = await windowsIdentity(process.env)
      expect(await pipeServerIdentity(path)).toEqual({ pid: process.pid, sid: identity.sid })
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
