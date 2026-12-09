import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { goEnv, pinnedToolchain } from './netd-toolchain.mjs'

// Generates THIRD-PARTY-NOTICES-netd.md: the license texts, and any NOTICE files, of the Go modules
// linked into lychee-netd, plus the license of the Go standard library and runtime, which every Go
// binary links statically. The module list comes from the packages the helper actually imports on
// each target, not from go.mod's module graph: gVisor's go.mod alone names about 150 modules that
// netstack never imports. build-netd.mjs runs this on every build, so the file matches the binaries.
// Every go command here runs the release go.mod's toolchain line pins, as the build's do
// (netd-toolchain.mjs), so the standard library section names the Go that built the helper.

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const netdDir = join(root, 'native', 'netd')

// Every GOOS/GOARCH pair build-netd.mjs compiles. Windows arm64 ships no helper.
const PLATFORMS = [
  ['linux', 'amd64'],
  ['linux', 'arm64'],
  ['darwin', 'amd64'],
  ['darwin', 'arm64'],
  ['windows', 'amd64']
]

// One line per package: its module's path and version, and the replacement's if go.mod has one.
// Standard library packages and those of the main module (native/netd itself) print empty lines.
const MODULE_FORMAT =
  '{{with .Module}}{{if not .Main}}{{.Path}} {{.Version}}{{with .Replace}} => {{.Path}} {{.Version}}{{end}}{{end}}{{end}}'

const LICENSE_FILE = /^(licen[cs]e|copying)/i
const NOTICE_FILE = /^notice/i

export const STDLIB_HEADING = 'Go standard library and runtime'

// Writes the notices to outFile and returns the "<path> <version>" of every module it covers.
// Throws if a linked module ships no license file.
export function writeNotices(outFile) {
  const modules = linkedModules()
  const sections = [netMergeSection(), ...modules.map(moduleSection), stdlibSection()]
  const text = [header(), ...sections].join('\n\n') + '\n'
  mkdirSync(dirname(outFile), { recursive: true })
  writeFileSync(outFile, text)
  return modules.map((m) => m.heading)
}

// The "## " headings of a notices file, outside fenced license texts. A module's heading is
// "<path> <version>", or "<path> <version> => <path> <version>" when go.mod replaces it.
export function noticeHeadings(text) {
  const headings = []
  let fence = null
  for (const line of text.split('\n')) {
    const run = /^(`{3,})/.exec(line)?.[1]
    if (fence) {
      if (run && run.length >= fence.length && line.trim() === run) fence = null
      continue
    }
    if (run) {
      fence = run
      continue
    }
    if (line.startsWith('## ')) headings.push(line.slice(3).trim())
  }
  return headings
}

// The "<path> <version>" pairs the notices cover: both sides of a replaced module's heading.
export function noticeModules(text) {
  const covered = new Set()
  for (const heading of noticeHeadings(text)) {
    const match = /^(\S+) (\S+)(?: => (\S+) (\S+))?$/.exec(heading)
    if (!match) continue
    covered.add(`${match[1]} ${match[2]}`)
    if (match[3]) covered.add(`${match[3]} ${match[4]}`)
  }
  return covered
}

function linkedModules() {
  const byHeading = new Map()
  for (const [goos, goarch] of PLATFORMS) {
    const out = go(['list', '-deps', '-f', MODULE_FORMAT, './cmd/lychee-netd'], {
      GOOS: goos,
      GOARCH: goarch
    })
    for (const line of out.split('\n')) {
      const heading = line.trim()
      if (heading && !byHeading.has(heading)) byHeading.set(heading, parseModule(heading))
    }
  }
  return [...byHeading.values()].sort((a, b) => compare(a.heading, b.heading))
}

function parseModule(heading) {
  const [path, version, arrow, replacePath, replaceVersion] = heading.split(' ')
  if (!version || (arrow && arrow !== '=>')) {
    throw new Error(`netd-notices: cannot parse the module line "${heading}"`)
  }
  if (!arrow) return { heading, path, version, source: { path, version } }
  // A directory replacement has no version, so the module cache cannot resolve its license.
  // A shipped helper links published module versions only.
  if (!replacePath || !replaceVersion) {
    throw new Error(
      `netd-notices: ${path} is replaced by a local directory, whose license cannot be resolved`
    )
  }
  return { heading, path, version, source: { path: replacePath, version: replaceVersion } }
}

function moduleDir({ path, version }) {
  const target = `${path}@${version}`
  let out
  try {
    out = go(['mod', 'download', '-json', target])
  } catch (error) {
    // On failure go still prints the JSON object, with the reason in Error.
    out = error.stdout?.toString() ?? ''
    const reason = safeJson(out)?.Error ?? error.message
    throw new Error(`netd-notices: go mod download ${target} failed: ${reason}`)
  }
  const info = safeJson(out)
  if (!info?.Dir || !existsSync(info.Dir)) {
    throw new Error(`netd-notices: go mod download ${target} returned no module directory`)
  }
  return info.Dir
}

function moduleSection(module) {
  const dir = moduleDir(module.source)
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
  const licenses = files.filter((name) => LICENSE_FILE.test(name)).sort(compare)
  const notices = files.filter((name) => NOTICE_FILE.test(name)).sort(compare)
  if (!licenses.length) {
    throw new Error(
      `netd-notices: ${module.source.path}@${module.source.version} (${dir}) has no LICENSE, LICENCE or COPYING file`
    )
  }
  const parts = [`## ${module.heading}`]
  for (const name of [...licenses, ...notices]) {
    parts.push(`### ${name}`, fenced(readFileSync(join(dir, name), 'utf8')))
  }
  return parts.join('\n\n')
}

function netMergeSection() {
  return [
    '## net-merge',
    'lychee-netd is ported from net-merge by Rohit Mahto, https://github.com/rohit267/net-merge.',
    '### LICENSE',
    fenced(readFileSync(join(netdDir, 'LICENSE-net-merge'), 'utf8'))
  ].join('\n\n')
}

function stdlibSection() {
  const [goroot, goversion] = go(['env', 'GOROOT', 'GOVERSION'])
    .trim()
    .split('\n')
    .map((line) => line.trim())
  const pinned = pinnedToolchain()
  if (goversion !== pinned) {
    throw new Error(`netd-notices: go reports ${goversion}, not ${pinned} (native/netd/go.mod)`)
  }
  return [
    `## ${STDLIB_HEADING}`,
    `Built with ${goversion}.`,
    '### LICENSE',
    fenced(goLicense(goroot))
  ].join('\n\n')
}

// The Go distribution's own LICENSE. Homebrew moves it out of GOROOT (…/libexec) into the keg
// above it, so look there too, but only accept a file that is the Go license.
function goLicense(goroot) {
  const own = join(goroot, 'LICENSE')
  if (existsSync(own)) return readFileSync(own, 'utf8')
  const keg = join(dirname(goroot), 'LICENSE')
  if (existsSync(keg)) {
    const text = readFileSync(keg, 'utf8')
    if (/^Copyright \d{4} The Go Authors\./.test(text)) return text
  }
  throw new Error(
    `netd-notices: ${own} is missing, so the Go standard library's license cannot ship. ` +
      'Use a Go distribution that keeps GOROOT/LICENSE (the go.dev/dl archives do).'
  )
}

function header() {
  return [
    '# Third-party notices for lychee-netd',
    '<!-- Generated by scripts/netd-notices.mjs from the modules linked into lychee-netd. -->',
    "lychee-netd is Lychee's network helper, built from native/netd in the Lychee source tree. " +
      'It is ported from net-merge, and it statically links the Go modules and the Go standard ' +
      'library and runtime listed below. Each section reproduces the license file, and any ' +
      'NOTICE file, that the code ships at the version linked.',
    'On Windows, wintun.dll ships next to the helper under its own license, in wintun-LICENSE.txt.'
  ].join('\n\n')
}

// A fenced block longer than any backtick run inside the text, so no license can close it early.
function fenced(text) {
  const body = text.replace(/\r\n?/g, '\n').replace(/\s+$/, '')
  const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map((run) => run.length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}text\n${body}\n${fence}`
}

function go(args, env = {}) {
  return execFileSync('go', args, {
    cwd: netdDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    env: goEnv(env)
  })
}

function safeJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function isDirectRun() {
  const entry = process.argv[1]
  if (!entry) return false
  return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
}

if (isDirectRun()) {
  const outFile = process.argv[2] ?? join(root, 'build', 'netd', 'THIRD-PARTY-NOTICES-netd.md')
  try {
    const modules = writeNotices(outFile)
    console.log(`netd-notices: wrote ${outFile} (${modules.length} modules)`)
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  }
}
