import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeNotices } from './netd-notices.mjs'
import { goEnv, pinnedToolchain } from './netd-toolchain.mjs'

// Cross-compiles native/netd into build/netd/<electron-builder os>-<arch>/ for every packaged
// target, with no cgo so the binaries carry no host dependency. The output directory names use
// electron-builder's ${os}-${arch} vocabulary so extraResources can copy them directly (L-2).
// Every output directory also gets THIRD-PARTY-NOTICES-netd.md, which ships as
// resources/helper/THIRD-PARTY-NOTICES-netd.md. Every go command runs the Go release go.mod's
// toolchain line names, exactly (netd-toolchain.mjs).

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const netdDir = join(root, 'native', 'netd')
const outRoot = join(root, 'build', 'netd')
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const NOTICES = 'THIRD-PARTY-NOTICES-netd.md'

// Each target maps a Go GOOS/GOARCH to electron-builder's directory name.
const targets = [
  { goos: 'linux', goarch: 'amd64', dir: 'linux-x64' },
  { goos: 'linux', goarch: 'arm64', dir: 'linux-arm64' },
  { goos: 'darwin', goarch: 'amd64', dir: 'mac-x64' },
  { goos: 'darwin', goarch: 'arm64', dir: 'mac-arm64' },
  { goos: 'windows', goarch: 'amd64', dir: 'win-x64' }
]

const requested = parseTargets(process.argv.slice(2))
const known = [...targets.map((t) => t.dir), 'win-arm64']
if (requested && !known.some((dir) => requested.has(dir))) {
  console.error(`No matching --target; known targets: ${known.join(', ')}`)
  process.exit(1)
}
const selected = requested ? targets.filter((t) => requested.has(t.dir)) : targets

let toolchain
try {
  toolchain = pinnedToolchain()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
}

// The notices cover the modules linked on every target, so one file serves all of them. It is
// generated once per run, before any build, and fails the run if a module ships no license.
const notices = join(outRoot, NOTICES)
try {
  const modules = writeNotices(notices)
  console.log(
    `wrote build/netd/${NOTICES} (${modules.length} Go modules and the Go standard library)`
  )
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
}

for (const t of selected) {
  const outDir = join(outRoot, t.dir)
  mkdirSync(outDir, { recursive: true })
  const binary = t.goos === 'windows' ? 'lychee-netd.exe' : 'lychee-netd'
  const outPath = join(outDir, binary)
  // The Windows helper is a GUI-subsystem program, so Windows never gives it a console window.
  // A console build started by the scheduled task with the user's interactive token opens one,
  // and closing that window kills the helper and stops merging. Its stdout and stderr still work
  // through pipes and redirection, which is how Lychee reads `lychee-netd version`.
  const ldflags = ['-s', '-w', `-X main.version=${version}`]
  if (t.goos === 'windows') ldflags.push('-H', 'windowsgui')
  console.log(`building ${t.goos}/${t.goarch} with ${toolchain} -> build/netd/${t.dir}/${binary}`)
  execFileSync(
    'go',
    [
      'build',
      '-trimpath',
      '-buildvcs=false',
      '-ldflags',
      ldflags.join(' '),
      '-o',
      outPath,
      './cmd/lychee-netd'
    ],
    { cwd: netdDir, stdio: 'inherit', env: goEnv({ GOOS: t.goos, GOARCH: t.goarch }) }
  )
  checkBuiltWith(outPath)
  copyFileSync(notices, join(outDir, NOTICES))
  if (t.dir === 'win-x64') {
    ensureWintun(outDir, requested !== null)
  }
}

// Windows arm64 ships without the helper for now (amd64 only). A well-defined empty helper folder
// with an UNSUPPORTED marker lets the app show "Unsupported here" instead of failing at launch.
if (!requested || requested.has('win-arm64')) {
  const armDir = join(outRoot, 'win-arm64')
  mkdirSync(armDir, { recursive: true })
  rmSync(join(armDir, 'lychee-netd.exe'), { force: true })
  writeFileSync(
    join(armDir, 'UNSUPPORTED'),
    'lychee-netd is not built for Windows arm64 yet; the Network page shows "Unsupported here".\n'
  )
  copyFileSync(notices, join(armDir, NOTICES))
}

console.log('build-netd: done')

function parseTargets(argv) {
  const out = new Set()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--target') {
      const v = argv[++i]
      if (v) v.split(',').forEach((x) => out.add(x.trim()))
    } else if (a.startsWith('--target=')) {
      a.slice('--target='.length)
        .split(',')
        .forEach((x) => out.add(x.trim()))
    } else if (a === '--host') {
      out.add(hostTarget())
    }
  }
  return out.size ? out : null
}

function hostTarget() {
  const os = { linux: 'linux', darwin: 'mac', win32: 'win' }[process.platform]
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  if (!os) {
    console.error(`lychee-netd has no build for ${process.platform}`)
    process.exit(1)
  }
  return `${os}-${arch}`
}

// GOTOOLCHAIN names the release, but Go takes a binary of that name on PATH on trust, so the Go
// version is read back from the binary itself.
function checkBuiltWith(binary) {
  const out = execFileSync('go', ['version', binary], {
    cwd: netdDir,
    encoding: 'utf8',
    env: goEnv()
  })
  const built = /:\s+(go\S+)$/.exec(out.trim())?.[1] ?? out.trim()
  if (built !== toolchain) {
    console.error(
      `build-netd: ${binary} was built with ${built}, not ${toolchain} (native/netd/go.mod)`
    )
    process.exit(1)
  }
}

function ensureWintun(outDir, required) {
  const fetch = join(root, 'scripts', 'fetch-wintun.mjs')
  if (existsSync(fetch)) {
    execFileSync('node', [fetch, '--out', outDir], { cwd: root, stdio: 'inherit' })
  }
  const dll = join(outDir, 'wintun.dll')
  if (existsSync(dll)) return
  const reason = `${dll} is missing; a Windows helper cannot ship without Wintun. Run node scripts/fetch-wintun.mjs to download it`
  if (!required) {
    console.warn(`build-netd: warning: ${reason}; the win-x64 helper is incomplete`)
    return
  }
  console.error(`build-netd: ${reason}`)
  process.exit(1)
}
