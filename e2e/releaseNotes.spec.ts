import { expect, test } from '@playwright/test'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const builds = (version: string): string[] => [
  `lychee-${version}-arm64.AppImage`,
  `lychee-${version}-arm64.dmg`,
  `lychee-${version}-setup.exe`,
  `lychee-${version}-x64.dmg`,
  `lychee-${version}-x86_64.AppImage`,
  `lychee-${version}.aarch64.rpm`,
  `lychee-${version}.x86_64.rpm`,
  `lychee_${version}_amd64.deb`,
  `lychee_${version}_arm64.deb`
]

/** What the app's updater reads besides the downloads (see src/main/updater.ts); the release
 * notes never list them. */
const updateFiles = (version: string): string[] => [
  `lychee-${version}-arm64-mac.zip`,
  `lychee-${version}-x64-mac.zip`,
  `lychee-${version}-arm64-mac.zip.blockmap`,
  `lychee-${version}-setup.exe.blockmap`
]
const channelFiles = ['latest.yml', 'latest-mac.yml', 'latest-linux.yml']

/** Writes channel files the way electron-builder does: the version first. */
function writeChannelFiles(root: string, version: string, names = channelFiles): void {
  for (const name of names) {
    writeFileSync(join(root, 'dist', name), `version: ${version}\nfiles: []\n`)
  }
}

/** A changelog with one entry for each of `versions`, in release/changelog.js's shape. */
function writeChangelog(root: string, versions: string[]): void {
  const entries = versions.map((version) => ({
    version: `v${version}`,
    items: [{ kind: 'fixed', title: 'Fixes', text: `What changed in ${version}.` }]
  }))
  writeFileSync(
    join(root, 'release/changelog.js'),
    `module.exports.LycheeChangelog = ${JSON.stringify(entries)}\n`
  )
}

function prepareRelease(root: string, files: string[]): string {
  for (const dir of ['scripts', 'release', 'dist']) mkdirSync(join(root, dir), { recursive: true })
  for (const file of [
    'scripts/release-notes.mjs',
    'scripts/netd-version.mjs',
    'release/downloads.js'
  ]) {
    copyFileSync(resolve(__dirname, '..', file), join(root, file))
  }
  writeChangelog(root, ['1.0.0-rc.1', '1.0.0', '1.0.0-rc.11+build.1'])
  for (const file of files) writeFileSync(join(root, 'dist', file), 'build')
  return join(root, 'scripts/release-notes.mjs')
}

test.describe('release artifact selection @smoke', () => {
  test.afterEach(() => {
    rmSync(test.info().outputPath('release'), { recursive: true, force: true })
  })

  for (const version of ['1.0.0-rc.1', '1.0.0', '1.0.0-rc.11+build.1']) {
    test(`only ${version} builds appear in the upload list and release notes`, () => {
      const root = test.info().outputPath('release')
      const expected = builds(version)
      // 1.0.0-rc.10's files must not pass for 1.0.0-rc.1's, nor 1.0.0-rc.11's for 1.0.0's.
      const otherBuilds = ['1.0.0-rc.10', '1.0.0-rc.11', '1.0.0', '11.0.0']
        .filter((other) => other !== version)
        .flatMap((other) => [...builds(other), ...updateFiles(other)])
      const noise = [`lychee_${version}_amd64.snap`]
      const script = prepareRelease(root, [
        ...expected,
        ...updateFiles(version),
        ...otherBuilds,
        ...noise
      ])
      writeChannelFiles(root, version)
      const files = spawnSync(process.execPath, [script, `v${version}`, '--files'], {
        encoding: 'utf8'
      })
      expect(files.status, files.stderr).toBe(0)
      expect(files.stdout.trim().split('\n').sort()).toEqual(
        [...expected, ...updateFiles(version), ...channelFiles]
          .map((file) => join(root, 'dist', file))
          .sort()
      )

      const notes = spawnSync(process.execPath, [script, `v${version}`], { encoding: 'utf8' })
      expect(notes.status, notes.stderr).toBe(0)
      expect(notes.stdout).toContain(
        `## What's new\n\n- **Fixed: Fixes.** What changed in ${version}.\n\n## Downloads`
      )
      for (const file of expected) {
        const url = `https://github.com/tame-gg/lychee/releases/download/v${version}/${file}`
        expect(notes.stdout.split(url + ')')).toHaveLength(2)
      }
      for (const file of [...otherBuilds, ...noise, ...updateFiles(version), ...channelFiles]) {
        expect(notes.stdout).not.toContain(file)
      }
    })
  }

  // The workflow runs --changelog before building, so a tag without notes stops there.
  test('a version with no changelog entry is refused', () => {
    const root = test.info().outputPath('release')
    const script = prepareRelease(root, builds('1.0.0-rc.2'))
    writeChannelFiles(root, '1.0.0-rc.2')
    for (const mode of [[], ['--files'], ['--changelog']]) {
      const result = spawnSync(process.execPath, [script, 'v1.0.0-rc.2', ...mode], {
        encoding: 'utf8'
      })
      expect(result).toMatchObject({
        status: 1,
        stdout: '',
        stderr: expect.stringContaining('No v1.0.0-rc.2 entry in release/changelog.js')
      })
    }
  })

  // Either way the release would reach no installed app, or point them all at another build.
  test('a release without its own latest*.yml is refused', () => {
    const root = test.info().outputPath('release')
    const script = prepareRelease(root, builds('1.0.0'))
    const run = (): { status: number | null; stderr: string } =>
      spawnSync(process.execPath, [script, 'v1.0.0', '--files'], { encoding: 'utf8' })

    expect(run()).toMatchObject({ status: 1, stderr: expect.stringContaining('No latest*.yml') })

    writeChannelFiles(root, '1.0.0')
    writeChannelFiles(root, '1.0.0-rc.15', ['latest-linux.yml'])
    expect(run()).toMatchObject({
      status: 1,
      stderr: expect.stringContaining("latest-linux.yml isn't for 1.0.0")
    })
  })

  for (const version of ['1.0.0-rc.1', '1.0.0']) {
    test(`other versions do not satisfy a missing ${version} build`, () => {
      const script = prepareRelease(test.info().outputPath('release'), builds('1.0.0-rc.11'))
      const result = spawnSync(process.execPath, [script, `v${version}`, '--files'], {
        encoding: 'utf8'
      })
      expect(result.status).toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain(`No ${version} builds in dist/`)
    })
  }
})

test('the shipped changelog has an entry for the current version @smoke', () => {
  const { version } = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8'))
  const run = spawnSync(
    process.execPath,
    [resolve(__dirname, '../scripts/release-notes.mjs'), `v${version}`, '--changelog'],
    { encoding: 'utf8' }
  )
  expect(run.status).toBe(0)
  expect(run.stdout).toMatch(/^- \*\*/m)
  expect(run.stdout).not.toContain('each time merging starts')
  // The Mac asks at setup and after an update that replaces the helper, not every time combining
  // starts.
  expect(run.stdout).not.toContain('On Mac and the Linux AppImage, turning it on asks')
})

const NETD_NOTE =
  'On Mac, combining connections may ask once for an administrator password after this update, to set up or update the network helper. The Linux AppImage asks each time Lychee starts the helper; deb and rpm installs need nothing extra once you are in the `lychee` group, which installing them with `sudo` does from your next login.'

// The commits and tags made here must not depend on, or run anything from, the git configuration
// of the machine running the tests.
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }

/** A repository whose history is a series of releases, each tagged, with the release scripts
 * and a helper source of its own. `release` commits the helper source it is given, tags it, and
 * returns the release's --changelog notes and what the script said on stderr, as the release
 * workflow runs it on the tag's checkout. An `unhashed` release is one from before the helper
 * was versioned by its source: its tree has no scripts/netd-version.mjs, as v0.1.3's has none. */
function releaseHistory(
  root: string,
  versions: string[]
): (
  version: string,
  helper: string,
  options?: { unhashed?: boolean }
) => { notes: string; stderr: string } {
  const script = prepareRelease(root, [])
  writeChangelog(root, versions)
  const git = (...args: string[]): string =>
    execFileSync(
      'git',
      ['-c', 'user.name=Lychee', '-c', 'user.email=lychee@example.com', ...args],
      { cwd: root, env: gitEnv, encoding: 'utf8' }
    )
  git('init', '-q')
  return (version, helper, { unhashed = false } = {}) => {
    for (const [path, content] of Object.entries({
      'package.json': `{ "version": "${version}" }\n`,
      'native/netd/go.mod': 'module example.com/netd\n\ngo 1.27\n',
      'native/netd/cmd/lychee-netd/main.go': `package main\n\n// ${helper}\nfunc main() {}\n`
    })) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), content)
    }
    git('add', '-A')
    if (unhashed) git('rm', '-q', '--cached', 'scripts/netd-version.mjs')
    git('commit', '-q', '--no-verify', '--allow-empty', '-m', version)
    git('tag', `v${version}`)
    const run = spawnSync(process.execPath, [script, `v${version}`, '--changelog'], {
      encoding: 'utf8',
      env: gitEnv
    })
    expect(run.status, run.stderr).toBe(0)
    return { notes: run.stdout, stderr: run.stderr }
  }
}

// The helper's version is a hash of its source, and Lychee runs only the helper it was built with,
// so updating replaces a Mac's helper, at the price of an administrator password, only when the
// source changed. The notes compare with the latest release that is not a pre-release and the
// pre-releases since then.
test('only a release that changes the network helper says a Mac may ask for a password', () => {
  const root = test.info().outputPath('release-netd')
  try {
    const release = releaseHistory(root, [
      '0.4.0',
      '0.4.0-rc.1',
      '0.3.0',
      '0.3.0-rc.2',
      '0.3.0-rc.1',
      '0.2.1',
      '0.2.0',
      '0.1.4',
      '0.1.3',
      '0.1.2'
    ])
    const says = (version: string, helper: string): boolean => {
      const { notes } = release(version, helper)
      expect(notes).toContain(`What changed in ${version}.`)
      if (!notes.includes(NETD_NOTE)) return false
      expect(notes).toBe(
        `## What's new\n\n- **Fixed: Fixes.** What changed in ${version}.\n\n${NETD_NOTE}\n`
      )
      return true
    }
    // v0.1.2's tree has the helper's source, but no release before v0.1.3 shipped the helper, and
    // v0.1.3's own entry explains the prompts. Here v0.1.3's helper is versioned by its source,
    // unlike the real one's (the next test).
    expect(says('0.1.2', 'a')).toBe(false)
    expect(says('0.1.3', 'a')).toBe(false)
    expect(says('0.1.4', 'a')).toBe(false)
    expect(says('0.2.0', 'b')).toBe(true)
    expect(says('0.2.1', 'b')).toBe(false)
    expect(says('0.3.0-rc.1', 'c')).toBe(true)
    // The same helper as rc.1, but not as v0.2.1, which every Mac not testing rc.1 still has.
    expect(says('0.3.0-rc.2', 'c')).toBe(true)
    expect(says('0.3.0', 'c')).toBe(true)
    // The same helper as v0.3.0, but not as rc.1, which testers have.
    expect(says('0.4.0-rc.1', 'd')).toBe(true)
    expect(says('0.4.0', 'c')).toBe(true)
  } finally {
    // Like the prepared releases above: the copied scripts must not stay where eslint finds them.
    rmSync(root, { recursive: true, force: true })
  }
})

// v0.1.3 shipped its helper with Lychee's version, so the release after it replaces that helper
// whatever it changes, and the releases after that only when the helper changes.
test('the release after v0.1.3 says a Mac may ask, even with the same helper source', () => {
  const root = test.info().outputPath('release-netd-first')
  try {
    const release = releaseHistory(root, ['0.1.5', '0.1.4', '0.1.3'])
    expect(release('0.1.3', 'a', { unhashed: true }).notes).not.toContain(NETD_NOTE)
    expect(release('0.1.4', 'a').notes).toContain(NETD_NOTE)
    expect(release('0.1.5', 'a').notes).not.toContain(NETD_NOTE)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a release whose predecessor cannot be read says a Mac may ask, and why', () => {
  const root = test.info().outputPath('release-netd-untagged')
  try {
    const release = releaseHistory(root, ['0.2.0', '0.1.4', '0.1.3'])
    release('0.1.3', 'a')
    // v0.1.4 is in the changelog but was never tagged, as in a checkout without tags.
    const { notes, stderr } = release('0.2.0', 'a')
    expect(notes).toContain(NETD_NOTE)
    expect(stderr).toContain('cannot read the network helper of v0.1.4')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('v0.1.3, the first release with the network helper, explains its prompts once', () => {
  const run = spawnSync(
    process.execPath,
    [resolve(__dirname, '../scripts/release-notes.mjs'), 'v0.1.3', '--changelog'],
    { encoding: 'utf8' }
  )
  expect(run.status).toBe(0)
  expect(run.stdout).toContain('Combine connections')
  // As v0.1.3 shipped: its helper carries Lychee's version, so every update replaces it.
  expect(run.stdout).toContain('and so does updating it after each Lychee update')
  // No Mac has a helper to update yet, so the note for later releases would only repeat the entry.
  expect(run.stdout).not.toContain(NETD_NOTE)
})

test('the v0.1.0 changelog entry keeps its release notes', () => {
  const run = spawnSync(
    process.execPath,
    [resolve(__dirname, '../scripts/release-notes.mjs'), 'v0.1.0', '--changelog'],
    { encoding: 'utf8' }
  )
  expect(run.status).toBe(0)
  expect(run.stdout).toContain('First Lychee release')
  expect(run.stdout).toContain('Plexo by Anmol Kapil')
})
