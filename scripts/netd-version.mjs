import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// The network helper's version: a hash of everything that decides what lychee-netd's binary is,
// rendered as netd-<12 hex digits>. build-netd.mjs stamps it into the helper, and
// electron.vite.config.ts builds it into Lychee as the only helper version Lychee runs. Two builds
// of the same helper source get the same version, and any change to that source gives a new one,
// so a Lychee release that leaves the helper alone keeps the installed helper, and a Mac asks for
// an administrator password only when an update really changes it.
//
// The hash covers these files, by their path from the repository root:
// - native/netd/go.mod and go.sum, which name the linked modules and the pinned Go release;
// - every .go file that go build compiles into the helper, under native/netd/cmd and
//   native/netd/internal: not _test.go files, testdata, or names starting with . or _, all of
//   which go leaves out of a build. native/netd/scripts holds test tools that the helper does not
//   link, and is left out too;
// - this file, which holds the go build arguments (netdBuildArgs), and netd-toolchain.mjs, which
//   sets the rest of the build's environment, so a change in how the helper is built changes the
//   version as well. Hashing the files themselves, rather than a constant, keeps the version a
//   function of the tree alone, so netdVersionAt() gives an older commit the version that commit's
//   own build stamped.
//
// Line endings: the repository has no .gitattributes, so a Windows checkout with core.autocrlf
// has CRLF where git stores LF. Go reads both the same way, so every CRLF is hashed as LF, and
// every checkout of one commit gets one version.
//
//   node scripts/netd-version.mjs      prints the version of the helper in this working tree

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const NETD = 'native/netd'
const BUILD_SCRIPTS = ['scripts/netd-toolchain.mjs', 'scripts/netd-version.mjs']
const MODULE_FILES = [`${NETD}/go.mod`, `${NETD}/go.sum`]
const SOURCE_DIRS = [`${NETD}/cmd`, `${NETD}/internal`]
// Other files go build compiles or links when they sit in a package directory. The helper has
// none; hashing only .go files is right until one appears, and then this file must change.
const OTHER_BUILD_INPUT = /\.(?:s|S|sx|syso)$/
const EMBED = /^\/\/go:embed\s/m

export const NETD_VERSION_PATTERN = /^netd-[0-9a-f]{12}$/

// The `go build` arguments for one helper, run in native/netd. The Windows helper is a
// GUI-subsystem program, so Windows never gives it a console window. A console build started by
// the scheduled task with the user's interactive token opens one, and closing that window kills
// the helper and stops merging. Its stdout and stderr still work through pipes and redirection,
// which is how Lychee reads `lychee-netd version`.
export function netdBuildArgs(goos, output, version) {
  const ldflags = ['-s', '-w', `-X main.version=${version}`]
  if (goos === 'windows') ldflags.push('-H', 'windowsgui')
  return [
    'build',
    '-trimpath',
    '-buildvcs=false',
    '-ldflags',
    ldflags.join(' '),
    '-o',
    output,
    './cmd/lychee-netd'
  ]
}

// Which of the repository's files the version covers. Throws for a file the helper's build would
// use that the hash does not cover.
function covered(path) {
  if (BUILD_SCRIPTS.includes(path) || MODULE_FILES.includes(path)) return true
  if (!SOURCE_DIRS.some((dir) => path.startsWith(`${dir}/`))) return false
  const parts = path.slice(NETD.length + 1).split('/')
  if (parts.some((part) => part === 'testdata' || /^[._]/.test(part))) return false
  if (OTHER_BUILD_INPUT.test(path)) {
    throw new Error(
      `${path} is built into lychee-netd, but scripts/netd-version.mjs hashes only .go files`
    )
  }
  return path.endsWith('.go') && !path.endsWith('_test.go')
}

function withLf(content) {
  return Buffer.from(content.toString('latin1').replaceAll('\r\n', '\n'), 'latin1')
}

// The version of the given files, each { path, content }, which must be every file covered().
export function netdVersionOf(files) {
  const hash = createHash('sha256')
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  for (const { path, content } of sorted) {
    const text = withLf(content)
    if (path.endsWith('.go') && EMBED.test(text.toString('latin1'))) {
      throw new Error(`${path} embeds files, which scripts/netd-version.mjs does not hash`)
    }
    hash.update(`${path}\0${text.length}\0`)
    hash.update(text)
  }
  return `netd-${hash.digest('hex').slice(0, 12)}`
}

function filesUnder(root, dir) {
  const found = []
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) found.push(...filesUnder(root, path))
    else if (entry.isFile()) found.push(path)
  }
  return found
}

// The version of the helper in the working tree at `root`, which is what build-netd.mjs builds,
// or null when that tree has no native/netd/go.mod.
export function netdVersion(root = ROOT) {
  if (!existsSync(join(root, MODULE_FILES[0]))) return null
  const paths = [
    ...[...BUILD_SCRIPTS, ...MODULE_FILES].filter((path) => existsSync(join(root, path))),
    ...SOURCE_DIRS.flatMap((dir) => (existsSync(join(root, dir)) ? filesUnder(root, dir) : []))
  ]
  return netdVersionOf(
    paths.filter(covered).map((path) => ({ path, content: readFileSync(join(root, path)) }))
  )
}

// The version of the helper in `revision` of the git repository at `cwd`, read through git, or
// null when that revision has no native/netd/go.mod. Throws when git cannot read the revision.
export function netdVersionAt(revision, cwd = ROOT) {
  const git = (args, input) =>
    execFileSync('git', args, { cwd, input, maxBuffer: 256 * 1024 * 1024, stdio: 'pipe' })
  const commit = `${revision}^{commit}`
  const listing = git(['ls-tree', '-r', '-z', '--full-tree', commit, '--', NETD, 'scripts'])
  const blobs = []
  for (const line of listing.toString('utf8').split('\0')) {
    const match = /^\d+ (\w+) ([0-9a-f]+)\t(.+)$/s.exec(line)
    if (match && match[1] === 'blob' && covered(match[3])) {
      blobs.push({ path: match[3], object: match[2] })
    }
  }
  if (!blobs.some((blob) => blob.path === MODULE_FILES[0])) return null
  const contents = readBatch(
    git(['cat-file', '--batch'], blobs.map((b) => b.object).join('\n') + '\n')
  )
  return netdVersionOf(blobs.map((blob, index) => ({ path: blob.path, content: contents[index] })))
}

// Splits `git cat-file --batch` output, "<object> <type> <size>\n<content>\n" for each object.
function readBatch(output) {
  const contents = []
  let at = 0
  while (at < output.length) {
    const end = output.indexOf(0x0a, at)
    const header = output.subarray(at, end).toString('utf8')
    const size = Number(/^\S+ \S+ (\d+)$/.exec(header)?.[1])
    if (!Number.isSafeInteger(size)) throw new Error(`git cat-file printed ${header}`)
    contents.push(output.subarray(end + 1, end + 1 + size))
    at = end + 1 + size + 1
  }
  return contents
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(netdVersion())
}
