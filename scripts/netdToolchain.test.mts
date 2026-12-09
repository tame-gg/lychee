import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { goEnv, pinnedToolchain } from './netd-toolchain.mjs'

const netdDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'native', 'netd')

test("the pinned release is go.mod's toolchain line, and nothing looser", () => {
  assert.equal(pinnedToolchain('module m\n\ngo 1.27\n\ntoolchain go1.27.2\n'), 'go1.27.2')
  assert.equal(pinnedToolchain('go 1.27\ntoolchain go1.27.10 // a security fix\n'), 'go1.27.10')
  for (const goMod of [
    'module m\n\ngo 1.27\n',
    'go 1.27\ntoolchain go1.27\n',
    'go 1.27\ntoolchain default\n',
    'go 1.27\n// toolchain go1.27.2\n'
  ]) {
    assert.throws(() => pinnedToolchain(goMod), /no "toolchain goX\.Y\.Z" line/, goMod)
  }
  assert.match(pinnedToolchain(), /^go\d+\.\d+\.\d+$/)
})

test('go commands for the helper run the pinned release, whatever GOTOOLCHAIN says', () => {
  for (const inherited of [undefined, 'auto', 'local', 'path', 'go1.99.0', 'go1.27.2+auto']) {
    const env = goEnv({ GOOS: 'linux', GOARCH: 'arm64' }, { PATH: '/bin', GOTOOLCHAIN: inherited })
    assert.deepEqual(env, {
      PATH: '/bin',
      CGO_ENABLED: '0',
      GOOS: 'linux',
      GOARCH: 'arm64',
      GOTOOLCHAIN: pinnedToolchain()
    })
  }
})

// Go switches to the pinned release, downloading it if needed. Skip where Go is missing or that
// release cannot be run, such as offline before it was ever downloaded.
function skipReason(): string | false {
  const run = spawnSync('go', ['version'], {
    cwd: netdDir,
    encoding: 'utf8',
    env: { ...process.env, GOTOOLCHAIN: pinnedToolchain() },
    timeout: 300_000
  })
  if (run.status === 0) return false
  return `go ${pinnedToolchain()} cannot be run: ${run.stderr?.trim() || run.error?.message || 'no output'}`
}

test(
  'with the default GOTOOLCHAIN=auto, a newer local Go still reports the pinned release',
  { skip: skipReason() },
  () => {
    const env = goEnv({}, { ...process.env, GOTOOLCHAIN: 'auto' })
    const run = spawnSync('go', ['env', 'GOVERSION'], { cwd: netdDir, encoding: 'utf8', env })
    assert.equal(run.status, 0, run.stderr)
    assert.equal(run.stdout.trim(), pinnedToolchain())
  }
)
