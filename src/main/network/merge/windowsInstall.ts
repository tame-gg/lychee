import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { helperOutOfDateMessage } from '../../../shared/mergeMessages'
import {
  ADMIN_ACCOUNT_MESSAGE,
  PERMISSION_MESSAGE,
  PIPE_PREFIX,
  type ExistingHelper,
  type FailedLaunch,
  type HelperEnvironment,
  type HelperExit,
  type HelperProcess,
  type InstallResult,
  type LaunchFailure,
  type LaunchResult,
  type PlatformLauncher,
  type RemoveResult
} from './elevate'
import {
  openProcess,
  pipeServerIdentity,
  processImagePath,
  windowsIdentity,
  type ProcessHandle,
  type WindowsIdentity
} from './windowsPipe'

// The Windows half of L-7. One UAC prompt copies the helper, wintun.dll and its license into
// %ProgramFiles%\Lychee Network Helper, where only SYSTEM and Administrators can write, and
// registers the scheduled task \Lychee\lychee-netd-<SID>. The task has no triggers and runs the
// installed helper elevated only when Lychee starts it with `schtasks /Run`, which needs no prompt.
// The folder is outside every folder electron-builder installs Lychee into (a per-machine install
// uses %ProgramFiles%\Lychee), so neither Lychee's uninstaller nor an update replaces it.
//
// Nothing here blocks Electron's main process: every Windows tool runs through an asynchronous
// execFile with a timeout. Nothing the elevated step runs can be swapped after the user approves
// it: the script and every value it uses travel in the command line, and the files it copies out
// of Lychee's own, user-writable folder are checked once they sit in the locked one.

export const WINDOWS_HELPER_FOLDER = 'Lychee Network Helper'
export const WINDOWS_TASK_FOLDER = '\\Lychee\\'
export const WINDOWS_TASK_PREFIX = 'lychee-netd-'
export const WINDOWS_HELPER_FILES = ['lychee-netd.exe', 'wintun.dll', 'wintun-LICENSE.txt'] as const

const SYSTEM_SID = 'S-1-5-18'
const ADMINISTRATORS_SID = 'S-1-5-32-544'
const USERS_SID = 'S-1-5-32-545'

// Only these may own or change the helper's folder and files.
export const WINDOWS_TRUSTED_SIDS: readonly string[] = [SYSTEM_SID, ADMINISTRATORS_SID]

// What the elevated install grants once everything else is removed. Users may read and run the
// helper: Lychee's unelevated process hashes it and checks its ACL before every start, and a UAC
// filtered token has Administrators only as a deny-only group.
export const WINDOWS_FOLDER_GRANTS: readonly string[] = [
  `*${SYSTEM_SID}:(OI)(CI)(F)`,
  `*${ADMINISTRATORS_SID}:(OI)(CI)(F)`,
  `*${USERS_SID}:(OI)(CI)(RX)`
]
export const WINDOWS_FILE_GRANTS: readonly string[] = [
  `*${SYSTEM_SID}:(F)`,
  `*${ADMINISTRATORS_SID}:(F)`,
  `*${USERS_SID}:(RX)`
]
// The grants while the copies are made and checked, so no user can read a file that turns out not
// to be the helper.
const STAGING_FOLDER_GRANTS = WINDOWS_FOLDER_GRANTS.slice(0, 2)

// FILE_WRITE_DATA, FILE_APPEND_DATA, FILE_WRITE_EA, FILE_DELETE_CHILD, FILE_WRITE_ATTRIBUTES,
// DELETE, WRITE_DAC, WRITE_OWNER, GENERIC_ALL and GENERIC_WRITE.
const WRITE_BITS =
  0x00000002 |
  0x00000004 |
  0x00000010 |
  0x00000040 |
  0x00000100 |
  0x00010000 |
  0x00040000 |
  0x00080000 |
  0x10000000 |
  0x40000000

// LastTaskResult values that are not an exit code: running, never run, and queued; and a run that
// Task Scheduler ended (schtasks /End, Stop-ScheduledTask).
const SCHED_S_TASK_RUNNING = 0x41301
const SCHED_S_TASK_HAS_NOT_RUN = 0x41303
const SCHED_S_TASK_QUEUED = 0x41325
const SCHED_S_TASK_TERMINATED = 0x41306
const ERROR_CANCELLED = 1223

// Exit codes of the elevated install and remove scripts, besides 0 and 1 (any other failure).
const EXIT_WRONG_FOLDER = 10
const EXIT_HELPER_HASH = 11
const EXIT_UNSAFE_ACL = 12
const EXIT_WINTUN = 13
const EXIT_WINTUN_SIGNATURE = 14
const EXIT_TASK_DIFFERS = 15

const HASH = /^[0-9a-f]{64}$/
const SID = /^S-1-\d+(-\d+)+$/
const TOOL_TIMEOUT_MS = 15_000
const POWERSHELL_TIMEOUT_MS = 30_000
// The UAC prompt waits for the user; past this Lychee stops waiting for the elevated step.
const ELEVATED_TIMEOUT_MS = 10 * 60_000
const TASK_POLL_FIRST_MS = 500
const TASK_POLL_MAX_MS = 4000
const PROCESS_POLL_MS = 500
// LastRunTime and Date.now() come from the same clock; this covers LastRunTime's rounding.
const RUN_CLOCK_SLACK_MS = 2000
// A task that has not started the helper by now never will (it is disabled, say).
const TASK_START_LIMIT_MS = 60_000
const MESSAGE_MAX = 300

export const POWERSHELL_ARGS: readonly string[] = [
  '-NoLogo',
  '-NoProfile',
  '-NonInteractive',
  '-ExecutionPolicy',
  'Bypass'
]

export interface WindowsHelperLayout {
  // %ProgramFiles%\Lychee Network Helper and the two files the task depends on.
  dir: string
  exe: string
  wintun: string
  // lychee-netd-<SID>, in the task folder \Lychee\.
  taskName: string
  // \Lychee\lychee-netd-<SID>, the name schtasks takes.
  task: string
  // \\.\pipe\lychee-netd-<SID>
  control: string
}

export function windowsHelperDirectory(env: NodeJS.ProcessEnv): string {
  return win32.join(env.ProgramFiles || 'C:\\Program Files', WINDOWS_HELPER_FOLDER)
}

export function windowsHelperLayout(env: NodeJS.ProcessEnv, sid: string): WindowsHelperLayout {
  if (!SID.test(sid)) throw new Error(`${JSON.stringify(sid)} is not a user SID`)
  const dir = windowsHelperDirectory(env)
  const taskName = WINDOWS_TASK_PREFIX + sid
  return {
    dir,
    exe: win32.join(dir, 'lychee-netd.exe'),
    wintun: win32.join(dir, 'wintun.dll'),
    taskName,
    task: WINDOWS_TASK_FOLDER + taskName,
    control: PIPE_PREFIX + sid
  }
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

// The same text as platform.TaskXML in native/netd/internal/platform/task_windows.go, byte for
// byte: scripts/netd-windows-ci.mts and e2e/windowsInstall.spec.ts compare the two. No triggers, so
// the helper runs only when Lychee asks, never at sign-in and never again after it exits. `user` is
// the SID, which is also what the pipe is named after.
export function windowsTaskXml(user: string, exe: string, control: string): string {
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Starts Lychee's network helper (lychee-netd) when Lychee asks.</Description></RegistrationInfo>
  <Principals><Principal id="Author"><UserId>${xmlEscape(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>HighestAvailable</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <AllowHardTerminate>true</AllowHardTerminate>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author"><Exec><Command>${xmlEscape(exe)}</Command><Arguments>serve --control ${xmlEscape(control)}</Arguments></Exec></Actions>
</Task>`
}

export function layoutTaskXml(layout: WindowsHelperLayout, sid: string): string {
  return windowsTaskXml(sid, layout.exe, layout.control)
}

// Task Scheduler keeps the parsed definition, not the text it was given, so an export is never the
// same bytes: it adds the task's URI, indents every element on its own line, writes some settings
// out at their default values and leaves others out because they are at it (on windows-latest:
// AllowHardTerminate, AllowStartOnDemand and Enabled, all true), and writes an empty <Triggers />.
// Both sides are therefore reduced to one line per value
// ("Task/Principals/Principal/RunLevel=HighestAvailable", attributes as "path@name=value"), minus
// those lines, and the sorted lists must be equal. Any other element, a trigger inside <Triggers>
// or a second action included, is a difference, and so is any of those settings at another value. The root's attributes (the schema version) are
// left out. The elevated install applies the same rule in PowerShell (see canonicalTaskScript).
export function taskSchedulerAdditions(task: string): { lines: string[]; prefixes: string[] } {
  return {
    lines: [
      `Task/RegistrationInfo/URI=${task}`,
      'Task/Settings/StartWhenAvailable=false',
      'Task/Settings/RunOnlyIfNetworkAvailable=false',
      'Task/Settings/IdleSettings=',
      'Task/Settings/IdleSettings/Duration=PT10M',
      'Task/Settings/IdleSettings/WaitTimeout=PT1H',
      'Task/Settings/IdleSettings/StopOnIdleEnd=true',
      'Task/Settings/IdleSettings/RestartOnIdle=false',
      'Task/Settings/Hidden=false',
      'Task/Settings/RunOnlyIfIdle=false',
      'Task/Settings/WakeToRun=false',
      'Task/Settings/Priority=7',
      'Task/Settings/DisallowStartOnRemoteAppSession=false',
      'Task/Settings/UseUnifiedSchedulingEngine=false',
      'Task/Settings/AllowHardTerminate=true',
      'Task/Settings/AllowStartOnDemand=true',
      'Task/Settings/Enabled=true',
      'Task/Triggers='
    ],
    prefixes: ['Task/RegistrationInfo/Date=', 'Task/RegistrationInfo/Author=']
  }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, name: string) => {
    if (name.startsWith('#x')) return String.fromCodePoint(Number.parseInt(name.slice(2), 16))
    if (name.startsWith('#')) return String.fromCodePoint(Number(name.slice(1)))
    const value = ENTITIES[name]
    if (value === undefined) throw new Error(`unknown entity ${whole}`)
    return value
  })
}

interface XmlNode {
  name: string
  attributes: [string, string][]
  children: XmlNode[]
  text: string
}

const XML_TOKEN =
  /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[A-Za-z_][\w.:-]*\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/y
const XML_ATTRIBUTE = /([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g

function localName(name: string): string {
  return name.slice(name.indexOf(':') + 1)
}

// Enough XML for a task definition: elements, attributes, text, CDATA, comments and the
// declaration. Anything else (a DOCTYPE, an entity it does not know) is an error.
function parseXml(text: string): XmlNode {
  const root: XmlNode = { name: '', attributes: [], children: [], text: '' }
  const stack: XmlNode[] = [root]
  XML_TOKEN.lastIndex = 0
  const source = text.replace(/^\uFEFF/, '')
  while (XML_TOKEN.lastIndex < source.length) {
    const at = XML_TOKEN.lastIndex
    const match = XML_TOKEN.exec(source)
    if (!match) throw new Error(`malformed XML at offset ${at}`)
    const [whole, cdata, closing, name, attributes, selfClosing, text] = match
    const top = stack[stack.length - 1]
    if (cdata !== undefined) {
      top.text += cdata
    } else if (text !== undefined) {
      top.text += decodeEntities(text)
    } else if (name !== undefined) {
      if (closing) {
        if (stack.length < 2 || top.name !== name) throw new Error(`unexpected </${name}>`)
        stack.pop()
        continue
      }
      const node: XmlNode = { name, attributes: [], children: [], text: '' }
      for (const attribute of (attributes ?? '').matchAll(XML_ATTRIBUTE)) {
        node.attributes.push([attribute[1], decodeEntities(attribute[2] ?? attribute[3] ?? '')])
      }
      top.children.push(node)
      if (!selfClosing) stack.push(node)
    } else if (!whole.startsWith('<!--') && !whole.startsWith('<?')) {
      throw new Error(`malformed XML at offset ${at}`)
    }
  }
  if (stack.length !== 1) throw new Error(`<${stack[stack.length - 1].name}> is not closed`)
  if (root.children.length !== 1 || root.text.trim() !== '') {
    throw new Error('the XML does not have exactly one root element')
  }
  return root.children[0]
}

// One line per value of a task definition; see taskSchedulerAdditions.
export function taskXmlLeaves(xml: string): string[] {
  const lines: string[] = []
  const walk = (node: XmlNode, path: string, root: boolean): void => {
    if (!root) {
      for (const [name, value] of node.attributes) {
        if (name === 'xmlns' || name.startsWith('xmlns:')) continue
        lines.push(`${path}@${localName(name)}=${value}`)
      }
    }
    if (node.children.length === 0) {
      lines.push(`${path}=${node.text.trim() === '' ? '' : node.text}`)
    }
    for (const child of node.children) walk(child, `${path}/${localName(child.name)}`, false)
  }
  const root = parseXml(xml)
  walk(root, localName(root.name), true)
  return lines
}

export function canonicalTaskXml(xml: string, task: string): string {
  const added = taskSchedulerAdditions(task)
  return taskXmlLeaves(xml)
    .filter(
      (line) =>
        !added.lines.includes(line) && !added.prefixes.some((prefix) => line.startsWith(prefix))
    )
    .sort()
    .join('\n')
}

// Why the registered task is not the one Lychee asked for, or null when it is.
export function windowsTaskXmlProblem(
  registered: string,
  expected: string,
  task: string
): string | null {
  let got: string[]
  try {
    got = canonicalTaskXml(registered, task).split('\n')
  } catch (error) {
    return `the task ${task} cannot be read: ${describe(error)}`
  }
  const want = canonicalTaskXml(expected, task).split('\n')
  const extra = got.filter((line) => !want.includes(line))
  const missing = want.filter((line) => !got.includes(line))
  if (extra.length === 0 && missing.length === 0 && got.length === want.length) return null
  const parts = [...extra.map((line) => `has ${line}`), ...missing.map((line) => `lacks ${line}`)]
  return `the task ${task} ${parts.length > 0 ? parts.join(', ') : 'repeats a value'}`
}

// schtasks writes the XML it exports as UTF-16 with a byte order mark; a console code page copy
// has no NUL bytes and is read as UTF-8.
export function decodeTaskXml(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString('utf16le')
  if (bytes.includes(0)) return bytes.toString('utf16le').replace(/^\uFEFF/, '')
  return bytes.toString('utf8').replace(/^\uFEFF/, '')
}

export interface AclAce {
  sid: string
  type: string
  rights: number
}

export function aceGrantsWrite(type: string, rights: number): boolean {
  return type === 'Allow' && (rights & WRITE_BITS) !== 0
}

// Why an owner and its allow and deny entries let someone other than SYSTEM or Administrators
// change a file or folder, or null when they do not. Read-only entries, such as Users' RX, are fine.
export function windowsAclProblem(owner: string, aces: readonly AclAce[]): string | null {
  if (!WINDOWS_TRUSTED_SIDS.includes(owner)) return `owner ${owner} is not SYSTEM or Administrators`
  for (const ace of aces) {
    if (aceGrantsWrite(ace.type, ace.rights) && !WINDOWS_TRUSTED_SIDS.includes(ace.sid)) {
      return `${ace.sid} can write`
    }
  }
  return null
}

export interface FolderEntry {
  // '.' for the folder itself.
  name: string
  owner: string
  aces: AclAce[]
}

// Why the helper folder is not safe to run from: an entry someone else can change, or a file the
// install did not put there (the helper would load a DLL from its own folder first).
export function installedAclProblem(entries: readonly FolderEntry[]): string | null {
  if (!entries.some((entry) => entry.name === '.')) return 'the folder cannot be read'
  for (const entry of entries) {
    if (entry.name !== '.' && !(WINDOWS_HELPER_FILES as readonly string[]).includes(entry.name)) {
      return `${entry.name} does not belong in the folder`
    }
    const problem = windowsAclProblem(entry.owner, entry.aces)
    if (problem) return `${entry.name === '.' ? 'the folder' : entry.name}: ${problem}`
  }
  return null
}

export interface TaskRun {
  // The task's state as Get-ScheduledTask names it: Ready, Running, Queued, Disabled.
  state: string
  lastResult: number
  // LastRunTime in Unix milliseconds, or 0 when the task never ran.
  lastRunMs: number
}

export interface TaskExit {
  exit: HelperExit
  stderr: string
}

// What a task's LastTaskResult says about the helper's exit. lychee-netd exits 0 to 6 (spec 2.7);
// a larger value is Task Scheduler's own HRESULT for a run that never reached the helper, such as
// 0x80070002 for a missing program. Running, queued and never run are not an exit.
export function taskResultExit(result: number): TaskExit | null {
  if (
    result === SCHED_S_TASK_RUNNING ||
    result === SCHED_S_TASK_HAS_NOT_RUN ||
    result === SCHED_S_TASK_QUEUED
  ) {
    return null
  }
  if (Number.isInteger(result) && result >= 0 && result <= 0xff) {
    return { exit: { code: result, signal: null }, stderr: '' }
  }
  if (result === SCHED_S_TASK_TERMINATED) {
    return {
      exit: { code: null, signal: null },
      stderr: 'the network helper was stopped through its scheduled task\n'
    }
  }
  const hex = (result >>> 0).toString(16).padStart(8, '0')
  return {
    exit: { code: null, signal: null },
    stderr: `the scheduled task could not run the network helper (0x${hex})\n`
  }
}

function taskActive(run: TaskRun): boolean {
  return run.state === 'Running' || run.state === 'Queued'
}

// The exit of the run Lychee started, once the task has finished it. `baseline` is the task as it
// was before `schtasks /Run`. A LastRunTime that has not moved belongs to an earlier run, unless
// that run was still going: the task ignores a second start (IgnoreNew), so that run is the one
// Lychee gets.
export function taskRunExit(
  run: TaskRun,
  baseline: TaskRun | null,
  startedAt: number
): TaskExit | null {
  if (taskActive(run)) return null
  let ours: boolean
  if (baseline === null) ours = run.lastRunMs >= startedAt - RUN_CLOCK_SLACK_MS
  else ours = taskActive(baseline) || run.lastRunMs !== baseline.lastRunMs
  if (!ours) return null
  return taskResultExit(run.lastResult)
}

// A PowerShell single-quoted string. PowerShell also ends such a string at the typographic single
// quotes, so those are doubled as well.
export function psQuote(value: string): string {
  return `'${value.replace(/['\u2018\u2019\u201a\u201b]/g, (quote) => quote + quote)}'`
}

function psArray(values: readonly string[]): string {
  return `@(${values.map(psQuote).join(', ')})`
}

// The argument of powershell.exe -EncodedCommand: the script as UTF-16LE in base64, so any
// character survives the command line.
export function encodedCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

export function decodeCommand(encoded: string): string {
  return Buffer.from(encoded, 'base64').toString('utf16le')
}

// Every script starts by pinning PowerShell's module path to its own modules. Windows PowerShell
// otherwise looks in the user's Documents first, and the elevated step would load whatever a
// program running as the user put there under a module's name. The command that asks UAC is no
// exception (it loads Start-Process), but cannot hold double quotes, so it uses PIN_MODULES_PLAIN.
const PIN_MODULES = '$env:PSModulePath = "$PSHOME\\Modules"'
const PIN_MODULES_PLAIN = "$env:PSModulePath = $PSHOME + '\\Modules'"

// The machinery the two elevated scripts share: the system tools by full path, and a result file in
// a folder the caller made in its temporary folder. The file is always created new, so it never
// replaces anything, and never in a folder that is a link.
function elevatedPrelude(resultPath: string): string[] {
  return [
    PIN_MODULES,
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    `$resultPath = ${psQuote(resultPath)}`,
    "$state = @{ code = 1; message = '' }",
    'function Fail([int]$code, [string]$message) { $state.code = $code; throw $message }',
    'function Tool([string]$name) { [IO.Path]::Combine([Environment]::SystemDirectory, $name) }',
    // Windows PowerShell turns a native tool's stderr into errors, which 'Stop' would throw on; the
    // exit code decides instead.
    'function Run([string]$name, [string[]]$arguments) {',
    "  $ErrorActionPreference = 'Continue'",
    '  $output = & (Tool $name) @arguments 2>&1 | Out-String',
    "  if ($LASTEXITCODE -ne 0) { throw ('{0} {1} failed with exit code {2}: {3}' -f $name, ($arguments -join ' '), $LASTEXITCODE, $output.Trim()) }",
    '}',
    'function Retry([scriptblock]$action) {',
    '  for ($attempt = 1; ; $attempt++) {',
    '    try { & $action; return } catch { if ($attempt -ge 10) { throw }; Start-Sleep -Milliseconds 500 }',
    '  }',
    '}',
    'function WriteResult {',
    '  $folder = [IO.DirectoryInfo]::new([IO.Path]::GetDirectoryName($resultPath))',
    '  if (-not $folder.Exists -or ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }',
    '  $bytes = [Text.Encoding]::UTF8.GetBytes(("{0}`n{1}`n" -f $state.code, $state.message))',
    '  $stream = [IO.FileStream]::new($resultPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)',
    '  try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }',
    '}',
    // Stops the helper that runs from the folder, whoever started it: a file in use cannot be
    // replaced or removed.
    'function StopHelpers([string]$folder) {',
    "  $prefix = $folder + '\\'",
    '  $running = @(Get-CimInstance -ClassName Win32_Process -Filter "Name = \'lychee-netd.exe\'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) })',
    '  foreach ($process in $running) { Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue }',
    '  foreach ($process in $running) { Wait-Process -Id $process.ProcessId -Timeout 10 -ErrorAction SilentlyContinue }',
    '}',
    // The folder must be the one under this machine's Program Files: the script removes and
    // replaces what is in it.
    'function CheckFolder([string]$folder) {',
    `  $expected = [IO.Path]::Combine([Environment]::GetFolderPath('ProgramFiles'), ${psQuote(WINDOWS_HELPER_FOLDER)})`,
    "  if ($folder -ne $expected) { Fail 10 ('the network helper belongs in ' + $expected + ', not ' + $folder) }",
    '}'
  ]
}

function elevatedEpilogue(): string[] {
  return [
    '} catch {',
    '  $state.message = $_.Exception.Message',
    '} finally {',
    '  try { WriteResult } catch { }',
    '}',
    'exit $state.code'
  ]
}

// The PowerShell form of canonicalTaskXml, so the elevated install judges the task it registered
// exactly as Lychee does before every start.
export function canonicalTaskScript(task: string): string[] {
  const added = taskSchedulerAdditions(task)
  return [
    `[string[]]$addedLines = ${psArray(added.lines)}`,
    `[string[]]$addedPrefixes = ${psArray(added.prefixes)}`,
    'function Added([string]$line) {',
    '  foreach ($prefix in $addedPrefixes) { if ($line.StartsWith($prefix, [StringComparison]::Ordinal)) { return $true } }',
    '  return [Array]::IndexOf($addedLines, $line) -ge 0',
    '}',
    'function Leaves($node, [string]$path, $lines, [bool]$root) {',
    '  if (-not $root) {',
    '    foreach ($attribute in $node.Attributes) {',
    "      if ($attribute.Name -ceq 'xmlns' -or $attribute.Name.StartsWith('xmlns:')) { continue }",
    "      $lines.Add($path + '@' + $attribute.LocalName + '=' + $attribute.Value)",
    '    }',
    '  }',
    '  $children = @($node.ChildNodes | Where-Object { $_.NodeType -eq [Xml.XmlNodeType]::Element })',
    '  if ($children.Count -eq 0) {',
    '    $text = $node.InnerText',
    "    if ($text.Trim() -eq '') { $text = '' }",
    "    $lines.Add($path + '=' + $text)",
    '  }',
    "  foreach ($child in $children) { Leaves $child ($path + '/' + $child.LocalName) $lines $false }",
    '}',
    'function Canon([string]$text) {',
    '  $document = [Xml.XmlDocument]::new()',
    '  $document.LoadXml($text)',
    '  $lines = [Collections.Generic.List[string]]::new()',
    '  Leaves $document.DocumentElement $document.DocumentElement.LocalName $lines $true',
    '  [string[]]$kept = @($lines | Where-Object { -not (Added $_) })',
    '  [Array]::Sort($kept, [StringComparer]::Ordinal)',
    '  return $kept -join "`n"',
    '}'
  ]
}

// The PowerShell form of installedAclProblem for the elevated install, which checks the folder it
// locked before it registers the task.
function aclCheckScript(): string[] {
  return [
    `[string[]]$trusted = ${psArray(WINDOWS_TRUSTED_SIDS)}`,
    `$writeBits = ${WRITE_BITS}`,
    'function AclProblem([string]$path) {',
    "  $acl = (Get-Item -LiteralPath $path -Force).GetAccessControl([Security.AccessControl.AccessControlSections]'Owner, Access')",
    '  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value',
    "  if ($trusted -notcontains $owner) { return ($path + ' is owned by ' + $owner) }",
    '  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {',
    '    $sid = $rule.IdentityReference.Value',
    "    if ($rule.AccessControlType -eq 'Allow' -and ($rule.FileSystemRights.value__ -band $writeBits) -and $trusted -notcontains $sid) { return ($sid + ' can change ' + $path) }",
    '  }',
    "  return ''",
    '}'
  ]
}

export interface WindowsInstallScriptOptions {
  // The folder of the helper Lychee ships, which also holds wintun.dll and its license.
  source: string
  layout: WindowsHelperLayout
  sid: string
  exeSha256: string
  wintunSha256: string
  resultPath: string
}

// The elevated install. It verifies the inputs, stops the helper that runs from the folder, copies
// the three files into the folder while only SYSTEM and Administrators can read it, checks the
// copies (the hashes Lychee was built with, and WireGuard LLC's signature on wintun.dll), then lets
// Users read and run them, registers the task and reads it back. Its exit code and message go to
// resultPath; the exit codes are the EXIT_* constants.
export function windowsInstallScript(options: WindowsInstallScriptOptions): string {
  const { layout } = options
  const xml = layoutTaskXml(layout, options.sid)
  return [
    ...elevatedPrelude(options.resultPath),
    ...canonicalTaskScript(layout.task),
    ...aclCheckScript(),
    'function Sha256([string]$path) {',
    '  $algorithm = [Security.Cryptography.SHA256]::Create()',
    '  $stream = [IO.File]::OpenRead($path)',
    "  try { return -join ($algorithm.ComputeHash($stream) | ForEach-Object { $_.ToString('x2') }) } finally { $stream.Dispose(); $algorithm.Dispose() }",
    '}',
    'function Lock([string]$path, [string[]]$grants) {',
    "  Run 'takeown.exe' @('/F', $path, '/A')",
    "  Run 'icacls.exe' @($path, '/reset')",
    "  Run 'icacls.exe' (@($path, '/inheritance:r', '/grant:r') + $grants)",
    `  Run 'icacls.exe' @($path, '/setowner', ${psQuote(`*${ADMINISTRATORS_SID}`)})`,
    '}',
    'function Discard {',
    '  Unregister-ScheduledTask -TaskPath $taskPath -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue',
    '  Remove-Item -LiteralPath $dest -Recurse -Force -ErrorAction SilentlyContinue',
    '}',
    'try {',
    `  $source = ${psQuote(options.source)}`,
    `  $dest = ${psQuote(layout.dir)}`,
    `  $taskPath = ${psQuote(WINDOWS_TASK_FOLDER)}`,
    `  $taskName = ${psQuote(layout.taskName)}`,
    `  $xml = ${psQuote(xml)}`,
    `  $exeSha256 = ${psQuote(options.exeSha256)}`,
    `  $wintunSha256 = ${psQuote(options.wintunSha256)}`,
    `  [string[]]$names = ${psArray(WINDOWS_HELPER_FILES)}`,
    `  [string[]]$folderGrants = ${psArray(WINDOWS_FOLDER_GRANTS)}`,
    `  [string[]]$stagingGrants = ${psArray(STAGING_FOLDER_GRANTS)}`,
    `  [string[]]$fileGrants = ${psArray(WINDOWS_FILE_GRANTS)}`,
    '  CheckFolder $dest',
    "  if ($exeSha256 -cnotmatch '^[0-9a-f]{64}$') { Fail 11 'this Lychee build does not record the network helper''s hash' }",
    "  if ($wintunSha256 -cnotmatch '^[0-9a-f]{64}$') { Fail 13 'this Lychee build does not record the hash of wintun.dll' }",
    '  foreach ($name in $names) {',
    '    if (-not [IO.File]::Exists([IO.Path]::Combine($source, $name))) {',
    "      if ($name -eq 'lychee-netd.exe') { Fail 11 ($name + ' is missing from ' + $source) }",
    "      Fail 13 ($name + ' is missing from ' + $source)",
    '    }',
    '  }',
    // A first look at the inputs, so a wrong one fails before the installed helper is touched. The
    // copies are checked again below, where nobody else can change them.
    "  if ((Sha256 ([IO.Path]::Combine($source, 'lychee-netd.exe'))) -cne $exeSha256) { Fail 11 ('the network helper in ' + $source + ' does not match this Lychee build') }",
    "  if ((Sha256 ([IO.Path]::Combine($source, 'wintun.dll'))) -cne $wintunSha256) { Fail 13 ('wintun.dll in ' + $source + ' does not match this Lychee build') }",
    "  Import-Module ([IO.Path]::Combine($PSHOME, 'Modules', 'Microsoft.PowerShell.Security'))",
    "  Import-Module ([IO.Path]::Combine($PSHOME, 'Modules', 'ScheduledTasks'))",
    // 1. Stop this user's task and any helper that runs from the folder.
    '  $task = Get-ScheduledTask -TaskPath $taskPath -TaskName $taskName -ErrorAction SilentlyContinue',
    '  if ($task) { Stop-ScheduledTask -InputObject $task -ErrorAction SilentlyContinue }',
    '  StopHelpers $dest',
    // 2. An empty folder that only SYSTEM and Administrators can open, then the copies.
    '  [void][IO.Directory]::CreateDirectory($dest)',
    '  Lock $dest $stagingGrants',
    '  foreach ($item in @(Get-ChildItem -LiteralPath $dest -Force)) { Retry { Remove-Item -LiteralPath $item.FullName -Recurse -Force } }',
    '  foreach ($name in $names) { Retry { [IO.File]::Copy([IO.Path]::Combine($source, $name), [IO.Path]::Combine($dest, $name), $false) } }',
    // 3. The copies are the files Lychee was built with.
    "  $exe = [IO.Path]::Combine($dest, 'lychee-netd.exe')",
    "  $dll = [IO.Path]::Combine($dest, 'wintun.dll')",
    "  if ((Sha256 $exe) -cne $exeSha256) { Discard; Fail 11 'the copied network helper does not match this Lychee build' }",
    "  if ((Sha256 $dll) -cne $wintunSha256) { Discard; Fail 13 'the copied wintun.dll does not match this Lychee build' }",
    '  $signature = Get-AuthenticodeSignature -LiteralPath $dll',
    '  $signer = [string]$signature.SignerCertificate.Subject',
    "  if ($signature.Status -ne 'Valid' -or $signer -notlike '*WireGuard LLC*') { Discard; Fail 14 ('wintun.dll is not signed by WireGuard LLC (' + $signature.Status + ', ' + $signer + ')') }",
    // 4. Users may now read and run them, and nobody but SYSTEM and Administrators may change them.
    '  foreach ($name in $names) { Lock ([IO.Path]::Combine($dest, $name)) $fileGrants }',
    '  Lock $dest $folderGrants',
    '  foreach ($path in @($dest) + @($names | ForEach-Object { [IO.Path]::Combine($dest, $_) })) {',
    '    $problem = AclProblem $path',
    "    if ($problem -ne '') { Discard; Fail 12 $problem }",
    '  }',
    // 5. The task, then 6. the task as Windows registered it.
    '  Register-ScheduledTask -TaskPath $taskPath -TaskName $taskName -Xml $xml -Force | Out-Null',
    '  $registered = Export-ScheduledTask -TaskPath $taskPath -TaskName $taskName',
    '  $got = Canon $registered',
    '  $want = Canon $xml',
    '  if (-not [string]::Equals($got, $want, [StringComparison]::Ordinal)) {',
    // Which values differ, as windowsTaskXmlProblem says them, so a Windows that stores a task
    // differently can be told apart from a task someone changed.
    '    [string[]]$gotLines = $got -split "`n"',
    '    [string[]]$wantLines = $want -split "`n"',
    "    $differences = @($gotLines | Where-Object { $wantLines -cnotcontains $_ } | ForEach-Object { 'has ' + $_ }) + @($wantLines | Where-Object { $gotLines -cnotcontains $_ } | ForEach-Object { 'lacks ' + $_ })",
    '    Unregister-ScheduledTask -TaskPath $taskPath -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue',
    "    Fail 15 ('Windows registered a different scheduled task than the one Lychee asked for: ' + ($differences -join ', '))",
    '  }',
    '  $state.code = 0',
    ...elevatedEpilogue()
  ].join('\n')
}

export interface WindowsRemoveScriptOptions {
  layout: WindowsHelperLayout
  resultPath: string
}

// The elevated removal: this user's task, the helper running from the folder, and the folder. The
// task folder \Lychee\ goes too once no other account's task is left in it.
export function windowsRemoveScript(options: WindowsRemoveScriptOptions): string {
  const { layout } = options
  return [
    ...elevatedPrelude(options.resultPath),
    'try {',
    `  $dest = ${psQuote(layout.dir)}`,
    `  $taskPath = ${psQuote(WINDOWS_TASK_FOLDER)}`,
    `  $taskName = ${psQuote(layout.taskName)}`,
    '  CheckFolder $dest',
    "  Import-Module ([IO.Path]::Combine($PSHOME, 'Modules', 'ScheduledTasks'))",
    '  $task = Get-ScheduledTask -TaskPath $taskPath -TaskName $taskName -ErrorAction SilentlyContinue',
    '  if ($task) {',
    '    Stop-ScheduledTask -InputObject $task -ErrorAction SilentlyContinue',
    '    Unregister-ScheduledTask -InputObject $task -Confirm:$false',
    '  }',
    '  StopHelpers $dest',
    '  if (Test-Path -LiteralPath $dest) { Retry { Remove-Item -LiteralPath $dest -Recurse -Force } }',
    '  if (-not @(Get-ScheduledTask -TaskPath $taskPath -ErrorAction SilentlyContinue)) {',
    '    try {',
    '      $service = New-Object -ComObject Schedule.Service',
    '      $service.Connect()',
    `      $service.GetFolder('\\').DeleteFolder(${psQuote(WINDOWS_TASK_FOLDER.replace(/\\/g, ''))}, 0)`,
    '    } catch { }',
    '  }',
    '  $state.code = 0',
    ...elevatedEpilogue()
  ].join('\n')
}

// What Lychee's uninstaller runs elevated (build/installer.nsh): every account's task, any helper
// running from the folder, and the folder. NSIS keeps the whole command line in one string of at
// most 1024 characters, so the script is written short; e2e/windowsInstall.spec.ts holds it to
// that. It must also work in 32-bit Windows PowerShell, which the 32-bit uninstaller may start:
// ProgramW6432Dir is the 64-bit Program Files in both registry views, and Win32_Process sees
// 64-bit processes. The folder comes from HKLM, not the ProgramW6432 variable: an elevated process
// gets the user's own variables from HKCU\Environment, so the user could point the recursive
// removal anywhere. Its name has no wildcard characters, so rm's -Path needs no -LiteralPath. Only
// aliases built into Windows PowerShell are used (gwmi, not the CimCmdlets module's gcim).
export const WINDOWS_REMOVE_ALL_SCRIPT = [
  '$env:PSModulePath="$PSHOME\\Modules"',
  `$d=(gp HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion).ProgramW6432Dir+'\\${WINDOWS_HELPER_FOLDER}'`,
  `Get-ScheduledTask ${WINDOWS_TASK_PREFIX}* ${WINDOWS_TASK_FOLDER}|Unregister-ScheduledTask -Confirm:0`,
  `gwmi Win32_Process -Filter "Name='lychee-netd.exe'"|?{$_.ExecutablePath -like "$d\\*"}|%{spps $_.ProcessId -Force}`,
  'sleep 1',
  'rm $d -Recurse -Force'
].join('\n')

// The arguments build/installer.nsh passes to powershell.exe.
export const WINDOWS_REMOVE_ALL_ARGUMENTS = [
  '-NoProfile',
  '-NonInteractive',
  '-ExecutionPolicy',
  'Bypass',
  '-EncodedCommand',
  encodedCommand(WINDOWS_REMOVE_ALL_SCRIPT)
].join(' ')

// Reads, without elevation, what launch needs to know about the install: the owner and access
// entries of the folder and of everything in it, and how the task last ran. One line per fact,
// tab-separated (file names cannot hold a tab):
//   folder  missing
//   folder  denied      (this user cannot list it or read an access list in it)
//   entry   <name or .>  <owner SID>
//   ace     <name or .>  <SID>  <Allow|Deny>  <rights>
//   task    <state>  <LastTaskResult>  <LastRunTime in Unix ms, 0 if never>
//   task    missing
// Anything it cannot read, other than a task that does not exist, fails the script: launch then
// reports that the install could not be checked, rather than asking to install it again.
export function windowsInspectScript(layout: WindowsHelperLayout): string {
  return [
    PIN_MODULES,
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    `$dir = ${psQuote(layout.dir)}`,
    "$sections = [Security.AccessControl.AccessControlSections]'Owner, Access'",
    '$sidType = [Security.Principal.SecurityIdentifier]',
    // An install that stopped part way leaves a folder only SYSTEM and Administrators can open,
    // which installing again repairs.
    'function Denied($record) {',
    "  if ($record.CategoryInfo.Category -eq 'PermissionDenied') { return $true }",
    '  for ($e = $record.Exception; $e; $e = $e.InnerException) { if ($e -is [UnauthorizedAccessException]) { return $true } }',
    '  return $false',
    '}',
    'if ([IO.Directory]::Exists($dir)) {',
    '  try {',
    '    $folder = Get-Item -LiteralPath $dir -Force',
    '    foreach ($item in @($folder) + @(Get-ChildItem -LiteralPath $dir -Force)) {',
    "      $name = if ($item.FullName -eq $folder.FullName) { '.' } else { $item.Name }",
    '      $acl = $item.GetAccessControl($sections)',
    '      "entry`t$name`t$($acl.GetOwner($sidType).Value)"',
    '      foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {',
    '        "ace`t$name`t$($rule.IdentityReference.Value)`t$($rule.AccessControlType)`t$($rule.FileSystemRights.value__)"',
    '      }',
    '    }',
    '  } catch {',
    '    if (-not (Denied $_)) { throw }',
    '    "folder`tdenied"',
    '  }',
    '} else {',
    '  "folder`tmissing"',
    '}',
    ...taskRunLines(layout)
  ].join('\n')
}

export function windowsTaskRunScript(layout: WindowsHelperLayout): string {
  return [PIN_MODULES, "$ErrorActionPreference = 'Stop'", ...taskRunLines(layout)].join('\n')
}

function taskRunLines(layout: WindowsHelperLayout): string[] {
  return [
    'try {',
    "  Import-Module ([IO.Path]::Combine($PSHOME, 'Modules', 'ScheduledTasks'))",
    `  $task = Get-ScheduledTask -TaskPath ${psQuote(WINDOWS_TASK_FOLDER)} -TaskName ${psQuote(layout.taskName)}`,
    '  $info = Get-ScheduledTaskInfo -InputObject $task',
    '  $ran = 0',
    '  if ($info.LastRunTime) { $ran = ([DateTimeOffset]$info.LastRunTime).ToUnixTimeMilliseconds() }',
    '  "task`t$($task.State)`t$($info.LastTaskResult)`t$ran"',
    '} catch {',
    "  if ($_.CategoryInfo.Category -ne 'ObjectNotFound') { throw }",
    '  "task`tmissing"',
    '}'
  ]
}

export interface InspectReport {
  // false when the folder does not exist.
  folder: boolean
  // This user cannot list the folder or read an access list in it.
  folderDenied: boolean
  entries: FolderEntry[]
  // null when the task is missing or its line cannot be read.
  run: TaskRun | null
  // The task does not exist, as opposed to a run that cannot be read.
  taskMissing: boolean
}

export function parseInspectReport(text: string): InspectReport {
  const report: InspectReport = {
    folder: true,
    folderDenied: false,
    entries: [],
    run: null,
    taskMissing: false
  }
  const entry = (name: string): FolderEntry => {
    let found = report.entries.find((item) => item.name === name)
    if (!found) {
      found = { name, owner: '', aces: [] }
      report.entries.push(found)
    }
    return found
  }
  for (const line of text.split(/\r?\n/)) {
    const fields = line.split('\t')
    switch (fields[0]) {
      case 'folder':
        if (fields[1] === 'missing') report.folder = false
        if (fields[1] === 'denied') report.folderDenied = true
        break
      case 'entry':
        if (fields.length === 3) entry(fields[1]).owner = fields[2]
        break
      case 'ace':
        if (fields.length === 5) {
          entry(fields[1]).aces.push({ sid: fields[2], type: fields[3], rights: Number(fields[4]) })
        }
        break
      case 'task':
        if (fields.length === 4) {
          const run = {
            state: fields[1],
            lastResult: Number(fields[2]),
            lastRunMs: Number(fields[3])
          }
          if (Number.isFinite(run.lastResult) && Number.isFinite(run.lastRunMs)) report.run = run
        } else if (fields.length === 2 && fields[1] === 'missing') {
          report.taskMissing = true
        }
        break
    }
  }
  return report
}

export interface ExecOutcome {
  // null when the program could not start, was stopped, or ran out of time.
  code: number | null
  stdout: Buffer
  stderr: string
}

export type Exec = (
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number }
) => Promise<ExecOutcome>

export const execTool: Exec = (file, args, options) =>
  new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        env: options.env,
        timeout: options.timeoutMs,
        windowsHide: true,
        encoding: 'buffer',
        maxBuffer: 4 * 1024 * 1024
      },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : null) : 0
        const detail = error && code === null ? `${error.message}\n` : ''
        resolve({ code, stdout, stderr: String(stderr) + detail })
      }
    )
  })

// A program in System32, by full path so nothing on PATH can stand in for it.
export function systemTool(env: NodeJS.ProcessEnv, ...segments: string[]): string {
  return win32.join(env.SystemRoot || 'C:\\Windows', 'System32', ...segments)
}

export function powershellPath(env: NodeJS.ProcessEnv): string {
  return systemTool(env, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

// Windows PowerShell must not see PowerShell 7's module path, which a Lychee started from a
// PowerShell 7 prompt inherits. Windows names are case-insensitive, so every spelling goes.
export function powershellEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(env)) {
    if (name.toUpperCase() !== 'PSMODULEPATH') next[name] = value
  }
  return next
}

export function runPowerShell(
  exec: Exec,
  script: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = POWERSHELL_TIMEOUT_MS
): Promise<ExecOutcome> {
  return exec(
    powershellPath(env),
    [...POWERSHELL_ARGS, '-EncodedCommand', encodedCommand(script)],
    {
      env: powershellEnv(env),
      timeoutMs
    }
  )
}

// Runs a script elevated through one UAC prompt and returns its exit code: 1223 when the user
// declines. The outer PowerShell runs unelevated and only starts the elevated one; the elevated
// script travels as -EncodedCommand, so no file outside the command line is read after consent.
// The outer command is too long to encode a second time, so it is plain -Command text with no
// double quotes in it.
export async function elevateWithUac(
  exec: Exec,
  script: string,
  env: NodeJS.ProcessEnv
): Promise<number | null> {
  const powershell = powershellPath(env)
  const inner = [...POWERSHELL_ARGS, '-EncodedCommand', encodedCommand(script)].join(' ')
  const outer = [
    PIN_MODULES_PLAIN,
    "$ErrorActionPreference = 'Stop'",
    `try { $p = Start-Process -FilePath ${psQuote(powershell)} -ArgumentList ${psQuote(inner)} -Verb RunAs -Wait -PassThru -WindowStyle Hidden -WorkingDirectory ${psQuote(systemTool(env))} } catch { $code = 1; $e = $_.Exception; while ($e) { if ($e -is [ComponentModel.Win32Exception]) { $code = $e.NativeErrorCode; break }; $e = $e.InnerException }; [Console]::Error.WriteLine($_.Exception.Message); exit $code }`,
    'if ($null -eq $p.ExitCode) { exit 1 }',
    'exit $p.ExitCode'
  ].join('; ')
  const outcome = await exec(powershell, [...POWERSHELL_ARGS, '-Command', outer], {
    env: powershellEnv(env),
    timeoutMs: ELEVATED_TIMEOUT_MS
  })
  return outcome.code
}

export async function sha256File(path: string): Promise<string | null> {
  try {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
    return hash.digest('hex')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export interface WindowsLauncherDeps {
  exec: Exec
  identity: (env: NodeJS.ProcessEnv) => Promise<WindowsIdentity>
  // null when the file does not exist.
  hashFile: (path: string) => Promise<string | null>
  readText: (path: string) => Promise<string>
  pipeServerIdentity: (path: string) => Promise<{ pid: number; sid: string }>
  processImagePath: (pid: number) => Promise<string>
  openProcess: (pid: number) => Promise<ProcessHandle>
  // Runs a script elevated and returns its exit code; the default asks UAC.
  elevate: (script: string, env: NodeJS.ProcessEnv) => Promise<number | null>
  // Where the elevated script's result file goes: the user's temporary folder.
  tempDir: () => string
  now: () => number
}

export interface ExpectedHashes {
  exe: string
  wintun: string
}

interface InstallProblem {
  status: LaunchFailure
  message: string
  detail: string
}

interface InstallCheck {
  problem: InstallProblem | null
  run: TaskRun | null
}

const NOT_SET_UP = 'the network helper is not set up'
const CANNOT_CHECK = "the network helper's setup cannot be checked"

function failed(status: LaunchFailure, message: string): FailedLaunch {
  return { kind: 'failed', status, message }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function brief(text: string): string {
  const line = text
    .split(/\r?\n/)
    .map((part) => part.trim())
    .filter(Boolean)
    .pop()
  return (line ?? '').slice(0, MESSAGE_MAX)
}

function samePath(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

function notSetUp(detail: string): InstallProblem {
  return { status: 'not_installed', message: NOT_SET_UP, detail }
}

// A check that could not run says nothing about the install, and installing again would not make
// it run: Lychee would ask for UAC on every start.
function cannotCheck(detail: string): InstallProblem {
  return { status: 'unavailable', message: CANNOT_CHECK, detail }
}

// An installed file this user cannot read is what an interrupted install leaves behind (the copies
// sit in a folder only SYSTEM and Administrators can open until they are checked), and installing
// again repairs it. Any other read error is not something an install changes.
function unreadable(path: string, error: Error): InstallProblem {
  const code = (error as NodeJS.ErrnoException).code
  const detail = `${path} cannot be read: ${error.message}`
  return code === 'EPERM' || code === 'EACCES' ? notSetUp(detail) : cannotCheck(detail)
}

// The message of an elevated step's exit code when its result file has none.
function elevatedFailure(code: number | null, action: string): string {
  switch (code) {
    case EXIT_WRONG_FOLDER:
      return `${action} failed: the helper folder is not under Program Files`
    case EXIT_HELPER_HASH:
      return `${action} failed: the network helper does not match this Lychee build`
    case EXIT_UNSAFE_ACL:
      return `${action} failed: the helper folder could still be changed by other users`
    case EXIT_WINTUN:
      return `${action} failed: wintun.dll is missing or does not match this Lychee build`
    case EXIT_WINTUN_SIGNATURE:
      return `${action} failed: wintun.dll is not signed by WireGuard LLC`
    case EXIT_TASK_DIFFERS:
      return `${action} failed: Windows registered a different scheduled task than Lychee asked for`
    case null:
      return `${action} did not finish`
    default:
      return `${action} failed with code ${code}`
  }
}

export function parseElevatedResult(text: string): { code: number; message: string } | null {
  const [first, ...rest] = text.split('\n')
  const code = Number(first.trim())
  if (first.trim() === '' || !Number.isInteger(code)) return null
  return { code, message: rest.join('\n').trim() }
}

// A helper started by the scheduled task. Lychee did not spawn it, so its pid comes from the
// pipe's server (GetNamedPipeServerProcessId, through verify) and its exit code from a handle to
// that process. Until verify has seen the helper, and if the process cannot be opened, the exit
// comes from the task's LastTaskResult instead, which is how an exit before the pipe exists (6 for
// a filtered token, 4 for a held lock, 5 for a squatted name) reaches the controller.
class TaskHelper implements HelperProcess {
  pid: number | null = null
  exit: HelperExit | null = null
  stderr = ''
  readonly exited: Promise<HelperExit>
  private resolveExit: (exit: HelperExit) => void = () => {}
  private process: ProcessHandle | null = null
  private attaching: Promise<void> | null = null
  private readonly exe: string
  private readonly baseline: TaskRun | null
  private readonly startedAt: number
  private readonly taskRun: () => Promise<TaskRun | null>
  private readonly open: (pid: number) => Promise<ProcessHandle>
  private readonly now: () => number
  private readonly log: (line: string) => void

  constructor(options: {
    exe: string
    baseline: TaskRun | null
    startedAt: number
    taskRun: () => Promise<TaskRun | null>
    openProcess: (pid: number) => Promise<ProcessHandle>
    now: () => number
    log: (line: string) => void
  }) {
    this.exe = options.exe
    this.baseline = options.baseline
    this.startedAt = options.startedAt
    this.taskRun = options.taskRun
    this.open = options.openProcess
    this.now = options.now
    this.log = options.log
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve
    })
    void this.watchTask()
  }

  // Follows the process verify found behind the pipe, once it is the installed helper.
  attach(pid: number): Promise<void> {
    if (this.exit || this.process) return Promise.resolve()
    this.attaching ??= this.follow(pid).finally(() => {
      this.attaching = null
    })
    return this.attaching
  }

  kill(): void {
    // An unelevated Lychee cannot end the elevated helper. It stops on `quit`, or by itself once
    // its grace period runs out with nobody connected (spec 10.6).
  }

  private async follow(pid: number): Promise<void> {
    let handle: ProcessHandle
    try {
      handle = await this.open(pid)
    } catch (error) {
      this.log(`cannot follow the network helper (pid ${pid}): ${describe(error)}`)
      return
    }
    if (!samePath(handle.imagePath, this.exe) || this.exit || this.process) {
      handle.close()
      return
    }
    this.process = handle
    this.pid = pid
    void this.watchProcess(handle)
  }

  private finish(exit: HelperExit, stderr: string): void {
    if (this.exit) return
    this.exit = exit
    this.stderr = stderr
    this.process?.close()
    this.resolveExit(exit)
  }

  private async watchTask(): Promise<void> {
    let wait = TASK_POLL_FIRST_MS
    while (!this.exit && !this.process) {
      await sleep(wait, undefined, { ref: false })
      if (this.exit || this.process) return
      const run = await this.taskRun()
      if (this.exit || this.process) return
      const ended = run ? taskRunExit(run, this.baseline, this.startedAt) : null
      if (ended) {
        this.finish(ended.exit, ended.stderr)
        return
      }
      if (run && !taskActive(run) && this.now() - this.startedAt > TASK_START_LIMIT_MS) {
        this.finish(
          { code: null, signal: null },
          'the scheduled task did not start the network helper\n'
        )
        return
      }
      wait = Math.min(wait * 2, TASK_POLL_MAX_MS)
    }
  }

  private async watchProcess(handle: ProcessHandle): Promise<void> {
    while (!this.exit) {
      let code: number | null
      try {
        code = handle.exitCode()
      } catch (error) {
        this.log(`cannot read the network helper's exit code: ${describe(error)}`)
        this.process = null
        handle.close()
        void this.watchTask()
        return
      }
      if (code !== null) {
        this.finish({ code, signal: null }, '')
        return
      }
      await sleep(PROCESS_POLL_MS, undefined, { ref: false })
    }
  }
}

export class WindowsLauncher implements PlatformLauncher {
  private readonly deps: WindowsLauncherDeps

  constructor(deps: Partial<WindowsLauncherDeps> = {}) {
    const exec = deps.exec ?? execTool
    this.deps = {
      exec,
      identity: windowsIdentity,
      hashFile: sha256File,
      readText: (path) => readFile(path, 'utf8'),
      pipeServerIdentity,
      processImagePath,
      openProcess,
      elevate: (script, env) => elevateWithUac(exec, script, env),
      tempDir: tmpdir,
      now: Date.now,
      ...deps
    }
  }

  async launch(
    binary: string,
    env: HelperEnvironment,
    log: (line: string) => void
  ): Promise<LaunchResult> {
    const identity = await this.identityOf(env)
    if ('kind' in identity) return identity
    const expected = await this.expectedHashes(binary, env)
    if ('kind' in expected) return expected
    const layout = windowsHelperLayout(env.env, identity.sid)
    const checked = await this.check(layout, identity.sid, expected, env)
    if (checked.problem) {
      log(`the network helper cannot start: ${checked.problem.detail}`)
      return failed(checked.problem.status, checked.problem.message)
    }
    const startedAt = this.deps.now()
    const started = await this.deps.exec(
      systemTool(env.env, 'schtasks.exe'),
      ['/Run', '/TN', layout.task],
      { env: env.env, timeoutMs: TOOL_TIMEOUT_MS }
    )
    if (started.code !== 0) {
      return failed(
        'unavailable',
        `the scheduled task ${layout.task} did not start${brief(started.stderr) ? `: ${brief(started.stderr)}` : ''}`
      )
    }
    log(`started the scheduled task ${layout.task}`)
    const helper = new TaskHelper({
      exe: layout.exe,
      baseline: checked.run,
      startedAt,
      taskRun: () => this.taskRun(layout, env.env),
      openProcess: this.deps.openProcess,
      now: this.deps.now,
      log
    })
    return {
      kind: 'launched',
      process: helper,
      path: layout.control,
      verify: this.verifier(layout, identity.sid, helper)
    }
  }

  async install(
    binary: string,
    env: HelperEnvironment,
    log: (line: string) => void
  ): Promise<InstallResult> {
    const identity = await this.identityOf(env)
    if ('kind' in identity) return identity
    const expected = await this.expectedHashes(binary, env)
    if ('kind' in expected) return expected
    const layout = windowsHelperLayout(env.env, identity.sid)
    log(`setting up the network helper ${env.helperVersion} in ${layout.dir}`)
    const outcome = await this.runElevated(
      (resultPath) =>
        windowsInstallScript({
          source: win32.dirname(binary),
          layout,
          sid: identity.sid,
          exeSha256: expected.exe,
          wintunSha256: expected.wintun,
          resultPath
        }),
      env.env
    )
    if (outcome.code === ERROR_CANCELLED) return failed('needs_permission', PERMISSION_MESSAGE)
    if (outcome.code !== 0) {
      if (outcome.message) log(`setting up the network helper failed: ${outcome.message}`)
      return failed(
        'unavailable',
        outcome.message
          ? `setting up the network helper failed: ${brief(outcome.message)}`
          : elevatedFailure(outcome.code, 'setting up the network helper')
      )
    }
    const checked = await this.check(layout, identity.sid, expected, env)
    if (checked.problem) {
      log(`the network helper was set up, but ${checked.problem.detail}`)
      return failed('unavailable', `the network helper was set up, but ${checked.problem.detail}`)
    }
    return { kind: 'installed' }
  }

  async uninstall(env: HelperEnvironment, log: (line: string) => void): Promise<RemoveResult> {
    const identity = await this.identityOf(env)
    if ('kind' in identity) return identity
    const layout = windowsHelperLayout(env.env, identity.sid)
    log(`removing the network helper from ${layout.dir} and the task ${layout.task}`)
    const outcome = await this.runElevated(
      (resultPath) => windowsRemoveScript({ layout, resultPath }),
      env.env
    )
    if (outcome.code === ERROR_CANCELLED) return failed('needs_permission', PERMISSION_MESSAGE)
    if (outcome.code !== 0) {
      if (outcome.message) log(`removing the network helper failed: ${outcome.message}`)
      return failed(
        'unavailable',
        outcome.message
          ? `removing the network helper failed: ${brief(outcome.message)}`
          : elevatedFailure(outcome.code, 'removing the network helper')
      )
    }
    return { kind: 'removed' }
  }

  async existing(env: HelperEnvironment): Promise<ExistingHelper[]> {
    try {
      const identity = await this.deps.identity(env.env)
      if (!identity.administrator) return []
      const layout = windowsHelperLayout(env.env, identity.sid)
      return [{ path: layout.control, verify: this.verifier(layout, identity.sid, null) }]
    } catch {
      return []
    }
  }

  // Spec 2.4 rule 6, plus the program: the pipe's server must be this user's process, running the
  // installed helper.
  private verifier(
    layout: WindowsHelperLayout,
    sid: string,
    helper: TaskHelper | null
  ): () => Promise<void> {
    return async () => {
      const server = await this.deps.pipeServerIdentity(layout.control)
      if (server.sid !== sid) {
        throw new Error(`${layout.control} belongs to another process (pid ${server.pid})`)
      }
      const image = await this.deps.processImagePath(server.pid)
      if (!samePath(image, layout.exe)) {
        throw new Error(`${layout.control} is served by ${image}, not ${layout.exe}`)
      }
      await helper?.attach(server.pid)
    }
  }

  private async identityOf(env: HelperEnvironment): Promise<WindowsIdentity | FailedLaunch> {
    let identity: WindowsIdentity
    try {
      identity = await this.deps.identity(env.env)
    } catch (error) {
      return failed('unavailable', `cannot read the Windows user identity: ${describe(error)}`)
    }
    if (!identity.administrator) return failed('needs_admin', ADMIN_ACCOUNT_MESSAGE)
    if (!SID.test(identity.sid)) {
      return failed('unavailable', `cannot read the Windows user identity: ${identity.sid}`)
    }
    return identity
  }

  // The hashes the installed copies must have. A package records them in app.asar when it is
  // built (scripts/before-pack.mjs); a development build hashes the files it would install.
  private async expectedHashes(
    binary: string,
    env: HelperEnvironment
  ): Promise<ExpectedHashes | FailedLaunch> {
    if (env.packaged) {
      const manifest = join(env.resourcesPath, 'app.asar', 'out', 'main', 'netd-helper.json')
      try {
        const parsed = JSON.parse(await this.deps.readText(manifest)) as Record<string, unknown>
        const exe = parsed.sha256
        const wintun = parsed.wintunSha256
        if (
          parsed.target === 'win-x64' &&
          typeof exe === 'string' &&
          HASH.test(exe) &&
          typeof wintun === 'string' &&
          HASH.test(wintun)
        ) {
          return { exe, wintun }
        }
      } catch {
        // Reported below.
      }
      return failed('unavailable', "this Lychee build does not record the network helper's hashes")
    }
    const exe = await this.hashOrNull(binary)
    const wintun = await this.hashOrNull(win32.join(win32.dirname(binary), 'wintun.dll'))
    if (!exe || !wintun) {
      return failed(
        'unavailable',
        `${exe ? 'wintun.dll' : binary} is missing; build it with node scripts/build-netd.mjs --target win-x64`
      )
    }
    return { exe, wintun }
  }

  private async hashOrNull(path: string): Promise<string | null> {
    try {
      return await this.deps.hashFile(path)
    } catch {
      return null
    }
  }

  // Whether the installed helper is the one this Lychee would install, read without elevation:
  // the copies' hashes, the folder's owner and access entries, and the registered task.
  private async check(
    layout: WindowsHelperLayout,
    sid: string,
    expected: ExpectedHashes,
    env: HelperEnvironment
  ): Promise<InstallCheck> {
    const hash = (path: string): Promise<string | null | Error> =>
      this.deps
        .hashFile(path)
        .catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))))
    const [exe, wintun, query, inspected] = await Promise.all([
      hash(layout.exe),
      hash(layout.wintun),
      this.deps.exec(systemTool(env.env, 'schtasks.exe'), ['/Query', '/TN', layout.task, '/XML'], {
        env: env.env,
        timeoutMs: TOOL_TIMEOUT_MS
      }),
      runPowerShell(this.deps.exec, windowsInspectScript(layout), env.env)
    ])
    const report =
      inspected.code === 0 ? parseInspectReport(inspected.stdout.toString('utf8')) : null
    const run = report?.run ?? null
    const problem = (found: InstallProblem): InstallCheck => ({ problem: found, run })
    if (exe === null) return problem(notSetUp(`${layout.exe} is missing`))
    if (exe instanceof Error) return problem(unreadable(layout.exe, exe))
    if (!report) {
      const reason = brief(inspected.stderr) || `exit code ${String(inspected.code)}`
      return problem(cannotCheck(`the helper folder and task cannot be read: ${reason}`))
    }
    if (!report.folder) return problem(notSetUp(`${layout.dir} is missing`))
    if (report.folderDenied) {
      return problem(notSetUp(`${layout.dir} cannot be read by this user`))
    }
    if (query.code !== 0) {
      if (report.taskMissing) {
        return problem(notSetUp(`the task ${layout.task} is not registered for this user`))
      }
      const reason = brief(query.stderr) || `exit code ${String(query.code)}`
      return problem(cannotCheck(`schtasks cannot read the task ${layout.task}: ${reason}`))
    }
    const acl = installedAclProblem(report.entries)
    if (acl) return problem(notSetUp(`${layout.dir} is not safe to run from: ${acl}`))
    if (wintun === null) return problem(notSetUp(`${layout.wintun} is missing`))
    if (wintun instanceof Error) return problem(unreadable(layout.wintun, wintun))
    if (exe !== expected.exe) {
      const message = await this.versionMessage(layout, env)
      return problem({ status: 'out_of_date', message, detail: `${layout.exe} has SHA-256 ${exe}` })
    }
    if (wintun !== expected.wintun) {
      return problem({
        status: 'out_of_date',
        message: 'the installed wintun.dll does not match this version of Lychee',
        detail: `${layout.wintun} has SHA-256 ${wintun}`
      })
    }
    const xml = windowsTaskXmlProblem(
      decodeTaskXml(query.stdout),
      layoutTaskXml(layout, sid),
      layout.task
    )
    if (xml) {
      return problem({
        status: 'out_of_date',
        message: "the network helper's scheduled task does not match this version of Lychee",
        detail: xml
      })
    }
    return { problem: null, run }
  }

  private async versionMessage(
    layout: WindowsHelperLayout,
    env: HelperEnvironment
  ): Promise<string> {
    const outcome = await this.deps.exec(layout.exe, ['version'], {
      env: env.env,
      timeoutMs: TOOL_TIMEOUT_MS
    })
    const installed = /lychee-netd\s+(\S+)/.exec(outcome.stdout.toString('utf8'))?.[1]
    if (outcome.code === 0 && installed && installed !== env.helperVersion) {
      return helperOutOfDateMessage(installed, env.helperVersion, 'installed')
    }
    return 'the installed network helper does not match this version of Lychee'
  }

  private async taskRun(
    layout: WindowsHelperLayout,
    env: NodeJS.ProcessEnv
  ): Promise<TaskRun | null> {
    const outcome = await runPowerShell(this.deps.exec, windowsTaskRunScript(layout), env)
    if (outcome.code !== 0) return null
    return parseInspectReport(outcome.stdout.toString('utf8')).run
  }

  // Runs an elevated script that reports through a result file in a new folder of the user's
  // temporary folder. The exit code decides; the file only adds the message.
  private async runElevated(
    script: (resultPath: string) => string,
    env: NodeJS.ProcessEnv
  ): Promise<{ code: number | null; message: string }> {
    let dir: string
    try {
      dir = await mkdtemp(join(this.deps.tempDir(), 'lychee-netd-'))
    } catch (error) {
      return { code: null, message: `cannot make a temporary folder: ${describe(error)}` }
    }
    const resultPath = join(dir, 'result.txt')
    try {
      const code = await this.deps.elevate(script(resultPath), env)
      let reported: { code: number; message: string } | null = null
      try {
        reported = parseElevatedResult(await readFile(resultPath, 'utf8'))
      } catch {
        // No result file: the prompt was declined, or the script never ran.
      }
      return { code, message: reported && reported.code === code ? reported.message : '' }
    } catch (error) {
      return { code: null, message: describe(error) }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

// The launcher a Windows NativeLauncher takes as `windows` (src/main/ipc/handlers.ts).
export const windowsLauncher: PlatformLauncher = new WindowsLauncher()
