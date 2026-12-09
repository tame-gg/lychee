import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { STDLIB_HEADING, noticeHeadings, noticeModules, writeNotices } from './netd-notices.mjs'
import { goEnv, pinnedToolchain } from './netd-toolchain.mjs'

const netdDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'native', 'netd')

// writeNotices needs the source of every module the helper links, on every target, and the Go
// release go.mod pins. Skip where Go is missing or cannot fetch them, such as offline with a cold
// module cache.
function skipReason(): string | false {
  if (spawnSync('go', ['version']).status !== 0) return 'go is not installed'
  const download = spawnSync('go', ['mod', 'download'], {
    cwd: netdDir,
    encoding: 'utf8',
    env: goEnv(),
    timeout: 120_000
  })
  if (download.status !== 0) {
    const reason = download.stderr?.trim() || download.error?.message || 'no output'
    return `the native/netd modules cannot be downloaded: ${reason}`
  }
  return false
}

const skip = skipReason()

test(
  'the notices cover the modules linked into lychee-netd and the Go standard library',
  { skip },
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'lychee-notices-'))
    try {
      const file = join(dir, 'THIRD-PARTY-NOTICES-netd.md')
      const modules = writeNotices(file)
      const text = readFileSync(file, 'utf8')
      const headings = noticeHeadings(text)
      for (const path of [
        'gvisor.dev/gvisor',
        'github.com/xjasonlyu/tun2socks/v2',
        'golang.org/x/sys',
        // Linked on Linux only, and on Windows only: the notices are the union over all targets.
        'github.com/vishvananda/netlink',
        'golang.zx2c4.com/wintun'
      ]) {
        assert.ok(
          headings.some((heading) => heading.startsWith(`${path} v`)),
          `no heading for ${path}`
        )
      }
      assert.ok(headings.includes(STDLIB_HEADING), 'no heading for the Go standard library')
      assert.ok(
        text.includes(`Built with ${pinnedToolchain()}.`),
        'the standard library section names the pinned Go release'
      )
      assert.ok(!headings.some((heading) => heading.startsWith('fyne.io/systray')))
      for (const linked of modules) assert.ok(headings.includes(linked), `no heading for ${linked}`)
      // gVisor is Apache-2.0, tun2socks MIT and the Go standard library BSD-3-Clause.
      assert.match(text, /Apache License\s+Version 2\.0/)
      assert.match(text, /Permission is hereby granted, free of charge/)
      assert.match(text, /Copyright \d{4} The Go Authors\./)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
)

test('headings inside a fenced license text are not read as sections', () => {
  const text = [
    '# Third-party notices for lychee-netd',
    '## example.com/a v1.0.0',
    '````text',
    '```',
    '## example.com/fake v9.9.9',
    '```',
    '````',
    '## example.com/b v1.2.0 => example.com/fork v1.2.1',
    `## ${STDLIB_HEADING}`
  ].join('\n')
  assert.deepEqual(noticeHeadings(text), [
    'example.com/a v1.0.0',
    'example.com/b v1.2.0 => example.com/fork v1.2.1',
    STDLIB_HEADING
  ])
  assert.deepEqual([...noticeModules(text)].sort(), [
    'example.com/a v1.0.0',
    'example.com/b v1.2.0',
    'example.com/fork v1.2.1'
  ])
})
