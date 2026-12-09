import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { goEnv, pinnedToolchain } from './netd-toolchain.mjs'
import {
  NETD_VERSION_PATTERN,
  netdBuildArgs,
  netdBuildEnv,
  netdVersion,
  netdVersionAt
} from './netd-version.mjs'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..')

// A tree with the shape of this repository's helper: what the version covers, including packages
// in directories that go's ./... skips but an import can name, and what it must leave out because
// go build does too, or because the helper does not link it.
const TREE: Record<string, string> = {
  'package.json': '{ "name": "lychee", "version": "0.1.3" }\n',
  'scripts/netd-version.mjs': '// how the helper is hashed and built\n',
  'scripts/netd-toolchain.mjs': '// the build environment\n',
  'scripts/build-netd.mjs': '// runs the build\n',
  'native/netd/go.mod': 'module example.com/netd\n\ngo 1.27\n\ntoolchain go1.27.2\n',
  'native/netd/go.sum': 'example.com/dep v1.0.0 h1:abc=\n',
  'native/netd/cmd/lychee-netd/main.go': 'package main\n\nfunc main() {}\n',
  'native/netd/internal/engine/engine.go': 'package engine\n\nconst Name = `engine`\n',
  'native/netd/internal/engine/engine_test.go': 'package engine\n',
  'native/netd/internal/engine/_scratch.go': 'package engine\n',
  'native/netd/internal/engine/testdata/fixture.go': 'package fixture\n',
  'native/netd/internal/engine/testdata/golden.json': '{}\n',
  'native/netd/internal/_old/old.go': 'package old\n',
  'native/netd/internal/.hidden/hidden.go': 'package hidden\n',
  'native/netd/internal/engine/.DS_Store': 'Finder\n',
  'native/netd/scripts/smokeclient.go': 'package main\n',
  'native/netd/UPSTREAM.md': '# upstream\n',
  'native/netd/LICENSE-net-merge': 'MIT\n',
  'release/changelog.js': '// releases\n'
}

function makeTree(files: Record<string, string> = TREE): string {
  const root = mkdtempSync(join(tmpdir(), 'lychee-netd-version-'))
  for (const [path, content] of Object.entries(files)) write(root, path, content)
  return root
}

function write(root: string, path: string, content: string | Buffer): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), content)
}

test('the version is netd- and 12 hex digits, and the same for the same source', () => {
  const root = makeTree()
  const copy = makeTree()
  try {
    const version = netdVersion(root)
    assert.match(version, NETD_VERSION_PATTERN)
    // The control channel's pattern for a version string (client_version's).
    assert.match(version, /^[A-Za-z0-9._+-]{1,32}$/)
    assert.equal(netdVersion(root), version)
    assert.equal(netdVersion(copy), version)
    assert.match(netdVersion(), NETD_VERSION_PATTERN)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(copy, { recursive: true, force: true })
  }
})

test("tests, files go build skips, the helper's scripts and Lychee's version leave it unchanged", () => {
  const root = makeTree()
  try {
    const before = netdVersion(root)
    for (const path of [
      'native/netd/internal/engine/engine_test.go',
      'native/netd/internal/engine/_scratch.go',
      'native/netd/internal/engine/testdata/golden.json',
      'native/netd/internal/engine/.DS_Store',
      'native/netd/scripts/smokeclient.go',
      'native/netd/UPSTREAM.md',
      'native/netd/LICENSE-net-merge',
      'scripts/build-netd.mjs',
      'release/changelog.js'
    ]) {
      write(root, path, `// changed\n${TREE[path]}`)
      assert.equal(netdVersion(root), before, path)
    }
    write(root, 'package.json', '{ "name": "lychee", "version": "0.2.0" }\n')
    write(root, 'native/netd/internal/engine/README.md', 'notes\n')
    write(root, 'native/netd/internal/engine/extra_test.go', 'package engine\n')
    write(root, 'native/netd/internal/engine/.extra.go', 'package engine\n')
    assert.equal(netdVersion(root), before)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a change to any file go build may read, go.mod, go.sum or the build scripts changes it', () => {
  const root = makeTree()
  try {
    const seen = new Set([netdVersion(root)])
    const changes = (path: string): void => {
      const version = netdVersion(root)
      assert.ok(!seen.has(version), `${path} left the version at ${version}`)
      seen.add(version)
    }
    for (const path of [
      'native/netd/cmd/lychee-netd/main.go',
      'native/netd/internal/engine/engine.go',
      'native/netd/internal/engine/testdata/fixture.go',
      'native/netd/internal/_old/old.go',
      'native/netd/internal/.hidden/hidden.go',
      'native/netd/go.mod',
      'native/netd/go.sum',
      'scripts/netd-version.mjs',
      'scripts/netd-toolchain.mjs'
    ]) {
      write(root, path, `${TREE[path]}// changed\n`)
      changes(path)
    }
    // New files, wherever a package can be, and of every kind go build compiles or links.
    for (const path of [
      'native/netd/internal/nics/nics_linux.go',
      'native/netd/pkg/extra/extra.go',
      'native/netd/doc.go',
      'native/netd/internal/engine/asm_amd64.s',
      'native/netd/internal/engine/asm.h'
    ]) {
      write(root, path, '// new\n')
      changes(path)
    }
    write(root, 'native/netd/cmd/lychee-netd/rsrc_windows_amd64.syso', Buffer.from([0, 1, 2]))
    changes('rsrc_windows_amd64.syso')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a checkout with CRLF line endings has the same version, but not an object file', () => {
  const lf = makeTree()
  const crlf = makeTree(
    Object.fromEntries(
      Object.entries(TREE).map(([path, content]) => [path, content.replaceAll('\n', '\r\n')])
    )
  )
  try {
    assert.equal(netdVersion(crlf), netdVersion(lf))
    // An object file is hashed as it is: two that differ only in a CR byte are different.
    const syso = 'native/netd/cmd/lychee-netd/rsrc_windows_amd64.syso'
    write(lf, syso, Buffer.from([0x0a, 0x00]))
    write(crlf, syso, Buffer.from([0x0d, 0x0a, 0x00]))
    assert.notEqual(netdVersion(crlf), netdVersion(lf))
  } finally {
    rmSync(lf, { recursive: true, force: true })
    rmSync(crlf, { recursive: true, force: true })
  }
})

test('a tree without native/netd/go.mod has no helper version', () => {
  const root = makeTree({ 'scripts/netd-version.mjs': '// hashing\n', 'README.md': 'hi\n' })
  try {
    assert.equal(netdVersion(root), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// build-netd.mjs stamped package.json's version into the helper until this hash existed.
test("a tree from before scripts/netd-version.mjs has Lychee's version, as its build stamped", () => {
  const root = makeTree(
    Object.fromEntries(Object.entries(TREE).filter(([path]) => path !== 'scripts/netd-version.mjs'))
  )
  try {
    assert.equal(netdVersion(root), '0.1.3')
    rmSync(join(root, 'package.json'))
    assert.throws(() => netdVersion(root), /neither scripts\/netd-version\.mjs nor package\.json/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('embedded files and vendored modules are refused rather than left out', () => {
  const root = makeTree()
  const assets = 'native/netd/internal/engine/assets.go'
  const embedding = (declaration: string): string =>
    `package engine\n\nimport _ "embed"\n\n${declaration}`
  try {
    write(root, assets, embedding('//go:embed page.html\nvar page string\n'))
    assert.throws(() => netdVersion(root), /assets\.go embeds files/)
    // As gofmt lays out a directive in a var block.
    write(root, assets, embedding('var (\n\t//go:embed page.html\n\tpage string\n)\n'))
    assert.throws(() => netdVersion(root), /assets\.go embeds files/)
    rmSync(join(root, assets))
    assert.match(netdVersion(root), NETD_VERSION_PATTERN)

    write(root, 'native/netd/vendor/modules.txt', '# example.com/dep v1.0.0\n')
    assert.throws(() => netdVersion(root), /native\/netd\/vendor\/ would build lychee-netd/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test(
  'a symbolic link the build may follow is refused',
  { skip: process.platform === 'win32' && 'making symbolic links needs a privilege on Windows' },
  () => {
    const root = makeTree()
    try {
      const before = netdVersion(root)
      // Test tools may link anything: the helper never builds them.
      symlinkSync('smokeclient.go', join(root, 'native/netd/scripts/linked.go'))
      assert.equal(netdVersion(root), before)
      for (const [target, path] of [
        ['engine.go', 'native/netd/internal/engine/linked.go'],
        ['../cmd', 'native/netd/internal/linked']
      ]) {
        symlinkSync(target, join(root, path))
        assert.throws(() => netdVersion(root), new RegExp(`${path} is a symbolic link`))
        rmSync(join(root, path))
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
)

test('the build arguments stamp the version, and the Windows helper is a GUI program', () => {
  const args = netdBuildArgs('darwin', '/out/lychee-netd', 'netd-0123456789ab')
  assert.deepEqual(args, [
    'build',
    '-trimpath',
    '-buildvcs=false',
    '-ldflags',
    '-s -w -X main.version=netd-0123456789ab',
    '-o',
    '/out/lychee-netd',
    './cmd/lychee-netd'
  ])
  assert.equal(
    netdBuildArgs('windows', 'lychee-netd.exe', 'netd-0123456789ab')[4],
    '-s -w -X main.version=netd-0123456789ab -H windowsgui'
  )
})

test("the build environment overrides every variable that changes the helper's bytes", () => {
  const inherited = {
    PATH: '/bin',
    GOPROXY: 'https://proxy.example',
    CGO_ENABLED: '1',
    GOOS: 'plan9',
    GOFLAGS: '-tags=extra',
    GOWORK: '/work/go.work',
    GOEXPERIMENT: 'arenas',
    GOAMD64: 'v3',
    GOARM64: 'v9.0',
    GOFIPS140: 'latest'
  }
  assert.deepEqual(goEnv(netdBuildEnv('linux', 'arm64'), inherited), {
    PATH: '/bin',
    GOPROXY: 'https://proxy.example',
    CGO_ENABLED: '0',
    GOOS: 'linux',
    GOARCH: 'arm64',
    GOFLAGS: '',
    GOWORK: 'off',
    GOEXPERIMENT: '',
    GOAMD64: 'v1',
    GOARM64: 'v8.0',
    GOFIPS140: 'off',
    GOTOOLCHAIN: pinnedToolchain()
  })
})

// Commits made here must not depend on, or run anything from, the user's git configuration.
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Lychee', '-c', 'user.email=lychee@example.com', ...args],
    { cwd, env: gitEnv, encoding: 'utf8' }
  )
}

function commitAll(root: string, message: string): void {
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '--no-verify', '-m', message)
}

const noGit = spawnSync('git', ['--version']).status !== 0 && 'git is not installed'

test('a revision read through git has the version its working tree has', { skip: noGit }, () => {
  const root = makeTree({ 'README.md': 'no helper yet\n' })
  try {
    git(root, 'init', '-q')
    commitAll(root, 'no helper')
    for (const [path, content] of Object.entries(TREE)) {
      if (path !== 'scripts/netd-version.mjs') write(root, path, content)
    }
    commitAll(root, "the helper, stamped with Lychee's version")
    assert.equal(netdVersion(root), '0.1.3')
    assert.equal(netdVersionAt('HEAD', root), '0.1.3')

    write(root, 'scripts/netd-version.mjs', TREE['scripts/netd-version.mjs'])
    commitAll(root, 'the helper, versioned by its source')
    const first = netdVersion(root)
    assert.match(first, NETD_VERSION_PATTERN)
    assert.equal(netdVersionAt('HEAD', root), first)

    // Committed with CRLF, as a Windows checkout without autocrlf would.
    write(root, 'native/netd/cmd/lychee-netd/main.go', 'package main\r\n\r\nfunc main() {}\r\n')
    write(root, 'native/netd/internal/engine/engine_test.go', 'package engine // more tests\n')
    commitAll(root, 'line endings and a test')
    assert.equal(netdVersionAt('HEAD', root), first)

    write(root, 'native/netd/internal/engine/engine.go', 'package engine\n\nconst Name = `e`\n')
    commitAll(root, 'a helper change')
    const second = netdVersion(root)
    assert.notEqual(second, first)
    assert.equal(netdVersionAt('HEAD', root), second)
    assert.equal(netdVersionAt('HEAD~1', root), first)
    assert.equal(netdVersionAt('HEAD~3', root), '0.1.3')
    assert.equal(netdVersionAt('HEAD~4', root), null)
    assert.throws(() => netdVersionAt('v9.9.9', root), /v9\.9\.9/)

    if (process.platform !== 'win32') {
      symlinkSync('engine.go', join(root, 'native/netd/internal/engine/linked.go'))
      commitAll(root, 'a link')
      assert.throws(() => netdVersionAt('HEAD', root), /linked\.go is a symbolic link/)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// Only when nothing the version covers differs from HEAD, as on CI.
const uncommitted =
  !noGit &&
  spawnSync(
    'git',
    [
      'status',
      '--porcelain',
      '--',
      'native/netd',
      'scripts/netd-version.mjs',
      'scripts/netd-toolchain.mjs'
    ],
    { cwd: repo, encoding: 'utf8' }
  ).stdout.trim()

test(
  "this repository's HEAD read through git has its working tree's version",
  { skip: noGit || (uncommitted ? 'the helper source has uncommitted changes' : false) },
  () => {
    assert.equal(netdVersionAt('HEAD', repo), netdVersion(repo))
  }
)

// v0.1.3 shipped the first helper, stamped with Lychee's version, so the release after it
// replaces that helper whatever it changes. CI checkouts are shallow and have no tags.
const untagged =
  noGit ||
  (spawnSync('git', ['rev-parse', '--verify', '--quiet', 'v0.1.3^{commit}'], { cwd: repo })
    .status !== 0 &&
    'this checkout has no v0.1.3 tag')

test("this repository's v0.1.3 helper has Lychee's version, 0.1.3", { skip: untagged }, () => {
  assert.equal(netdVersionAt('v0.1.3', repo), '0.1.3')
})
