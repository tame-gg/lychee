import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { NETD_VERSION_PATTERN, netdBuildArgs, netdVersion, netdVersionAt } from './netd-version.mjs'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..')

// A tree with the shape of this repository's helper: what the version covers, and what it must
// leave out because go build does too, or because the helper does not link it.
const TREE: Record<string, string> = {
  'scripts/netd-version.mjs': '// how the helper is hashed and built\n',
  'scripts/netd-toolchain.mjs': '// the build environment\n',
  'scripts/build-netd.mjs': '// runs the build\n',
  'native/netd/go.mod': 'module example.com/netd\n\ngo 1.27\n\ntoolchain go1.27.2\n',
  'native/netd/go.sum': 'example.com/dep v1.0.0 h1:abc=\n',
  'native/netd/cmd/lychee-netd/main.go': 'package main\n\nfunc main() {}\n',
  'native/netd/internal/engine/engine.go': 'package engine\n\nconst Name = `engine`\n',
  'native/netd/internal/engine/engine_test.go': 'package engine\n',
  'native/netd/internal/engine/testdata/fixture.go': 'package fixture\n',
  'native/netd/internal/_old/old.go': 'package old\n',
  'native/netd/internal/engine/.DS_Store': 'Finder\n',
  'native/netd/scripts/smokeclient.go': 'package main\n',
  'native/netd/UPSTREAM.md': '# upstream\n',
  'release/changelog.js': '// releases\n'
}

function makeTree(files: Record<string, string> = TREE): string {
  const root = mkdtempSync(join(tmpdir(), 'lychee-netd-version-'))
  for (const [path, content] of Object.entries(files)) write(root, path, content)
  return root
}

function write(root: string, path: string, content: string): void {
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

test("tests, test data, the helper's scripts and files go build skips leave it unchanged", () => {
  const root = makeTree()
  try {
    const before = netdVersion(root)
    for (const path of [
      'native/netd/internal/engine/engine_test.go',
      'native/netd/internal/engine/testdata/fixture.go',
      'native/netd/internal/_old/old.go',
      'native/netd/internal/engine/.DS_Store',
      'native/netd/scripts/smokeclient.go',
      'native/netd/UPSTREAM.md',
      'scripts/build-netd.mjs',
      'release/changelog.js'
    ]) {
      write(root, path, `// changed\n${TREE[path]}`)
      assert.equal(netdVersion(root), before, path)
    }
    write(root, 'native/netd/internal/engine/README.md', 'notes\n')
    write(root, 'native/netd/internal/engine/extra_test.go', 'package engine\n')
    assert.equal(netdVersion(root), before)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a change to any helper source, go.mod, go.sum or the build scripts changes it', () => {
  const root = makeTree()
  try {
    const seen = new Set([netdVersion(root)])
    for (const path of [
      'native/netd/cmd/lychee-netd/main.go',
      'native/netd/internal/engine/engine.go',
      'native/netd/go.mod',
      'native/netd/go.sum',
      'scripts/netd-version.mjs',
      'scripts/netd-toolchain.mjs'
    ]) {
      write(root, path, `${TREE[path]}// changed\n`)
      const version = netdVersion(root)
      assert.ok(!seen.has(version), `${path} left the version at ${version}`)
      seen.add(version)
    }
    write(root, 'native/netd/internal/nics/nics_linux.go', 'package nics\n')
    assert.ok(!seen.has(netdVersion(root)), 'a new source file left the version unchanged')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a checkout with CRLF line endings has the same version', () => {
  const lf = makeTree()
  const crlf = makeTree(
    Object.fromEntries(
      Object.entries(TREE).map(([path, content]) => [path, content.replaceAll('\n', '\r\n')])
    )
  )
  try {
    assert.equal(netdVersion(crlf), netdVersion(lf))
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

test('embedded files and other build inputs are refused rather than left out', () => {
  const root = makeTree()
  try {
    write(root, 'native/netd/internal/engine/asm_amd64.s', 'TEXT ·f(SB),0,$0\n')
    assert.throws(() => netdVersion(root), /asm_amd64\.s is built into lychee-netd/)
    rmSync(join(root, 'native/netd/internal/engine/asm_amd64.s'))
    write(root, 'native/netd/cmd/lychee-netd/rsrc_windows_amd64.syso', 'resources')
    assert.throws(() => netdVersion(root), /rsrc_windows_amd64\.syso is built into/)
    rmSync(join(root, 'native/netd/cmd/lychee-netd/rsrc_windows_amd64.syso'))
    write(
      root,
      'native/netd/internal/engine/assets.go',
      'package engine\n\nimport _ "embed"\n\n//go:embed page.html\nvar page string\n'
    )
    assert.throws(() => netdVersion(root), /assets\.go embeds files/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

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
    for (const [path, content] of Object.entries(TREE)) write(root, path, content)
    commitAll(root, 'the helper')
    const first = netdVersion(root)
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
    assert.equal(netdVersionAt('HEAD~3', root), null)
    assert.throws(() => netdVersionAt('v9.9.9', root), /v9\.9\.9/)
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
