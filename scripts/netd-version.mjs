import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// The network helper's version: a hash of the files that decide what lychee-netd's binary is,
// rendered as netd-<12 hex digits>. build-netd.mjs stamps it into the helper, and
// electron.vite.config.ts builds it into Lychee as the only helper version Lychee runs. Two builds
// of the same helper source get the same version, and any change to that source gives a new one,
// so a Lychee release that leaves the helper alone keeps the installed helper, and a Mac asks for
// an administrator password only when an update really changes it.
//
// A file the hash left out could change the helper without changing its version, and a Mac would
// keep its old root-owned helper without a prompt; a file hashed needlessly costs at most one
// prompt too many. So the hash takes every file of native/netd that go build may read, in any
// directory (an import can name any package directory, even one that go's ./... skips, such as
// testdata or a name starting with . or _), and refuses a tree it cannot cover that way:
// - native/netd/go.mod and go.sum, which name the linked modules and the pinned Go release;
// - every file of a kind go build takes as source (.go, assembly, .syso, and the C-family files of
//   cgo), except _test.go files and file names starting with . or _, which go build skips in
//   every package. native/netd/scripts is left out: it holds test tools, each a main package,
//   which no package can import;
// - this file, which holds the go build arguments and environment (netdBuildArgs, netdBuildEnv),
//   and netd-toolchain.mjs, which pins the Go release and turns cgo off, so a change in how the
//   helper is built changes the version as well. Hashing the files themselves, rather than a
//   constant, keeps the version a function of the tree alone, so netdVersionAt() gives an older
//   commit the version that commit's own build stamped.
// It throws for what it cannot cover: a //go:embed directive (the embedded files may be of any
// kind), native/netd/vendor, and a symbolic link or submodule.
//
// Until this file existed, build-netd.mjs stamped Lychee's own version, package.json's, into the
// helper: v0.1.3, the first release with the helper, ships one that reports 0.1.3. The version of
// a tree without this file is that one, which no hash equals.
//
// Line endings: the repository has no .gitattributes, so a Windows checkout with core.autocrlf
// has CRLF where git stores LF. Go compiles both alike, so every CRLF in a text file is hashed as
// LF, and every checkout of one commit gets one version. The two binaries still differ in their Go
// build ID, which hashes the source files' bytes. Only Windows compares an installed helper's
// bytes with those of the helper Lychee carries, and docs/netd-control-channel.md (10.6) says what
// that means there.
//
//   node scripts/netd-version.mjs      prints the version of the helper in this working tree

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const NETD = 'native/netd'
const SELF = 'scripts/netd-version.mjs'
const BUILD_SCRIPTS = ['scripts/netd-toolchain.mjs', SELF]
const MODULE_FILES = [`${NETD}/go.mod`, `${NETD}/go.sum`]
const TOOLS = `${NETD}/scripts/`
const VENDOR = `${NETD}/vendor/`
// The kinds of file go/build takes as a package's source.
const SOURCE = /\.(?:go|s|S|sx|syso|c|cc|cxx|cpp|m|h|hh|hpp|hxx|f|F|for|f90|swig|swigcxx)$/
// Object files, hashed as they are; every other source is text.
const OBJECT = /\.syso$/
// The directive at the start of a line after any indentation, where go/build finds it: gofmt
// indents one inside a var ( ... ) block.
const EMBED = /^[ \t]*\/\/go:embed\s/m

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

// The variables `go build` runs with for one helper, on top of netd-toolchain.mjs's goEnv(): the
// target, and Go's default for every other variable that changes what go build makes, whatever
// the environment of the machine building it says, so the binary depends only on what the
// version covers. GOWORK=off keeps a go.work file in or above native/netd out of the build.
export function netdBuildEnv(goos, goarch) {
  return {
    GOOS: goos,
    GOARCH: goarch,
    GOFLAGS: '',
    GOWORK: 'off',
    GOEXPERIMENT: '',
    GOAMD64: 'v1',
    GOARM64: 'v8.0',
    GOFIPS140: 'off'
  }
}

// Whether the version covers the repository file at `path`, whose `kind` is 'file' for a regular
// file. Throws for a part of native/netd that go build may read but the hash cannot cover.
function covered(path, kind) {
  if (BUILD_SCRIPTS.includes(path)) return true
  if (!path.startsWith(`${NETD}/`) || path.startsWith(TOOLS)) return false
  if (path.startsWith(VENDOR)) {
    throw new Error(
      `${VENDOR} would build lychee-netd, but scripts/netd-version.mjs does not hash it`
    )
  }
  if (kind !== 'file') {
    throw new Error(
      `${path} is a symbolic link or submodule, which scripts/netd-version.mjs does not follow`
    )
  }
  if (MODULE_FILES.includes(path)) return true
  const name = path.slice(path.lastIndexOf('/') + 1)
  return SOURCE.test(name) && !/^[._]/.test(name) && !name.endsWith('_test.go')
}

function withLf(content) {
  return Buffer.from(content.toString('latin1').replaceAll('\r\n', '\n'), 'latin1')
}

// The version of the given files, each { path, content }, which must be every file covered().
export function netdVersionOf(files) {
  const hash = createHash('sha256')
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  for (const { path, content } of sorted) {
    const bytes = OBJECT.test(path) ? content : withLf(content)
    if (path.endsWith('.go') && EMBED.test(bytes.toString('latin1'))) {
      throw new Error(`${path} embeds files, which scripts/netd-version.mjs does not hash`)
    }
    hash.update(`${path}\0${bytes.length}\0`)
    hash.update(bytes)
  }
  return `netd-${hash.digest('hex').slice(0, 12)}`
}

// The version of a tree, from its entries, each { path, kind }: package.json and everything under
// native/netd and scripts. `read` returns the contents of the entries it is given, in order.
function versionOfTree(entries, read) {
  const byPath = new Map(entries.map((entry) => [entry.path, entry]))
  if (!byPath.has(MODULE_FILES[0])) return null
  if (!byPath.has(SELF)) {
    const manifest = byPath.get('package.json')
    if (!manifest) throw new Error(`the tree has ${NETD} but neither ${SELF} nor package.json`)
    return String(JSON.parse(read([manifest])[0].toString('utf8')).version)
  }
  const files = entries.filter((entry) => covered(entry.path, entry.kind))
  const contents = read(files)
  return netdVersionOf(
    files.map((entry, index) => ({ path: entry.path, content: contents[index] }))
  )
}

function entriesUnder(root, dir) {
  const found = []
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) found.push(...entriesUnder(root, path))
    else found.push({ path, kind: entry.isFile() ? 'file' : 'other' })
  }
  return found
}

// The version of the helper in the working tree at `root`, which is what build-netd.mjs builds,
// or null when that tree has no native/netd/go.mod.
export function netdVersion(root = ROOT) {
  const entries = [
    ...['package.json', ...BUILD_SCRIPTS]
      .filter((path) => existsSync(join(root, path)))
      .map((path) => ({ path, kind: 'file' })),
    ...(existsSync(join(root, NETD)) ? entriesUnder(root, NETD) : [])
  ]
  return versionOfTree(entries, (files) => files.map((file) => readFileSync(join(root, file.path))))
}

// The version of the helper in `revision` of the git repository at `cwd`, read through git, or
// null when that revision has no native/netd/go.mod. Throws when git cannot read the revision.
export function netdVersionAt(revision, cwd = ROOT) {
  const git = (args, input) =>
    execFileSync('git', args, { cwd, input, maxBuffer: 256 * 1024 * 1024, stdio: 'pipe' })
  const commit = `${revision}^{commit}`
  const listing = git([
    'ls-tree',
    '-r',
    '-z',
    '--full-tree',
    commit,
    '--',
    'package.json',
    NETD,
    'scripts'
  ])
  const entries = []
  for (const line of listing.toString('utf8').split('\0')) {
    const match = /^(\d+) \w+ ([0-9a-f]+)\t(.+)$/s.exec(line)
    if (!match) continue
    // A symbolic link is a blob of mode 120000, and a submodule a commit of mode 160000.
    const kind = match[1] === '100644' || match[1] === '100755' ? 'file' : 'other'
    entries.push({ path: match[3], object: match[2], kind })
  }
  return versionOfTree(entries, (files) =>
    readBatch(git(['cat-file', '--batch'], files.map((file) => file.object).join('\n') + '\n'))
  )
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
